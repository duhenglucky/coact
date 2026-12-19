import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { manifest, manifestHash, copySnapshot, freezeArtifact, applyArtifact, safePath } from '../src/runtime/files.mjs';
import { runCommand, sandboxAvailable } from '../src/runtime/commands.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'host-session' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-runtime-test-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'value.test.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);\n");
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const input = { workspace, objective: 'Make value equal two', request_key: 'request-one', executor: 'claude-code', writable_paths: ['value.mjs'],
    acceptance_criteria: ['exported value is 2'], verification_commands: [[process.execPath, 'value.test.mjs']] };
  return { root, workspace, engine, input };
}
function claim(engine, id) {
  const run = engine.ledger.read(id), task = run.tasks[0];
  task.workspace ||= join(run.directory, 'test-attempt-workspace');
  task.base ||= copySnapshot(run.staging, task.workspace);
  task.attempt = crypto.randomUUID(); task.state = 'launching'; engine.ledger.save(run);
  const token = engine.ledger.issue(id, task.id, task.attempt, 'executor', task.executor), cap = engine.ledger.authorize(token);
  engine.claim(cap); return { cap, token, task };
}
async function inspectAndReview(engine, run, taskId, action = 'accept') {
  const artifact = engine.artifact({ run_id: run.id, task_id: taskId }, leader);
  const reference = { run_id: run.id, task_id: taskId, request_id: artifact.request_id, artifact_hash: artifact.digest };
  await engine.review({ ...reference, action: 'begin' }, leader);
  const source = engine.artifact({ run_id: run.id, task_id: taskId, path: 'value.mjs' }, leader);
  assert.match(source.content, /export const value/);
  const report = await engine.execute(run.id, taskId, { command: [process.execPath, 'value.test.mjs'] }, leader);
  await engine.review({ ...reference, action, notes: report.code === 0 ? 'Read actual source; independent assertion passed.' : 'Independent assertion demonstrates incorrect value.', evidence: [report.id] }, leader);
  return { report, reference };
}
test('real workspace loop: leader identity, immutable submission, defect, rework and independent integration evidence', async t => {
  const { engine, input, workspace } = fixture(t);
  const run = engine.start(input, leader); assert.equal(run.leader, 'codex');
  assert.equal(engine.start(input, leader).id, run.id, 'uncertain creation is idempotent');
  const { cap } = claim(engine, run.id);
  assert.throws(() => engine.write(cap, { path: '../escape', content: 'no' }), /Path|relative/);
  assert.throws(() => engine.write(cap, { path: 'unowned.mjs', content: 'no' }), /writable_paths/);
  engine.write(cap, { path: 'value.mjs', content: 'export const value = 3;\n' });
  const submitted = engine.submit(cap, { summary: 'Please review value change.' });
  assert.equal(engine.submit(cap, { summary: 'Duplicate delivery' }).request_id, submitted.request_id);
  await assert.rejects(engine.review({ run_id: run.id, task_id: 'implementation', action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, cap), /leader/);
  if (!sandboxAvailable(workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const failed = await inspectAndReview(engine, run, 'implementation', 'changes'); assert.notEqual(failed.report.code, 0);
  assert.throws(() => engine.ledger.authorize(engine.ledger.paths.key), /capability/);
  assert.throws(() => engine.write(cap, { path: 'value.mjs', content: 'bypass' }), /capability|active/);
  const second = claim(engine, run.id).cap;
  engine.write(second, { path: 'value.mjs', content: 'export const value = 2;\n' }); engine.submit(second, { summary: 'Fixed independently demonstrated defect.' });
  await assert.rejects(engine.review({ ...failed.reference, action: 'begin' }, leader), /Stale/);
  const accepted = await inspectAndReview(engine, run, 'implementation'); assert.equal(accepted.report.code, 0);
  // Scheduling creates the combined review without starting another model.
  const current = engine.ledger.read(run.id);
  current.artifact = freezeArtifact(current.staging, current.base, join(current.directory, 'overall'), current.tasks.flatMap(t => t.writable_paths));
  current.submitted_snapshot = manifestHash(manifest(current.staging));
  current.request_id = crypto.randomUUID(); current.status = 'review_requested'; engine.ledger.save(current);
  await inspectAndReview(engine, current, undefined);
  assert.equal(engine.ledger.read(run.id).status, 'completed');
  assert.equal(engine.observe({ run_id: run.id }, { ...leader, session: 'history-reader' })[0].next_action, 'completed');
  assert.equal(readFileSync(join(workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n');
  const events = engine.ledger.events(run.id);
  assert.equal(events.filter(e => e.type === 'review.requested').length, 2);
  assert.ok(events.some(e => e.type === 'review.changes_requested'));
  assert.ok(events.some(e => e.type === 'run.completed'));
});
test('approval binds exact operation and is one-use; agents cannot decide through task tools', t => {
  const { engine, input } = fixture(t), run = engine.start(input, leader);
  const operation = { agent: 'claude-code', command: ['npm', 'install'], workspace_hash: 'version-one', network: true };
  const approval = engine.ledger.requestApproval(run.id, 'implementation', operation);
  assert.throws(() => engine.ledger.consume(approval.id, operation), /Approval/);
  engine.ledger.decide(approval.id, 'approved');
  assert.throws(() => engine.ledger.consume(approval.id, { ...operation, workspace_hash: 'changed' }), /Approval/);
  engine.ledger.consume(approval.id, operation);
  assert.throws(() => engine.ledger.consume(approval.id, operation), /Approval/);
  const other = engine.ledger.requestApproval(run.id, 'implementation', { ...operation, command: ['npm', 'ci'] });
  engine.ledger.cancelApprovals(run.id);
  assert.throws(() => engine.ledger.decide(other.id, 'approved'), /pending/);
});
test('integration validation continues asynchronously after coordinator recovery', async t => {
  const { engine, input, workspace, root } = fixture(t);
  if (!sandboxAvailable(workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  // Configure the recovery probe before freezing the contract. Only V4 is
  // deliberately slow; the original independent source check remains required.
  input.verification_plan = { gates: [{ id: 'slow-target', layer: 'V4',
    command: [process.execPath, '-e', 'import("./value.test.mjs").then(()=>setTimeout(()=>{},1500))'] }] };
  const created = engine.start(input, leader), { cap } = claim(engine, created.id);
  engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' }); engine.submit(cap, { summary: 'Please inspect.' });
  await inspectAndReview(engine, created, 'implementation');
  let run = engine.ledger.read(created.id);
  run.artifact = freezeArtifact(run.staging, run.base, join(run.directory, 'overall'), ['value.mjs']);
  run.submitted_snapshot = manifestHash(manifest(run.staging)); run.request_id = crypto.randomUUID(); run.status = 'review_requested';
  engine.ledger.save(run);
  const reference = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await engine.review({ ...reference, action: 'begin' }, leader);
  const evidence = await engine.execute(run.id, undefined, { command: [process.execPath, 'value.test.mjs'] }, leader);
  const result = await engine.review({ ...reference, action: 'accept', notes: 'Actual source inspected and independently checked.', evidence: [evidence.id] }, leader);
  assert.equal(result.status, 'integrating'); assert.ok(result.command?.pid,
    'the slow V4 target gate is still running when the review returns');
  const recovered = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); recovered.recover();
  try {
    for (let i = 0; i < 100 && recovered.ledger.read(run.id).status === 'integrating'; i++) {
      await recovered.tick(); await new Promise(resolve => setTimeout(resolve, 20));
    }
    const final = recovered.ledger.read(run.id);
    assert.equal(final.status, 'completed'); assert.equal(final.result.integrated, true); assert.equal(final.result.reports[0].code, 0);
    assert.equal(readFileSync(join(workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n');
  } finally { recovered.ledger.close(); }
});
test('review verification runs on an independent review copy; post-submit task workspace edits cannot reach it', async t => {
  const { engine, input } = fixture(t), run = engine.start(input, leader), { cap, task } = claim(engine, run.id);
  engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = engine.submit(cap, { summary: 'Submitted for independent review.' });
  await engine.review({ run_id: run.id, task_id: task.id, action: 'begin', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash }, leader);
  const current = engine.ledger.read(run.id).tasks[0];
  assert.ok(current.review_workspace && current.review_workspace !== current.workspace,
    'the reviewer verifies a real independent review workspace, not the executor workspace');
  assert.equal(manifestHash(manifest(current.review_workspace)), current.submitted_snapshot,
    'the review copy matches the frozen submission byte-for-byte');
  assert.equal(current.review_request_id, submitted.request_id);
  assert.equal(current.review_artifact_hash, submitted.artifact_hash);
  writeFileSync(join(task.workspace, 'value.mjs'), 'export const value = 999;\n');
  assert.notEqual(manifestHash(manifest(task.workspace)), current.submitted_snapshot,
    'the executor workspace was tampered with AFTER submission');
  if (sandboxAvailable(current.review_workspace)) {
    // Reviewer verification runs on the frozen copy: the post-submit edit in
    // the live workspace is invisible to it and the submitted source passes.
    const report = await engine.execute(run.id, task.id, { command: [process.execPath, 'value.test.mjs'] }, leader);
    assert.equal(report.code, 0);
    assert.equal(report.cwd, current.review_workspace);
    assert.equal(report.workspace_key, 'review');
    assert.equal(report.input_hash, current.submitted_snapshot);
  } else {
    await assert.rejects(engine.execute(run.id, task.id, { command: [process.execPath, 'value.test.mjs'] }, leader),
      /verified platform sandbox/,
      'in this nested sandbox only the platform-sandbox guard blocks execution; the immutable-submission guard no longer fires because the review copy still matches the frozen submission');
  }
  await assert.rejects(engine.review({ run_id: run.id, task_id: task.id, action: 'accept', request_id: submitted.request_id, artifact_hash: submitted.artifact_hash,
    notes: 'Cannot accept: the live task workspace no longer matches the frozen submission.', evidence: ['manual: inspected'] }, leader), /execution evidence|files changed/);
});
test('integration preserves changed user files and refuses symlink destinations', t => {
  const { engine, input, workspace, root } = fixture(t), run = engine.start(input, leader), { cap } = claim(engine, run.id);
  engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' }); engine.submit(cap, { summary: 'Review this immutable version.' });
  const artifact = engine.ledger.read(run.id).tasks[0].artifacts[0];
  writeFileSync(join(workspace, 'value.mjs'), 'user edited concurrently');
  assert.throws(() => applyArtifact(artifact, workspace), /conflict/);
  assert.equal(readFileSync(join(workspace, 'value.mjs'), 'utf8'), 'user edited concurrently');
  writeFileSync(join(root, 'outside'), 'secret'); symlinkSync(join(root, 'outside'), join(workspace, 'link'));
  assert.throws(() => safePath(workspace, 'link'), /Symlink/);
  assert.throws(() => safePath(workspace, '.env'), /protected/);
});
test('plan validates DAG and write ownership; querying does not steal leadership', t => {
  const { engine, input } = fixture(t);
  const task = key => ({ key, objective: key, executor: 'claude-code', writable_paths: [key], acceptance_criteria: ['exists'] });
  assert.throws(() => engine.start({ ...input, tasks: [{ ...task('a'), dependencies: ['b'] }, { ...task('b'), dependencies: ['a'] }] }, leader), /cycle/);
  assert.throws(() => engine.start({ ...input, tasks: [task('a'), { ...task('b'), writable_paths: ['a/sub'] }] }, leader), /Overlapping/);
  const run = engine.start(input, { role: 'leader', agent: 'claude-code', session: 'claude-chat' });
  assert.equal(run.leader, 'claude-code');
  engine.observe({ run_id: run.id }, leader);
  assert.equal(engine.ledger.read(run.id).leader_session, 'claude-chat');
});
test('sandbox blocks outside reads/writes and outbound network before approval', async t => {
  const { workspace, root } = fixture(t);
  if (!sandboxAvailable(workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const outside = join(root, 'private.txt'); writeFileSync(outside, 'must stay private');
  const script = `const fs=require('node:fs');const assert=require('node:assert/strict');
    assert.throws(()=>fs.readFileSync(${JSON.stringify(outside)}));
    assert.throws(()=>fs.writeFileSync(${JSON.stringify(outside)},'overwrite'));
    fs.writeFileSync('permitted.txt','ok');
    const net=require('node:net');const s=net.connect({host:'127.0.0.1',port:9});
    s.on('error',e=>{assert.equal(e.code,'EPERM');console.log('all boundaries blocked')});`;
  const report = await runCommand(workspace, [process.execPath, '-e', script], { writablePaths: ['permitted.txt'] });
  assert.equal(report.code, 0, report.stderr); assert.match(report.stdout, /boundaries blocked/);
  assert.equal(readFileSync(outside, 'utf8'), 'must stay private'); assert.ok(existsSync(join(workspace, 'permitted.txt')));
});
