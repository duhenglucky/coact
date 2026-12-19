// Engine.review semantics behind the thin delegate to review.mjs: begin
// receipts, idempotency and takeover (including old records without a
// receipt), stale-request rejection, independent evidence rules, rework with
// history, managed reviewer identity and acceptance application. Real Engine,
// real command executions — no model and no live service.
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';

const TEST_COMMAND = [process.execPath, 'value.test.mjs'];

async function execute(engine, runId, taskId, command, who) {
  let report = await engine.execute(runId, taskId, { command, request_key: randomUUID(), wait_ms: 0 }, who);
  while (report.status === 'running') {
    await new Promise(resolve => setTimeout(resolve, 25));
    report = await engine.execute(runId, taskId, { command_id: report.command_id }, who);
  }
  assert.equal(report.code, 0, report.stderr || JSON.stringify(report));
  return report;
}

async function fixture(t, { commands = [TEST_COMMAND], max_reworks } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'coact-review-')), workspace = join(base, 'project');
  mkdirSync(workspace);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.equal(sandboxAvailable(workspace), true, 'Real platform execution is required; unavailable is not a pass');
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'value.test.mjs'), "import assert from 'node:assert/strict';import{value}from './value.mjs';assert.equal(value,2);\n");
  const engine = new Engine({ dataRoot: join(base, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const leader = { role: 'leader', agent: 'codex', session: randomUUID() };
  const created = engine.start({ workspace, objective: 'Review extraction fixture', request_key: randomUUID(), executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['exported value is 2'], verification_commands: commands,
    ...(max_reworks !== undefined ? { max_reworks } : {}) }, leader);
  const run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  engine.claim(cap);
  engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  // Real executor self-tests BEFORE submission: their ids must never work as
  // reviewer evidence later.
  const executorReports = [];
  for (const command of commands) executorReports.push(await execute(engine, run.id, task.id, command, cap));
  const submitted = engine.submit(cap, { summary: 'value is two; executor self-tests passed.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  return { base, engine, runId: run.id, taskId: task.id, leader, cap, reference, executorReports };
}

const reviewStarted = (engine, runId) => engine.ledger.events(runId).filter(e => e.type === 'review.started').length;
const taskOf = (f) => f.engine.task(f.engine.ledger.read(f.runId), f.taskId);

test('a repeated begin by the owning session is an idempotent no-op with one persisted receipt', async t => {
  const f = await fixture(t);
  const first = await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  const startedAfterFirst = reviewStarted(f.engine, f.runId);
  const second = await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  assert.equal(reviewStarted(f.engine, f.runId), startedAfterFirst, 'a repeated begin never records a second review.started');
  const owner = taskOf(f).review_owner;
  assert.deepEqual(owner, { agent: f.leader.agent, session: f.leader.session, request_id: f.reference.request_id,
    artifact_hash: f.reference.artifact_hash, started_at: first.tasks[0].review_owner.started_at });
  assert.equal(second.tasks[0].review_owner.started_at, first.tasks[0].review_owner.started_at,
    'the idempotent begin keeps the original receipt untouched');
  assert.equal(second.tasks[0].review_workspace, first.tasks[0].review_workspace);
  assert.equal(taskOf(f).state, 'reviewing');
});

test('a reviewing state without a persisted receipt — an older record — is taken over by a precise begin', async t => {
  const f = await fixture(t);
  const current = f.engine.ledger.read(f.runId);
  f.engine.task(current, f.taskId).state = 'reviewing'; // old record: no review_owner was ever persisted
  f.engine.ledger.save(current);
  assert.equal(taskOf(f).review_owner, undefined);
  const before = reviewStarted(f.engine, f.runId);
  const result = await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  const task = taskOf(f);
  assert.equal(task.review_owner.session, f.leader.session, 'the begin that takes over writes the receipt');
  assert.equal(existsSync(task.review_workspace), true, 'the independent review copy exists for the taken-over review');
  assert.equal(reviewStarted(f.engine, f.runId), before + 1, 'the takeover records its own review.started');
  assert.equal(result.tasks[0].state, 'reviewing');
});

test('a review owned by a session that explicitly resumed away is taken over by the new leader session', async t => {
  const f = await fixture(t);
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  const current = f.engine.ledger.read(f.runId);
  // Trusted fixture transition mirroring what an explicit transfer persists:
  // leadership moved to a new session while this review stayed open.
  current.leader_session = 'resumed-session';
  f.engine.ledger.save(current);
  const result = await f.engine.review({ ...f.reference, action: 'begin' },
    { role: 'leader', agent: f.leader.agent, session: 'resumed-session' });
  assert.equal(result.tasks[0].review_owner.session, 'resumed-session', 'the stale receipt never blocks the resumed session');
  assert.equal(result.tasks[0].review_owner.artifact_hash, f.reference.artifact_hash);
  assert.equal(taskOf(f).state, 'reviewing');
});

test('a stale request id or artifact hash is refused and records nothing', async t => {
  const f = await fixture(t);
  await assert.rejects(f.engine.review({ ...f.reference, artifact_hash: randomUUID(), action: 'begin' }, f.leader), /Stale review request or artifact/);
  await assert.rejects(f.engine.review({ ...f.reference, request_id: randomUUID(), action: 'begin' }, f.leader), /Stale review request or artifact/);
  const task = taskOf(f);
  assert.equal(task.reviews.length, 0);
  assert.equal(reviewStarted(f.engine, f.runId), 0);
  assert.equal(task.state, 'review_requested');
});

test('a decision is refused before the current begin, even with real evidence', async t => {
  const f = await fixture(t);
  const report = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'accepting without begin', evidence: [report.id] }, f.leader),
    /Begin the current review before recording a decision/);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'changes', notes: 'changes without begin', evidence: ['manual: read'] }, f.leader),
    /Begin the current review before recording a decision/);
  assert.equal(taskOf(f).reviews.length, 0);
});

test('accept with real independent evidence applies the frozen artifact to staging and records the review', async t => {
  const f = await fixture(t);
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  const report = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, f.leader);
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Independent run passed on the review copy.', evidence: [report.id] }, f.leader);
  const current = f.engine.ledger.read(f.runId), task = f.engine.task(current, f.taskId);
  assert.equal(task.state, 'accepted');
  assert.equal(task.staging_applied, true);
  assert.equal(readFileSync(join(current.staging, 'value.mjs'), 'utf8'), 'export const value = 2;\n',
    'acceptance applies the submitted artifact to the run staging');
  assert.equal(task.reviews.length, 1);
  assert.equal(task.reviews[0].decision, 'accepted');
  assert.equal(task.reviews[0].request_id, f.reference.request_id);
  assert.equal(task.reviews[0].artifact_hash, f.reference.artifact_hash);
  assert.equal(task.reviews[0].reviewer.agent, f.leader.agent);
  assert.equal(task.reviews[0].reviewer.managed, false);
  assert.deepEqual(task.reviews[0].evidence, [report.id]);
});

test('a duplicated command needs distinct reviewer executions; executor self-tests are never reviewer evidence', async t => {
  const f = await fixture(t, { commands: [TEST_COMMAND, TEST_COMMAND] });
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'executor self-tests are not independent',
    evidence: [f.executorReports[0].id] }, f.leader), /Evidence must come from the reviewer, not the executor/);
  const only = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'one execution cannot satisfy a duplicated command',
    evidence: [only.id] }, f.leader), /no unused evidence matches/);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'repeating an id cannot count twice',
    evidence: [only.id, only.id] }, f.leader), /no unused evidence matches/);
  assert.equal(taskOf(f).state, 'reviewing', 'failed acceptance attempts record nothing and keep the review open');
  const second = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, f.leader);
  assert.notEqual(only.id, second.id, 'two real executions have two report identities');
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Both required executions recorded.', evidence: [only.id, second.id] }, f.leader);
  assert.equal(taskOf(f).state, 'accepted');
});

test('changes requested returns the task for rework and the accepted history keeps both rounds', async t => {
  const f = await fixture(t, { max_reworks: 1 });
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  await f.engine.review({ ...f.reference, action: 'changes', notes: 'The value is still wrong in context X.', evidence: ['manual: read the changed files'] }, f.leader);
  let current = f.engine.ledger.read(f.runId), task = f.engine.task(current, f.taskId);
  assert.equal(task.state, 'queued');
  assert.equal(task.round, 1);
  assert.equal(task.request_id, null);
  assert.equal(task.reviews[0].decision, 'changes_requested');
  // The executor fixes again and resubmits for round two.
  task.attempt = randomUUID(); task.state = 'launching'; f.engine.ledger.save(current);
  const cap2 = f.engine.ledger.authorize(f.engine.ledger.issue(f.runId, f.taskId, task.attempt, 'executor', task.executor));
  f.engine.claim(cap2);
  f.engine.write(cap2, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = f.engine.submit(cap2, { summary: 'Fixed again for round two.' });
  const reference2 = { run_id: f.runId, task_id: f.taskId, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await f.engine.review({ ...reference2, action: 'begin' }, f.leader);
  const report = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, f.leader);
  await f.engine.review({ ...reference2, action: 'accept', notes: 'Correct now.', evidence: [report.id] }, f.leader);
  current = f.engine.ledger.read(f.runId); task = f.engine.task(current, f.taskId);
  assert.equal(task.state, 'accepted');
  assert.deepEqual(task.reviews.map(record => record.decision), ['changes_requested', 'accepted'], 'review history keeps every recorded round');
  assert.equal(task.reviews[0].request_id, f.reference.request_id);
  assert.equal(task.reviews[1].request_id, reference2.request_id);
  assert.equal(readFileSync(join(current.staging, 'value.mjs'), 'utf8'), 'export const value = 2;\n');
});

test('the recorded rework limit turns a further changes decision into attention, never a silent requeue', async t => {
  const f = await fixture(t, { max_reworks: 0 });
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  await f.engine.review({ ...f.reference, action: 'changes', notes: 'Beyond the recorded limit.', evidence: ['manual: inspection'] }, f.leader);
  const current = f.engine.ledger.read(f.runId);
  assert.equal(current.status, 'attention');
  assert.equal(current.last_error, 'Rework limit reached');
  const task = f.engine.task(current, f.taskId);
  assert.equal(task.round, 0);
  assert.equal(task.request_id, f.reference.request_id, 'no new round is queued once the limit is reached');
});

test('a managed reviewer capability owns its begin and its recorded review is marked managed', async t => {
  const f = await fixture(t);
  const run = f.engine.ledger.read(f.runId);
  run.background_review = true; f.engine.ledger.save(run);
  const cap = f.engine.ledger.authorize(f.engine.ledger.issue(f.runId, f.taskId, f.reference.request_id, 'reviewer', run.leader));
  f.engine.claim(cap);
  const result = await f.engine.review({ ...f.reference, action: 'begin' }, cap);
  assert.equal(result.tasks[0].review_owner.agent, run.leader);
  assert.equal(result.tasks[0].review_owner.session, cap.attempt);
  const report = await execute(f.engine, f.runId, f.taskId, TEST_COMMAND, cap);
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Managed independent review passed.', evidence: [report.id] }, cap);
  const task = taskOf(f);
  assert.equal(task.state, 'accepted');
  assert.equal(task.reviews[0].reviewer.managed, true);
  assert.equal(task.reviews[0].reviewer.agent, run.leader);
});

test('review refuses paused and finished runs without recording anything', async t => {
  const f = await fixture(t);
  await f.engine.control({ run_id: f.runId, action: 'pause' }, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'begin' }, f.leader), /Run is paused or finished/);
  await f.engine.control({ run_id: f.runId, action: 'cancel' }, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'begin' }, f.leader), /Run is paused or finished/);
  assert.equal(taskOf(f).reviews.length, 0);
  assert.equal(reviewStarted(f.engine, f.runId), 0);
});

test('review decisions require notes and non-empty independent evidence', async t => {
  const f = await fixture(t);
  await f.engine.review({ ...f.reference, action: 'begin' }, f.leader);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: '   ', evidence: ['manual: check'] }, f.leader), /review notes/);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'no evidence', evidence: [] }, f.leader), /Independent review evidence is required/);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept', notes: 'only manual observations cannot accept',
    evidence: ['manual: read the diff'] }, f.leader), /independent execution evidence/);
  assert.equal(taskOf(f).state, 'reviewing', 'invalid decisions leave the review open');
});
