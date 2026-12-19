// Regression tests for src/runtime/verification.mjs — versioned verification
// plans (V0–V4) and the pure evidence evaluator from design section 15.8.
// Everything except the last test is pure and runs anywhere; the sandbox test
// only exercises real runCommand reports when the platform sandbox exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PLAN_VERSION, LAYERS, createGate, createPlan, revise, planFromLegacy, requiredGateIds,
  recordEvidence, evaluate, reportDigest,
} from '../src/runtime/verification.mjs';
import { hash } from '../src/runtime/config.mjs';
import { runCommand, sandboxAvailable } from '../src/runtime/commands.mjs';

const SOURCE_A = hash('source-a'), SOURCE_B = hash('source-b');

const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

function report(overrides = {}) {
  return { id: 'report-1', code: 0, argv: ['node', '--test'], cwd: '/run/candidate', workspace_key: 'candidate',
    identity: { role: 'leader', agent: 'codex', session: 'leader-1' }, at: '2026-10-20T00:00:00.000Z',
    input_hash: SOURCE_A, result_hash: SOURCE_A, network: false, sandbox: 'macOS Seatbelt', ...overrides };
}

const CONTEXT = () => ({ contract_revision: 1, attempt: 'attempt-1', source_hash: SOURCE_A,
  environment_fingerprint: 'env-1', git_base: { commit: 'base-commit', trustworthy: true },
  executor_identity: { role: 'executor', agent: 'claude-code', session: 'executor-1' },
  // The trusted independent reviewer session (a managed reviewer here; the
  // designated-leader-reviews case is covered by REWORK_CONTEXT below).
  reviewer_identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' },
  // The designated leader session that runs V0/V3/V4 verification commands.
  leader_identity: { role: 'leader', agent: 'codex', session: 'leader-1' } });

// The exact context shape the independent acceptance reproduction uses.
const REWORK_CONTEXT = () => ({ contract_revision: 1, attempt: 'a1', source_hash: SOURCE_A,
  environment_fingerprint: 'env1', executor_identity: { role: 'executor', agent: 'claude-code', session: 'worker' },
  reviewer_identity: { role: 'leader', agent: 'codex', session: 'host' },
  leader_identity: { role: 'leader', agent: 'codex', session: 'host' } });

// Builds one trustworthy evidence record bound to the plan, gate and version.
// Every gate occurrence gets its own report id: one actual command execution is
// one report, and a shared id can never satisfy two occurrences.
function evidence(plan, gate, { report: reportOverrides = {}, source = SOURCE_A, result, env, contract, attempt, diff, ...rest } = {}) {
  const rep = report({ id: `report-${gate.id}`, argv: gate.command, workspace_key: gate.cwd,
    input_hash: source, result_hash: result || source, ...reportOverrides });
  return recordEvidence({ gate_id: gate.id, report: rep,
    binding: { plan_revision: plan.revision, plan_digest: plan.digest, contract_revision: contract ?? 1,
      source_hash: source, result_hash: result || source, environment_fingerprint: env ?? 'env-1',
      attempt: attempt ?? 'attempt-1', diff_base_commit: diff ?? null }, ...rest });
}

const gateState = (summary, id) => summary.gates.find(gate => gate.gate_id === id);

test('legacy verification_commands migrate to per-command required gates; one passing check cannot satisfy several commands', () => {
  const plan = planFromLegacy([['node', '--test'], ['node', 'lint.mjs'], ['node', '--test']], { id: 'legacy' });
  assert.equal(plan.plan_version, PLAN_VERSION);
  assert.deepEqual(plan.gates.map(g => [g.id, g.command, g.required, g.layer]), [
    ['cmd-1', ['node', '--test'], true, 'V3'], ['cmd-2', ['node', 'lint.mjs'], true, 'V3'], ['cmd-3', ['node', '--test'], true, 'V3']]);
  assert.deepEqual(requiredGateIds(plan), ['cmd-1', 'cmd-2', 'cmd-3']);
  // Known acceptance weakness: evidence for one command reused as acceptance for all.
  const partial = evaluate(plan, [evidence(plan, plan.gates[0]), evidence(plan, plan.gates[2])], { context: CONTEXT() });
  assert.equal(partial.complete, false);
  assert.equal(partial.status, 'not_run');
  assert.equal(gateState(partial, 'cmd-2').reason, 'missing_evidence');
  // Each required gate needs its own valid evidence, duplicates included.
  const summary = evaluate(plan, plan.gates.map(gate => evidence(plan, gate)), { context: CONTEXT() });
  assert.equal(summary.complete, true);
  assert.equal(summary.status, 'passed');
  assert.throws(() => planFromLegacy([], { id: 'legacy' }), /empty/);
});

test('one report identity cannot satisfy two required gate occurrences; command_id aliases included', () => {
  const plan = planFromLegacy([['node', 'check.mjs'], ['node', 'check.mjs']], { id: 'duplicate' });
  // The same report id wrapped once per gate must leave both occurrences unsatisfied.
  const shared = plan.gates.map(gate => recordEvidence({ gate_id: gate.id,
    report: { id: 'one-command-report', argv: gate.command, code: 0, workspace_key: gate.cwd,
      identity: { role: 'leader', agent: 'codex', session: 'host' }, input_hash: SOURCE_A, result_hash: SOURCE_A },
    binding: { plan_revision: plan.revision, plan_digest: plan.digest, contract_revision: 1,
      source_hash: SOURCE_A, result_hash: SOURCE_A, environment_fingerprint: 'env1', attempt: 'a1' } }));
  const summary = evaluate(plan, shared, { context: REWORK_CONTEXT() });
  assert.equal(summary.complete, false);
  for (const gate of plan.gates) assert.equal(gateState(summary, gate.id).reason, 'duplicate_report_identity');
  // Distinct report ids backed by the same producing command_id are one execution too.
  const aliased = plan.gates.map((gate, i) => evidence(plan, gate, { report: { id: `alias-${i}`, command_id: 'cmd-42' } }));
  const aliasSummary = evaluate(plan, aliased, { context: CONTEXT() });
  assert.equal(aliasSummary.complete, false);
  assert.equal(gateState(aliasSummary, 'cmd-1').reason, 'duplicate_report_identity');
  // Two genuinely distinct executions remain valid.
  assert.equal(evaluate(plan, plan.gates.map(gate => evidence(plan, gate)), { context: CONTEXT() }).complete, true);
});

test('gates require the exact argv in order; shell strings and empty argv are refused', () => {
  const plan = planFromLegacy([['node', '--test', 'test/a.test.mjs']], { id: 'argv' });
  const gate = plan.gates[0];
  const reordered = evidence(plan, gate, { report: { argv: ['node', 'test/a.test.mjs', '--test'] } });
  assert.equal(gateState(evaluate(plan, [reordered], { context: CONTEXT() }), gate.id).reason, 'wrong_command');
  const extra = evidence(plan, gate, { report: { argv: ['node', '--test', 'test/a.test.mjs', '--extra'] } });
  assert.equal(gateState(evaluate(plan, [extra], { context: CONTEXT() }), gate.id).reason, 'wrong_command');
  assert.throws(() => createGate({ id: 'g', layer: 'V3', command: 'node --test' }), /argv/);
  assert.throws(() => createGate({ id: 'g', layer: 'V3', command: [] }), /argv/);
});

test('gates require the exact execution directory', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'cwd', cwd: 'review' });
  const wrong = evidence(plan, plan.gates[0], { report: { workspace_key: 'candidate' } });
  assert.equal(gateState(evaluate(plan, [wrong], { context: CONTEXT() }), 'cmd-1').reason, 'wrong_cwd');
  const absolute = createGate({ id: 'abs', layer: 'V4', command: ['node', 'check.mjs'], cwd: '/repo/applied' });
  const absPlan = createPlan({ id: 'abs-plan', gates: [absolute] });
  const good = evidence(absPlan, absolute, { report: { cwd: '/repo/applied' } });
  assert.equal(evaluate(absPlan, [good], { context: CONTEXT() }).complete, true);
  const moved = evidence(absPlan, absolute, { report: { cwd: '/repo/other' } });
  assert.equal(gateState(evaluate(absPlan, [moved], { context: CONTEXT() }), 'abs').reason, 'wrong_cwd');
  assert.throws(() => createGate({ id: 'g', layer: 'V3', command: ['node'], cwd: 'made-up' }), /cwd/);
});

test('evidence roles are bound per layer and review evidence cannot come from the executor session', () => {
  const plan = createPlan({ id: 'roles', gates: [
    createGate({ id: 'selftest', layer: 'V1', command: ['node', '--test'] }),
    createGate({ id: 'review', layer: 'V2', command: ['node', 'check.mjs'] }),
    createGate({ id: 'candidate', layer: 'V3', command: ['node', 'lint.mjs'] })] });
  const otherExecutor = evidence(plan, plan.gates[0], { report: { workspace_key: 'task', identity: { role: 'executor', agent: 'codex', session: 'executor-1' } } });
  assert.equal(gateState(evaluate(plan, [otherExecutor], { context: CONTEXT() }), 'selftest').reason, 'wrong_executor');
  const matching = evidence(plan, plan.gates[0], { report: { workspace_key: 'task', identity: { role: 'executor', agent: 'claude-code', session: 'executor-1' } } });
  assert.equal(gateState(evaluate(plan, [matching], { context: CONTEXT() }), 'selftest').state, 'passed');
  const executorRole = evidence(plan, plan.gates[1], { report: { workspace_key: 'review', identity: { role: 'executor', agent: 'claude-code', session: 'executor-1' } } });
  assert.equal(gateState(evaluate(plan, [executorRole], { context: CONTEXT() }), 'review').reason, 'role_not_independent');
  const sameSession = evidence(plan, plan.gates[1], { report: { workspace_key: 'review', identity: { role: 'reviewer', agent: 'claude-code', session: 'executor-1' } } });
  assert.equal(gateState(evaluate(plan, [sameSession], { context: CONTEXT() }), 'review').reason, 'role_not_independent');
  // The trusted reviewer session is accepted with its actual identity preserved.
  const independent = evidence(plan, plan.gates[1], { report: { workspace_key: 'review', identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } });
  assert.equal(gateState(evaluate(plan, [independent], { context: CONTEXT() }), 'review').state, 'passed');
  // V3 evidence must come from the trusted leader session; the reviewer session is not it.
  const reviewerOnV3 = evidence(plan, plan.gates[2], { report: { identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } });
  assert.equal(gateState(evaluate(plan, [reviewerOnV3], { context: CONTEXT() }), 'candidate').reason, 'leader_identity_mismatch');
});

test('the designated leader session reviews independently; no unrelated session can', () => {
  const plan = createPlan({ id: 'review', gates: [createGate({ id: 'review-check', layer: 'V2', command: ['node', 'check.mjs'] })] });
  const context = REWORK_CONTEXT();
  const entry = overrides => evidence(plan, plan.gates[0], { env: 'env1', attempt: 'a1',
    report: { workspace_key: 'review', identity: { role: 'leader', agent: 'codex', session: 'host' }, ...overrides } });
  // The actual designated leader is accepted without relabeling its identity.
  assert.equal(evaluate(plan, [entry()], { context }).complete, true);
  // The role label alone never grants access: an unrelated reviewer session fails closed.
  const unrelated = evaluate(plan, [entry({ identity: { role: 'reviewer', agent: 'codex', session: 'unrelated-session' } })], { context });
  assert.equal(gateState(unrelated, 'review-check').reason, 'reviewer_identity_mismatch');
  assert.equal(unrelated.complete, false);
  // A managed reviewer session designated by the trusted context is accepted too.
  const managed = { ...context, reviewer_identity: { role: 'reviewer', agent: 'coact-review', session: 'managed-1' } };
  assert.equal(evaluate(plan, [entry({ identity: managed.reviewer_identity })], { context: managed }).complete, true);
  // Missing or incomplete trusted reviewer identity fails closed.
  const noReviewer = evaluate(plan, [entry()], { context: { ...context, reviewer_identity: undefined } });
  assert.equal(gateState(noReviewer, 'review-check').reason, 'reviewer_identity_unavailable');
  const brokenReviewer = evaluate(plan, [entry()], { context: { ...context, reviewer_identity: { role: 'reviewer', agent: 'codex' } } });
  assert.equal(gateState(brokenReviewer, 'review-check').reason, 'reviewer_identity_unavailable');
  // The executor session is never an independent reviewer, under any label.
  const executor = evaluate(plan, [entry({ identity: { role: 'reviewer', agent: 'claude-code', session: 'worker' } })], { context });
  assert.equal(gateState(executor, 'review-check').reason, 'role_not_independent');
});

test('V1 selftest evidence requires the complete trusted executor identity', () => {
  const plan = createPlan({ id: 'selftest', gates: [createGate({ id: 'self', layer: 'V1', command: ['node', 'self.mjs'] })] });
  const context = REWORK_CONTEXT();
  const run = (identity, executor_identity) => evaluate(plan, [evidence(plan, plan.gates[0],
    { env: 'env1', attempt: 'a1', report: { workspace_key: 'task', identity } })], { context: { ...context, executor_identity } });
  // The actual executor session is accepted, its declared identity preserved.
  assert.equal(run({ role: 'executor', agent: 'claude-code', session: 'worker' }, context.executor_identity).complete, true);
  // Without a trusted executor identity nothing passes, whatever it labels itself.
  for (const identity of [{ role: 'executor', agent: 'claude-code', session: 'worker' },
    { role: 'reviewer', agent: 'codex', session: 'host' }, { role: 'leader', agent: 'codex', session: 'host' }]) {
    const missing = run(identity, undefined);
    assert.equal(gateState(missing, 'self').reason, 'executor_identity_unavailable');
    assert.equal(missing.complete, false);
  }
  // Malformed executor identities fail closed too.
  for (const broken of [null, {}, { agent: 'claude-code' }, { session: 'worker' }, { agent: '', session: 'worker' }]) {
    assert.equal(gateState(run({ role: 'executor', agent: 'claude-code', session: 'worker' }, broken), 'self').reason, 'executor_identity_unavailable');
  }
  // A different session claiming the executor role is rejected...
  assert.equal(gateState(run({ role: 'executor', agent: 'claude-code', session: 'other-session' }, context.executor_identity), 'self').reason, 'wrong_executor');
  // ...and so is the executor session mislabeling itself against its declared role.
  assert.equal(gateState(run({ role: 'reviewer', agent: 'claude-code', session: 'worker' }, context.executor_identity), 'self').reason, 'wrong_executor');
});

test('V0/V3/V4 evidence requires the trusted leader identity; labels never authorize', () => {
  const plan = planFromLegacy([['node', 'check.mjs']], { id: 'leader-binding' });
  const run = (identity, leader_identity) => evaluate(plan, [evidence(plan, plan.gates[0],
    { report: identity ? { identity } : {} })], { context: { ...CONTEXT(), leader_identity } });
  // The actual designated leader is accepted without relabeling its identity.
  assert.equal(run(null, CONTEXT().leader_identity).complete, true);
  // Without a trusted leader identity, a self-labeled leader fails closed.
  const unlabeled = run(null, undefined);
  assert.equal(gateState(unlabeled, 'cmd-1').reason, 'leader_identity_unavailable');
  assert.equal(unlabeled.complete, false);
  // A different session claiming the leader role is rejected.
  assert.equal(gateState(run({ role: 'leader', agent: 'codex', session: 'impostor' }, CONTEXT().leader_identity), 'cmd-1').reason, 'leader_identity_mismatch');
  // Malformed trusted leader identities fail closed too.
  for (const broken of [null, {}, { agent: 'codex' }, { session: 'leader-1' }]) {
    assert.equal(gateState(run(null, broken), 'cmd-1').reason, 'leader_identity_unavailable');
  }
  // V3/V4 review layers must also prove independence from the executor session.
  const review = createPlan({ id: 'independence', gates: [createGate({ id: 'v4', layer: 'V4', command: ['node', 'target.mjs'], cwd: '/repo/applied' })] });
  const applied = (overrides, executor_identity) => evaluate(review, [evidence(review, review.gates[0],
    { report: { cwd: '/repo/applied', ...overrides } })], { context: { ...CONTEXT(), executor_identity } });
  assert.equal(gateState(applied({}, null), 'v4').reason, 'executor_identity_unavailable');
  const impostor = applied({ identity: { role: 'leader', agent: 'claude-code', session: 'executor-1' } }, CONTEXT().executor_identity);
  assert.equal(gateState(impostor, 'v4').reason, 'role_not_independent');
});

test('cancelled and non-terminal reports never satisfy a gate, whatever their exit code', () => {
  const plan = planFromLegacy([['node', 'check.mjs']], { id: 'terminal' });
  const state = overrides => gateState(evaluate(plan, [evidence(plan, plan.gates[0], { report: overrides })], { context: CONTEXT() }), 'cmd-1');
  assert.equal(state({ cancelled: true }).state, 'code_failure');
  assert.equal(state({ cancelled: true }).reason, 'report_cancelled');
  assert.equal(state({ cancelled: true, code: 1 }).reason, 'report_cancelled');
  assert.equal(state({ status: 'running' }).state, 'not_run');
  assert.equal(state({ status: 'running' }).reason, 'report_not_terminal');
  assert.equal(state({ status: 'running', code: 0 }).reason, 'report_not_terminal');
  assert.equal(state({ status: 'pending' }).reason, 'report_not_terminal');
  assert.equal(state({ status: 'failed' }).state, 'code_failure');
  assert.equal(state({ status: 'completed' }).state, 'passed');
  // Legacy reports without a status keep working when terminal fields establish completion.
  assert.equal(state({}).state, 'passed');
});

test('source, contract, environment, attempt and gate-configuration updates invalidate evidence', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'stale' });
  const cases = [
    ['stale_input', { source_hash: SOURCE_B }],
    ['stale_contract_revision', { contract_revision: 2 }],
    ['stale_environment', { environment_fingerprint: 'env-2' }],
    ['stale_attempt', { attempt: 'attempt-2' }],
  ];
  for (const [reason, patch] of cases) {
    const entry = evidence(plan, plan.gates[0]); // bound to the original version
    const result = evaluate(plan, [entry], { context: { ...CONTEXT(), ...patch } });
    assert.equal(gateState(result, 'cmd-1').reason, reason, reason);
  }
  // Gate configuration changes bump the plan revision; old evidence cannot follow.
  const revised = revise(plan, { gates: [...plan.gates, createGate({ id: 'cmd-2', layer: 'V3', command: ['node', 'lint.mjs'] })] });
  assert.equal(revised.revision, 2);
  assert.notEqual(revised.digest, plan.digest);
  const after = evaluate(revised, [evidence(plan, plan.gates[0])], { context: CONTEXT() });
  assert.equal(gateState(after, 'cmd-1').reason, 'stale_plan_revision');
  assert.equal(gateState(after, 'cmd-2').reason, 'missing_evidence');
  const rebound = evidence(revised, revised.gates[0]);
  assert.equal(gateState(evaluate(revised, [rebound], { context: CONTEXT() }), 'cmd-1').state, 'passed');
  // A plan whose stored digest does not match its actual content fails closed.
  const drifted = { ...plan, digest: hash('drifted-gates') };
  assert.equal(gateState(evaluate(drifted, [evidence(plan, plan.gates[0])], { context: CONTEXT() }), 'cmd-1').reason, 'plan_digest_mismatch');
});

test('evidence must bind the actual attempt provenance; absent, null or blank fails closed', () => {
  const plan = planFromLegacy([['node', 'check.mjs']], { id: 'provenance' });
  const record = attempt => recordEvidence({ gate_id: 'cmd-1', report: report({ id: 'report-prov', argv: plan.gates[0].command }),
    binding: { plan_revision: plan.revision, plan_digest: plan.digest, contract_revision: 1,
      source_hash: SOURCE_A, result_hash: SOURCE_A, environment_fingerprint: 'env-1',
      ...(attempt === undefined ? {} : { attempt }) } });
  // Integration composes an opaque canonical provenance string from the real
  // run/task/attempt (or the candidate-generation identity); matching trusted
  // context and evidence bindings are the positive case.
  const composed = 'run-2026-10-20:task-verification:attempt-2';
  const good = evaluate(plan, [record(composed)], { context: { ...CONTEXT(), attempt: composed } });
  assert.equal(good.complete, true);
  assert.equal(gateState(good, 'cmd-1').state, 'passed');
  // A different attempt is stale, exactly as before.
  assert.equal(gateState(evaluate(plan, [record(composed)], { context: CONTEXT() }), 'cmd-1').reason, 'stale_attempt');
  // A missing, null or blank trusted context attempt fails closed: evidence can
  // never be attributed to an attempt nobody declared.
  for (const missing of [undefined, null, '', '   ']) {
    const summary = evaluate(plan, [record('attempt-1')], { context: { ...CONTEXT(), attempt: missing } });
    assert.equal(summary.complete, false, String(missing));
    assert.equal(gateState(summary, 'cmd-1').state, 'not_run');
    assert.equal(gateState(summary, 'cmd-1').reason, 'missing_attempt_context', String(missing));
  }
  // The same holds for the evidence binding: absent or null provenance never
  // compares equal to a declared attempt.
  const absent = record(undefined);
  assert.equal(absent.binding.attempt, null);
  assert.equal(gateState(evaluate(plan, [absent], { context: CONTEXT() }), 'cmd-1').reason, 'missing_attempt_binding');
  assert.equal(gateState(evaluate(plan, [record(null)], { context: CONTEXT() }), 'cmd-1').reason, 'missing_attempt_binding');
  // Both sides omitted — the old two-empty-defaults comparison — cannot pass.
  const both = evaluate(plan, [absent], { context: { ...CONTEXT(), attempt: undefined } });
  assert.equal(both.complete, false);
  assert.equal(both.status, 'not_run');
  assert.equal(gateState(both, 'cmd-1').reason, 'missing_attempt_context');
  // recordEvidence refuses blank provenance outright; only a truly absent
  // attempt stays representable so the evaluator can fail closed on it.
  assert.throws(() => record(''), /binding\.attempt/);
  assert.throws(() => record('   '), /binding\.attempt/);
  // A record that bypassed record-time validation still fails closed.
  const raw = record('attempt-1');
  raw.binding.attempt = ' ';
  assert.equal(gateState(evaluate(plan, [raw], { context: CONTEXT() }), 'cmd-1').reason, 'missing_attempt_binding');
});

test('mutating a plan after creation invalidates evidence bound to it', () => {
  const plan = planFromLegacy([['node', 'check.mjs'], ['node', 'required.mjs']], { id: 'changed' });
  const old = evidence(plan, plan.gates[0]);
  plan.gates[1].required = false; // silent threshold change, digest left untouched
  const summary = evaluate(plan, [old], { context: CONTEXT() });
  assert.equal(summary.complete, false);
  assert.equal(gateState(summary, 'cmd-1').reason, 'plan_digest_mismatch');
  assert.equal(gateState(summary, 'cmd-2').reason, 'plan_digest_mismatch');
  // The honest path: a reviewed change becomes a new version; old evidence stays stale.
  const sameRevision = createPlan({ id: 'changed', revision: 1,
    gates: plan.gates.map((gate, i) => i === 1 ? { ...gate, required: false } : gate) });
  assert.notEqual(sameRevision.digest, plan.digest);
  const rebound = evaluate(sameRevision, [old], { context: CONTEXT() });
  assert.equal(gateState(rebound, 'cmd-1').reason, 'stale_plan_digest');
  const bumped = createPlan({ id: 'changed', revision: 2,
    gates: plan.gates.map((gate, i) => i === 1 ? { ...gate, required: false } : gate) });
  assert.equal(gateState(evaluate(bumped, [old], { context: CONTEXT() }), 'cmd-1').reason, 'stale_plan_revision');
  // Fresh evidence bound to the genuinely revised plan validates again.
  assert.equal(evaluate(bumped, [evidence(bumped, bumped.gates[0])], { context: CONTEXT() }).complete, true);
});

test('plan digest binds canonical versioned inputs; later input changes invalidate evidence', () => {
  const gates = [createGate({ id: 'policy-check', layer: 'V3', command: ['node', 'check.mjs'] })];
  // Equivalent key order is stable: the digest binds content, not insertion order.
  const orderA = createPlan({ id: 'inputs', gates, inputs: { policy_hash: 'p1', env: { os: 'mac', arch: 'arm' } } });
  const orderB = createPlan({ id: 'inputs', gates, inputs: { env: { arch: 'arm', os: 'mac' }, policy_hash: 'p1' } });
  assert.equal(orderA.digest, orderB.digest);
  assert.deepEqual(orderB.inputs, orderA.inputs);
  // Changed versioned inputs are a different plan even at the same revision;
  // evidence bound to the old digest is stale.
  const changed = createPlan({ id: 'inputs', gates, inputs: { policy_hash: 'p2', env: { os: 'mac', arch: 'arm' } } });
  assert.notEqual(changed.digest, orderA.digest);
  const oldEvidence = evidence(orderA, orderA.gates[0]);
  assert.equal(gateState(evaluate(changed, [oldEvidence], { context: CONTEXT() }), 'policy-check').reason, 'stale_plan_digest');
  // The plan owns a canonical copy: mutating the caller's object afterwards
  // cannot silently change an existing plan.
  const callerInputs = { policy_hash: 'p1' };
  const alias = createPlan({ id: 'inputs', gates, inputs: callerInputs });
  callerInputs.policy_hash = 'p2';
  assert.equal(alias.inputs.policy_hash, 'p1');
  assert.equal(evaluate(alias, [evidence(alias, alias.gates[0])], { context: CONTEXT() }).complete, true);
  const nested = { env: { os: 'mac' } };
  const nestedPlan = createPlan({ id: 'inputs', gates, inputs: nested });
  nested.env.os = 'linux';
  assert.equal(nestedPlan.inputs.env.os, 'mac');
  // Mutating the plan's own inputs after creation is detected like tampering.
  const plan = createPlan({ id: 'inputs', gates, inputs: { policy_hash: 'p1' } });
  const bound = evidence(plan, plan.gates[0]);
  plan.inputs.policy_hash = 'p2';
  const tampered = evaluate(plan, [bound], { context: CONTEXT() });
  assert.equal(tampered.complete, false);
  assert.equal(gateState(tampered, 'policy-check').reason, 'plan_digest_mismatch');
  assert.notEqual(tampered.plan.digest, plan.digest);
  // Only real JSON data can be versioned: the digest must always bind content.
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { fn: () => 1 } }), /JSON data/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: [1, 2] }), /plain object/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: null }), /plain object/);
});

test('plan inputs are genuinely JSON-safe: nested null and finite values round trip, distorted values are rejected', () => {
  const gates = [createGate({ id: 'g', layer: 'V3', command: ['node', 'check.mjs'] })];
  // Valid JSON null is ordinary input (e.g. a no-Git run): it must create,
  // persist and digest like any other JSON value.
  const plan = createPlan({ id: 'json-null', gates, inputs: { git_base: null, options: [null, 1], threshold: 0.5 } });
  assert.equal(plan.inputs.git_base, null);
  assert.deepEqual(plan.inputs.options, [null, 1]);
  // createPlan -> JSON serialize/parse -> createPlan: identical digest and
  // inputs, and evidence bound to the original still validates the persisted
  // plan through evaluate.
  const persisted = createPlan(JSON.parse(JSON.stringify(plan)));
  assert.equal(persisted.digest, plan.digest);
  assert.deepEqual(persisted.inputs, plan.inputs);
  assert.equal(evaluate(persisted, [evidence(plan, plan.gates[0])], { context: CONTEXT() }).complete, true);
  // Deeply nested null and finite values survive the full round trip too.
  const nested = createPlan({ id: 'json-null', gates, inputs: { deep: { a: [null, { b: [0, -2.5, 1e21] }], c: null } } });
  const round = createPlan(JSON.parse(JSON.stringify(nested)));
  assert.equal(round.digest, nested.digest);
  assert.deepEqual(round.inputs, nested.inputs);
  // JSON.stringify silently maps these numbers to null, so persisted data
  // would differ from the in-memory plan: reject instead of digesting alike.
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => createPlan({ id: 'x', gates, inputs: { value } }), /not a finite number/);
  }
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { nested: { value: NaN } } }), /not a finite number/);
  // Holes and undefined entries are not JSON data even though JSON.stringify
  // hides them; unsupported types are named in the error.
  const sparse = new Array(2); sparse[1] = 1;
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { sparse } }), /sparse arrays/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { hole: [undefined] } }), /unsupported undefined/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { big: 10n } }), /unsupported bigint/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { sym: Symbol('guard') } }), /unsupported symbol/);
  assert.throws(() => createPlan({ id: 'x', gates, inputs: { fn: () => 1 } }), /unsupported function/);
  // Cyclic structures cannot be canonicalized; shared (non-cyclic) references
  // are ordinary JSON data and clone into owned copies.
  const cyclic = { name: 'loop' }; cyclic.self = cyclic;
  assert.throws(() => createPlan({ id: 'x', gates, inputs: cyclic }), /cyclic/);
  const shared = { os: 'mac' };
  const sharedPlan = createPlan({ id: 'x', gates, inputs: { a: shared, b: shared } });
  assert.deepEqual(sharedPlan.inputs, { a: { os: 'mac' }, b: { os: 'mac' } });
  shared.os = 'linux';
  assert.equal(sharedPlan.inputs.a.os, 'mac');
  assert.notEqual(sharedPlan.inputs.a, sharedPlan.inputs.b);
});

test('mutating required flags cannot manufacture completion; plan invalidity is global', () => {
  const context = CONTEXT();
  const plan = createPlan({ id: 'flags', gates: [
    createGate({ id: 'a', layer: 'V3', command: ['node', 'a.mjs'] }),
    createGate({ id: 'b', layer: 'V3', command: ['node', 'b.mjs'] })] });
  const full = [evidence(plan, plan.gates[0]), evidence(plan, plan.gates[1])];
  assert.equal(evaluate(plan, full, { context }).complete, true);
  // One required flag flipped after the evidence: the digest mismatch rejects
  // every gate regardless of the new flags.
  plan.gates[0].required = false;
  const single = evaluate(plan, full, { context });
  assert.equal(single.complete, false);
  assert.equal(single.status, 'not_run');
  assert.equal(gateState(single, 'a').reason, 'plan_digest_mismatch');
  assert.equal(gateState(single, 'b').reason, 'plan_digest_mismatch');
  // Flipping every remaining flag must not let the empty required set pass
  // vacuously: plan invalidity is global.
  plan.gates[1].required = false;
  const none = evaluate(plan, full, { context });
  assert.equal(none.complete, false);
  assert.notEqual(none.status, 'passed');
  assert.equal(none.required.total, 0);
  // Recorded baseline-only history cannot rescue an invalid plan either...
  const baseline = createPlan({ id: 'ba', gates: [createGate({ id: 'v0', layer: 'V0', command: ['node', 'base.mjs'] })] });
  const history = [evidence(baseline, baseline.gates[0], { report: { workspace_key: 'input', code: 1 } })];
  assert.equal(evaluate(baseline, history, { context }).complete, true);
  baseline.gates[0].required = false;
  assert.equal(evaluate(baseline, history, { context }).complete, false);
  // ...and neither can a human N/A, which is ignored on an invalid plan.
  const na = { gate_id: 'v0', reason: 'unusable here', reviewed_by: 'project-owner', authorization: hash('na-decision') };
  const rescued = evaluate(baseline, [], { context, human_na: [na], na_authorizations: [na.authorization] });
  assert.equal(rescued.complete, false);
  assert.equal(gateState(rescued, 'v0').reason, 'plan_digest_mismatch');
});

test('forged reports and pending evidence are rejected', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'forge' });
  const failed = evidence(plan, plan.gates[0], { report: { code: 1 } });
  const forged = { ...failed, report: { ...failed.report, code: 0 } };
  assert.equal(gateState(evaluate(plan, [forged], { context: CONTEXT() }), 'cmd-1').reason, 'report_digest_mismatch');
  const flippedRole = { ...failed, report: { ...failed.report, identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } };
  assert.equal(gateState(evaluate(plan, [flippedRole], { context: CONTEXT() }), 'cmd-1').reason, 'report_digest_mismatch');
  const pending = evidence(plan, plan.gates[0], { pending: true });
  assert.equal(gateState(evaluate(plan, [pending], { context: CONTEXT() }), 'cmd-1').reason, 'evidence_pending');
  // One untrustworthy entry rejects the gate even next to a valid one.
  const mixed = evaluate(plan, [pending, evidence(plan, plan.gates[0], { report: { id: 'report-2' } })], { context: CONTEXT() });
  assert.equal(gateState(mixed, 'cmd-1').reason, 'evidence_pending');
});

test('failures classify precisely as code_failure or environment_blocked', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'classify' });
  const assertFailure = (overrides, state, reason) => {
    const summary = evaluate(plan, [evidence(plan, plan.gates[0], { report: overrides })], { context: CONTEXT() });
    assert.equal(gateState(summary, 'cmd-1').state, state);
    assert.equal(gateState(summary, 'cmd-1').reason, reason);
    assert.equal(summary.complete, false);
    return summary.status;
  };
  assert.equal(assertFailure({ code: 1 }, 'code_failure', 'command_failed'), 'code_failure');
  assert.equal(assertFailure({ code: 1, failure_kind: 'environment' }, 'environment_blocked', 'command_failed_environment'), 'environment_blocked');
  assert.equal(assertFailure({ code: 1, failure_kind: 'sandbox_unavailable' }, 'environment_blocked', 'command_failed_environment'), 'environment_blocked');
  assert.equal(assertFailure({ code: null, timed_out: true }, 'code_failure', 'command_timed_out'), 'code_failure');
  assert.equal(assertFailure({ code: null, signal: 'SIGKILL' }, 'code_failure', 'command_signalled'), 'code_failure');
});

test('review-layer evidence is rejected when the verified workspace changed during the run', () => {
  const plan = createPlan({ id: 'mutated', gates: [createGate({ id: 'review', layer: 'V2', command: ['node', 'check.mjs'] })] });
  const changed = evidence(plan, plan.gates[0], { result: SOURCE_B,
    report: { workspace_key: 'review', identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } });
  assert.equal(gateState(evaluate(plan, [changed], { context: CONTEXT() }), 'review').reason, 'workspace_changed_during_run');
  const bindingMismatch = evidence(plan, plan.gates[0], { report: { workspace_key: 'review',
    identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' }, result_hash: SOURCE_B } });
  assert.equal(gateState(evaluate(plan, [bindingMismatch], { context: CONTEXT() }), 'review').reason, 'report_result_mismatch');
});

test('expected report paths and types are enforced with provenance', () => {
  const plan = createPlan({ id: 'reports', gates: [createGate({ id: 'typecheck', layer: 'V3',
    command: ['node', 'build.mjs'], expected_reports: [{ path: 'dist/tsconfig.tsbuildinfo', type: 'buildinfo' }] })] });
  const gate = plan.gates[0];
  const artifact = { path: 'dist/tsconfig.tsbuildinfo', type: 'buildinfo', digest: hash('buildinfo'), report_id: 'report-typecheck' };
  const check = artifacts => evaluate(plan, [evidence(plan, gate, { artifacts })], { context: CONTEXT() });
  assert.equal(gateState(check([]), 'typecheck').reason, 'missing_expected_report:dist/tsconfig.tsbuildinfo');
  assert.equal(gateState(check([{ ...artifact, type: 'json' }]), 'typecheck').reason, 'wrong_report_type:dist/tsconfig.tsbuildinfo');
  assert.equal(gateState(check([{ ...artifact, digest: 'deadbeef' }]), 'typecheck').reason, 'invalid_report_digest:dist/tsconfig.tsbuildinfo');
  assert.equal(gateState(check([{ ...artifact, report_id: 'other-report' }]), 'typecheck').reason, 'report_not_provenance:dist/tsconfig.tsbuildinfo');
  assert.equal(check([artifact]).complete, true);
  assert.throws(() => createGate({ id: 'g', layer: 'V3', command: ['node'], expected_reports: [{ path: '../escape', type: 'x' }] }), /relative path/);
  assert.throws(() => createGate({ id: 'g', layer: 'V3', command: ['node'], expected_reports: [{ path: '/abs', type: 'x' }] }), /relative path/);
});

test('coverage checks bind to a successful required collection; nonzero collection cannot pass due percentages', () => {
  const plan = createPlan({ id: 'coverage', gates: [
    createGate({ id: 'collect', layer: 'V3', command: ['node', 'test:coverage'],
      expected_reports: [{ path: 'coverage/coverage-summary.json', type: 'json' }] }),
    createGate({ id: 'due', layer: 'V3', command: ['node', 'coverage:check'], coverage: { collection_gate: 'collect' } })] });
  const [collect, due] = plan.gates;
  const artifact = { path: 'coverage/coverage-summary.json', type: 'json', digest: hash('coverage'), report_id: 'report-collect' };
  // Collection itself failed: the due check cannot pass on stale residual reports.
  const failedCollection = evaluate(plan, [
    evidence(plan, collect, { report: { code: 1 } }),
    evidence(plan, due, { report: { id: 'report-2' }, coverage: { collection_gate_id: 'collect' } })], { context: CONTEXT() });
  assert.equal(gateState(failedCollection, 'collect').state, 'code_failure');
  assert.equal(gateState(failedCollection, 'due').reason, 'coverage_collection_failed');
  assert.equal(failedCollection.status, 'code_failure');
  const blockedCollection = evaluate(plan, [
    evidence(plan, collect, { report: { code: 1, failure_kind: 'environment' } }),
    evidence(plan, due, { report: { id: 'report-2' }, coverage: { collection_gate_id: 'collect' } })], { context: CONTEXT() });
  assert.equal(gateState(blockedCollection, 'due').reason, 'coverage_collection_blocked');
  const missingCollection = evaluate(plan, [evidence(plan, due, { report: { id: 'report-2' }, coverage: { collection_gate_id: 'collect' } })], { context: CONTEXT() });
  assert.equal(gateState(missingCollection, 'due').reason, 'coverage_collection_not_valid:not_run');
  const unbound = evaluate(plan, [evidence(plan, collect, { artifacts: [artifact] }), evidence(plan, due, { report: { id: 'report-2' } })], { context: CONTEXT() });
  assert.equal(gateState(unbound, 'due').reason, 'coverage_binding_missing');
  // The due check resolves even when it is declared before its collector.
  const reordered = evaluate(plan, [
    evidence(plan, due, { report: { id: 'report-2' }, coverage: { collection_gate_id: 'collect' } }),
    evidence(plan, collect, { artifacts: [artifact] })], { context: CONTEXT() });
  assert.equal(reordered.complete, true);
  assert.equal(gateState(reordered, 'due').state, 'passed');
  assert.throws(() => createPlan({ id: 'x', gates: [createGate({ id: 'a', layer: 'V3', command: ['node'] }),
    createGate({ id: 'b', layer: 'V3', command: ['node'], coverage: { collection_gate: 'missing' } })] }), /another gate/);
  assert.throws(() => createPlan({ id: 'x', gates: [createGate({ id: 'a', layer: 'V3', command: ['node'], required: false }),
    createGate({ id: 'b', layer: 'V3', command: ['node'], coverage: { collection_gate: 'a' } })] }), /required/);
  assert.throws(() => createPlan({ id: 'x', gates: [createGate({ id: 'a', layer: 'V3', command: ['node'], coverage: { collection_gate: 'b' } }),
    createGate({ id: 'b', layer: 'V3', command: ['node'], coverage: { collection_gate: 'a' } })] }), /cannot themselves/);
});

test('diff-coverage gates block without a trustworthy git base and bind the base commit', () => {
  const plan = createPlan({ id: 'diff', gates: [
    createGate({ id: 'coverage-diff', layer: 'V3', command: ['node', 'coverage:diff', '--base', 'base-commit'], requires_diff_base: true })] });
  const gate = plan.gates[0];
  const bound = evidence(plan, gate, { diff: 'base-commit' });
  assert.equal(evaluate(plan, [bound], { context: CONTEXT() }).complete, true);
  for (const git_base of [null, { commit: 'base-commit', trustworthy: false }]) {
    const blocked = evaluate(plan, [bound], { context: { ...CONTEXT(), git_base } });
    assert.equal(gateState(blocked, 'coverage-diff').state, 'environment_blocked');
    assert.equal(gateState(blocked, 'coverage-diff').reason, 'missing_trustworthy_diff_base');
  }
  const moved = evidence(plan, gate, { diff: 'other-commit' });
  assert.equal(gateState(evaluate(plan, [moved], { context: CONTEXT() }), 'coverage-diff').reason, 'stale_diff_base');
});

test('declared required scenarios cannot be skipped away', () => {
  const plan = createPlan({ id: 'skips', gates: [createGate({ id: 'suite', layer: 'V3',
    command: ['node', '--test'], required_scenarios: ['task-cancel-api', 'review-roundtrip'] })] });
  const skipped = evaluate(plan, [evidence(plan, plan.gates[0], { scenarios_skipped: ['task-cancel-api'] })], { context: CONTEXT() });
  assert.equal(gateState(skipped, 'suite').reason, 'required_scenario_skipped:task-cancel-api');
  assert.equal(skipped.status, 'code_failure');
  const unrelated = evaluate(plan, [evidence(plan, plan.gates[0], { scenarios_skipped: ['unrelated-optional'] })], { context: CONTEXT() });
  assert.equal(unrelated.complete, false);
  assert.equal(gateState(unrelated, 'suite').reason, 'required_scenario_unreported:task-cancel-api');
});

test('V0 records baseline failures without blocking on history or waiving required gates', () => {
  const sources = { source_hashes: { V0: hash('input-1'), V3: hash('candidate-1') } };
  const context = () => ({ ...CONTEXT(), source_hash: undefined, ...sources });
  const plan = createPlan({ id: 'baseline', gates: [
    createGate({ id: 'baseline-suite', layer: 'V0', command: ['node', '--test'] }),
    createGate({ id: 'candidate-suite', layer: 'V3', command: ['node', '--test', 'all'] })] });
  const recorded = evaluate(plan, [
    evidence(plan, plan.gates[0], { report: { workspace_key: 'input', code: 1 }, source: hash('input-1') }),
    evidence(plan, plan.gates[1], { source: hash('candidate-1') })], { context: context() });
  assert.equal(recorded.complete, true);
  assert.deepEqual(recorded.baseline.failures, ['baseline-suite']);
  assert.match(recorded.baseline.note, /never waive/);
  assert.equal(recorded.layers.V0.status, 'code_failure');
  assert.equal(recorded.layers.V0.baseline_recorded, true);
  assert.equal(recorded.layers.V3.status, 'passed');
  // ...but history never waives a failing required gate.
  const stillFailing = evaluate(plan, [
    evidence(plan, plan.gates[0], { report: { workspace_key: 'input', code: 1 }, source: hash('input-1') }),
    evidence(plan, plan.gates[1], { report: { code: 2 }, source: hash('candidate-1') })], { context: context() });
  assert.equal(stillFailing.complete, false);
  assert.equal(stillFailing.status, 'code_failure');
  // An unusable environment still blocks completion.
  const blocked = evaluate(plan, [
    evidence(plan, plan.gates[0], { report: { workspace_key: 'input', code: 1, failure_kind: 'environment' }, source: hash('input-1') }),
    evidence(plan, plan.gates[1], { source: hash('candidate-1') })], { context: context() });
  assert.equal(blocked.complete, false);
  assert.equal(blocked.status, 'environment_blocked');
  // A baseline gate can be hard-required explicitly, and then its failure blocks.
  const hard = createPlan({ id: 'hard', gates: [createGate({ id: 'b', layer: 'V0', command: ['node'], baseline_only: false })] });
  const hardSummary = evaluate(hard, [evidence(hard, hard.gates[0], { report: { workspace_key: 'input', code: 1 } })], { context: CONTEXT() });
  assert.equal(hardSummary.complete, false);
  assert.throws(() => createGate({ id: 'a', layer: 'V3', command: ['node'], baseline_only: true }), /baseline_only/);
});

test('human-reviewed N/A is explicit, authorized, and never erases evidence or failures', () => {
  const plan = createPlan({ id: 'na', gates: [
    createGate({ id: 'docs-lint', layer: 'V3', command: ['node', 'docs-lint.mjs'] }),
    createGate({ id: 'suite', layer: 'V3', command: ['node', '--test'] })] });
  const na = { gate_id: 'docs-lint', reason: 'targets a docs pipeline this run does not touch',
    reviewed_by: 'project-owner', authorization: hash('na-decision-1') };
  const summary = evaluate(plan, [evidence(plan, plan.gates[1])], { context: CONTEXT(), human_na: [na], na_authorizations: [na.authorization] });
  assert.equal(gateState(summary, 'docs-lint').state, 'not_applicable');
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.exceptions, [na]);
  assert.throws(() => evaluate(plan, [evidence(plan, plan.gates[0])], { context: CONTEXT(), human_na: [na], na_authorizations: [na.authorization] }), /N\/A cannot override/);
  assert.throws(() => evaluate(plan, [evidence(plan, plan.gates[0], { report: { code: 1 } })], { context: CONTEXT(), human_na: [na], na_authorizations: [na.authorization] }), /N\/A cannot override/);
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [{ gate_id: 'docs-lint', reason: 'x', authorization: na.authorization }] }), /reviewed_by/);
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [{ gate_id: 'nope', reason: 'x', reviewed_by: 'u', authorization: na.authorization }], na_authorizations: [na.authorization] }), /gate in the plan/);
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [{ gate_id: 'docs-lint', reason: ' ', reviewed_by: 'u', authorization: na.authorization }], na_authorizations: [na.authorization] }), /reason/);
});

test('human N/A requires explicit authorization from the trusted versioned contract', () => {
  const plan = createPlan({ id: 'na-auth', gates: [createGate({ id: 'docs-lint', layer: 'V3', command: ['node', 'docs-lint.mjs'] })] });
  const authorization = hash('na-decision-digest');
  const na = { gate_id: 'docs-lint', reason: 'declared not applicable by the versioned contract', reviewed_by: 'project-owner', authorization };
  const summary = evaluate(plan, [], { context: CONTEXT(), human_na: [na], na_authorizations: [authorization] });
  assert.equal(gateState(summary, 'docs-lint').state, 'not_applicable');
  assert.deepEqual(summary.exceptions, [na]);
  // An observation authorized under a different decision is rejected.
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [{ ...na, authorization: hash('other-decision') }], na_authorizations: [authorization] }), /not present in the trusted contract/);
  // A free-form reviewer observation is never an authorization.
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [{ ...na, authorization: 'manual: reviewer says ok' }], na_authorizations: [authorization] }), /authorization digest/);
  // Without a trusted authorization list nothing can be marked N/A.
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), human_na: [na] }), /trusted contract/);
  assert.throws(() => evaluate(plan, [], { context: CONTEXT(), na_authorizations: ['deadbeef'] }), /64-hex/);
});

test('optional gates are recorded but do not block completion', () => {
  const plan = createPlan({ id: 'optional', gates: [
    createGate({ id: 'perf', layer: 'V3', command: ['node', 'bench.mjs'], required: false }),
    createGate({ id: 'suite', layer: 'V3', command: ['node', '--test'] })] });
  const summary = evaluate(plan, [evidence(plan, plan.gates[0], { report: { code: 1 } }), evidence(plan, plan.gates[1])], { context: CONTEXT() });
  assert.equal(summary.complete, true);
  assert.equal(summary.status, 'passed');
  assert.equal(gateState(summary, 'perf').state, 'code_failure');
  assert.equal(summary.layers.V3.status, 'passed');
  const missing = evaluate(plan, [evidence(plan, plan.gates[1])], { context: CONTEXT() });
  assert.equal(missing.complete, true);
  assert.equal(gateState(missing, 'perf').reason, 'missing_evidence');
});

test('status summaries expose the V0–V4 matrix and the dominant failure category', () => {
  const plan = createPlan({ id: 'matrix', gates: [
    createGate({ id: 'v0', layer: 'V0', command: ['node', 'baseline.mjs'] }),
    createGate({ id: 'v1', layer: 'V1', command: ['node', 'self.mjs'] }),
    createGate({ id: 'v2', layer: 'V2', command: ['node', 'review.mjs'] }),
    createGate({ id: 'v3', layer: 'V3', command: ['node', 'full.mjs'] }),
    createGate({ id: 'v4', layer: 'V4', command: ['node', 'target.mjs'] })] });
  const evidenceList = [
    evidence(plan, plan.gates[0], { report: { workspace_key: 'input' } }),
    evidence(plan, plan.gates[1], { report: { workspace_key: 'task', identity: { role: 'executor', agent: 'claude-code', session: 'executor-1' } } }),
    evidence(plan, plan.gates[2], { report: { workspace_key: 'review', identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } }),
    evidence(plan, plan.gates[4], { report: { workspace_key: 'target', code: 1, failure_kind: 'environment' } })];
  const summary = evaluate(plan, evidenceList, { context: CONTEXT() });
  assert.deepEqual(LAYERS.map(layer => summary.layers[layer].name),
    ['baseline', 'selftest', 'independent_review', 'combined_candidate', 'applied_target']);
  assert.equal(summary.layers.V0.status, 'passed');
  assert.equal(summary.layers.V1.status, 'passed');
  assert.equal(summary.layers.V2.status, 'passed');
  assert.equal(summary.layers.V3.status, 'not_run');
  assert.equal(summary.layers.V4.status, 'environment_blocked');
  assert.equal(summary.complete, false);
  assert.equal(summary.status, 'environment_blocked');
  assert.deepEqual(summary.required, { total: 5, passed: 3 });
});

test('evaluation requires a versioned plan and a binding context; evidence for unknown gates is refused', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'guard' });
  assert.throws(() => evaluate(plan, []), /binding context/);
  assert.throws(() => evaluate({ ...plan, plan_version: 0 }, [], { context: CONTEXT() }), /versioned plan/);
  assert.throws(() => evaluate(plan, [{ gate_id: 'nope' }], { context: CONTEXT() }), /unknown gate/);
});

test('plan construction guards reject duplicate ids, invalid ids, layers and empty plans', () => {
  assert.throws(() => createPlan({ id: 'dup', gates: [createGate({ id: 'a', layer: 'V3', command: ['node'] }),
    createGate({ id: 'a', layer: 'V3', command: ['node'] })] }), /Duplicate gate id/);
  assert.throws(() => createGate({ id: 'bad id!', layer: 'V3', command: ['node'] }), /simple identifier/);
  assert.throws(() => createGate({ id: 'a', layer: 'V9', command: ['node'] }), /layer/);
  assert.throws(() => createPlan({ id: 'empty', gates: [] }), /at least one gate/);
});

test('evidence records are structurally validated before evaluation', () => {
  const plan = planFromLegacy([['node', '--test']], { id: 'struct' });
  const good = evidence(plan, plan.gates[0]);
  assert.throws(() => recordEvidence({ ...good, gate_id: 'nope!' }), /simple identifier/);
  assert.throws(() => recordEvidence({ ...good, report: { ...good.report, code: 'zero' } }), /exit status/);
  assert.throws(() => recordEvidence({ ...good, report: { ...good.report, identity: { role: 'leader', agent: 'codex' } } }), /identity\.session/);
  assert.throws(() => recordEvidence({ ...good, binding: { ...good.binding, plan_digest: '' } }), /plan_digest/);
  assert.throws(() => recordEvidence({ ...good, artifacts: [{ path: 'a', type: 'b', digest: 'c' }] }), /report_id/);
});

test('report digests are canonical across key order', () => {
  assert.equal(reportDigest({ a: 1, b: [2, { c: 3 }] }), reportDigest({ b: [2, { c: 3 }], a: 1 }));
});

test('evaluation is pure: frozen inputs, no mutation, deterministic output', () => {
  const plan = createPlan({ id: 'pure', gates: [
    createGate({ id: 'suite', layer: 'V3', command: ['node', '--test'] }),
    createGate({ id: 'review', layer: 'V2', command: ['node', 'check.mjs'] })] });
  const entries = [
    evidence(plan, plan.gates[0]),
    evidence(plan, plan.gates[1], { report: { workspace_key: 'review', identity: { role: 'reviewer', agent: 'codex', session: 'reviewer-1' } } })];
  const context = CONTEXT();
  const before = JSON.stringify({ plan, entries, context });
  deepFreeze(plan); deepFreeze(entries); deepFreeze(context);
  const first = evaluate(plan, entries, { context });
  const second = evaluate(plan, entries, { context });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ plan, entries, context }), before);
  assert.equal(first.complete, true);
});

test('evidence can be produced from real sandboxed command reports', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'pass.cjs'), 'process.exit(0)');
  writeFileSync(join(root, 'fail.cjs'), 'process.exit(3)');
  if (!sandboxAvailable(root)) { t.skip('Verified platform sandbox unavailable'); return; }
  const passing = await runCommand(root, [process.execPath, 'pass.cjs']);
  const failing = await runCommand(root, [process.execPath, 'fail.cjs']);
  assert.equal(passing.code, 0, passing.stderr);
  assert.equal(failing.code, 3);
  const plan = planFromLegacy([[process.execPath, 'pass.cjs'], [process.execPath, 'fail.cjs']], { id: 'real', cwd: root });
  const source = hash('real-source');
  const evidenceList = [passing, failing].map((rep, index) => recordEvidence({
    gate_id: `cmd-${index + 1}`,
    report: { ...rep, id: index === 0 ? 'real-pass' : 'real-fail', cwd: root, workspace_key: root,
      identity: { role: 'leader', agent: 'coact', session: 'test' }, input_hash: source, result_hash: source },
    binding: { plan_revision: plan.revision, plan_digest: plan.digest, contract_revision: 1, source_hash: source,
      result_hash: source, environment_fingerprint: 'test-env', attempt: 'attempt-1' } }));
  const summary = evaluate(plan, evidenceList, { context: { contract_revision: 1, attempt: 'attempt-1', source_hash: source,
    environment_fingerprint: 'test-env', git_base: null, executor_identity: { role: 'executor', agent: 'coact', session: 'executor' },
    leader_identity: { role: 'leader', agent: 'coact', session: 'test' } } });
  assert.equal(gateState(summary, 'cmd-1').state, 'passed');
  assert.equal(gateState(summary, 'cmd-2').state, 'code_failure');
  assert.equal(gateState(summary, 'cmd-2').reason, 'command_failed');
  assert.equal(summary.complete, false);
});
