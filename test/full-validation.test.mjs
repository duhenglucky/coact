// Integration of design section 15.8/15.9 into the real Engine: legacy
// verification_commands migrate to per-command required candidate (V3) gates
// with default V4 mirrors, V1/V2 layers are wired into the candidate phase, a
// failed candidate gate prevents the target write, and V4 re-runs EVERY
// required command on a fresh copy of the ACTUAL applied target — a run never
// reports completed with missing/failed/stale required gates.
//
// The nested sandbox cannot spawn the verified command sandbox, so gated
// phases here use engine.collectCommand with MOCK completed-command
// directories and fixture evidence. These unit tests verify state transitions
// and do not prove actual command execution. Real command execution is covered by the sandbox-gated host
// test at the bottom (marked skipped, never counted as a pass) and by the
// sandbox-gated tests in runtime.test.mjs / lifecycle.test.mjs.
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/runtime/engine.mjs';
import { manifest, manifestHash, copySnapshot, freezeArtifact } from '../src/runtime/files.mjs';
import { createPlan, recordEvidence } from '../src/runtime/verification.mjs';
import { projectPermissions, setProjectPermissions, now, hash } from '../src/runtime/config.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';
import { hostTools, valid } from '../src/runtime/protocol.mjs';
import { processStamp } from '../src/runtime/adapters.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'host-session' };
function fixture(t, commands = [[process.execPath, 'check.mjs'], [process.execPath, 'check.mjs']]) {
  const root = mkdtempSync(join(tmpdir(), 'coact-full-validation-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => { };
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const input = { workspace, objective: 'Make value equal two', request_key: 'request-' + randomUUID(), executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['exported value is 2'], verification_commands: commands };
  return { root, workspace, engine, input, dataRoot: join(root, 'data') };
}

// Drive a run to the overall review request exactly like the real loop does.
function stageOverall(t, f) {
  const run = f.engine.start(f.input, leader), id = run.id;
  const staging = f.engine.ledger.read(id).staging;
  writeFileSync(join(staging, 'value.mjs'), 'export const value = 2;\n');
  const current = f.engine.ledger.read(id);
  current.artifact = freezeArtifact(current.staging, current.base, join(current.directory, 'overall'), ['value.mjs']);
  current.submitted_snapshot = manifestHash(manifest(current.staging));
  current.request_id = randomUUID(); current.status = 'review_requested';
  f.engine.ledger.save(current);
  return { id, artifact: current.artifact, candidateSource: manifestHash(manifest(current.staging)) };
}

// Record trusted evidence for one gate exactly as engine.collectCommand does.
function recordGateEvidence(f, id, gate, { code = 0, source_hash, workspace_key = 'candidate',
  identity = { role: 'leader', agent: leader.agent, session: leader.session } } = { }) {
  const current = f.engine.ledger.read(id);
  const report = { id: randomUUID(), command_id: randomUUID(), code, timed_out: false, at: now(),
    identity, argv: gate.command, input_hash: source_hash, result_hash: source_hash, workspace_key,
    stdout: '', stderr: '', sandbox: 'test-backend' };
  current.final_reports.push(report);
  current.final_evidence.push(recordEvidence({ gate_id: gate.id, report, binding: {
    plan_revision: current.final_plan.revision, plan_digest: current.final_plan.digest,
    contract_revision: current.verification_context.contract_revision,
    source_hash, result_hash: source_hash, environment_fingerprint: 'test-backend',
    attempt: current.verification_context.attempt } }));
  current.verification_context.source_hashes[gate.layer] = source_hash;
  current.verification_context.environment_fingerprints[gate.layer] = 'test-backend';
  current.integration.reports.push(report);
  f.engine.ledger.save(current);
  return report;
}

// Build the gated integration state manually (integrate() does this when the
// candidate phase can run commands) and pre-record evidence for the given
// exit codes and source bindings.
function stageGatedIntegration(f, id, { code = 0, source_hash, layers = ['V3'], targetSource = null,
  gateResults = {}, sourceByGate = {} } = { }) {
  const engine = f.engine;
  const current = engine.ledger.read(id);
  const candidate = join(current.directory, 'candidate-test'); copySnapshot(current.staging, candidate);
  current.status = 'integrating';
  current.integration_intent = { artifact_hash: current.artifact.digest, at: now() };
  current.integration = { phase: 'candidate', candidate, target: null,
    files: null, index: 0, gate_index: 0, reports: [], command_id: null, resumed: false };
  current.verification_context = { contract_revision: 1, attempt: `${id}:integration:test`,
    source_hashes: {}, environment_fingerprints: {}, git_base: null,
    executor_identity: { agent: 'claude-code', session: 'executor-attempt-one' },
    reviewer_identity: { role: 'leader', agent: leader.agent, session: leader.session },
    leader_identity: { role: 'leader', agent: leader.agent, session: leader.session } };
  engine.ledger.save(current);
  for (const layer of layers) {
    const gates = engine.ledger.read(id).final_plan.gates.filter(g => g.layer === layer);
    for (const gate of gates) {
      const bound = layer === 'V4' ? (targetSource ?? source_hash) : (sourceByGate[gate.id] ?? source_hash);
      const result = Object.prototype.hasOwnProperty.call(gateResults, gate.id) ? gateResults[gate.id] : code;
      recordGateEvidence(f, id, gate, { code: result, source_hash: bound, workspace_key: layer === 'V4' ? 'target' : 'candidate' });
      const fresh = engine.ledger.read(id);
      fresh.integration.gate_index += 1;
      engine.ledger.save(fresh);
    }
  }
  return engine.ledger.read(id).integration;
}

// MOCK unit-test harness — the result.json here is hand-written, NOT a real
// execution. The command directory is registered and collected exactly like a
// real finished worker so the state machine and collection path are real, but
// the command itself never ran: tests using this helper exercise the gated
// state machine only and must never be described as genuinely completed runs.
// Real Engine+Node execution is covered by the explicitly skipped host test at
// the bottom (pending host-level verification, never counted as a pass).
function completeAsyncGate(f, id, gate) {
  const current = f.engine.ledger.read(id);
  const commandId = randomUUID();
  const directory = join(current.directory, 'commands', commandId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const context = current.verification_context;
  const identity = gate.layer === 'V1' ? context.executor_identity
    : gate.layer === 'V2' ? context.reviewer_identity
    : { role: 'leader', agent: leader.agent, session: leader.session };
  const cwd = current.integration.phase === 'target' ? current.integration.target : current.integration.candidate;
  const workspace_hash = manifestHash(manifest(cwd));
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ id: randomUUID(), code: 0, timed_out: false, at: now(),
    argv: gate.command, stdout: '', stderr: '', sandbox: 'test-backend' }));
  const handle = { id: commandId, directory, request_scope: null, identity,
    operation: { contract_revision: context.contract_revision, workspace_hash, cwd,
      verification_gate: gate.id, verification_layer: gate.layer,
      workspace_key: gate.cwd === 'target' ? 'target' : 'candidate',
      // Start-bound snapshot exactly as engine.execute stamps it: without it
      // the command certifies no gate (collectCommand has no current-plan
      // fallback — that fallback is the replay this suite must never rely on).
      verification_plan: { id: current.final_plan.id, revision: current.final_plan.revision, digest: current.final_plan.digest },
      gate_contract: current.final_plan.gates.find(g => g.id === gate.id) } };
  f.engine.commands.set(id + '/$run', handle);
  const run = f.engine.ledger.read(id);
  run.command = handle; f.engine.ledger.save(run);
  return { command_id: commandId, status: 'running', executed: true, poll_after_ms: 5000 };
}

test('legacy verification_commands migrate to per-command required candidate gates with default V4 mirrors, duplicates and order preserved', t => {
  const f = fixture(t);
  const run = f.engine.start(f.input, leader);
  const plan = f.engine.ledger.read(run.id).final_plan;
  assert.ok(plan, 'a run with verification_commands carries a real final plan');
  assert.equal(plan.id, 'run-final');
  assert.deepEqual(plan.gates.map(g => g.id), ['cmd-1', 'cmd-2', 'cmd-1-target', 'cmd-2-target']);
  assert.deepEqual(plan.gates.map(g => g.layer), ['V3', 'V3', 'V4', 'V4']);
  assert.ok(plan.gates.every(g => g.required === true), 'every migrated gate is required');
  assert.deepEqual(plan.gates.slice(0, 2).map(g => g.command), f.input.verification_commands);
  assert.deepEqual(plan.gates.slice(2).map(g => g.command), f.input.verification_commands,
    'V4 mirrors re-run EVERY required candidate command on the applied target');
  assert.equal(f.engine.ledger.read(run.id).max_reworks, 2);
});

test('default V4 mirrors preserve report, coverage, diff-base and scenario requirements', t => {
  const f = fixture(t, []);
  f.input.verification_plan = { gates: [
    { id: 'collect', layer: 'V3', command: ['node', 'collect.mjs'], expected_reports: [{ path: 'coverage/summary.json', type: 'json' }] },
    { id: 'check', layer: 'V3', command: ['node', 'check.mjs'], coverage: { collection_gate: 'collect' },
      requires_diff_base: true, required_scenarios: ['api'] }
  ] };
  const run = f.engine.start(f.input, leader);
  const gates = f.engine.ledger.read(run.id).final_plan.gates;
  assert.deepEqual(gates.find(g => g.id === 'collect-target').expected_reports, [{ path: 'coverage/summary.json', type: 'json' }]);
  const target = gates.find(g => g.id === 'check-target');
  assert.equal(target.cwd, 'target');
  assert.deepEqual(target.coverage, { collection_gate: 'collect-target' });
  assert.equal(target.requires_diff_base, true);
  assert.deepEqual(target.required_scenarios, ['api']);
});

test('explicit V4 configuration replaces the default mirrors; plan layers V1/V2 are wired into the candidate phase', t => {
  const f = fixture(t, []);
  const plan = f.engine.buildFinalPlan({ verification_plan: { gates: [
    { id: 'self', layer: 'V1', command: [process.execPath, 'self.mjs'], cwd: 'candidate' },
    { id: 'independent', layer: 'V2', command: [process.execPath, 'review.mjs'], cwd: 'candidate' },
    { id: 'combined', layer: 'V3', command: [process.execPath, 'check.mjs'], cwd: 'candidate' }] } }, []);
  assert.deepEqual(plan.gates.map(g => [g.id, g.layer]),
    [['self', 'V1'], ['independent', 'V2'], ['combined', 'V3'], ['combined-target', 'V4']],
    'V1 selftest, V2 independent review and combined V3/V4 are all planned');
  const explicit = f.engine.buildFinalPlan({ verification_plan: { gates: [
    { id: 'target-check', layer: 'V4', command: [process.execPath, 'target.mjs'] }] } }, []);
  assert.deepEqual(explicit.gates.map(g => g.id), ['target-check'], 'explicit V4 gates are honored without extra mirrors');
  assert.equal(f.engine.buildFinalPlan({}, []), null, 'no commands and no plan means no gate matrix, not a vacuous pass');
});

test('default V4 mirrors carry the FULL gate contract onto the applied target', t => {
  const f = fixture(t, []);
  const plan = f.engine.buildFinalPlan({ verification_plan: { gates: [
    { id: 'collect', layer: 'V3', command: [process.execPath, 'collect.mjs'], cwd: 'candidate',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] },
    { id: 'threshold', layer: 'V3', command: [process.execPath, 'threshold.mjs'], cwd: 'candidate',
      coverage: { collection_gate: 'collect' }, requires_diff_base: true, required_scenarios: ['checkout'] }] } }, []);
  const mirror = Object.fromEntries(plan.gates.map(g => [g.id, g]));
  assert.deepEqual(plan.gates.map(g => g.id), ['collect', 'threshold', 'collect-target', 'threshold-target'],
    'every required V3 gate is mirrored to the applied target');
  for (const id of ['collect-target', 'threshold-target']) {
    assert.equal(mirror[id].layer, 'V4');
    assert.equal(mirror[id].cwd, 'target', 'the mirror verifies the target copy, not the candidate');
    assert.equal(mirror[id].required, true);
  }
  assert.deepEqual(mirror['collect-target'].expected_reports,
    [{ path: 'coverage/summary.json', type: 'coverage-summary' }],
    'the mirrored collector must produce its own fresh report on the target');
  assert.equal(mirror['threshold-target'].coverage.collection_gate, 'collect-target',
    'the V4 coverage check binds the V4 collector, never the V3 collection result');
  assert.equal(mirror['threshold-target'].requires_diff_base, true, 'diff-base requirements survive the mirror');
  assert.deepEqual(mirror['threshold-target'].required_scenarios, ['checkout'], 'scenario requirements survive the mirror');
});

test('a failed required candidate gate prevents the target write and completion', async t => {
  const f = fixture(t);
  const { id, candidateSource } = stageOverall(t, f);
  stageGatedIntegration(f, id, { code: 1, source_hash: candidateSource });
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'attention');
  assert.match(final.last_error || '', /cmd-1 code_failure/, 'the failing gate is named with its category');
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n',
    'the candidate was never applied to the user target');
  assert.equal(final.result, undefined, 'no completed result is recorded');
});

test('evidence bound to a stale source hash fails closed and blocks integration', async t => {
  const f = fixture(t);
  const { id, candidateSource } = stageOverall(t, f);
  // cmd-1 binds the real candidate; cmd-2 binds a stale hash, so the layer
  // context and one binding disagree and the evaluator fails closed.
  stageGatedIntegration(f, id, { code: 0, source_hash: candidateSource, sourceByGate: { 'cmd-2': 'a'.repeat(64) } });
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'attention');
  assert.match(final.last_error || '', /stale_input/);
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
});

test('mock gate collection applies the candidate only after required gates and collects every V4 mirror', async t => {
  const f = fixture(t);
  const { id, candidateSource } = stageOverall(t, f);
  stageGatedIntegration(f, id, { code: 0, source_hash: candidateSource, layers: ['V3'] });
  f.engine.execute = async (runId, taskId, input, who, integration, gate) => completeAsyncGate(f, runId, gate);
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'completed', final.last_error);
  assert.equal(final.result.integrated, true);
  assert.equal(final.result.verification.complete, true);
  assert.equal(final.result.verification.required.passed, 4, 'two candidate gates plus their two V4 target mirrors');
  assert.equal(final.result.verification.plan.id, 'run-final');
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n',
    'the verified candidate is what was applied');
  assert.ok(existsSync(final.integration.target), 'V4 ran against a fresh copy of the actual applied target');
});

test('mock completed-command collection advances exactly once without duplicated evidence', async t => {
  const f = fixture(t);
  const { id, candidateSource } = stageOverall(t, f);
  stageGatedIntegration(f, id, { code: 0, source_hash: candidateSource, layers: ['V3'] });
  f.engine.execute = async (runId, taskId, input, who, integration, gate) => completeAsyncGate(f, runId, gate);
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'completed', final.last_error || 'the state machine terminates after collecting each command once');
  const targetReports = final.final_reports.filter(r => r.workspace_key === 'target');
  assert.equal(targetReports.length, 2, 'one report per V4 gate');
  assert.equal(new Set(targetReports.map(r => r.command_id)).size, 2, 'each collected command produced exactly one report');
  assert.equal(final.final_evidence.length, 4, 'two candidate + two target evidence records, no duplicates');
  assert.equal(final.verification.required.passed, 4);
});

test('concurrent user edits outside artifact.delta after verification mark attention and are preserved', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs']]);
  const { id, candidateSource } = stageOverall(t, f);
  stageGatedIntegration(f, id, { code: 0, source_hash: candidateSource, layers: ['V3'] });
  f.engine.execute = async (runId, taskId, input, who, integration, gate) => {
    const current = f.engine.ledger.read(runId);
    const bound = manifestHash(manifest(current.integration.target));
    // The user edit lands AFTER the verified target copy was made.
    writeFileSync(join(f.workspace, 'user-notes.txt'), 'user edited concurrently\n');
    const report = recordGateEvidence(f, runId, gate, { code: 0, source_hash: bound, workspace_key: 'target' });
    return { command_id: report.command_id, status: 'completed' };
  };
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'attention', 'a delivered manifest differing from the verified target never reports completed');
  assert.match(final.last_error || '', /Concurrent changes/);
  assert.match(final.last_error || '', /user-notes\.txt/);
  assert.equal(readFileSync(join(f.workspace, 'user-notes.txt'), 'utf8'), 'user edited concurrently\n',
    'concurrent user edits are preserved, never overwritten');
  assert.equal(final.result, undefined);
});

test('a required V4 gate on the applied target binds the delivered version; failure is not completed', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs']]);
  f.input.verification_plan = { gates: [{ id: 'target-check', layer: 'V4', command: [process.execPath, 'target.mjs'] }] };
  const { id, candidateSource } = stageOverall(t, f);
  // The applied target's content equals the staged candidate content before apply.
  stageGatedIntegration(f, id, { code: 0, source_hash: candidateSource, layers: ['V3'],
    targetSource: candidateSource, gateResults: { 'target-check': 1 } });
  // The state machine runs the V4 phase itself; provide the V4 report the way
  // collectCommand would, with a deliberately failing exit code.
  f.engine.execute = async (runId, taskId, input, who, integration, gate) => {
    const current = f.engine.ledger.read(runId);
    const bound = current.verification_context.source_hashes.V3;
    const report = { id: randomUUID(), command_id: 'stub-' + gate.id, code: 1, timed_out: false, at: now(),
      identity: { role: 'leader', agent: leader.agent, session: leader.session },
      argv: gate.command, input_hash: bound, result_hash: bound, workspace_key: 'target', stdout: '', stderr: '', sandbox: 'test-backend' };
    current.final_reports.push(report);
    current.final_evidence.push(recordEvidence({ gate_id: gate.id, report, binding: {
      plan_revision: current.final_plan.revision, plan_digest: current.final_plan.digest,
      contract_revision: current.verification_context.contract_revision,
      source_hash: bound, result_hash: bound, environment_fingerprint: 'test-backend',
      attempt: current.verification_context.attempt } }));
    current.verification_context.source_hashes.V4 = bound;
    current.verification_context.environment_fingerprints.V4 = 'test-backend';
    f.engine.ledger.save(current);
    return { command_id: report.command_id, status: 'completed' };
  };
  await f.engine.advanceIntegration(id);
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'attention', 'a failed V4 gate never reports completed');
  assert.match(final.last_error || '', /target-check code_failure/);
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n',
    'the applied files stay in place; failure evidence is reported instead of a destructive rollback');
  assert.equal(final.result, undefined);
});

test('subtask review requires distinct reviewer executions for every required command; executor passes never count', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs'], [process.execPath, 'check.mjs']]);
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap, { summary: 'Please review.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...reference, action: 'begin' }, leader);
  const workspaceHash = manifestHash(manifest(task.workspace));
  const mkReport = identity => {
    const record = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(), identity,
      argv: [process.execPath, 'check.mjs'], input_hash: workspaceHash, result_hash: workspaceHash,
      contract_revision: 1, stdout: '', stderr: '' };
    const fresh = f.engine.ledger.read(run.id);
    f.engine.task(fresh, task.id).reports.push(record);
    f.engine.ledger.save(fresh);
    return record;
  };
  const reviewer1 = mkReport({ role: 'reviewer', agent: 'codex', session: 'review-one' });
  const executorPass = mkReport({ role: 'executor', agent: 'claude-code', session: task.attempt });
  // The duplicated verification_commands require two DISTINCT reviewer executions.
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'one execution only', evidence: [reviewer1.id] }, leader),
    /distinct reviewer execution/, 'one passing report can never accept two required commands');
  // Counterexample: the SAME report id listed twice is one actual execution —
  // unique consumption by report identity means it can never satisfy both
  // duplicated required commands, even though the pool has two entries.
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'same report listed twice', evidence: [reviewer1.id, reviewer1.id] }, leader),
    /distinct reviewer execution/, 'the same report id can never count as a second required command');
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'executor pass substituted', evidence: [reviewer1.id, executorPass.id] }, leader),
    /reviewer, not the executor/, 'executor self-test passes never replace reviewer checks');
  const reviewer2 = mkReport({ role: 'reviewer', agent: 'codex', session: 'review-two' });
  await f.engine.review({ ...reference, action: 'accept', notes: 'Two distinct independent executions of the required command.',
    evidence: [reviewer1.id, reviewer2.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted');
});

test('task verification_plan is saved, evaluated with unique report consumption, and blocks acceptance while unsatisfied', async t => {
  const f = fixture(t, []);
  f.input.tasks = [{ key: 'implementation', objective: f.input.objective, executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['exported value is 2'], verification_commands: [],
    verification_plan: { gates: [
      { id: 'selftest-1', layer: 'V1', command: [process.execPath, 'self.mjs'], cwd: 'task' },
      { id: 'selftest-2', layer: 'V1', command: [process.execPath, 'self.mjs'], cwd: 'task' },
      { id: 'independent', layer: 'V2', command: [process.execPath, 'review.mjs'], cwd: 'task' } ] } }];
  const run = f.engine.start(f.input, leader);
  const saved = f.engine.ledger.read(run.id).tasks[0].verification_plan;
  assert.ok(saved && saved.gates.length === 3, 'the task-scoped plan is saved with the task contract');
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap, { summary: 'Self-tested per plan.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...reference, action: 'begin' }, leader);
  const workspaceHash = manifestHash(manifest(task.workspace));
  // Hand-stuffed records shaped exactly like collectCommand output, INCLUDING
  // the frozen gate binding collectCommand stamps at collection time: unit
  // fixtures are never re-signed with the current plan at acceptance time.
  const mkReport = (identity, argv, gateId) => {
    const record = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(), identity, argv,
      input_hash: workspaceHash, result_hash: workspaceHash, workspace_key: 'task', contract_revision: 1, stdout: '', stderr: '',
      gate_evidence: { gate_id: gateId, artifacts: [], plan_id: saved.id, plan_revision: saved.revision,
        plan_digest: saved.digest, contract_revision: 1, source_hash: workspaceHash, result_hash: workspaceHash,
        environment_fingerprint: 'coact-command-backend', attempt: task.attempt } };
    const fresh = f.engine.ledger.read(run.id);
    f.engine.task(fresh, task.id).reports.push(record);
    f.engine.ledger.save(fresh);
    return record;
  };
  const executor1 = mkReport({ role: 'executor', agent: 'claude-code', session: task.attempt }, [process.execPath, 'self.mjs'], 'selftest-1');
  const reviewerPass = mkReport({ role: 'reviewer', agent: 'codex', session: 'host-session' }, [process.execPath, 'review.mjs'], 'independent');
  // One executor execution of the duplicated selftest command: unique report
  // consumption satisfies selftest-1 only, so the plan is incomplete and the
  // acceptance is honestly blocked instead of counting the report twice.
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'selftest executed once', evidence: [reviewerPass.id] }, leader),
    /Task verification plan is not satisfied/, 'one report can never satisfy two plan gates');
  const executor2 = mkReport({ role: 'executor', agent: 'claude-code', session: task.attempt }, [process.execPath, 'self.mjs'], 'selftest-2');
  assert.notEqual(executor1.id, executor2.id);
  await f.engine.review({ ...reference, action: 'accept', notes: 'Every plan gate has its own real execution.',
    evidence: [reviewerPass.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted');
});

test('per-task monitoring: task A progress cannot hide stale task B; transport activity refreshes neither', t => {
  const f = fixture(t, []);
  const run = f.engine.start({ ...f.input, tasks: [
    { key: 'a', objective: 'a', executor: 'claude-code', writable_paths: ['a.txt'], acceptance_criteria: ['exists'], verification_commands: [] },
    { key: 'b', objective: 'b', executor: 'claude-code', writable_paths: ['b.txt'], acceptance_criteria: ['exists'], verification_commands: [] }] }, leader);
  // Liveness needs real process stamps (/bin/ps). In the nested verification
  // sandbox /bin/ps is EPERM, so no worker can ever be observed alive: this
  // scenario is then skipped honestly as pending host-level verification and
  // is never counted as a pass.
  const stamp = processStamp(process.pid);
  if (!stamp) {
    t.skip('Process stamps unavailable in this nested sandbox (/bin/ps EPERM); liveness-based monitoring requires host-level verification (pending, not a pass)');
    return;
  }
  const live = { pid: process.pid, stamp, role: 'executor' };
  const current = f.engine.ledger.read(run.id);
  current.tasks[0].worker = { ...live }; current.tasks[1].worker = { ...live };
  f.engine.ledger.save(current);
  // Task B substantively progresses right now; task A's own events stay old.
  f.engine.ledger.event(run.id, 'claude-code', null, 'task.claimed', { task_id: 'b' });
  // Transport activity must not refresh task A's age.
  f.engine.ledger.event(run.id, 'coact', null, 'adapter.activity', { task_id: 'a', note: 'transport' });
  const staleStamp = new Date(Date.now() - 10 * 60000).toISOString();
  f.engine.ledger.db.prepare("UPDATE timeline SET at=? WHERE type='task.assigned' AND json_extract(payload,'$.task_id')='a'").run(staleStamp);
  const publicRun = f.engine.publicRun(f.engine.ledger.read(run.id));
  assert.equal(publicRun.monitoring.needs_check, true, 'live task A is stale even though task B just progressed');
  const ages = Object.fromEntries(publicRun.monitoring.tasks.map(item => [item.task_id, item.age_ms]));
  assert.ok(ages.a >= 5 * 60000, 'task A is measured by its own last substantive event');
  assert.ok(ages.b < 5 * 60000, 'task B is fresh and independent of task A');
});

test('project Full access switch: off by default, stale updates rejected with the actual revision', t => {
  const f = fixture(t, []);
  const off = projectPermissions(f.workspace, f.dataRoot);
  assert.equal(off.full_access, false);
  assert.equal(off.revision, 0);
  assert.equal(off.workspace, realpathSync(f.workspace));
  assert.throws(() => setProjectPermissions(f.workspace, { full_access: true, expected_revision: 3 }, f.dataRoot),
    /Stale permission update: expected revision 3 but the current switch is revision 0/);
  const on = setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot);
  assert.deepEqual(on, { workspace: realpathSync(f.workspace), full_access: true, revision: 1 });
  assert.equal(projectPermissions(f.workspace, f.dataRoot).full_access, true);
  assert.throws(() => setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot), /Stale permission update/);
  const disabled = setProjectPermissions(f.workspace, { full_access: false, expected_revision: 1 }, f.dataRoot);
  assert.deepEqual(disabled, { workspace: realpathSync(f.workspace), full_access: false, revision: 2 });
  assert.throws(() => setProjectPermissions(f.workspace, { full_access: true, expected_revision: 1 }, f.dataRoot), /Stale permission update/);
});

test('public status exposes the verification matrix only for real configured gates', t => {
  const f = fixture(t);
  const without = f.engine.start({ ...f.input, request_key: 'no-gates', verification_commands: [] }, leader);
  assert.equal(f.engine.publicRun(f.engine.ledger.read(without.id)).summary.verification, undefined,
    'a run without a configured plan never renders a verification matrix');
  const gated = f.engine.start({ ...f.input, request_key: 'with-gates' }, leader);
  const scopes = f.engine.publicRun(f.engine.ledger.read(gated.id)).summary.verification.scopes;
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].task_id, null);
  assert.equal(scopes[0].complete, false);
  assert.equal(scopes[0].status, 'not_run', 'missing evidence is 未执行, never a pass');
  assert.deepEqual(scopes[0].layers.V3.gates, ['cmd-1', 'cmd-2']);
});

test('public status carries the actual permissions switch even before any command ran', t => {
  const f = fixture(t, []);
  const run = f.engine.start(f.input, leader);
  const first = f.engine.publicRun(f.engine.ledger.read(run.id)).permissions;
  assert.deepEqual(first, { workspace: realpathSync(f.workspace), full_access: false, revision: 0, supported: true });
  setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot);
  const second = f.engine.publicRun(f.engine.ledger.read(run.id)).permissions;
  assert.deepEqual(second, { workspace: realpathSync(f.workspace), full_access: true, revision: 1, supported: true });
});

test('submit enforces the 4000 character bound with actual and max lengths', t => {
  const f = fixture(t, []);
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  assert.throws(() => f.engine.submit(cap, { summary: 'x'.repeat(4001) }), /at most 4000 characters \(actual 4001, max 4000\)/);
  const submitted = f.engine.submit(cap, { summary: 'y'.repeat(4000) });
  assert.ok(submitted.request_id);
});

test('transport and observation activity never count as substantive progress', t => {
  const f = fixture(t, []);
  const run = f.engine.start(f.input, leader);
  f.engine.ledger.event(run.id, 'coact', null, 'adapter.activity', { note: 'transport' });
  f.engine.ledger.event(run.id, 'coact', null, 'heartbeat', {});
  f.engine.ledger.event(run.id, 'coact', null, 'session.observed', {});
  assert.equal(f.engine.ledger.progress(run.id).type, 'task.assigned',
    'a chatty adapter cannot hide that the task itself is stale');
  f.engine.ledger.event(run.id, 'coact', null, 'task.claimed', { task_id: 'implementation' });
  assert.equal(f.engine.ledger.progress(run.id).type, 'task.claimed');
});

// ---- Full access with an EXISTING controlled dependency recipe -------------
// One switch: ON selects the trusted-native backend using the current actual
// grant even though a controlled recipe exists (copied dependencies are
// preserved), and network commands need no per-command approval. OFF refuses
// both the offline-recipe network grant and the stale prepared native env.
function recipeFixture(t, backend) {
  const root = mkdtempSync(join(tmpdir(), 'coact-full-access-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  mkdirSync(join(workspace, 'node_modules'));
  const pnpmRoot = join(root, 'pnpm'); mkdirSync(join(pnpmRoot, 'bin'), { recursive: true });
  writeFileSync(join(pnpmRoot, 'package.json'), JSON.stringify({ name: 'pnpm', version: '9.0.0' }));
  // The executable must NOT be named bin/pnpm: prepareDevelopment symlinks
  // bin/pnpm -> the configured entry inside its copied toolchain, so a real
  // file at bin/pnpm would self-link with EEXIST (real pnpm ships dist/pnpm.cjs).
  writeFileSync(join(pnpmRoot, 'bin', 'pnpm.cjs'), '#!/bin/sh\nexit 0\n');
  const dataRoot = join(root, 'data'); mkdirSync(dataRoot);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ development_environments: {
    [workspace]: { dependencies: 'copy', pnpm: join(pnpmRoot, 'bin', 'pnpm.cjs'), outputs: ['dist'],
      execution_policy: { version: 1, backend, network: 'none' } } } }));
  const engine = new Engine({ dataRoot, adapters: { available: () => true } }); engine.tick = async () => { };
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const input = { workspace, objective: 'run a command', request_key: 'request-' + randomUUID(), executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [] };
  return { root, workspace, engine, input, dataRoot };
}
function claimedTask(f) {
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'running'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor);
  f.engine.ledger.authorize(token);
  return { runId: run.id, taskId: task.id };
}

test('with the switch OFF, a configured trusted-native recipe is refused instead of bypassing the switch', async t => {
  const f = recipeFixture(t, 'trusted-native');
  const { runId, taskId } = claimedTask(f);
  await assert.rejects(f.engine.execute(runId, taskId, { command: [process.execPath, '-e', 'process.exit(0)'] }, leader),
    /Full access is currently disabled/, 'the stale prepared native grant never bypasses the OFF switch');
});

test('with the switch OFF, the controlled recipe still refuses network commands (offline validation preserved)', async t => {
  const f = recipeFixture(t, 'controlled-native');
  const { runId, taskId } = claimedTask(f);
  await assert.rejects(f.engine.execute(runId, taskId, { command: [process.execPath, '-e', 'process.exit(0)'], network: true }, leader),
    /offline/, 'the offline-recipe rule still governs while Full access is off');
});

test('with the switch ON, the current grant selects the native backend even with a prepared recipe; network runs without a per-command approval', async t => {
  const f = recipeFixture(t, 'controlled-native');
  const { runId, taskId } = claimedTask(f);
  const grant = setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot);
  assert.equal(grant.revision, 1);
  const first = await f.engine.execute(runId, taskId, { command: [process.execPath, '-e', 'process.stdout.write("ok")'], network: true }, leader);
  assert.equal(first.approval_required, undefined, 'no extra per-command approval while Full access is on');
  assert.ok(first.status === 'running' || first.status === 'completed',
    'the command is executed asynchronously; a fast genuine command may already be collected within the response wait');
  let report = null;
  for (let i = 0; i < 400 && !report; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    const polled = await f.engine.execute(runId, taskId, { command_id: first.command_id }, leader).catch(error => ({ error: error.message }));
    if (polled.status === 'completed') report = polled;
    else assert.equal(polled.status, 'running');
  }
  assert.ok(report, 'the asynchronous command completed');
  assert.equal(report.code, 0);
  assert.equal(report.backend, 'trusted-native', 'the actual grant chose the backend, not the recipe');
  assert.equal(report.permission_revision, 1, 'the actual permission revision is recorded honestly');
  assert.match(report.stdout || '', /ok/);
});

// ---- Real complete flow on the host ----------------------------------------
// A genuine task → independent review → combined candidate → apply → fresh V4
// flow with real command execution. Nested-sandbox unavailability skips it
// locally and marks it pending; it is never replaced by the mocked path.
test('real complete flow: task, independent review, combined V3, apply, fresh V4 on the applied target', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs']]);
  writeFileSync(join(f.workspace, 'check.mjs'),
    "import { value } from './value.mjs';\nif (value !== 2) { console.error('value is ' + value); process.exit(1); }\n");
  if (!sandboxAvailable(f.workspace)) {
    t.skip('Verified platform sandbox unavailable in this nested environment; requires host-level verification (pending, not a pass)');
    return;
  }
  const run = f.engine.start(f.input, leader), id = run.id;
  const prepared = f.engine.ledger.read(id), task = prepared.tasks[0];
  task.workspace = join(prepared.directory, 'attempt'); task.base = copySnapshot(prepared.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(prepared);
  const token = f.engine.ledger.issue(id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap, { summary: 'Self-tested; value is 2.' });
  const taskReference = { run_id: id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...taskReference, action: 'begin' }, leader);
  const evidence = await f.engine.execute(id, task.id, { command: [process.execPath, 'check.mjs'] }, leader);
  assert.equal(evidence.code, 0, 'the independent reviewer execution passes on the fixed artifact');
  await f.engine.review({ ...taskReference, action: 'accept', notes: 'Read the actual source; the independent execution passes.',
    evidence: [evidence.id] }, leader);
  // Combined overall review, then gated integration with real V3/V4 commands.
  const combined = f.engine.ledger.read(id);
  combined.artifact = freezeArtifact(combined.staging, combined.base, join(combined.directory, 'overall'), ['value.mjs']);
  combined.submitted_snapshot = manifestHash(manifest(combined.staging));
  combined.request_id = randomUUID(); combined.status = 'review_requested'; f.engine.ledger.save(combined);
  const reference = { run_id: id, request_id: combined.request_id, artifact_hash: combined.artifact.digest };
  await f.engine.review({ ...reference, action: 'begin' }, leader);
  const finalEvidence = await f.engine.execute(id, undefined, { command: [process.execPath, 'check.mjs'] }, leader);
  assert.equal(finalEvidence.code, 0);
  await f.engine.review({ ...reference, action: 'accept', notes: 'Combined candidate verified independently.', evidence: [finalEvidence.id] }, leader);
  for (let i = 0; i < 400 && f.engine.ledger.read(id).status === 'integrating'; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const final = f.engine.ledger.read(id);
  assert.equal(final.status, 'completed', final.last_error);
  assert.equal(final.result.verification.complete, true);
  assert.equal(final.result.verification.required.passed, 2, 'one combined candidate gate plus its fresh-target V4 mirror');
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n');
  assert.ok(existsSync(final.integration.target), 'V4 verified a fresh copy of the actually applied target');
});

// ---- Rework round (review findings 1–6) ------------------------------------

test('task review runs on a real independent review workspace bound to the request and artifact', async t => {
  const f = recipeFixture(t, 'controlled-native');
  f.input.tasks = [{ key: 'implementation', objective: f.input.objective, executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates: [{ id: 'independent', layer: 'V2', command: [process.execPath, '-e', 'process.stdout.write("ok")'] }] } }];
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap, { summary: 'Ready for independent review.' });
  f.engine.control({ run_id: run.id, action: 'background', background_review: true }, leader);
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  const afterBegin = f.engine.ledger.read(run.id).tasks[0];
  assert.ok(afterBegin.review_workspace && afterBegin.review_workspace !== afterBegin.workspace,
    'the reviewer gets a REAL independent review workspace');
  assert.equal(manifestHash(manifest(afterBegin.review_workspace)), afterBegin.submitted_snapshot,
    'the review copy is the frozen submission, byte for byte');
  assert.equal(afterBegin.review_request_id, submitted.request_id);
  assert.equal(afterBegin.review_artifact_hash, submitted.artifact_hash);
  assert.equal(f.engine.workspaceKeyFor(f.engine.ledger.read(run.id), afterBegin.review_workspace, afterBegin), 'review');
  assert.equal(f.engine.workspaceKeyFor(f.engine.ledger.read(run.id), afterBegin.workspace, afterBegin), 'task');
  const scope = f.engine.publicRun(f.engine.ledger.read(run.id)).summary.verification.scopes.find(s => s.task_id === 'implementation');
  assert.ok(scope, 'the task plan is a public summary scope');
  assert.equal(scope.gates[0].gate_id, 'independent');
  assert.equal(scope.gates[0].state, 'not_run', 'no reviewer evidence yet — honestly pending, never a pass');
  // Real reviewer execution (native full access keeps this runnable in the nested sandbox).
  setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot);
  const reviewerCap = f.engine.ledger.authorize(f.engine.ledger.issue(run.id, task.id, submitted.request_id, 'reviewer', leader.agent));
  const started = await f.engine.execute(run.id, task.id, { command: [process.execPath, '-e', 'process.stdout.write("ok")'] }, reviewerCap);
  let report = started.status === 'completed' ? started : null;
  for (let i = 0; i < 400 && !report; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    const polled = await f.engine.execute(run.id, task.id, { command_id: started.command_id }, reviewerCap).catch(() => null);
    if (polled?.status === 'completed') report = polled;
  }
  assert.ok(report, 'the reviewer command completed');
  assert.equal(report.code, 0);
  assert.equal(report.cwd, afterBegin.review_workspace, 'the reviewer command ACTUALLY ran in the review copy');
  assert.equal(report.workspace_key, 'review', 'the default V2 cwd is no longer a permanent wrong_cwd');
  assert.equal(report.identity.role, 'reviewer');
  assert.equal(report.identity.session, submitted.request_id);
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'Independent execution passed in the review copy.', evidence: [report.id] }, reviewerCap);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted');
});

test('a task plan cannot re-bind an old executor self-test to the current submission; a fresh retest passes', async t => {
  const f = fixture(t, []);
  f.input.tasks = [{ key: 'implementation', objective: f.input.objective, executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['exported value is 2'], verification_commands: [],
    verification_plan: { gates: [{ id: 'selftest', layer: 'V1', command: [process.execPath, 'self.mjs'] }] } }];
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const hashBefore = manifestHash(manifest(task.workspace));
  const plan = f.engine.ledger.read(run.id).tasks[0].verification_plan;
  // UNIT FIXTURE, not a real execution: the executor "self-tests" now via a
  // hand-stuffed record shaped exactly like a collectCommand output, INCLUDING
  // the frozen gate binding collectCommand stamps at collection time. The
  // command itself never ran; only the binding/evaluator behavior is exercised,
  // and the fixture is never re-signed with the current plan at acceptance.
  const gateEvidence = sourceHash => ({ gate_id: 'selftest', artifacts: [], plan_id: plan.id,
    plan_revision: plan.revision, plan_digest: plan.digest, contract_revision: 1,
    source_hash: sourceHash, result_hash: sourceHash,
    environment_fingerprint: 'coact-command-backend', attempt: task.attempt });
  const stale = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(),
    identity: { role: 'executor', agent: 'claude-code', session: task.attempt },
    argv: [process.execPath, 'self.mjs'], input_hash: hashBefore, result_hash: hashBefore,
    workspace_key: 'task', contract_revision: 1, stdout: '', stderr: '',
    gate_evidence: gateEvidence(hashBefore) };
  const withStale = f.engine.ledger.read(run.id);
  f.engine.task(withStale, task.id).reports.push(stale); f.engine.ledger.save(withStale);
  // …THEN edits the source again before submitting.
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2; // touched after the self-test\n' });
  const submitted = f.engine.submit(cap, { summary: 'Self-test ran before the last edit.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...reference, action: 'begin' }, leader);
  const fresh = f.engine.ledger.read(run.id), freshTask = f.engine.task(fresh, task.id);
  const submittedHash = freshTask.submitted_snapshot;
  assert.notEqual(hashBefore, submittedHash, 'the source changed after the self-test');
  const reviewerReport = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(),
    identity: { role: 'reviewer', agent: leader.agent, session: leader.session },
    argv: [process.execPath, 'review.mjs'], input_hash: submittedHash, result_hash: submittedHash,
    workspace_key: 'review', contract_revision: 1, stdout: '', stderr: '' };
  freshTask.reports.push(reviewerReport); f.engine.ledger.save(fresh);
  // The stale self-test must NOT be re-minted as evidence for the current input:
  // the evaluator binds V1 to the CURRENT trusted submission hash and fails closed.
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'Reviewer checked the current source.', evidence: [reviewerReport.id] }, leader),
    /Task verification plan is not satisfied/, 'an old self-test report can never be re-bound to the current submission');
  // A retest fixture recorded AFTER the last edit (same trusted session and
  // contract) — again a hand-stuffed unit record, never a real execution. It
  // shows the evaluator accepts a current-source report while rejecting the
  // stale one; real retest execution is covered by the full-access tests below.
  const retest = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(),
    identity: { role: 'executor', agent: 'claude-code', session: task.attempt },
    argv: [process.execPath, 'self.mjs'], input_hash: submittedHash, result_hash: submittedHash,
    workspace_key: 'task', contract_revision: 1, stdout: '', stderr: '',
    gate_evidence: gateEvidence(submittedHash) };
  const withRetest = f.engine.ledger.read(run.id);
  f.engine.task(withRetest, task.id).reports.push(retest); f.engine.ledger.save(withRetest);
  await f.engine.review({ ...reference, action: 'accept', notes: 'The self-test was re-run on the final source.', evidence: [reviewerReport.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted', 'the valid retest is not shadowed by the old failed state');
});

test('two reports of ONE actual execution (same command_id) can never satisfy two required commands', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs'], [process.execPath, 'check.mjs']]);
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap, { summary: 'Please review.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...reference, action: 'begin' }, leader);
  const workspaceHash = manifestHash(manifest(task.workspace));
  const commandId = randomUUID();
  const mk = () => ({ id: randomUUID(), command_id: commandId, code: 0, timed_out: false, at: now(),
    identity: { role: 'reviewer', agent: 'codex', session: 'review-one' },
    argv: [process.execPath, 'check.mjs'], input_hash: workspaceHash, result_hash: workspaceHash,
    contract_revision: 1, stdout: '', stderr: '' });
  const a = mk(), b = mk();
  const withBoth = f.engine.ledger.read(run.id);
  f.engine.task(withBoth, task.id).reports.push(a, b); f.engine.ledger.save(withBoth);
  await assert.rejects(f.engine.review({ ...reference, action: 'accept', notes: 'One execution, two report records.', evidence: [a.id, b.id] }, leader),
    /distinct reviewer execution/, 'one actual command execution is consumed once, whatever report ids label it');
  const c = { ...mk(), command_id: randomUUID() };
  const withThird = f.engine.ledger.read(run.id);
  f.engine.task(withThird, task.id).reports.push(c); f.engine.ledger.save(withThird);
  await f.engine.review({ ...reference, action: 'accept', notes: 'Two genuinely distinct executions.', evidence: [a.id, c.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted');
});

test('request_key dedup compares the REQUESTED network, not the effective native network', async t => {
  const f = fixture(t, []);
  const run = f.engine.start(f.input, leader);
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'running'; f.engine.ledger.save(current);
  const token = f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = f.engine.ledger.authorize(token);
  const argv = [process.execPath, '-e', 'process.exit(0)'];
  const identity = { role: 'executor', agent: task.executor, session: task.attempt };
  const workspaceHash = manifestHash(manifest(task.workspace));
  const base = { id: randomUUID(), command_id: randomUUID(), code: 0, timed_out: false, at: now(), identity, argv,
    input_hash: workspaceHash, result_hash: workspaceHash, stdout: '', stderr: '' };
  // A native run reports the EFFECTIVE network true; the original request was offline.
  const drifted = { ...base, network: true, requested_network: false, request_scope: hash(JSON.stringify({ identity, attempt: task.attempt, key: 'net-key' })) };
  const withDrift = f.engine.ledger.read(run.id);
  f.engine.task(withDrift, task.id).reports.push(drifted); f.engine.ledger.save(withDrift);
  const retry = await f.engine.execute(run.id, task.id, { command: argv, request_key: 'net-key', network: false }, cap);
  assert.equal(retry.duplicate, true, 'the uncertain retry returns the original offline request instead of erroring');
  assert.equal(retry.id, drifted.id);
  const other = { ...base, id: randomUUID(), network: true, request_scope: hash(JSON.stringify({ identity, attempt: task.attempt, key: 'net-key-2' })) };
  const withOther = f.engine.ledger.read(run.id);
  f.engine.task(withOther, task.id).reports.push(other); f.engine.ledger.save(withOther);
  await assert.rejects(f.engine.execute(run.id, task.id, { command: argv, request_key: 'net-key-2', network: false }, cap),
    /different command/, 'a genuinely different network request still fails closed');
});

test('full access: prepared source modified DURING the command is rejected with code -1 after completion, with a real verification_environment receipt', async t => {
  const f = recipeFixture(t, 'controlled-native');
  writeFileSync(join(f.workspace,'server.mjs'),'// frozen source\n');
  const { runId, taskId } = claimedTask(f);
  setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.dataRoot);
  // Control first: a clean command passes and carries the honest receipt.
  const clean = await f.engine.execute(runId, taskId, { command: [process.execPath, '-e', 'process.stdout.write("ok")'], request_key: 'clean-run' }, leader);
  let cleanReport = clean.status === 'completed' ? clean : null;
  for (let i = 0; i < 400 && !cleanReport; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    const polled = await f.engine.execute(runId, taskId, { command_id: clean.command_id }, leader).catch(error => ({ error: error.message }));
    if (polled.status === 'completed') cleanReport = polled;
  }
  assert.equal(cleanReport.code, 0);
  assert.ok(cleanReport.verification_environment.input_hash);
  assert.ok(cleanReport.verification_environment.dependency_hash);
  assert.equal(cleanReport.verification_environment.full_access, true);
  assert.equal(cleanReport.verification_environment.permission_revision, 1);
  // Then a command that modifies the PREPARED copy while it runs: the drift is
  // detected AFTER completion and the whole command is rejected with code -1.
  const started = await f.engine.execute(runId, taskId, { command: [process.execPath, '-e',
    "require('fs').appendFileSync('server.mjs', '// drifted during the run\\n')"] }, leader);
  let report = started.status === 'completed' ? started : null;
  for (let i = 0; i < 400 && !report; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    const polled = await f.engine.execute(runId, taskId, { command_id: started.command_id }, leader).catch(error => ({ error: error.message }));
    if (polled.status === 'completed') report = polled;
  }
  assert.ok(report, 'the command completed');
  assert.equal(report.code, -1, 'post-execution drift is a real code failure that can never be accepted');
  assert.equal(report.process_exit_code,0,'the actual process succeeded, while its evidence was rejected');
  assert.ok(report.source_validation.changes.some(change=>change.path==='server.mjs'));
  assert.match(report.error || '', /changed during execution/);
  assert.equal(report.verification_environment.kind, 'isolated-development-copy');
  assert.ok(report.verification_environment.input_hash, 'the receipt carries the real prepared input hash');
  assert.ok(report.verification_environment.dependency_hash, 'the receipt carries the real dependency hash');
});

test('verification_context binds the ACTUAL coverage_base commit as the diff-coverage base', async t => {
  const f = fixture(t, [[process.execPath, 'check.mjs']]);
  const { id } = stageOverall(t, f);
  const current = f.engine.ledger.read(id);
  current.workspace_baseline = { baseline_id: 'unusable-in-test', head: 'b'.repeat(40), branch: 'main',
    coverage_base: 'a'.repeat(40), captured_at: now() };
  f.engine.ledger.save(current);
  await f.engine.integrate(id); // settles in this nested sandbox when V3 execution is refused
  const context = f.engine.ledger.read(id).verification_context;
  assert.equal(context.git_base.commit, 'a'.repeat(40), 'the diff-coverage base is the real coverage_base commit, never head');
  assert.equal(context.git_base.trustworthy, true);
});

test('collectCommand binds the trusted diff_base_commit and the plan identity into integration evidence', async t => {
  const f = fixture(t, []);
  f.input.verification_plan = { gates: [{ id: 'diff', layer: 'V3', command: [process.execPath, 'check.mjs'], requires_diff_base: true }] };
  const { id } = stageOverall(t, f);
  const current = f.engine.ledger.read(id);
  current.status = 'integrating';
  current.integration = { phase: 'candidate', candidate: join(current.directory, 'cand'), target: null,
    files: null, index: 0, gate_index: 0, reports: [], command_id: null };
  current.verification_context = { contract_revision: 1, attempt: `${id}:integration:test`, source_hashes: {}, environment_fingerprints: {},
    git_base: { commit: 'a'.repeat(40), trustworthy: true },
    executor_identity: { agent: 'claude-code', session: 'exec' },
    leader_identity: { role: 'leader', agent: leader.agent, session: leader.session } };
  f.engine.ledger.save(current);
  const commandId = randomUUID();
  const directory = join(current.directory, 'commands', commandId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const cwd = current.integration.candidate; copySnapshot(current.staging, cwd);
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ id: randomUUID(), code: 0, timed_out: false, at: now(),
    argv: [process.execPath, 'check.mjs'], stdout: '', stderr: '', sandbox: 'test-backend' }));
  const handle = { id: commandId, directory, request_scope: null, identity: { role: 'leader', agent: leader.agent, session: leader.session },
    operation: { contract_revision: 1, workspace_hash: manifestHash(manifest(cwd)), cwd,
      verification_gate: 'diff', verification_layer: 'V3', workspace_key: 'candidate',
      // Start-bound snapshot exactly as engine.execute stamps it.
      verification_plan: { id: current.final_plan.id, revision: current.final_plan.revision, digest: current.final_plan.digest },
      gate_contract: current.final_plan.gates.find(g => g.id === 'diff') } };
  f.engine.commands.set(id + '/$run', handle);
  const live = f.engine.ledger.read(id); live.command = handle; f.engine.ledger.save(live);
  const record = f.engine.collectCommand(id + '/$run');
  assert.ok(record, 'the completed command is collected exactly like a real finished worker');
  const evidence = f.engine.ledger.read(id).final_evidence.at(-1);
  assert.equal(evidence.binding.diff_base_commit, 'a'.repeat(40), 'the evidence binds the actual diff base commit');
  assert.equal(evidence.binding.environment_fingerprint, 'test-backend');
  assert.ok(evidence.binding.environment_fingerprint, 'evidence carries a real environment identity');
});

test('the protocol accepts task verification plans with every layer', t => {
  const start = hostTools.find(tool => tool.name === 'coact_start');
  const tasks = start.inputSchema.properties.tasks.items;
  assert.ok(tasks.properties.verification_plan, 'taskSchema accepts verification_plan');
  const sample = { key: 'implementation', objective: 'obj', executor: 'claude-code', writable_paths: ['value.mjs'],
    acceptance_criteria: ['ok'], verification_commands: [],
    verification_plan: { gates: [
      { id: 'selftest', layer: 'V1', command: [process.execPath, 'self.mjs'] },
      { id: 'independent', layer: 'V2', command: [process.execPath, 'review.mjs'] }] } };
  assert.equal(valid(sample, tasks), true, 'a task plan with V1/V2 gates validates');
  assert.equal(valid({ ...sample, verification_plan: { gates: [{ id: 'x', layer: 'V5', command: ['node'] }] } }, tasks), false,
    'unknown layers are refused');
});

// ---- Asynchronous V0 baseline preflights (persistent, non-blocking) -------
// Commands are REAL Node executions through the full-access native backend.
// The nested sandbox cannot observe live processes (/bin/ps EPERM), so these
// tests drive the same advance entry points the tick loop calls, guarded by
// the run status exactly like tick's active-run branch; the tick-level wiring
// with real process liveness is re-verified by the leader on the host.
function asyncFixture(t, { tasks, runPlan = null, parallel = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coact-async-preflight-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  mkdirSync(join(workspace, 'node_modules'));
  writeFileSync(join(workspace, 'node_modules', '.fixture'), 'installed\n');
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const pnpmRoot = join(root, 'pnpm'); mkdirSync(join(pnpmRoot, 'bin'), { recursive: true });
  writeFileSync(join(pnpmRoot, 'package.json'), JSON.stringify({ name: 'pnpm', version: '9.0.0' }));
  writeFileSync(join(pnpmRoot, 'bin', 'pnpm.cjs'), '#!/bin/sh\nexit 0\n');
  const dataRoot = join(root, 'data'); mkdirSync(dataRoot);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ development_environments: {
    [workspace]: { dependencies: 'copy', pnpm: join(pnpmRoot, 'bin', 'pnpm.cjs'), outputs: ['dist', 'coverage'],
      execution_policy: { version: 1, backend: 'controlled-native', network: 'none' } } } }));
  const launched = [];
  const mockAdapters = () => ({ available: () => true,
    launch: input => { launched.push({ ...input, at: now() }); return { pid: process.pid, stamp: processStamp(process.pid) }; } });
  const engine = new Engine({ dataRoot, adapters: mockAdapters() });
  // Ticks are driven explicitly by drivePreflights; a stub keeps stray
  // microtask ticks from touching a ledger another test phase closed.
  engine.tick = async () => { };
  t.after(() => { try { engine.ledger.close(); } catch { } rmSync(root, { recursive: true, force: true }); });
  setProjectPermissions(workspace, { full_access: true, expected_revision: 0 }, dataRoot);
  const input = { workspace, objective: 'async preflight', request_key: 'request-' + randomUUID(),
    executor: 'claude-code', writable_paths: ['value.mjs'], acceptance_criteria: ['runs'],
    verification_commands: [], max_parallel: parallel,
    ...(runPlan ? { verification_plan: runPlan } : {}), ...(tasks ? { tasks } : {}) };
  return { root, workspace, engine, input, dataRoot, launched, mockAdapters };
}
// Mirror of the tick loop's scheduling for the preflight path: collect finished
// commands, advance run/task preflights one step per pass (only while the run
// is active), and launch queued tasks exactly like tick does.
async function drivePreflights(engine, runId, until, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    for (const key of [...engine.commands.keys()]) engine.collectCommand(key);
    let run = engine.ledger.read(runId);
    if (until(run)) return true;
    if (run.status === 'active') {
      engine.ensureRunPreflight(run);
      if (run.preflight?.some(g => g.state !== 'done')) await engine.advanceRunPreflight(run);
      run = engine.ledger.read(runId);
      for (const task of run.tasks) {
        if (task.state === 'queued' && task.dependencies.every(id => run.tasks.find(t => t.id === id).state === 'accepted'))
          await engine.launch(engine.ledger.read(runId), engine.task(engine.ledger.read(runId), task.id));
        else if (task.state === 'launching' && task.preflight && !task.worker)
          await engine.advanceTaskPreflight(engine.ledger.read(runId), engine.task(engine.ledger.read(runId), task.id));
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}
async function runToCompletion(engine, runId, taskId, started, label = 'the command') {
  let report = started.status === 'completed' ? started : null;
  for (let i = 0; i < 400 && !report; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    const polled = await engine.execute(runId, taskId, { command_id: started.command_id },
      { role: 'leader', agent: engine.ledger.read(runId).leader, session: engine.ledger.read(runId).leader_session }).catch(error => ({ error: error.message }));
    if (polled.status === 'completed') report = polled;
  }
  assert.ok(report, `${label} completed`);
  return report;
}

test('task-plan V0 baseline gates run as a real preflight before the executor starts', async t => {
  const f = asyncFixture(t, { tasks: [{ key: 'implementation', objective: 'run a command', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'process.exit(0)'] }] } }] });
  const run = f.engine.start(f.input, leader);
  const ok = await drivePreflights(f.engine, run.id, current => {
    const task = current.tasks[0];
    return task.preflight?.every(g => g.state === 'done') && Boolean(task.worker);
  });
  assert.ok(ok, 'the preflight completed and the executor session started afterwards');
  const task = f.engine.ledger.read(run.id).tasks[0];
  const preflight = task.reports.find(report => report.argv[2] === 'process.exit(0)');
  assert.ok(preflight, 'the V0 gate really executed against the frozen input before the executor started');
  assert.equal(preflight.identity.role, 'leader');
  assert.equal(preflight.identity.session, leader.session);
  assert.equal(preflight.code, 0);
  assert.equal(preflight.requested_network, false);
  assert.equal(task.preflight[0].state, 'done');
  assert.ok(task.preflight[0].command_id, 'the preflight state persists the producing command_id');
  const session = f.launched.find(l => l.role === 'executor');
  assert.ok(session && session.at > preflight.at, 'the executor started only after its baseline was recorded');
});

test('a slow task V0 baseline never blocks an independent task; baselines overlap and executors start only after their own baseline', async t => {
  const slow = () => ({ gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),600)'] }] });
  const task = key => ({ key, objective: key, executor: 'claude-code', writable_paths: [key + '.txt'],
    acceptance_criteria: ['runs'], verification_commands: [], verification_plan: slow() });
  const f = asyncFixture(t, { parallel: 2, tasks: [task('a'), task('b')] });
  const run = f.engine.start(f.input, leader);
  // launch() records each task's persistent preflight and yields.
  for (const candidate of f.engine.ledger.read(run.id).tasks)
    await f.engine.launch(f.engine.ledger.read(run.id), f.engine.task(f.engine.ledger.read(run.id), candidate.id));
  // Step each task's preflight once: BOTH baselines launch without waiting for
  // the other — previously task B could not start until A's baseline finished.
  for (const candidate of f.engine.ledger.read(run.id).tasks)
    await f.engine.advanceTaskPreflight(f.engine.ledger.read(run.id), f.engine.task(f.engine.ledger.read(run.id), candidate.id));
  let current = f.engine.ledger.read(run.id);
  assert.ok(current.tasks.every(task => task.preflight[0].command_id), 'both baselines launched independently');
  assert.ok(current.tasks.every(task => task.command), 'both baseline commands are in flight concurrently');
  assert.equal(f.launched.length, 0, 'no executor session started while baselines run');
  const ok = await drivePreflights(f.engine, run.id, c =>
    c.tasks.every(task => task.preflight?.every(g => g.state === 'done')) && f.launched.length >= 2);
  assert.ok(ok, 'both preflights completed and both executors started');
  const final = f.engine.ledger.read(run.id);
  for (const task of final.tasks) {
    assert.equal(task.preflight[0].state, 'done');
    assert.equal(task.preflight[0].code, 0);
    const report = task.reports.find(r => r.argv[2] === 'setTimeout(()=>process.exit(0),600)');
    assert.ok(report && report.code === 0);
    const session = f.launched.find(l => l.role === 'executor' && l.directory.includes('/sessions/' + task.id + '/'));
    assert.ok(session && session.at > report.at, `${task.id}: the executor started only after its own baseline was recorded`);
  }
});

test('task preflight pauses and resumes with the run without re-executing the baseline command', async t => {
  const f = asyncFixture(t, { tasks: [{ key: 'implementation', objective: 'run a command', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),300)'] }] } }] });
  const run = f.engine.start(f.input, leader);
  let current = f.engine.ledger.read(run.id);
  // launch() records the persistent preflight and yields; ticks advance it.
  await f.engine.launch(current, current.tasks[0]);
  current = f.engine.ledger.read(run.id);
  assert.ok(current.tasks[0].preflight, 'the preflight state was persisted at launch');
  assert.equal(await f.engine.advanceTaskPreflight(current, current.tasks[0]), null, 'launching yields instead of waiting');
  current = f.engine.ledger.read(run.id);
  const commandId = current.tasks[0].preflight[0].command_id;
  assert.ok(commandId && current.tasks[0].command, 'the baseline command is persisted and in flight');
  // Pausing leaves the run's active set; no further preflight launching and no
  // executor session happen while paused.
  await f.engine.control({ run_id: run.id, action: 'pause' }, leader);
  assert.equal(f.engine.ledger.read(run.id).status, 'paused');
  await new Promise(resolve => setTimeout(resolve, 400));
  let paused = f.engine.ledger.read(run.id);
  assert.equal(paused.tasks[0].preflight[0].state, 'pending', 'the baseline stays outstanding while paused');
  assert.equal(paused.tasks[0].preflight[0].command_id, commandId, 'no relaunch while paused');
  assert.equal(f.launched.length, 0, 'no executor session while paused');
  await f.engine.control({ run_id: run.id, action: 'resume' }, leader);
  const ok = await drivePreflights(f.engine, run.id, c => {
    const task = c.tasks[0];
    return task.preflight?.every(g => g.state === 'done') && Boolean(task.worker);
  });
  assert.ok(ok, 'the paused preflight resumes and the executor starts');
  const task = f.engine.ledger.read(run.id).tasks[0];
  assert.equal(task.reports.filter(r => r.argv[2] === 'setTimeout(()=>process.exit(0),300)').length, 1,
    'exactly one baseline execution across pause/resume');
  assert.equal(task.reports[0].code, 0);
  assert.ok(f.launched.some(l => l.role === 'executor'), 'the executor session started after the baseline');
});

test('run-level V0 baseline gates execute before the first executor and are never re-executed on recovery', async t => {
  const f = asyncFixture(t, { runPlan: { gates: [
    { id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),300)'] }] } });
  const run = f.engine.start(f.input, leader);
  assert.equal(f.engine.ensureRunPreflight(f.engine.ledger.read(run.id)), true, 'the run-level V0 preflight is configured');
  let current = f.engine.ledger.read(run.id);
  assert.equal(current.preflight.length, 1);
  assert.equal(await f.engine.advanceRunPreflight(current), null, 'launching yields immediately instead of waiting');
  current = f.engine.ledger.read(run.id);
  const commandId = current.preflight[0].command_id;
  assert.ok(commandId && current.command, 'the run baseline command is persisted and in flight');
  assert.equal(f.launched.length, 0, 'no executor session started while the run baseline runs');
  const resultFile = join(current.directory, 'commands', commandId, 'result.json');
  for (let i = 0; i < 400 && !existsSync(resultFile); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(existsSync(resultFile));
  f.engine.ledger.close();
  const recovered = new Engine({ dataRoot: f.dataRoot, adapters: f.mockAdapters() });
  recovered.tick = async () => { };
  t.after(() => recovered.ledger.close());
  recovered.recover();
  const ok = await drivePreflights(recovered, run.id, c => c.preflight?.every(g => g.state === 'done') === true);
  assert.ok(ok, 'the run baseline completed after recovery');
  const after = recovered.ledger.read(run.id);
  assert.equal(after.final_reports.filter(r => r.command_id === commandId).length, 1, 'collected exactly once');
  assert.equal(after.final_reports.filter(r => r.argv[2] === 'setTimeout(()=>process.exit(0),300)').length, 1, 'never re-executed');
  assert.equal(after.preflight[0].code, 0);
  const workspaceKeyed = after.final_reports.find(r => r.command_id === commandId);
  assert.equal(workspaceKeyed.workspace_key, 'input', 'the run baseline ran against the frozen input copy');
});

// ---- Expected-report provenance (fresh collection, stale rejection) -------
function planTask(f, gates, collector, threshold) {
  f.input.tasks = [{ key: 'implementation', objective: 'collect coverage', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates } }];
  writeFileSync(join(f.workspace, 'collector.mjs'), collector);
  writeFileSync(join(f.workspace, 'threshold.mjs'), threshold);
}
function claimedExecutor(f, run) {
  const current = f.engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'attempt'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'running'; f.engine.ledger.save(current);
  const cap = f.engine.ledger.authorize(f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  f.engine.claim(cap);
  return { cap, task };
}

 test('a collector gate collects only its own fresh report; the coverage check binds it and the task completes', async t => {
  const f = asyncFixture(t, {});
  planTask(f, [
    { id: 'collect', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] },
    { id: 'threshold', layer: 'V1', command: [process.execPath, 'threshold.mjs'], cwd: 'task',
      coverage: { collection_gate: 'collect' } }],
    "import fs from 'node:fs';fs.mkdirSync('coverage',{recursive:true});" +
      "fs.writeFileSync('coverage/summary.json',JSON.stringify({totals:{lines:85}}));\n",
    "import fs from 'node:fs';const s=JSON.parse(fs.readFileSync('coverage/summary.json','utf8'));process.exit(s.totals.lines>=80?0:1);\n");
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const collect = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the collector');
  assert.equal(collect.code, 0);
  assert.equal(collect.gate_evidence.gate_id, 'collect', 'the plan gate was bound at command start');
  assert.deepEqual(collect.expected_report_collection, { expected: 1, collected: 1 }, 'the fresh report was collected');
  assert.equal(collect.gate_evidence.artifacts[0].report_id, collect.id, 'the artifact is bound to the producing report');
  assert.match(collect.gate_evidence.artifacts[0].digest, /^[0-9a-f]{64}$/);
  const threshold = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'threshold.mjs'] }, cap), 'the threshold check');
  assert.equal(threshold.code, 0);
  assert.equal(threshold.gate_evidence.gate_id, 'threshold');
  const submitted = f.engine.submit(cap, { summary: 'Collector and threshold both executed on the final source.' });
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  const reviewerEvidence = await f.engine.execute(run.id, task.id, { command: [process.execPath, '-e', 'process.stdout.write("ok")'] }, leader);
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'Coverage was really collected and checked on the final source.', evidence: [reviewerEvidence.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted',
    'the legitimate collector/threshold plan is satisfiable end to end');
});

test('a repeated collector that exits zero without regenerating its report is blocked; the stale file never counts as fresh evidence', async t => {
  const f = asyncFixture(t, {});
  planTask(f, [
    { id: 'collect-1', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] },
    { id: 'collect-2', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] },
    { id: 'threshold', layer: 'V1', command: [process.execPath, 'threshold.mjs'], cwd: 'task',
      coverage: { collection_gate: 'collect-1' } }],
    "import fs from 'node:fs';fs.mkdirSync('coverage',{recursive:true});" +
      "if(!fs.existsSync('coverage/collector-ran')){fs.writeFileSync('coverage/collector-ran','1');" +
      "fs.writeFileSync('coverage/summary.json',JSON.stringify({totals:{lines:85}}));}process.exit(0);\n",
    "import fs from 'node:fs';const s=JSON.parse(fs.readFileSync('coverage/summary.json','utf8'));process.exit(s.totals.lines>=80?0:1);\n");
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const first = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the first collector');
  assert.equal(first.gate_evidence.gate_id, 'collect-1');
  assert.equal(first.expected_report_collection.collected, 1);
  assert.ok(existsSync(join(f.engine.ledger.read(run.id).directory, 'commands', first.command_id, 'expected-reports', '0-coverage__summary.json')),
    'the collected report is preserved as an immutable copy under the command directory');
  // Second execution of the SAME argv: the engine removed the old report first,
  // the collector saw its flag and exited 0 WITHOUT regenerating — blocked.
  const second = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the second collector');
  assert.equal(second.code, 0, 'the stale collector exited zero');
  assert.equal(second.gate_evidence.gate_id, 'collect-2', 'the duplicate gate got its own distinct execution');
  assert.deepEqual(second.expected_report_collection, { expected: 1, collected: 0,
    issues: [second.expected_report_collection.issues[0]] });
  assert.match(second.expected_report_collection.issues[0], /missing_expected_report:coverage\/summary\.json/,
    'the missing fresh report is recorded as a collection issue instead of silently passing');
  const threshold = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'threshold.mjs'] }, cap), 'the threshold check');
  assert.notEqual(threshold.code, 0, 'the threshold cannot validate a report that was never regenerated');
  const submitted = f.engine.submit(cap, { summary: 'Collector did not regenerate its report on the second run.' });
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  const reviewerEvidence = await f.engine.execute(run.id, task.id, { command: [process.execPath, '-e', 'process.stdout.write("ok")'] }, leader);
  await assert.rejects(f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'Should be blocked by the stale collector.', evidence: [reviewerEvidence.id] }, leader),
    /Task verification plan is not satisfied[\s\S]*missing_expected_report:coverage\/summary\.json/,
    'a zero-exit run without its expected report can never complete the plan');
});

test('a zero-exit command that never produces its expected report stays blocked', async t => {
  const f = asyncFixture(t, {});
  planTask(f, [
    { id: 'noop-collect', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] }],
    "process.exit(0);\n", "process.exit(0);\n");
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  const report = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the noop collector');
  assert.equal(report.code, 0);
  assert.equal(report.expected_report_collection.collected, 0, 'nothing was collected — file existence alone never completes a gate');
  const fresh = f.engine.ledger.read(run.id);
  const evaluation = f.engine.evaluateTaskPlan(f.engine.task(fresh, task.id), null, fresh);
  const gate = evaluation.gates.find(g => g.gate_id === 'noop-collect');
  assert.equal(gate.state, 'not_run');
  assert.match(gate.reason, /missing_expected_report:coverage\/summary\.json/);
  assert.equal(evaluation.complete, false);
});

// ---- v3 rework: frozen plan bindings, safe report paths, published baseline

test('a plan revised while the V1 command runs cannot re-brand its report; acceptance requires re-verification', async t => {
  const f = asyncFixture(t, {});
  f.input.tasks = [{ key: 'implementation', objective: 'binding', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates: [
      { id: 'selftest', layer: 'V1', command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)'], cwd: 'task' },
      { id: 'independent', layer: 'V2', command: [process.execPath, '-e', 'process.stdout.write("ok")'] }] } }];
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const originalDigest = f.engine.ledger.read(run.id).tasks[0].verification_plan.digest;
  // The V1 check is a REAL 200ms Node command: launched and still in flight
  // (wait_ms 0 is a scheduling yield, never an execution deadline).
  const started = await f.engine.execute(run.id, task.id,
    { command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)'], wait_ms: 0 }, cap);
  assert.equal(started.status, 'running');
  // Trusted fixture transition: the plan is revised (createPlan, revision+1,
  // changed inputs) WHILE the V1 command runs. This exercises the collector's
  // contract-version semantics; public revise of a running task plan is a
  // separate, already-guarded path.
  const current = f.engine.ledger.read(run.id);
  const liveTask = f.engine.task(current, task.id);
  liveTask.verification_plan = createPlan({ id: liveTask.verification_plan.id,
    revision: liveTask.verification_plan.revision + 1, gates: liveTask.verification_plan.gates,
    inputs: { environment: 'revised-in-flight' } });
  f.engine.ledger.save(current);
  const report = await runToCompletion(f.engine, run.id, task.id, started, 'the V1 selftest');
  assert.equal(report.code, 0);
  assert.equal(report.gate_evidence.plan_revision, 1, 'the collector stamped the FROZEN plan revision, not the current one');
  assert.equal(report.gate_evidence.plan_digest, originalDigest, 'the collector stamped the FROZEN plan digest');
  const submitted = f.engine.submit(cap, { summary: 'Submitted after the in-flight plan revision.' });
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  // A real independent check passes — under the REVISED plan.
  const reviewerEvidence = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, '-e', 'process.stdout.write("ok")'] }, leader), 'the V2 check');
  assert.equal(reviewerEvidence.code, 0);
  assert.equal(reviewerEvidence.gate_evidence.plan_revision, 2, 'the post-revision execution binds the current plan');
  await assert.rejects(f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'V1 was verified under a plan that no longer exists.', evidence: [reviewerEvidence.id] }, leader),
    /Task verification plan is not satisfied[\s\S]*stale_plan/,
    'a report collected under the old plan can never satisfy the revised plan');
});

test('a recovered command without its start-bound gate/plan snapshot certifies no gate; the gate needs a fresh execution', async t => {
  const f = asyncFixture(t, {});
  f.input.tasks = [{ key: 'implementation', objective: 'binding', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['runs'], verification_commands: [],
    verification_plan: { gates: [
      { id: 'selftest', layer: 'V1', command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)'], cwd: 'task' },
      { id: 'independent', layer: 'V2', command: [process.execPath, '-e', 'process.stdout.write("ok")'] }] } }];
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const originalDigest = f.engine.ledger.read(run.id).tasks[0].verification_plan.digest;
  // A REAL 200ms V1 self-test through the actual backend.
  const started = await f.engine.execute(run.id, task.id,
    { command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)'], wait_ms: 0 }, cap);
  assert.equal(started.status, 'running');
  // Trusted legacy-recovery fixture (NOT a public plan change of a running
  // task): the persisted AND in-memory command lost ONLY its start-bound
  // gate/plan snapshot, as a pre-snapshot persisted intent would.
  const live = f.engine.ledger.read(run.id);
  const liveTask = f.engine.task(live, task.id);
  delete liveTask.command.operation.verification_plan;
  delete liveTask.command.operation.gate_contract;
  f.engine.ledger.save(live);
  const memory = f.engine.commands.get(run.id + '/' + task.id);
  delete memory.operation.verification_plan;
  delete memory.operation.gate_contract;
  // The plan is then revised via the trusted createPlan fixture transition.
  const withRevised = f.engine.ledger.read(run.id);
  const revisedTask = f.engine.task(withRevised, task.id);
  revisedTask.verification_plan = createPlan({ id: revisedTask.verification_plan.id,
    revision: revisedTask.verification_plan.revision + 1, gates: revisedTask.verification_plan.gates,
    inputs: { environment: 'revised-after-legacy-recovery' } });
  f.engine.ledger.save(withRevised);
  const report = await runToCompletion(f.engine, run.id, task.id, started, 'the legacy V1 selftest');
  assert.equal(report.code, 0);
  // The raw result is preserved, but NO gate evidence was minted from the
  // current plan: without its start-bound snapshot the command certifies nothing.
  assert.equal(report.gate_evidence, undefined, 'a command without its start-bound snapshot certifies no gate');
  assert.match(report.uncertified_command.reason, /start-bound/);
  const submitted = f.engine.submit(cap, { summary: 'Submitted after legacy recovery.' });
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  // A real independent V2 check runs under the REVISED plan…
  const reviewerEvidence = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, '-e', 'process.stdout.write("ok")'] }, leader), 'the V2 check');
  assert.equal(reviewerEvidence.code, 0);
  assert.equal(reviewerEvidence.gate_evidence.plan_revision, 2, 'the post-revision execution binds the current plan');
  // …yet acceptance is blocked: the V1 gate has no start-bound evidence and
  // review never signs it at collection.
  await assert.rejects(f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'V1 evidence lost its start-bound binding.', evidence: [reviewerEvidence.id] }, leader),
    /Task verification plan is not satisfied/,
    'a recovered command without its snapshot can never satisfy a gate');
  // An ordinary current-plan check still verifies end to end: a FRESH V1
  // execution freezes the CURRENT plan at its own start. Trusted fixture
  // transition restores the executor attempt after the review round.
  const restored = f.engine.ledger.read(run.id);
  f.engine.task(restored, task.id).state = 'running'; restored.status = 'active'; f.engine.ledger.save(restored);
  const retest = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id,
      { command: [process.execPath, '-e', 'setTimeout(()=>process.exit(0),200)'], request_key: 'selftest-retest-' + randomUUID() }, cap),
    'the fresh V1 selftest');
  assert.equal(retest.code, 0);
  assert.equal(retest.gate_evidence.plan_revision, 2, 'the fresh execution binds the CURRENT plan');
  assert.notEqual(retest.gate_evidence.plan_digest, originalDigest);
  // Fixture: hand the task back to its pending review round.
  const reviewing = f.engine.ledger.read(run.id);
  f.engine.task(reviewing, task.id).state = 'reviewing'; f.engine.ledger.save(reviewing);
  await f.engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id,
    artifact_hash: submitted.artifact_hash, notes: 'Fresh self-test under the current plan.', evidence: [reviewerEvidence.id] }, leader);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'accepted', 'ordinary current-plan execution still verifies');
});

test('run-level V0 preflight results are published through the existing gates projection; V3 stays honestly not_run', async t => {
  const f = asyncFixture(t, { runPlan: { gates: [
    { id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'process.exit(0)'] },
    { id: 'candidate', layer: 'V3', command: [process.execPath, '-e', 'process.exit(0)'], required: true }] } });
  const run = f.engine.start(f.input, leader);
  assert.equal(await drivePreflights(f.engine, run.id, c => c.preflight?.every(g => g.state === 'done') === true), true,
    'the run baseline completed');
  const current = f.engine.ledger.read(run.id);
  const scope = f.engine.publicRun(current).summary.verification.scopes.find(s => s.task_id === null);
  assert.ok(Array.isArray(scope.baseline_preflight) && scope.baseline_preflight.length === 1,
    'the executed baseline is public, never not_run');
  const baseline = scope.baseline_preflight[0];
  assert.equal(baseline.gate_id, 'baseline');
  assert.equal(baseline.state, 'passed');
  assert.equal(baseline.code, 0);
  assert.equal(baseline.workspace, 'input');
  assert.ok(baseline.command_id && baseline.report_id, 'the baseline is bound to the actual preflight report');
  assert.ok(/^[0-9a-f]{64}$/.test(baseline.source_hash), 'the baseline is bound to the frozen input copy');
  // The plan identity is the FROZEN preflight plan, snapshotted when the
  // preflight initialized — never a display-time read of the current plan.
  assert.deepEqual(baseline.plan, { id: 'run-final', revision: 1, digest: current.preflight_plan.digest });
  assert.equal(current.preflight_plan.digest, current.final_plan.digest);
  // The EXISTING gate shape now carries the real baseline outcome, explicitly
  // marked as the historical preflight display.
  const gate = scope.gates.find(g => g.gate_id === 'baseline');
  assert.equal(gate.state, 'passed', 'the actually executed baseline is visible through the existing gate projection');
  assert.equal(gate.preflight, true, 'the gate is explicitly marked as the historical preflight display');
  assert.equal(gate.layer, 'V0');
  assert.equal(gate.preflight_outcome.command_id, baseline.command_id);
  assert.equal(gate.preflight_outcome.report_id, baseline.report_id);
  assert.match(gate.preflight_note, /never waives/);
  // Unexecuted gates stay honestly not_run and the display never completes.
  const candidate = scope.gates.find(g => g.gate_id === 'candidate');
  assert.equal(candidate.state, 'not_run', 'unexecuted V3 gates stay not_run');
  assert.equal(candidate.preflight, undefined);
  assert.equal(scope.complete, false, 'the preflight display never completes the plan');
  assert.equal(scope.status, 'not_run');
});

test('a run baseline whose actual report is missing displays unavailable, never a confirmed pass', async t => {
  const f = asyncFixture(t, { runPlan: { gates: [
    { id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'process.exit(0)'] }] } });
  const run = f.engine.start(f.input, leader);
  assert.equal(await drivePreflights(f.engine, run.id, c => c.preflight?.every(g => g.state === 'done') === true), true,
    'the run baseline completed');
  const current = f.engine.ledger.read(run.id);
  // Trusted fixture: the persisted run lost the actual preflight report.
  current.final_reports = []; f.engine.ledger.save(current);
  const scope = f.engine.publicRun(f.engine.ledger.read(run.id)).summary.verification.scopes.find(s => s.task_id === null);
  const gate = scope.gates.find(g => g.gate_id === 'baseline');
  assert.equal(gate.state, 'unavailable', 'a missing actual report can never display as passed');
  assert.match(gate.reason, /missing/);
  assert.equal(scope.complete, false);
  assert.equal(scope.baseline_preflight[0].state, 'unavailable');
});

test('expected-report collection refuses symlinked report paths; the outside target is never read or copied', async t => {
  const f = asyncFixture(t, {});
  const outside = join(f.root, 'outside-secret.json');
  writeFileSync(outside, JSON.stringify({ old: 'external' }));
  planTask(f, [
    { id: 'collect', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] }],
    `import fs from 'node:fs';fs.mkdirSync('coverage',{recursive:true});` +
      `fs.symlinkSync(${JSON.stringify(outside)},'coverage/summary.json');process.exit(0);\n`, '');
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  const report = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the linking collector');
  assert.equal(report.code, 0, 'the command itself exited zero');
  assert.deepEqual(report.expected_report_collection, { expected: 1, collected: 0,
    issues: [report.expected_report_collection.issues[0]] });
  assert.match(report.expected_report_collection.issues[0], /missing_expected_report:coverage\/summary\.json.*symlink/,
    'the symlinked report path is refused, never followed');
  const fresh = f.engine.ledger.read(run.id);
  const evaluation = f.engine.evaluateTaskPlan(f.engine.task(fresh, task.id), null, fresh);
  assert.equal(evaluation.gates.find(g => g.gate_id === 'collect').state, 'not_run');
  assert.ok(!existsSync(join(fresh.directory, 'commands', report.command_id, 'expected-reports')),
    'no external content was copied into the evidence directory');
  assert.equal(readFileSync(outside, 'utf8'), JSON.stringify({ old: 'external' }), 'the outside target was never touched');
});

test('a symlinked parent in the report path refuses cleanup; the next launch is blocked with the reason recorded', async t => {
  const f = asyncFixture(t, {});
  const outside = join(f.root, 'outside-dir');
  mkdirSync(outside);
  planTask(f, [
    { id: 'collect', layer: 'V1', command: [process.execPath, 'collector.mjs'], cwd: 'task',
      expected_reports: [{ path: 'coverage/summary.json', type: 'coverage-summary' }] }],
    `import fs from 'node:fs';fs.rmSync('coverage',{recursive:true,force:true});` +
      `fs.symlinkSync(${JSON.stringify(outside)},'coverage');process.exit(0);\n`, '');
  const run = f.engine.start(f.input, leader);
  const { cap, task } = claimedExecutor(f, run);
  // The first execution creates the symlinked parent inside its owned copy;
  // its own collection refuses to follow the link and records the reason.
  const first = await runToCompletion(f.engine, run.id, task.id,
    await f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap), 'the linking collector');
  assert.equal(first.code, 0);
  assert.match(first.expected_report_collection.issues[0],
    /missing_expected_report:coverage\/summary\.json.*symlink or non-directory/);
  // The prepared copy persists per verification scope, so the NEXT execution
  // meets the symlinked parent during pre-start cleanup: the launch is blocked
  // with the reason — it can never write through the link nor claim cleaned.
  await assert.rejects(f.engine.execute(run.id, task.id, { command: [process.execPath, 'collector.mjs'] }, cap),
    /not safely cleanable/);
});
