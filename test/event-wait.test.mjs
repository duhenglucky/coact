import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { COORDINATION_DEFAULTS } from '../src/runtime/coordination-policy.mjs';
import { pendingActions, waitForAction } from '../src/runtime/wait.mjs';
import { waitForAction as eventWaitForAction } from '../src/runtime/event-wait.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'original-chat' };
// Fast repair cadence for quiet-state tests; the real-timing tests keep the
// default policy so the repair check is exercised without any injection.
const quickPolicy = { ...COORDINATION_DEFAULTS, wait_repair_ms: 50 };
function fixture(t, count = 2) {
  const root = mkdtempSync(join(tmpdir(), 'coact-event-wait-')), workspace = join(root, 'project'), data = join(root, 'data');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'check.mjs'), "import assert from 'node:assert/strict';import {value} from './value.mjs';assert.equal(value,2);await new Promise(r=>setTimeout(r,40));console.log('independent-ok');\n");
  const engine = new Engine({ dataRoot: data, adapters: { available: () => true, launch: () => { throw new Error('No background/model session is permitted'); } } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close();rmSync(root, { recursive: true, force: true }); });
  const created = engine.start({ workspace, title: 'Event wait acceptance', objective: 'Make value two', request_key: 'one',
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
// Watches a wait without consuming its rejection, so pending-state asserts are
// safe and the same promise can still be awaited or rejected against later.
function observe(waiting) {
  const state = { settled: false, value: undefined, error: undefined };
  waiting.then(value => { state.settled = true; state.value = value; }, error => { state.settled = true; state.error = error; });
  return state;
}
// An injectable scheduler: every armed timer is recorded so tests can prove a
// cancelled wait fires or releases each one and leaves nothing behind.
function scriptedSchedule() {
  const armed = [];
  const schedule = (fn, ms) => {
    const entry = { ms, fn, fired: false, cancelled: false };
    armed.push(entry);
    return () => { entry.cancelled = true; };
  };
  schedule.armed = armed;
  return schedule;
}
async function fireArmed(schedule, rounds, expectedMs) {
  for (let round = 0; round < rounds; round++) {
    const entry = schedule.armed.find(timer => !timer.fired && !timer.cancelled);
    assert.ok(entry, 'a repair timer stays armed while the wait is pending');
    if (expectedMs !== undefined) assert.equal(entry.ms, expectedMs);
    entry.fired = true;
    entry.fn();
    await new Promise(resolve => setImmediate(resolve));
  }
}
function countReads(f) {
  const original = f.engine.ledger.read.bind(f.engine.ledger);
  let reads = 0;
  f.engine.ledger.read = (...args) => { reads++; return original(...args); };
  return { get reads() { return reads; }, restore: () => { f.engine.ledger.read = original; } };
}

test('event mode ends only for real todos: a real delivery returns promptly while ordinary progress never does', async t => {
  const f = fixture(t);
  const started = Date.now(), waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  const noise = setInterval(() => f.engine.ledger.event(f.run.id, 'worker', null, 'file.read', { text: 'LARGE'.repeat(1000) }), 5);
  let first;
  try { submit(f);first = await waiting; }
  finally { clearInterval(noise); }
  assert.equal(first.next_action, 'begin_review');
  assert.ok(Date.now() - started < 2000);
  assert.ok(!JSON.stringify(first).includes('keep_waiting'));
  // Delivery of the handoff notification is not a takeover: nothing persisted.
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].review_owner, undefined);
});

test('event mode never returns for time passing alone: real silence and injected half-hour ticks both end in nothing', async t => {
  const f = fixture(t);
  // Real clock: two full default repair intervals of true silence stay pending.
  const realController = new AbortController();
  const realWaiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader, { signal: realController.signal });
  const realWatch = observe(realWaiting);
  await new Promise(resolve => setTimeout(resolve, 2200));
  assert.equal(realWatch.settled, false, 'real elapsed time alone never ends an event wait');
  realController.abort(new Error('real silence observed'));
  await assert.rejects(realWaiting, /real silence observed/);
  // Injected schedule: thirty simulated minutes of repair ticks, zero returns,
  // and the unchanged run is never reloaded after the initial check.
  const schedule = scriptedSchedule(), reads = countReads(f), controller = new AbortController();
  try {
    const waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader,
      { signal: controller.signal, policy: { ...COORDINATION_DEFAULTS, wait_repair_ms: 60000 }, schedule });
    const watched = observe(waiting);
    assert.equal(reads.reads, 1, 'the initial check loads the run exactly once');
    await fireArmed(schedule, 30, 60000);
    assert.equal(watched.settled, false, 'thirty silent minutes never end an event wait');
    assert.equal(reads.reads, 1, 'an unchanged large run is not reloaded on repair ticks');
    controller.abort(new Error('stop this wait'));
    await assert.rejects(waiting, /stop this wait/);
    assert.ok(schedule.armed.every(timer => timer.fired || timer.cancelled), 'every armed timer was fired or released');
  } finally { reads.restore(); }
});

test('a lost event is recovered by the wait_repair_ms check in event mode', async t => {
  const f = fixture(t, 1);setProjectPermissions(f.workspace, { full_access: true, expected_revision: 0 }, f.data);
  submit(f);
  const action = (await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0];
  await f.engine.review({ run_id: f.run.id, task_id: action.task_id, request_id: action.request_id, artifact_hash: action.artifact_hash, action: 'begin' }, leader);
  const started = await f.engine.execute(f.run.id, action.task_id, { command: [process.execPath, 'check.mjs'], wait_ms: 0, request_key: 'independent-quiet' }, leader);
  assert.equal(started.status, 'running');
  const waitedAt = Date.now(), waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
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
  assert.equal(recovered.actions[0].code, 0);
});

test('event mode stays silent for a merely alive stalled task, while unknown or gone processes still prompt one check', async t => {
  const f = fixture(t);
  const at = new Date().toISOString(), emit = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', payload);
  // Alive and quiet for five minutes: ordinary slowness is not a handoff, so
  // the observation never ends the wait even after repair ticks see it.
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at],
    processes: [{ task_id: 'task-0', state: 'alive', pid: 4242 }], note: 'still running' });
  const controller = new AbortController();
  const waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader, { signal: controller.signal, policy: quickPolicy });
  const watched = observe(waiting);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(watched.settled, false, 'a merely alive stalled task never ends an event wait');
  controller.abort(new Error('done waiting on the alive task'));
  await assert.rejects(waiting, /done waiting on the alive task/);
  // A process whose state cannot be confirmed is a real to-check condition:
  // sibling aliveness never masks it, and the check is offered once.
  const unconfirmed = { needs_check: true, task_ids: ['task-0', 'task-1'], progress_markers: ['task-0@' + at, 'task-1@' + at],
    processes: [{ task_id: 'task-0', state: 'alive', pid: 4242 }, { task_id: 'task-1', state: 'gone', pid: 4243 }] };
  emit(unconfirmed);
  const checked = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  assert.equal(checked.next_action, 'inspect_progress');
  assert.deepEqual(checked.actions[0].task_ids, ['task-1']);
  assert.equal(checked.actions[0].task_id, 'task-1');
  assert.deepEqual(checked.actions[0].processes, [{ task_id: 'task-1', state: 'gone', pid: 4243 }]);
  // The narrowed condition dedups like any other: the same unconfirmed state
  // observed again stays quiet instead of re-interrupting the chat.
  emit(unconfirmed);
  const dedupeController = new AbortController();
  const deduped = waitForAction(f.engine, { run_id: f.run.id, mode: 'event', cursor: checked.next_cursor }, leader,
    { signal: dedupeController.signal, policy: quickPolicy });
  const dedupedWatch = observe(deduped);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(dedupedWatch.settled, false, 'an unchanged unconfirmed condition is the same reminder, not a new todo');
  dedupeController.abort(new Error('unchanged condition stays quiet'));
  await assert.rejects(deduped, /unchanged condition stays quiet/);
  // Bounded callers keep the old contract: an alive stalled task is still a
  // to-check todo there.
  emit({ needs_check: true, task_ids: ['task-0'], progress_markers: ['task-0@' + at],
    processes: [{ task_id: 'task-0', state: 'alive', pid: 4242 }] });
  const bounded = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(bounded.next_action, 'inspect_progress');
  assert.equal(bounded.actions[0].task_id, 'task-0');
});

test('checking one unconfirmed task never acknowledges a merely alive sibling', async t => {
  const f = fixture(t);
  const at = new Date().toISOString(), emit = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', payload);
  const observation = processes => emit({ needs_check: true, task_ids: ['task-0', 'task-1'],
    progress_markers: ['task-0@' + at, 'task-1@' + at], processes });
  // Task A alive, task B unconfirmed: only B is returned and the receipt the
  // host records covers B's own condition alone — never A's marker.
  observation([{ task_id: 'task-0', state: 'alive', pid: 4242 }, { task_id: 'task-1', state: 'unknown', pid: 4243 }]);
  const first = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  assert.equal(first.next_action, 'inspect_progress');
  assert.equal(first.actions[0].task_id, 'task-1');
  assert.deepEqual(first.actions[0].progress_markers, ['task-1@' + at + '@unknown:4243']);
  const handled = new Set(first.actions[0].progress_markers);
  // The states swap with unchanged progress: A's first real abnormality must
  // not be swallowed by the receipt that was recorded for B.
  observation([{ task_id: 'task-0', state: 'unknown', pid: 4242 }, { task_id: 'task-1', state: 'alive', pid: 4243 }]);
  const second = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event', handledProgress: handled }, leader);
  assert.equal(second.next_action, 'inspect_progress');
  assert.equal(second.actions[0].task_id, 'task-0');
  assert.deepEqual(second.actions[0].progress_markers, ['task-0@' + at + '@unknown:4242']);
});

test('a recovered task that leaves again under a new pid is checked once more; the same abnormality stays quiet', async t => {
  const f = fixture(t);
  const at = new Date().toISOString(), emit = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed', payload);
  const observation = processes => emit({ needs_check: true, task_ids: ['task-0'],
    progress_markers: ['task-0@' + at], processes });
  // The first abnormality is checked once, and its receipt covers exactly that
  // state and pid.
  observation([{ task_id: 'task-0', state: 'unknown', pid: 4242 }]);
  const first = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  assert.equal(first.actions[0].task_id, 'task-0');
  assert.deepEqual(first.actions[0].progress_markers, ['task-0@' + at + '@unknown:4242']);
  const handled = new Set(first.actions[0].progress_markers);
  // Real recovery with no new business progress: alive again is not a handoff.
  observation([{ task_id: 'task-0', state: 'alive', pid: 4242 }]);
  assert.deepEqual(pendingActions(f.engine, f.engine.ledger.read(f.run.id), leader,
    { mode: 'event', handledProgress: handled }), []);
  // Gone again under a NEW pid with the same last progress: a genuinely new
  // check, offered once despite the earlier receipt.
  observation([{ task_id: 'task-0', state: 'gone', pid: 4243 }]);
  const second = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event', handledProgress: handled }, leader);
  assert.equal(second.actions[0].task_id, 'task-0');
  assert.deepEqual(second.actions[0].progress_markers, ['task-0@' + at + '@gone:4243']);
  assert.deepEqual(second.actions[0].processes, [{ task_id: 'task-0', state: 'gone', pid: 4243 }]);
  // The same abnormality re-observed is the same reminder: with the receipt
  // recorded it stays quiet across repair ticks, through the real wait.
  handled.add('task-0@' + at + '@gone:4243');
  observation([{ task_id: 'task-0', state: 'gone', pid: 4243 }]);
  const quietController = new AbortController();
  const quiet = waitForAction(f.engine, { run_id: f.run.id, mode: 'event', handledProgress: handled }, leader,
    { signal: quietController.signal, policy: quickPolicy });
  const quietWatch = observe(quiet);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(quietWatch.settled, false, 'a repeated identical abnormality never ends an event wait');
  quietController.abort(new Error('same abnormality stays quiet'));
  await assert.rejects(quiet, /same abnormality stays quiet/);
});

test('mode and wait_ms are validated: event refuses a window, bounded derives its ceiling from the coordination policy', async t => {
  const f = fixture(t);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, mode: 'event', wait_ms: 1000 }, leader), /wait_ms/);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, mode: 'event', wait_ms: 0 }, leader), /wait_ms/);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, mode: 'whenever' }, leader), /mode/);
  const policy = { ...COORDINATION_DEFAULTS, host_tool_timeout_ms: 120000, wait_return_margin_ms: 5000 };
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, wait_ms: 115001 }, leader, { policy }), /0\.\.115000/);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, wait_ms: -1 }, leader, { policy }), /0\.\.115000/);
  // Exactly at the derived ceiling the window is accepted — proven by aborting
  // out of it, never by waiting it out.
  const controller = new AbortController();
  const atCap = waitForAction(f.engine, { run_id: f.run.id, wait_ms: 115000 }, leader, { policy, signal: controller.signal });
  setTimeout(() => controller.abort(new Error('cap accepted')), 20);
  await assert.rejects(atCap, /cap accepted/);
  // A policy without a usable repair interval or window is rejected loudly.
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id }, leader, { policy: { ...COORDINATION_DEFAULTS, wait_repair_ms: 0 } }), /wait_repair_ms/);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id }, leader,
    { policy: { ...COORDINATION_DEFAULTS, host_tool_timeout_ms: 1000, wait_return_margin_ms: 2000 } }), /host_tool_timeout_ms/);
});

test('the bare API keeps bounded semantics with the derived window, and repair ticks stop reloading an unchanged run', async t => {
  const f = fixture(t);
  // No mode at all: the legacy bounded response window, ending in keep_waiting.
  const bare = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader);
  assert.equal(bare.next_action, 'keep_waiting');assert.equal(bare.wait_again, true);
  const explicit = await waitForAction(f.engine, { run_id: f.run.id, mode: 'bounded', wait_ms: 0 }, leader);
  assert.equal(explicit.next_action, 'keep_waiting');
  // Several repair intervals of silence reload the run once, not once per tick.
  const reads = countReads(f);
  try {
    const result = await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 1000 }, leader, { policy: quickPolicy });
    assert.equal(result.next_action, 'keep_waiting');
    assert.equal(reads.reads, 1, 'an unchanged run is loaded by the first check only');
    assert.ok(result.next_cursor > 0);
  } finally { reads.restore(); }
});

test('aborting an event wait releases the ledger listener and every armed timer without touching the run', async t => {
  const f = fixture(t), before = f.engine.ledger.read(f.run.id);
  const schedule = scriptedSchedule(), listeners = f.engine.ledger.listenerCount('event'), controller = new AbortController();
  const waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader, { signal: controller.signal, schedule });
  assert.equal(f.engine.ledger.listenerCount('event'), listeners + 1);
  controller.abort(new Error('release this wait'));
  await assert.rejects(waiting, /release this wait/);
  assert.equal(f.engine.ledger.listenerCount('event'), listeners, 'the ledger event listener is gone');
  assert.equal(schedule.armed.length, 1);
  assert.ok(schedule.armed[0].cancelled, 'the armed repair timer is released');
  assert.deepEqual(f.engine.ledger.read(f.run.id), before, 'cancelling a wait modifies no workflow state');
  // The same release happens with real timers mid-sleep.
  const realController = new AbortController();
  const realWaiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader, { signal: realController.signal });
  await new Promise(resolve => setTimeout(resolve, 30));
  realController.abort(new Error('host connection closed'));
  await assert.rejects(realWaiting, /host connection closed/);
  assert.equal(f.engine.ledger.listenerCount('event'), listeners, 'the real-timer wait released its listener too');
});

test('event mode still returns for approvals, resume requirements, terminal results and explicit reads, and never swallows real errors', async t => {
  const f = fixture(t);
  // A foreign session may not coordinate: the requirement returns immediately.
  const foreign = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, { ...leader, session: 'other-chat' });
  assert.equal(foreign.next_action, 'resume_required_for_coordination');
  const listeners = f.engine.ledger.listenerCount('event');
  // Real errors surface and release the listener instead of being swallowed.
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, mode: 'event', task_id: 'missing-task' }, leader), /Unknown task/);
  await assert.rejects(waitForAction(f.engine, { run_id: f.run.id, mode: 'event', command_id: 'no-such-command' }, leader), /Unknown verification command/);
  assert.equal(f.engine.ledger.listenerCount('event'), listeners);
  // A saved report is re-read explicitly without rerunning anything.
  const saved = f.engine.ledger.read(f.run.id);saved.tasks[0].reports = [{ id: 'saved-report', command_id: 'command-one', code: 1 }];f.engine.ledger.save(saved);
  const reread = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event', command_id: 'command-one' }, leader);
  assert.equal(reread.next_action, 'verification_completed');assert.equal(reread.actions[0].report_id, 'saved-report');
  // Approvals are real todos.
  f.engine.ledger.requestApproval(f.run.id, 'task-0', { agent: 'codex', command: ['node', 'check.mjs'], network: true });
  assert.equal((await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader)).next_action, 'approval_required');
  // Terminal results return promptly and never request review again.
  const run = f.engine.ledger.read(f.run.id);run.status = 'cancelled';f.engine.ledger.save(run);
  const done = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  assert.equal(done.next_action, 'finished');assert.equal(done.status, 'cancelled');
});

test('a review this session owns and already delivered results stay quiet in event mode', async t => {
  const f = fixture(t, 1);submit(f);
  const action = (await waitForAction(f.engine, { run_id: f.run.id, wait_ms: 0 }, leader)).actions[0];
  await f.engine.review({ run_id: f.run.id, task_id: action.task_id, request_id: action.request_id, artifact_hash: action.artifact_hash, action: 'begin' }, leader);
  const controller = new AbortController();
  // The precisely taken-over review is quiet: repair ticks pass, nothing returns.
  const waiting = waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader, { signal: controller.signal, policy: quickPolicy });
  const watched = observe(waiting);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(watched.settled, false, 'an owned review never ends an event wait');
  controller.abort(new Error('owned review stays quiet'));
  await assert.rejects(waiting, /owned review stays quiet/);
  // A new independent result of the owned review returns once.
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.reports = [{ id: 'fresh-report', command_id: 'cmd-fresh', at: new Date().toISOString(), code: 0,
    identity: { role: 'leader', agent: leader.agent, session: leader.session }, contract_revision: 1,
    review_request_id: action.request_id, artifact_hash: action.artifact_hash, input_hash: task.submitted_snapshot }];
  f.engine.ledger.save(run);
  const fresh = await waitForAction(f.engine, { run_id: f.run.id, mode: 'event' }, leader);
  assert.equal(fresh.next_action, 'verification_completed');assert.equal(fresh.actions[0].report_id, 'fresh-report');
  // With the host receipt recorded the same result stays quiet.
  const quietController = new AbortController();
  const quiet = waitForAction(f.engine, { run_id: f.run.id, mode: 'event', handledReports: new Set(['fresh-report']) }, leader,
    { signal: quietController.signal, policy: quickPolicy });
  const quietWatch = observe(quiet);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(quietWatch.settled, false, 'a delivered result never ends an event wait');
  quietController.abort(new Error('delivered result stays quiet'));
  await assert.rejects(quiet, /delivered result stays quiet/);
  assert.equal(quietWatch.value, undefined);
});

test('a slow verification does not hide a sibling delivery in event mode either', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id);
  run.tasks[0].command = { id: 'slow-check' };run.tasks[0].state = 'reviewing';
  run.tasks[1].state = 'review_requested';run.tasks[1].request_id = 'sibling-request';run.tasks[1].artifacts = [{ digest: 'sibling-artifact' }];f.engine.ledger.save(run);
  const result = await waitForAction(f.engine, { run_id: f.run.id, task_id: 'task-0', command_id: 'slow-check', mode: 'event' }, leader);
  assert.equal(result.next_action, 'begin_review');assert.equal(result.actions[0].task_id, 'task-1');
  assert.equal(result.waiting_command_id, 'slow-check');
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].command.id, 'slow-check');
});

test('the split modules keep the wait.mjs compatibility surface intact', () => {
  assert.equal(waitForAction, eventWaitForAction, 'wait.mjs re-exports the event wait implementation');
  assert.equal(typeof pendingActions, 'function');
  const run = { status: 'completed', result: { integrated: false, delivery: 'patch' } };
  assert.deepEqual(pendingActions({ ledger: {} }, run, leader).map(a => a.action), ['finished']);
});
