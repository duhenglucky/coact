import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { pendingActions, waitForAction } from '../src/runtime/wait.mjs';
import { hostTools, valid } from '../src/runtime/protocol.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'original-chat' };
function fixture(t, count = 1) {
  const root = mkdtempSync(join(tmpdir(), 'coact-wait-')), workspace = join(root, 'project'), data = join(root, 'data');mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'check.mjs'), "import assert from 'node:assert/strict';import {value} from './value.mjs';assert.equal(value,2);await new Promise(r=>setTimeout(r,40));console.log('independent-ok');\n");
  const engine = new Engine({ dataRoot: data, adapters: { available: () => true, launch: () => { throw new Error('No background/model session is permitted'); } } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close();rmSync(root, { recursive: true, force: true }); });
  const created = engine.start({ workspace, title: 'Original-chat acceptance', objective: 'Make value two', request_key: 'one',
    background_review: false, delivery: 'patch', tasks: Array.from({ length: count }, (_, i) => ({ key: 'task-' + i, title: 'Task ' + i,
      objective: 'Make scoped value two', executor: 'claude-code', writable_paths: [i ? `output-${i}.txt` : 'value.mjs'], acceptance_criteria: ['independent check'],
      verification_commands: count === 1 ? [[process.execPath, 'check.mjs']] : [] })),
    verification_commands: count === 1 ? [[process.execPath, 'check.mjs']] : [] }, leader);
  return { engine, run: engine.ledger.read(created.id), workspace, data };
}
function submit(f) {
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'worker');task.base = copySnapshot(run.staging, task.workspace);task.attempt = 'worker-attempt';task.state = 'launching';f.engine.ledger.save(run);
  const cap = f.engine.ledger.authorize(f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });f.engine.submit(cap, { summary: 'Ready for independent review.' });
  return cap;
}

test('routine events do not return to the model; an unchanged wait is tiny and read-only', async t => {
  const f = fixture(t), before = f.engine.ledger.read(f.run.id);
  const noisy = setInterval(() => f.engine.ledger.event(f.run.id, 'worker', null, 'file.read', { text: 'LARGE'.repeat(1000) }), 5);
  let result;
  try { result = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 100 }, leader); }
  finally { clearInterval(noisy); }
  assert.equal(result.next_action, 'keep_waiting');assert.equal(result.wait_again, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 300);
  assert.deepEqual(f.engine.ledger.read(f.run.id), before);assert.equal(f.engine.children.size, 0);
  assert.ok(result.next_cursor > 0);
});

test('submission wakes immediately; consuming notifications never consumes the pending handoff', async t => {
  const f = fixture(t), started = Date.now();
  const waiting = waitForAction(f.engine, { run_id: f.run.id, wait_ms: 5000 }, leader);
  submit(f);
  const first = await waiting;assert.equal(first.next_action, 'begin_review');assert.ok(Date.now() - started < 2000);
  // Delivery of the handoff notification is not a takeover: nothing is persisted.
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].review_owner, undefined);
  const before = f.engine.ledger.read(f.run.id);
  const second = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.deepEqual(second.actions, first.actions);assert.deepEqual(f.engine.ledger.read(f.run.id), before);
  const action = first.actions[0];
  const ref = { run_id: f.run.id, task_id: action.task_id, request_id: action.request_id, artifact_hash: action.artifact_hash };
  await f.engine.review({ ...ref, action: 'begin' }, leader);
  const owner = f.engine.ledger.read(f.run.id).tasks[0].review_owner;
  assert.equal(owner.agent, 'codex');assert.equal(owner.session, 'original-chat');
  assert.equal(owner.request_id, action.request_id);assert.equal(owner.artifact_hash, action.artifact_hash);assert.ok(owner.started_at);
  // The precisely taken-over review is quiet: no repeated continue_review.
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // A repeated begin by the same session is idempotent: one receipt event only.
  await f.engine.review({ ...ref, action: 'begin' }, leader);
  assert.equal(f.engine.ledger.events(f.run.id).filter(e => e.type === 'review.started').length, 1);
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
});

test('a reviewing state without a receipt still continues: an explicit resumed session takes over', async t => {
  const f = fixture(t);submit(f);
  const action = (await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0];
  // Older coordinators left 'reviewing' without a persisted receipt.
  const run = f.engine.ledger.read(f.run.id);run.tasks[0].state = 'reviewing';f.engine.ledger.save(run);
  // A new chat must explicitly resume before it may coordinate at all.
  await f.engine.control({ run_id: f.run.id, action: 'resume', reason: 'original chat ended' }, { ...leader, session: 'resumed-chat' });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'resume_required_for_coordination');
  const resumed = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, { ...leader, session: 'resumed-chat' });
  assert.equal(resumed.next_action, 'continue_review');
  await f.engine.review({ run_id: f.run.id, task_id: action.task_id, request_id: action.request_id, artifact_hash: action.artifact_hash, action: 'begin' }, { ...leader, session: 'resumed-chat' });
  const owner = f.engine.ledger.read(f.run.id).tasks[0].review_owner;
  assert.equal(owner.session, 'resumed-chat');assert.equal(owner.request_id, action.request_id);
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, { ...leader, session: 'resumed-chat' })).next_action, 'keep_waiting');
});

test('a new artifact version is offered again although the earlier version was taken over', async t => {
  const f = fixture(t);submit(f);
  const first = (await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0];
  await f.engine.review({ run_id: f.run.id, task_id: first.task_id, request_id: first.request_id, artifact_hash: first.artifact_hash, action: 'begin' }, leader);
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.request_id = 'request-two';task.state = 'review_requested';task.artifacts.push({ digest: 'hash-two', version: 2 });f.engine.ledger.save(run);
  const next = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(next.next_action, 'begin_review');
  assert.equal(next.actions[0].request_id, 'request-two');assert.equal(next.actions[0].artifact_hash, 'hash-two');
  assert.notEqual(next.actions[0].request_id, first.request_id);
});

test('local safety check recovers a missing event without a model poll', async t => {
  const f = fixture(t);await new Promise(setImmediate);
  const started = Date.now(), waiting = waitForAction(f.engine, { run_id: f.run.id, wait_ms: 3000 }, leader);
  const run = f.engine.ledger.read(f.run.id);run.status = 'attention';run.last_error = 'Inspect actual execution';f.engine.ledger.save(run);
  const result = await waiting;assert.equal(result.next_action, 'needs_attention');assert.match(result.actions[0].reason, /actual execution/);
  assert.ok(Date.now() - started >= 900, 'the periodic fallback, not a queued creation event, recovered the missing signal');
});

test('all parallel handoffs remain accessible in bounded pages, regardless of default status task limits', async t => {
  const f = fixture(t, 24), run = f.engine.ledger.read(f.run.id);
  for (const task of run.tasks) { task.state = 'review_requested';task.request_id = 'request-' + task.id;task.artifacts = [{ digest: 'hash-' + task.id }]; }
  f.engine.ledger.save(run);
  let offset = 0, ids = [];
  do { const result = await waitForAction(f.engine, { run_id: run.id, wait_ms: 0, action_offset: offset }, leader);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8000);assert.equal(result.actions_total, 24);
    ids.push(...result.actions.map(a => a.task_id));offset = result.next_action_offset;
  } while (offset !== null);
  assert.deepEqual(ids, run.tasks.map(t => t.id));
});

test('persisted pending reviews survive a new engine and terminal history never requests review again', async t => {
  const f = fixture(t);submit(f);
  const recovered = new Engine({ dataRoot: f.data, adapters: { available: () => true } });recovered.tick = async () => {};
  try {
    recovered.recover();const result = await waitForAction(recovered, { run_id: f.run.id, wait_ms: 0 }, leader);assert.equal(result.next_action, 'begin_review');
    const run = recovered.ledger.read(f.run.id);run.status = 'cancelled';recovered.ledger.save(run);
    const done = await waitForAction(recovered, { run_id: run.id, wait_ms: 0 }, leader);
    assert.equal(done.next_action, 'finished');assert.equal(done.status, 'cancelled');
    assert.equal(recovered.ledger.read(run.id).tasks[0].state, 'review_requested');
  } finally { recovered.ledger.close(); }
});

test('foreign sessions cannot silently take over, approvals stay pending and a live managed reviewer is not duplicated', async t => {
  const f = fixture(t);submit(f);
  const foreign = await waitForAction(f.engine, { run_id: f.run.id }, { ...leader, session: 'other-chat' });
  assert.equal(foreign.next_action, 'resume_required_for_coordination');
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id }, { role: 'executor' }), /host leader/);
  const approval = f.engine.ledger.requestApproval(f.run.id, 'task-0', { agent: 'codex', command: ['node', 'check.mjs'], network: true });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id }, leader)).next_action, 'approval_required');
  assert.equal(f.engine.ledger.approvals(f.run.id)[0].status, 'pending');f.engine.ledger.decide(approval.id, 'denied');
  const run = f.engine.ledger.read(f.run.id);run.tasks[0].review_worker = { pid: process.pid };f.engine.ledger.save(run);
  assert.equal((await waitForAction(f.engine, { run_id: run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  run.status = 'paused';f.engine.ledger.save(run);assert.equal((await waitForAction(f.engine, { run_id: run.id }, leader)).next_action, 'paused');
});

test('host cancellation cleans the waiter without cancelling tasks or modifying workflow', async t => {
  const f = fixture(t), before = f.engine.ledger.read(f.run.id), listeners = f.engine.ledger.listenerCount('event'), controller = new AbortController();
  const waiting = waitForAction(f.engine, { run_id: f.run.id }, leader, { signal: controller.signal });
  controller.abort(new Error('cancel this wait only'));await assert.rejects(waiting, /this wait only/);
  assert.equal(f.engine.ledger.listenerCount('event'), listeners);assert.deepEqual(f.engine.ledger.read(f.run.id), before);
});

test('stale-progress observations remain actionable once per cursor, without killing or reassigning a long task', async t => {
  const f = fixture(t);
  const seq = f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', { needs_check: true });
  const before = f.engine.ledger.read(f.run.id);
  const check = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(check.next_action, 'inspect_progress');assert.equal(check.actions[0].observation_seq, seq);
  const quiet = await waitForAction(f.engine, { run_id: f.run.id, cursor: check.next_cursor, wait_ms: 0 }, leader);
  assert.equal(quiet.next_action, 'keep_waiting');assert.deepEqual(f.engine.ledger.read(f.run.id), before);
});

test('inspect_progress names the stale task and dedups unchanged conditions until real progress or a host ack', async t => {
  const f = fixture(t);
  const at = new Date().toISOString(), emit = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', payload);
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at], note: 'still running' });
  const first = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(first.next_action, 'inspect_progress');
  assert.equal(first.actions[0].task_id, 'task-0');assert.deepEqual(first.actions[0].task_ids, ['task-0']);
  assert.deepEqual(first.actions[0].progress_markers, ['task-0@' + at]);assert.equal(first.actions[0].details.task_id, 'task-0');
  // A new observation of the same alive, unchanged condition is the same
  // reminder, not a new todo: the original chat stops being re-interrupted.
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at], note: 'still running' });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, cursor: first.next_cursor, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // The host's delivered-condition memory keeps an acked condition quiet even
  // when a later observation seq arrives.
  f.engine.handledProgress = new Set(['task-0@' + at]);
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at], note: 'still running' });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // Real progress moved the marker: the re-staled task prompts again, and a
  // different newly stale task is never hidden by the acked one.
  const resumed = new Date(Date.parse(at) + 60000).toISOString();
  emit({ needs_check: true, task_ids: ['task-0', 'task-1'], progress_markers: ['task-0@' + resumed, 'task-1@' + at], note: 'still running' });
  const again = await waitForAction(f.engine, { run_id: f.run.id, cursor: first.next_cursor, wait_ms: 0 }, leader);
  assert.equal(again.next_action, 'inspect_progress');
  assert.deepEqual(again.actions[0].progress_markers, ['task-0@' + resumed, 'task-1@' + at]);
  assert.equal(again.actions[0].task_ids.length, 2);assert.equal(again.actions[0].task_id, undefined);
});

test('sibling progress never masks a named stale task; real per-task progress clears it until it re-stales', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id);
  run.tasks.push({ id: 'task-sibling', state: 'running' });f.engine.ledger.save(run);
  const at = new Date().toISOString(), emit = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', payload);
  const seq = emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at], note: 'still running',
    processes: [{ task_id: 'task-0', state: 'alive', pid: 4242 }, { task_id: 'task-sibling', state: 'alive', pid: 4243 }] });
  // The sibling moves on AFTER the observation: its progress must not erase
  // the named task's to-check condition, and the reminder carries the brief
  // process status needed to locate the task without re-querying everything.
  await new Promise(resolve => setTimeout(resolve, 5));
  f.engine.ledger.event(f.run.id, 'coact', 'codex', 'file.written', { task_id: 'task-sibling' });
  const first = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(first.next_action, 'inspect_progress');
  assert.equal(first.actions[0].task_id, 'task-0');assert.equal(first.actions[0].observation_seq, seq);
  assert.deepEqual(first.actions[0].processes, [{ task_id: 'task-0', state: 'alive', pid: 4242 }]);
  assert.equal(first.actions[0].details.task_id, 'task-0');assert.ok(first.actions[0].details.observation_at);
  // A fresh observation followed by the NAMED task's own real progress is
  // resolved by that progress alone.
  await new Promise(resolve => setTimeout(resolve, 5));
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at] });
  await new Promise(resolve => setTimeout(resolve, 5));
  f.engine.ledger.event(f.run.id, 'coact', 'codex', 'file.written', { task_id: 'task-0' });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, cursor: first.next_cursor, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // The same task going stale again carries a moved marker and prompts once
  // more, while an unchanged re-observation of that condition stays quiet.
  const movedMarker = 'task-0@' + f.engine.ledger.progress(f.run.id, 'task-0').at;
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: [movedMarker] });
  const again = await waitForAction(f.engine, { run_id: f.run.id, cursor: first.next_cursor, wait_ms: 0 }, leader);
  assert.equal(again.next_action, 'inspect_progress');assert.deepEqual(again.actions[0].progress_markers, [movedMarker]);
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: [movedMarker] });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, cursor: again.next_cursor, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // An observation about the whole run (no task identity) still yields to
  // run-level progress.
  emit({ needs_check: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  f.engine.ledger.event(f.run.id, 'coact', 'codex', 'file.written', { task_id: 'task-sibling' });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, cursor: again.next_cursor, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
});

test('verification waits match a real saved command in the selected scope, never start it again', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id);run.tasks[0].command = { id: 'command-one' };f.engine.ledger.save(run);
  assert.equal((await waitForAction(f.engine, { run_id: run.id, command_id: 'command-one', wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  run.tasks[0].command = null;run.tasks[0].reports = [{ id: 'saved-report', command_id: 'command-one', code: 1, stdout: 'LARGE'.repeat(10000) }];f.engine.ledger.save(run);
  const result = await waitForAction(f.engine, { run_id: run.id, command_id: 'command-one' }, leader);
  assert.equal(result.next_action, 'verification_completed');assert.equal(result.actions[0].code, 1);assert.ok(!JSON.stringify(result).includes('LARGE'));
  await assert.rejects(waitForAction(f.engine, { run_id: run.id, task_id: '$run', command_id: 'command-one' }, leader), /Unknown verification/);
});

test('a lost verification event is recovered by the local check, delivered until the host acks it and always readable by command_id', async t => {
  const f = fixture(t);setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.data);
  submit(f);
  const action = (await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0];
  await f.engine.review({ run_id: f.run.id, task_id: action.task_id, request_id: action.request_id, artifact_hash: action.artifact_hash, action: 'begin' }, leader);
  const started = await f.engine.execute(f.run.id, action.task_id, { command: [process.execPath, 'check.mjs'], wait_ms: 0, request_key: 'independent-quiet' }, leader);
  assert.equal(started.status, 'running');
  const waitedAt = Date.now(), waiting = waitForAction(f.engine, { run_id: f.run.id, wait_ms: 5000 }, leader);
  // The completion notification is lost: the report is persisted without its event.
  const original = f.engine.ledger.event.bind(f.engine.ledger);
  f.engine.ledger.event = (...args) => args[3] === 'verification.completed' ? 0 : original(...args);
  let collected = null;
  try {
    for (let i = 0; i < 100 && !collected; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      collected = f.engine.collectCommand(f.run.id + '/' + action.task_id);
    }
  } finally { f.engine.ledger.event = original; }
  assert.ok(collected);
  const recovered = await waiting;
  assert.equal(recovered.next_action, 'verification_completed');
  assert.ok(Date.now() - waitedAt >= 900, 'the per-second persisted-state check, not an event, recovered the result');
  assert.equal(recovered.actions[0].code, 0);assert.ok(!JSON.stringify(recovered).includes('independent-ok'));
  const reportId = recovered.actions[0].report_id, commandId = recovered.actions[0].command_id;
  // The review identity bound at command START travels onto the collected
  // report: request, artifact version and frozen source.
  const saved = f.engine.ledger.read(f.run.id).tasks[0].reports.find(r => r.id === reportId);
  assert.equal(saved.review_request_id, action.request_id);assert.equal(saved.artifact_hash, action.artifact_hash);
  assert.equal(saved.source_hash, saved.input_hash);
  // Without the host's handledReports Set the same recoverable read is offered again.
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0].report_id, reportId);
  // Executor self-tests, another contract revision and pre-takeover reports are never new results.
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0], iso = () => new Date().toISOString();
  task.reports.push(
    { id: 'executor-selftest', command_id: 'cmd-exec', at: iso(), code: 0, argv: ['x'], identity: { role: 'executor', agent: task.executor, session: 'worker-attempt' }, contract_revision: 1 },
    { id: 'stale-contract', command_id: 'cmd-old-contract', at: iso(), code: 0, argv: ['x'], identity: { role: 'leader', agent: 'codex', session: 'original-chat' }, contract_revision: 2 },
    { id: 'old-request', command_id: 'cmd-old-request', at: new Date(Date.parse(task.review_owner.started_at) - 5000).toISOString(), code: 0, argv: ['x'], identity: { role: 'leader', agent: 'codex', session: 'original-chat' }, contract_revision: 1 });
  f.engine.ledger.save(run);
  const filtered = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.deepEqual(filtered.actions.map(a => a.report_id), [reportId]);
  // Host-delivered reports go quiet, while the explicit command_id read keeps
  // returning the original saved report without restarting the command.
  f.engine.handledReports = new Set([reportId]);
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  const reread = await waitForAction(f.engine, { run_id: f.run.id, command_id: commandId, wait_ms: 0 }, leader);
  assert.equal(reread.next_action, 'verification_completed');assert.equal(reread.actions[0].report_id, reportId);
  assert.equal(f.engine.commands.size, 0);
  f.engine.handledReports = null;
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0].report_id, reportId);
});

test('a check started under an older request or version is never re-branded by a late completion', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id);
  run.tasks[0].state = 'reviewing';run.tasks[0].request_id = 'new-request';
  run.tasks[0].artifacts = [{ digest: 'new-artifact', source_hash: 'new-source' }];
  run.tasks[0].submitted_snapshot = 'new-source';
  run.tasks[0].review_owner = { agent: leader.agent, session: leader.session, request_id: 'new-request',
    artifact_hash: 'new-artifact', started_at: '2026-01-01T00:01:00.000Z' };
  run.tasks[0].reports = [{ id: 'old-report', command_id: 'old-command', code: 0, at: '2026-01-01T00:02:00.000Z', contract_revision: 1,
    identity: { role: 'leader', agent: leader.agent, session: leader.session }, input_hash: 'old-source',
    review_request_id: 'old-request', artifact_hash: 'old-artifact' }];
  f.engine.ledger.save(run);
  // Same session, same revision, completed AFTER the takeover — but bound at
  // its own start to the older request, artifact and source: a late completion
  // never re-brands it as a new result of the current review.
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // A legacy receipt with MISSING start-bound fields is not a wildcard match:
  // even with the current frozen source and a post-takeover completion time,
  // it cannot prove it belongs to this review and never resurfaces.
  const run2 = f.engine.ledger.read(f.run.id);
  run2.tasks[0].reports.push({ id: 'unbound-legacy', command_id: 'legacy-command', code: 0, at: '2026-01-01T00:02:00.000Z',
    contract_revision: 1, identity: { role: 'leader', agent: leader.agent, session: leader.session }, input_hash: 'new-source' });
  f.engine.ledger.save(run2);
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).next_action, 'keep_waiting');
  // The old record stays explicitly readable by command_id, without restarting anything.
  const reread = await waitForAction(f.engine, { run_id: f.run.id, command_id: 'old-command', wait_ms: 0 }, leader);
  assert.equal(reread.next_action, 'verification_completed');assert.equal(reread.actions[0].report_id, 'old-report');
  const legacy = await waitForAction(f.engine, { run_id: f.run.id, command_id: 'legacy-command', wait_ms: 0 }, leader);
  assert.equal(legacy.next_action, 'verification_completed');assert.equal(legacy.actions[0].report_id, 'unbound-legacy');
  // A report precisely bound to the current request, artifact and source is a
  // new result, while a contradicting artifact binding or an unparseable
  // completion time never counts as new.
  const current = f.engine.ledger.read(f.run.id);
  current.tasks[0].reports.push(
    { id: 'bound-report', command_id: 'bound-command', code: 0, at: '2026-01-01T00:03:00.000Z', contract_revision: 1,
      identity: { role: 'leader', agent: leader.agent, session: leader.session }, input_hash: 'new-source',
      review_request_id: 'new-request', artifact_hash: 'new-artifact' },
    { id: 'crossed-artifact', command_id: 'crossed-command', code: 0, at: '2026-01-01T00:03:00.000Z', contract_revision: 1,
      identity: { role: 'leader', agent: leader.agent, session: leader.session }, input_hash: 'new-source',
      review_request_id: 'new-request', artifact_hash: 'other-artifact' },
    { id: 'timeless-report', command_id: 'timeless-command', code: 0, at: 'not-a-time', contract_revision: 1,
      identity: { role: 'leader', agent: leader.agent, session: leader.session }, input_hash: 'new-source',
      review_request_id: 'new-request', artifact_hash: 'new-artifact' });
  f.engine.ledger.save(current);
  const fresh = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(fresh.next_action, 'verification_completed');
  assert.deepEqual(fresh.actions.map(a => a.report_id), ['bound-report']);
});

test('a slow verification does not hide a newly delivered sibling task from the original chat', async t => {
  const f = fixture(t, 2), run = f.engine.ledger.read(f.run.id);
  run.tasks[0].command = { id: 'slow-check' };run.tasks[0].state = 'reviewing';
  run.tasks[1].state = 'review_requested';run.tasks[1].request_id = 'sibling-request';run.tasks[1].artifacts = [{ digest: 'sibling-artifact' }];f.engine.ledger.save(run);
  const result = await waitForAction(f.engine, { run_id: run.id, task_id: 'task-0', command_id: 'slow-check', wait_ms: 0 }, leader);
  assert.equal(result.actions[0].task_id, 'task-1');assert.equal(result.next_action, 'begin_review');assert.equal(result.waiting_command_id, 'slow-check');
  assert.equal(f.engine.ledger.read(run.id).tasks[0].command.id, 'slow-check');
});

test('a review this session owns stays quiet while sibling deliveries and checks stay visible', async t => {
  const f = fixture(t, 2), run = f.engine.ledger.read(f.run.id);
  for (const [index, task] of run.tasks.entries()) { task.state = index ? 'review_requested' : 'reviewing';
    task.request_id = 'request-' + index;task.artifacts = [{ digest: 'hash-' + index, source_hash: 'source-' + index }];
    task.submitted_snapshot = 'source-' + index; }
  run.tasks[0].review_owner = { agent: leader.agent, session: leader.session, request_id: 'request-0', artifact_hash: 'hash-0', started_at: new Date().toISOString() };
  f.engine.ledger.save(run);
  const visible = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.deepEqual(visible.actions.map(a => [a.action, a.task_id]), [['begin_review', 'task-1']]);
  // Waiting on the sibling's slow check: the owned review is not re-reported as
  // continue_review, and a fresh independent result precisely bound to that
  // owned review is not lost. A report without the exact start-bound request,
  // artifact and source would stay quiet instead.
  const fresh = f.engine.ledger.read(f.run.id);
  fresh.tasks[1].command = { id: 'slow-sibling-check' };
  fresh.tasks[0].reports = [{ id: 'quiet-review-check', command_id: 'cmd-quiet', at: new Date().toISOString(), code: 0,
    identity: { role: 'leader', agent: leader.agent, session: leader.session }, contract_revision: 1,
    review_request_id: 'request-0', artifact_hash: 'hash-0', input_hash: 'source-0' }];
  f.engine.ledger.save(fresh);
  const waiting = await waitForAction(f.engine, { run_id: f.run.id, task_id: 'task-1', command_id: 'slow-sibling-check', wait_ms: 0 }, leader);
  assert.deepEqual(waiting.actions.map(a => [a.action, a.task_id]), [['verification_completed', 'task-0']]);
  assert.equal(waiting.waiting_command_id, 'slow-sibling-check');
  assert.ok(!JSON.stringify(waiting).includes('continue_review'));
});

test('original leader completes submission, independent verification, final review and saved patch delivery without a reviewer model', async t => {
  const f = fixture(t);setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.data);
  const pending = waitForAction(f.engine, { run_id: f.run.id, wait_ms: 5000 }, leader);submit(f);
  let { actions: [action] } = await pending;
  const collector = setInterval(() => { for (const key of f.engine.commands.keys()) f.engine.collectCommand(key); }, 10);
  try {
    for (const scope of ['task-0', '$run']) {
      assert.equal(action.task_id, scope);
      const ref = { run_id: f.run.id, ...(scope === '$run' ? {} : { task_id: scope }), request_id: action.request_id, artifact_hash: action.artifact_hash };
      await f.engine.review({ ...ref, action: 'begin' }, leader);
      assert.equal(f.engine.artifact({ ...ref, path: 'value.mjs' }, leader).content, 'export const value = 2;\n');
      const started = await f.engine.execute(f.run.id, ref.task_id, { command: [process.execPath, 'check.mjs'], wait_ms: 0, request_key: 'independent-' + scope }, leader);
      assert.equal(started.status, 'running');
      const completed = await waitForAction(f.engine, { run_id: f.run.id, task_id: scope, command_id: started.command_id, wait_ms: 5000 }, leader);
      assert.equal(completed.next_action, 'verification_completed');assert.equal(completed.actions[0].code, 0);
      const target = scope === '$run' ? f.engine.ledger.read(f.run.id) : f.engine.ledger.read(f.run.id).tasks[0];
      assert.equal((target.reports || target.final_reports).filter(r => r.command_id === started.command_id).length, 1);
      await f.engine.review({ ...ref, action: 'accept', notes: 'Read complete source; independent assertion passed.', evidence: [completed.actions[0].report_id] }, leader);
      if (scope !== '$run') { await Engine.prototype.tick.call(f.engine);({ actions: [action] } = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)); }
    }
    const done = await waitForAction(f.engine, { run_id: f.run.id }, leader);
    assert.equal(done.next_action, 'finished');assert.equal(done.status, 'completed');assert.equal(done.actions[0].result.integrated, false);
    assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
    assert.equal(f.engine.ledger.read(f.run.id).background_review, false);assert.equal(f.engine.children.size, 0);
  } finally { clearInterval(collector); }
});

test('wait protocol is read-only, bounded and excludes any permission or background switch', () => {
  // The 60000 cap here is the RPC tool schema, not the wait window itself:
  // waitForAction derives its bounded ceiling from the coordination policy
  // (host_tool_timeout_ms minus wait_return_margin_ms) — the derived-bound
  // cases live in test/event-wait.test.mjs and never long-wait.
  const schema = hostTools.find(t => t.name === 'coact_wait').inputSchema;
  assert.equal(valid({ run_id: 'run', wait_ms: 60000, command_id: 'command' }, schema), true);
  assert.equal(valid({ run_id: 'run', wait_ms: 60001 }, schema), true);
  assert.equal(valid({ run_id: 'run', background_review: true }, schema), false);
  assert.deepEqual(pendingActions({ ledger: {} }, { status: 'cancelled' }, leader).map(a => a.action), ['finished']);
});

test('host input receipts quiet delivered reports and progress without consuming explicit reads', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.state = 'reviewing';task.request_id = 'request';task.submitted_snapshot = 'source';task.artifacts = [{digest:'artifact',source_hash:'source'}];
  task.review_owner = {agent:leader.agent,session:leader.session,request_id:'request',artifact_hash:'artifact',started_at:'2026-01-01T00:00:00Z'};
  task.reports = [{id:'report',command_id:'command',at:'2026-01-01T00:01:00Z',code:0,identity:leader,contract_revision:1,
    review_request_id:'request',artifact_hash:'artifact',input_hash:'source'}];
  f.engine.ledger.save(run);
  const handledReports = new Set(['report']);
  assert.equal((await waitForAction(f.engine,{run_id:run.id,wait_ms:0,handledReports},leader)).next_action,'keep_waiting');
  assert.equal((await waitForAction(f.engine,{run_id:run.id,command_id:'command',wait_ms:0,handledReports},leader)).actions[0].report_id,'report');
  task.state='running';f.engine.ledger.save(run);
  f.engine.ledger.event(run.id,'coact','codex','session.observed',{needs_check:true,task_ids:[task.id],progress_markers:['marker']});
  assert.equal((await waitForAction(f.engine,{run_id:run.id,wait_ms:0,handledProgress:new Set(['marker'])},leader)).next_action,'keep_waiting');
});

test('leader declares integration paths without broadening or restarting accepted subtask ownership', async t => {
  const f = fixture(t), cap = submit(f), handoff = (await waitForAction(f.engine,{run_id:f.run.id,wait_ms:0},leader)).actions[0];
  const ref={run_id:f.run.id,task_id:cap.task_id,request_id:handoff.request_id,artifact_hash:handoff.artifact_hash};
  await f.engine.review({...ref,action:'begin'},leader);
  setProjectPermissions(f.workspace,{full_access:true,expected_revision:0},f.data);
  let report=await f.engine.execute(f.run.id,cap.task_id,{command:[process.execPath,'check.mjs']},leader);
  while(report.status==='running'){await new Promise(r=>setTimeout(r,20));report=await f.engine.execute(f.run.id,cap.task_id,{command_id:report.command_id},leader);}
  assert.equal(report.code,0,report.error);
  await f.engine.review({...ref,action:'accept',notes:'independently checked source and command',evidence:[report.id]},leader);
  const before=f.engine.ledger.read(f.run.id), originalTask=structuredClone(before.tasks[0]);
  await assert.rejects(f.engine.control({action:'revise',run_id:f.run.id,writable_paths:['../outside']},leader));
  await assert.rejects(f.engine.control({action:'note',run_id:f.run.id,task_id:cap.task_id,writable_paths:['notes.md']},leader));
  await assert.rejects(f.engine.control({action:'revise',run_id:f.run.id,writable_paths:['notes.md']},{...leader,session:'other'}));
  await f.engine.control({action:'revise',run_id:f.run.id,writable_paths:['notes.md'],reason:'Leader owns integration documentation'},leader);
  const revised=f.engine.ledger.read(f.run.id);
  assert.equal(revised.contract_revision,2);assert.deepEqual(revised.final_commands,before.final_commands);
  assert.deepEqual(revised.tasks[0],originalTask,'accepted task, original scope, reviews and evidence remain intact');
  assert.deepEqual(revised.final_writable_paths,['notes.md']);assert.equal(revised.request_id,null);
  writeFileSync(join(revised.staging,'notes.md'),'Integration only; worker did not author this.\n');
  await Engine.prototype.tick.call(f.engine);
  const frozen=f.engine.ledger.read(f.run.id);
  assert.equal(frozen.status,'review_requested');
  assert.deepEqual(frozen.artifact.delta.map(d=>d.path).sort(),['notes.md','value.mjs']);
  assert.deepEqual(frozen.tasks[0].writable_paths,['value.mjs']);
  assert.equal(frozen.tasks[0].reviews.at(-1).artifact_hash,handoff.artifact_hash);
  const contract=f.engine.observe({run_id:f.run.id,section:'contract'},leader)[0];assert.ok(contract);
});
