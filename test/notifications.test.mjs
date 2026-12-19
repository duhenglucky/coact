import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createNotifications, isProgressEvent, actionKey, isImmutableKey, toHandledReports,
  reviewHandoffId } from '../src/runtime/notifications.mjs';
import { Ledger, sanitizeHostCounters } from '../src/runtime/ledger.mjs';
import { pendingActions, waitForAction } from '../src/runtime/wait.mjs';
import { serveStdio } from '../src/runtime/protocol.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'original-chat' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-notify-')), workspace = join(root, 'project'), data = join(root, 'data');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const engine = new Engine({ dataRoot: data, adapters: { available: () => true, launch: () => { throw new Error('No background/model session is permitted'); } } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const created = engine.start({ workspace, title: 'Quiet notifications', objective: 'Make value two', request_key: 'one',
    background_review: false, delivery: 'patch',
    tasks: [{ key: 'task-0', title: 'Task 0', objective: 'Make scoped value two', executor: 'claude-code',
      writable_paths: ['value.mjs'], acceptance_criteria: ['independent check'], verification_commands: [] }] }, leader);
  return { engine, run: engine.ledger.read(created.id), workspace, data };
}
function submit(f) {
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'worker');task.base = copySnapshot(run.staging, task.workspace);task.attempt = 'worker-attempt';task.state = 'launching';f.engine.ledger.save(run);
  const cap = f.engine.ledger.authorize(f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));f.engine.claim(cap);
  f.engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });f.engine.submit(cap, { summary: 'Ready for independent review.' });
}
function pending(f, input = {}) {
  return pendingActions({ ledger: f.engine.ledger, task: (run, id) => f.engine.task(run, id) }, f.engine.ledger.read(f.run.id), leader, input);
}
// The host event rule under test: progress events never reach reconciliation.
const hostGate = event => isProgressEvent(event.type) ? [] : [event];

test('1000 ordinary progress events stay web-only: zero reminders and zero reconciles', () => {
  for (const type of ['adapter.native_progress', 'adapter.activity', 'adapter.usage', 'file.read', 'file.written',
    'file.deleted', 'session.started', 'session.exited', 'session.observed', 'title.changed', 'heartbeat', 'transport.activity'])
    assert.equal(isProgressEvent(type), true, type);
  assert.equal(isProgressEvent('review.requested'), false);
  assert.equal(isProgressEvent('adapter.error'), false);
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-progress';
  controller.track(runId);
  let reconciles = 0;
  for (let i = 0; i < 1000; i++) {
    if (!hostGate({ run_id: runId, seq: i + 1, type: i % 2 ? 'adapter.native_progress' : 'file.read' }).length) continue;
    reconciles++;
  }
  assert.equal(reconciles, 0, 'progress storms never schedule a reconcile');
  for (let i = 0; i < 1000; i++) controller.sync(runId, [], { revision: i + 1, seq: i + 1 });
  assert.equal(written.length, 0);
  assert.deepEqual(controller.snapshot(), []);
});

test('three internal events produce exactly one handoff reminder and never consume the todo', t => {
  const f = fixture(t);submit(f);
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  controller.track(f.run.id);
  // One reconcile per arriving internal event: task.claimed, artifact.submitted, review.requested.
  const waves = [];
  for (let i = 0; i < 3; i++) waves.push(controller.sync(f.run.id, pending(f), { revision: 3 + i, seq: 10 + i }));
  assert.deepEqual(waves.map(wave => wave.written), [1, 0, 0]);
  assert.equal(written.length, 1);
  assert.equal(written[0].type, 'begin_review');
  assert.equal(written[0].pending_total, 1);
  assert.equal(written[0].handoff_id, pending(f)[0].handoff_id);
  assert.match(written[0].message, /coact_wait/);
  assert.ok(!JSON.stringify(written[0]).includes('summary'), 'notifications carry references, not submission bodies');
  const actions = pending(f);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, 'begin_review', 'the pending handoff is intact after every reminder');
});

test('an unhandled handoff survives failed writes and logging-off, then re-sends', t => {
  const f = fixture(t);submit(f);
  let logging = false;
  const written = [];
  const controller = createNotifications({ write: payload => { if (!logging) return false; written.push(payload); return true; } });
  controller.track(f.run.id);
  const before = f.engine.ledger.read(f.run.id);
  assert.deepEqual(controller.sync(f.run.id, pending(f), { revision: 3 }), { written: 0, suppressed: 0, failed: 1, payloads: [] });
  assert.equal(written.length, 0);
  assert.deepEqual(f.engine.ledger.read(f.run.id), before, 'a failed reminder mutates nothing');
  assert.equal(pending(f)[0].action, 'begin_review', 'the pending handoff is intact');
  logging = true;
  assert.equal(controller.sync(f.run.id, pending(f), { revision: 3 }).written, 1, 're-send once logging returns');
  assert.equal(controller.sync(f.run.id, pending(f), { revision: 3 }).written, 0, 'the same delivery reminds once');
  assert.equal(written.length, 1);
});

test('one immutable delivery reminds once; a new artifact version and own takeover behave distinctly', t => {
  const f = fixture(t);submit(f);
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  controller.track(f.run.id);
  const handoff = pending(f)[0].handoff_id;
  controller.sync(f.run.id, pending(f), {});
  // Own session begins the review: continue_review for the same version is quiet.
  controller.handledHandoff(f.run.id, handoff);
  const run = f.engine.ledger.read(f.run.id);
  run.tasks[0].state = 'reviewing';f.engine.ledger.save(run);
  assert.equal(controller.sync(f.run.id, pending(f), {}).written, 0, 'own review.started does not reverse-remind');
  // A reworked submission is a new immutable delivery and reminds again.
  const next = f.engine.ledger.read(f.run.id);
  next.tasks[0].state = 'review_requested';next.tasks[0].request_id = 'request-v2';
  next.tasks[0].artifacts.push({ digest: 'hash-v2' });f.engine.ledger.save(next);
  assert.notEqual(pending(f)[0].handoff_id, handoff);
  assert.equal(controller.sync(f.run.id, pending(f), {}).written, 1);
  assert.equal(written.length, 2, 'exactly one reminder per immutable delivery');
});

test('a wait-response delivery quiets the same version without consuming the pending handoff', t => {
  const f = fixture(t);submit(f);
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  controller.track(f.run.id);
  const action = pending(f)[0];
  controller.deliver(f.run.id, [action], { status: f.engine.ledger.read(f.run.id).status });
  assert.equal(controller.sync(f.run.id, pending(f), {}).written, 0, 'no duplicate reminder after the response');
  assert.equal(pending(f)[0].handoff_id, action.handoff_id, 'the handoff is still pending');
  // An aborted wait delivers nothing: the reminder returns.
  const controller2 = createNotifications({ write: () => true });
  controller2.track(f.run.id);
  controller2.sync(f.run.id, pending(f), { inFlight: true });
  assert.equal(controller2.sync(f.run.id, pending(f), {}).written, 1, 'a lost response recovers as a reminder');
});

test('delivered reports are recorded, quiet for reminders, and explicit reads still work', async t => {
  const f = fixture(t);
  const run = f.engine.ledger.read(f.run.id);
  run.tasks[0].command = { id: 'command-one' };
  run.tasks[0].reports = [{ id: 'saved-report', command_id: 'command-one', code: 1 }];f.engine.ledger.save(run);
  const controller = createNotifications({ write: () => true });
  controller.track(f.run.id);
  controller.deliveredReport(f.run.id, 'saved-report');
  assert.deepEqual(controller.deliveredReports(f.run.id), ['saved-report']);
  const result = await waitForAction(f.engine, { run_id: f.run.id, command_id: 'command-one',
    handledReports: new Set(controller.deliveredReports(f.run.id)) }, leader);
  assert.equal(result.next_action, 'verification_completed', 'explicit command_id reads still return the report');
  const completed = { action: 'verification_completed', task_id: 'task-0', command_id: 'command-one', report_id: 'saved-report', code: 1 };
  assert.equal(controller.sync(f.run.id, [completed], {}).written, 0, 'an already delivered report stays quiet');
  controller.deliver(f.run.id, [completed], {});
  assert.deepEqual(controller.deliveredReports(f.run.id), ['saved-report'], 'delivering the same report is idempotent');
  // The engine-side interface receives a Set, built from the RPC array form.
  const reports = toHandledReports(['saved-report', 'saved-report', 7, null]);
  assert.ok(reports instanceof Set);
  assert.deepEqual([...reports], ['saved-report']);
  assert.equal(toHandledReports(undefined), null);
});

test('a terminal result delivered by a tool response unsubscribes the run until it reopens', () => {
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-done';
  controller.track(runId);
  controller.deliver(runId, [{ action: 'finished', status: 'completed', result: { integrated: false, delivery: 'patch' },
    details: { section: 'result' } }], { status: 'completed' });
  assert.equal(controller.quiet(runId), true);
  assert.deepEqual(controller.sync(runId, [{ action: 'finished', status: 'completed' }], {}), { written: 0, suppressed: 1, failed: 0, payloads: [] });
  assert.deepEqual(controller.sync(runId, [{ action: 'begin_review', handoff_id: 'late' }], {}), { written: 0, suppressed: 1, failed: 0, payloads: [] });
  controller.observeStatus(runId, 'active');
  assert.equal(controller.quiet(runId), false, 'a retry reopens regular monitoring');
  assert.equal(controller.sync(runId, [{ action: 'begin_review', handoff_id: 'late' }], {}).written, 1);
  assert.equal(written.length, 1);
});

test('a terminal status on a review response unsubscribes without waiting for a delivery', () => {
  // The host observes the run status carried by every review response: the
  // accept that completes the collaboration is itself the final delivery, so
  // no finished reminder may follow it (recordResponse observes it even when
  // the branch also records a handoff or a delivered report).
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-review-accepted';
  controller.track(runId);
  controller.sync(runId, [{ action: 'paused' }], {});
  controller.observeStatus(runId, 'completed');
  assert.equal(controller.quiet(runId), true);
  assert.deepEqual(controller.sync(runId, [{ action: 'finished', status: 'completed', result: { integrated: false, delivery: 'patch' },
    details: { section: 'result' } }], { revision: 9, seq: 20 }),
    { written: 0, suppressed: 1, failed: 0, payloads: [] }, 'no finished reminder after the final review response');
  assert.equal(written.length, 1, 'only the earlier paused reminder was written');
});

test('notifications, waits, background queries and tool calls are counted separately from tokens', t => {
  const controller = createNotifications({ write: () => true });
  const runId = 'run-stats';
  controller.track(runId);
  controller.sync(runId, [{ action: 'paused' }], {});
  controller.sync(runId, [{ action: 'paused' }], {});
  controller.sync(runId, [], {});
  controller.countWait(runId, 'returned');controller.countWait(runId, 'returned');controller.countWait(runId, 'timeouts');
  controller.countBackgroundQuery(runId);controller.countBackgroundQuery(runId);
  controller.countTool(runId, 'coact_wait');controller.countTool(runId, 'coact_wait');controller.countTool(null, 'coact_start');
  const entries = controller.snapshot();
  const runEntry = entries.find(entry => entry.run_id === runId), hostEntry = entries.find(entry => entry.run_id === '_host');
  assert.deepEqual(runEntry.counters.notifications, { generated: 1, written: 1, suppressed: 1, failed: 0 });
  assert.deepEqual(runEntry.counters.waits, { returned: 2, timeouts: 1 });
  assert.equal(runEntry.counters.background_queries, 2);
  assert.deepEqual(runEntry.counters.tool_calls, { coact_wait: 2 });
  assert.deepEqual(hostEntry.counters.tool_calls, { coact_start: 1 });
  assert.doesNotMatch(JSON.stringify(entries), /token/i, 'statistics are call counters, not token estimates');
  // Sanitizing drops anything outside the counter shape before persistence.
  const clean = sanitizeHostCounters({ ...structuredClone(runEntry.counters), tokens: 999, usage: { input: 5 }, extra: true,
    tool_calls: { coact_wait: 3, ['x'.repeat(60)]: 1, bad: -2 } });
  assert.deepEqual(clean.tool_calls, { coact_wait: 3 });
  assert.equal(clean.tokens, undefined);assert.equal(clean.usage, undefined);assert.equal(clean.extra, undefined);
  const root = mkdtempSync(join(tmpdir(), 'coact-host-metrics-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = new Ledger(root);
  try {
    assert.equal(ledger.saveHostMetrics([{ run_id: runId, counters: clean }, { run_id: runId, counters: { notifications: { written: 7 } } }], 'codex:s1'), 2);
    const sessions = ledger.hostMetrics(runId);
    assert.equal(sessions.length, 1, 'each host session replaces its own row');
    assert.deepEqual(sessions[0].notifications, { written: 7 });
    assert.equal(JSON.stringify(sessions).includes('tokens'), false);
    ledger.saveHostMetrics([{ run_id: runId, counters: { tokens: 1 } }], 'codex:s2');
    assert.equal(ledger.hostMetrics(runId).length, 1, 'counter-less payloads are not stored');
    assert.ok(Array.isArray(ledger.efficiency(runId).host));
  } finally { ledger.close(); }
});

test('stale-progress reminders dedup by stable markers, never by the per-minute observation seq', () => {
  // Per-minute observations of one stall produce the same dedup key, so a
  // five-minute alive-stall reminds once; a moved marker means real progress
  // happened and the task went stale again, which is a genuinely new reminder.
  const key = actionKey({ action: 'inspect_progress', observation_seq: 7, task_ids: ['task-0'],
    progress_markers: ['task-0@2026-01-01T00:00:00Z'] });
  assert.equal(key, actionKey({ action: 'inspect_progress', observation_seq: 99, task_ids: ['task-0'],
    progress_markers: ['task-0@2026-01-01T00:00:00Z'] }), 'a new observation of the same stall is the same reminder');
  assert.notEqual(key, actionKey({ action: 'inspect_progress', observation_seq: 8, task_ids: ['task-0'],
    progress_markers: ['task-0@2026-01-01T00:05:00Z'] }), 'a moved marker is a new reminder');
  assert.equal(actionKey({ action: 'inspect_progress', observation_seq: 9 }), 'progress:9');
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-stall';
  controller.track(runId);
  const observation = seq => ({ action: 'inspect_progress', observation_seq: seq, task_ids: ['task-0'],
    progress_markers: ['task-0@T1'] });
  controller.sync(runId, [observation(10)], { revision: 1, seq: 10 });
  controller.sync(runId, [observation(11)], { revision: 2, seq: 11 });
  controller.sync(runId, [observation(12)], { revision: 3, seq: 12 });
  assert.equal(written.length, 1, 'per-minute observations of one stall remind once');
  controller.sync(runId, [{ action: 'inspect_progress', observation_seq: 13, task_ids: ['task-0'],
    progress_markers: ['task-0@T2'] }], { revision: 4, seq: 13 });
  assert.equal(written.length, 2, 'real progress then re-stall reminds again');
  controller.sync(runId, [{ action: 'inspect_progress', observation_seq: 14, task_ids: ['task-0'],
    progress_markers: ['task-0@T2'] }], { revision: 5, seq: 14 });
  assert.equal(written.length, 2, 'the re-stall condition stays quiet across further observations');
});

test('a resume never notifies itself; real pending actions still re-deliver after it', () => {
  // The resume outcome is confirmed by the control response itself, so a
  // leader.resumed event carries no announcement of its own — it only
  // schedules the reconciliation that recovers real pending actions.
  assert.equal(isProgressEvent('leader.resumed'), false, 'a resume still schedules a reconcile');
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-resume';
  controller.track(runId);
  assert.equal(typeof controller.echo, 'undefined', 'the self-echo API is removed, not special-cased');
  assert.deepEqual(controller.sync(runId, [], { revision: 4, seq: 6 }),
    { written: 0, suppressed: 0, failed: 0, payloads: [] }, 'a resume with no pending actions stays quiet');
  assert.equal(controller.sync(runId, [{ action: 'needs_attention', reason: 'review was waiting' }], { revision: 5, seq: 7 }).written, 1,
    'genuinely pending work is re-delivered by the same reconciliation');
  assert.equal(written.length, 1);
  assert.equal(written[0].type, 'needs_attention');
  assert.equal(actionKey({ action: 'begin_review', handoff_id: 'h' }), 'handoff:h');
  assert.equal(isImmutableKey('handoff:h'), true);
  assert.equal(isImmutableKey('paused'), false);
  assert.equal(reviewHandoffId('run', { task_id: 'task-0', request_id: 'r', artifact_hash: 'a' }),
    reviewHandoffId('run', { task_id: 'task-0', request_id: 'r', artifact_hash: 'a' }));
  assert.equal(reviewHandoffId('run', { request_id: 'r', artifact_hash: 'a' }),
    reviewHandoffId('run', { task_id: '$run', request_id: 'r', artifact_hash: 'a' }));
});

test('progress checks are recorded only on actual tool delivery, never on notification writes', () => {
  const written = [];
  const controller = createNotifications({ write: payload => (written.push(payload), true) });
  const runId = 'run-progress-check';
  controller.track(runId);
  assert.deepEqual(controller.handledProgress(runId), []);
  // A reminder about a pending check is not a check.
  controller.sync(runId, [{ action: 'inspect_progress', observation_seq: 7, progress_markers: ['marker-7'],
    details: { tool: 'coact_observe', run_id: runId } }], {});
  assert.equal(written.length, 1);
  assert.deepEqual(controller.handledProgress(runId), [], 'notification writes never count as delivered checks');
  // A tool response delivering the check records its marker; repeat is idempotent.
  controller.deliver(runId, [{ action: 'inspect_progress', observation_seq: 7, progress_markers: ['marker-7'] }], {});
  controller.deliver(runId, [{ action: 'inspect_progress', observation_seq: 7, progress_markers: ['marker-7'] }], {});
  assert.deepEqual(controller.handledProgress(runId), ['marker-7']);
  // Other action kinds never contribute progress markers.
  controller.deliver(runId, [{ action: 'needs_attention', reason: 'x', progress_markers: 'marker-8' }], {});
  assert.deepEqual(controller.handledProgress(runId), ['marker-7']);
  // The recorded markers reach pendingActions as a Set, from the RPC array form.
  const markers = toHandledReports(controller.handledProgress(runId));
  assert.ok(markers instanceof Set);
  assert.deepEqual([...markers], ['marker-7']);
});

test('serveStdio notify returns whether the notification stream was written, never model receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-notify-proto-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = `
    import { serveStdio } from ${JSON.stringify(new URL('../src/runtime/protocol.mjs', import.meta.url).href)};
    const lines = serveStdio({ name: 'probe', tools: [{ name: 'probe', description: 'probe',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } }],
      call: async (name, args) => ({ stream_written: lines.notify(args?.data ?? { probe: true }) }) });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], errors = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { try { messages.push(JSON.parse(line)); } catch {} });
  child.stderr.on('data', part => errors.push(String(part)));
  t.after(() => { child.stdin.end();child.kill('SIGKILL'); });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = `probe-${Math.random()}`, timer = setTimeout(() => reject(new Error(`probe timeout: ${errors.join('')}`)), 5000);
    const poller = setInterval(() => {
      const reply = messages.find(message => message.id === id);
      if (reply) { clearTimeout(timer);clearInterval(poller);resolve(reply.result); }
    }, 10);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const count = () => messages.filter(message => message.method === 'notifications/message').length;
  await call('initialize', { protocolVersion: '2025-03-26' });
  await call('logging/setLevel', { level: 'error' });
  const off = await call('tools/call', { name: 'probe', arguments: {} });
  assert.equal(JSON.parse(off.content[0].text).stream_written, false);
  assert.equal(count(), 0);
  await call('logging/setLevel', { level: 'info' });
  const on = await call('tools/call', { name: 'probe', arguments: {} });
  assert.equal(JSON.parse(on.content[0].text).stream_written, true);
  assert.equal(count(), 1, 'the written notification line is observable on the stream');
  await call('logging/setLevel', { level: 'error' });
  const quiet = await call('tools/call', { name: 'probe', arguments: {} });
  assert.equal(JSON.parse(quiet.content[0].text).stream_written, false);
  assert.equal(count(), 1);
});

test('real stdio host: quiet progress, one handoff per delivery, report ids never watched, metrics on demand', async t => {
  const data = mkdtempSync(join(tmpdir(), 'coact-notify-e2e-'));
  const bounded = (promise, ms = 8000) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);
  let host, hostErrors = [], editor;
  const service = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/service.mjs', import.meta.url))],
    { cwd: '/tmp', env: { ...process.env, COACT_DATA_DIR: data, COACT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const serviceClosed = once(service, 'close');
  let serviceStderr = ''; service.stderr.on('data', part => { serviceStderr += part; });
  t.after(async () => {
    if (host) { host.stdin.end(); host.kill('SIGTERM'); }
    service.kill('SIGTERM');
    await bounded(Promise.all([serviceClosed, host ? once(host, 'close') : Promise.resolve()]));
    editor?.close();
    rmSync(data, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !existsSync(join(data, 'service.json')); i++) await sleep(30);
  if (!existsSync(join(data, 'service.json'))) {
    await bounded(serviceClosed);
    if (/listen[^\n]*(?:EPERM|EACCES)|(?:EPERM|EACCES)[^\n]*listen/i.test(serviceStderr)) {
      t.skip(`service listen forbidden here; requires host verification: ${serviceStderr.slice(0, 200)}`); return;
    }
  }
  assert.ok(existsSync(join(data, 'service.json')), serviceStderr);
  // A stopped fixture contract seeds the service ledger; the run is driven
  // through real RPCs and the real host without invoking any model. A second
  // stopped collaboration is seeded for the browser-stop scenario.
  const workspace = join(data, 'fixture'), workspaceB = join(data, 'fixture-b');
  mkdirSync(workspace);mkdirSync(workspaceB);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspaceB, 'value.mjs'), 'export const value = 1;\n');
  const seeder = new Engine({ dataRoot: join(data, 'seed'), adapters: { available: () => true } });seeder.tick = async () => {};
  const created = seeder.start({ workspace, title: 'Quiet host flow', objective: 'Make value two', request_key: 'notify-e2e',
    writable_paths: ['value.mjs'], acceptance_criteria: ['independent check'], delivery: 'patch' },
    { role: 'leader', agent: 'claude-code', session: 'seed-session' });
  const run = seeder.ledger.read(created.id);run.status = 'attention';run.tasks[0].state = 'failed';
  const createdB = seeder.start({ workspace: workspaceB, title: 'Quiet host stop', objective: 'Make value two', request_key: 'notify-e2e-b',
    writable_paths: ['value.mjs'], acceptance_criteria: ['independent check'], delivery: 'patch' },
    { role: 'leader', agent: 'claude-code', session: 'seed-session' });
  const runB = seeder.ledger.read(createdB.id);runB.status = 'attention';runB.tasks[0].state = 'failed';
  editor = new Ledger(data);editor.create(run, 'notify-e2e');editor.create(runB, 'notify-e2e-b');seeder.ledger.close();
  const runId = run.id, taskId = run.tasks[0].id, runBId = runB.id;

  // This host runs without any installer waiting env, so it exercises the
  // legacy integration: bounded stays the default and nothing pretends an
  // upgrade happened.
  const legacyEnv = { ...process.env, COACT_DATA_DIR: data, COACT_HOST_AGENT: 'claude-code' };
  delete legacyEnv.COACT_HOST_WAIT_MODE;delete legacyEnv.COACT_HOST_TOOL_TIMEOUT_MS;
  host = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/host.mjs', import.meta.url))],
    { cwd: '/tmp', env: legacyEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const notifications = [], replies = new Map();
  let sequence = 0;
  const lines = createInterface({ input: host.stdout });
  lines.on('line', line => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'notifications/message') notifications.push(msg.params);
    if (msg.id !== undefined) replies.get(msg.id)?.(msg);
  });
  host.stderr.on('data', part => hostErrors.push(String(part)));
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}: ${hostErrors.join('')}`)), 20000);
    replies.set(id, msg => { clearTimeout(timer);replies.delete(id);resolve(msg); });
    host.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = (name, args = {}) => send('tools/call', { name, arguments: args });
  const text = reply => JSON.parse(reply.result.content[0].text);
  const countType = type => notifications.filter(n => n.data?.type === type).length;
  const countTypeFor = (rid, type) => notifications.filter(n => n.data?.run_id === rid && n.data?.type === type).length;
  const waitForNotification = async (predicate, ms = 8000) => {
    for (let end = Date.now() + ms; Date.now() < end; await sleep(25)) if (predicate()) return true;
    return predicate();
  };
  const rpc = body => new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST',
      headers: { authorization: 'Bearer ' + readFileSync(join(data, 'host.key'), 'utf8').trim(), 'content-type': 'application/json' } }, res => {
      let body2 = ''; res.on('data', part => { body2 += part; }); res.on('end', () => resolve(JSON.parse(body2))); });
    req.on('error', reject);req.end(JSON.stringify(body));
  });

  await send('initialize', { protocolVersion: '2025-03-26' });
  await send('logging/setLevel', { level: 'info' });
  // Historical observe is pull-only: it lists the run without starting monitoring.
  const listed = text(await call('coact_observe', {}));
  assert.ok(listed.some(entry => entry.id === runId), 'historical observe lists the seeded run');

  // Resuming coordination is confirmed by the control response itself: no
  // self-echo, while the attention handoff still arrives via reconciliation.
  await call('coact_control', { run_id: runId, action: 'resume' });
  await sleep(400);
  assert.equal(countType('leader.resumed'), 0, 'a successful resume never notifies itself');
  assert.ok(await waitForNotification(() => countType('needs_attention') === 1), 'the attention handoff is reconciled from pending actions');

  // A real coact_proxy submission: claim, write, submit through the service.
  const current = editor.read(runId), task = current.tasks[0];
  current.status = 'active';task.workspace = join(run.directory, 'worker');task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = 'worker-attempt';task.state = 'launching';editor.save(current);
  const token = editor.issue(runId, taskId, task.attempt, 'executor', task.executor);
  const worker = body => new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, res => {
      let out = ''; res.on('data', part => { out += part; }); res.on('end', () => resolve(JSON.parse(out))); });
    req.on('error', reject);req.end(JSON.stringify(body));
  });
  assert.equal((await worker({ method: 'worker_get_assignment', params: {}, identity: { role: 'executor' } })).role, 'executor');
  // While the claimed task is simply running there is nothing to hand over: a
  // real bounded wait returns keep_waiting and counts its timeout separately.
  const idle = text(await call('coact_wait', { run_id: runId, wait_ms: 200 }));
  assert.equal(idle.next_action, 'keep_waiting');
  assert.equal((await worker({ method: 'worker_write_file', params: { path: 'value.mjs', content: 'export const value = 2;\n' }, identity: { role: 'executor' } })).saved, true);
  assert.equal((await worker({ method: 'worker_submit', params: { summary: 'Ready for independent review.' }, identity: { role: 'executor' } })).status, 'review_requested');
  // Three internal events (claim, artifact.submitted, review.requested) -> one reminder.
  assert.ok(await waitForNotification(() => countType('begin_review') === 1), 'the new immutable delivery reminds once');
  await sleep(500);
  assert.equal(countType('begin_review'), 1);

  // The wait tool delivers the handoff; a second wait still sees it unconsumed.
  const firstWait = text(await call('coact_wait', { run_id: runId, wait_ms: 3000 }));
  assert.equal(firstWait.next_action, 'begin_review');
  const handoffId = firstWait.actions[0].handoff_id;
  const secondWait = text(await call('coact_wait', { run_id: runId, wait_ms: 0 }));
  assert.equal(secondWait.actions[0].handoff_id, handoffId, 'reading a wait result never consumes the handoff');
  assert.equal(countType('begin_review'), 1, 'delivered actions are not re-reminded');

  // Independent verification: the saved report is delivered by the response and
  // its id is never treated as a run id (no observe RPC, no report-keyed metrics).
  setProjectPermissions(workspace, { full_access: true, expected_revision: 0 }, data);
  const started = text(await call('coact_artifact', { run_id: runId, task_id: taskId, action: 'verify',
    command: [process.execPath, '-e', 'process.exit(0)'], wait_ms: 0, request_key: 'independent-one' }));
  assert.equal(started.status, 'running');
  let report = null;
  for (let i = 0; i < 40 && !report; i++) { await sleep(100);
    const polled = text(await call('coact_artifact', { run_id: runId, task_id: taskId, action: 'verify', command_id: started.command_id }));
    if (polled.id) report = polled;
  }
  assert.ok(report, 'the verification report is saved and readable');
  assert.equal(report.code, 0);
  await sleep(300);
  assert.equal(editor.db.prepare('SELECT COUNT(*) AS n FROM tool_metrics WHERE run_id=?').get(report.id).n, 0,
    'the report id is never used as a run id anywhere');
  assert.equal(editor.db.prepare("SELECT COUNT(*) AS n FROM tool_metrics WHERE tool IN ('observe','wait')").get().n, 0,
    'the host reconciles locally: no background observe RPC and no RPC wait');

  // 1000 ordinary progress events (title.changed) only update the web page.
  const beforeStorm = notifications.length;
  for (let i = 0; i < 1000; i++) await call('coact_control', { run_id: runId, action: 'rename', title: i % 2 ? 'noise-a' : 'noise-b' });
  assert.equal(notifications.length, beforeStorm, '1000 progress events produce zero reminders');
  assert.equal(countType('begin_review'), 1);

  // Metrics are readable on demand and separate writes from model-visible waits.
  await call('coact_wait', { run_id: runId, wait_ms: 0 }); // keep_waiting: flushes counters
  await sleep(400);
  const metrics = await rpc({ method: 'host_metrics', params: { read: true, run_id: runId }, identity: { role: 'leader', agent: 'claude-code', session: 'reader' } });
  assert.ok(Array.isArray(metrics.sessions) && metrics.sessions.length >= 1, 'host statistics are persisted per session');
  const stats = metrics.sessions[0];
  assert.ok(stats.notifications.written >= 2, 'notification writes are counted');
  assert.ok(stats.notifications.suppressed >= 1, 'suppressed reminders are counted');
  assert.ok(stats.waits.returned >= 3 && stats.waits.timeouts >= 1, 'wait returns and timeouts are counted separately');
  assert.ok(stats.background_queries >= 1, 'local background reconciliation is counted');
  assert.ok(stats.tool_calls.coact_control >= 1000 && stats.tool_calls.coact_wait >= 3);
  assert.equal(Object.keys(stats).some(key => /token/i.test(key)), false, 'statistics are not token estimates');

  // The chat takes the handoff it was reminded about: its own begin review is
  // quiet, and accepting the task on the saved report never re-reminds.
  const reviewRef = { run_id: runId, task_id: taskId, request_id: firstWait.actions[0].request_id,
    artifact_hash: firstWait.actions[0].artifact_hash };
  const beforeBegin = notifications.length;
  await call('coact_review', { ...reviewRef, action: 'begin' });
  await sleep(400);
  assert.equal(notifications.length, beforeBegin, 'own review.begin never notifies this chat');
  const taskAccept = await call('coact_review', { ...reviewRef, action: 'accept',
    notes: 'Read the submitted source; the saved independent report passed', evidence: [report.id] });
  assert.ok(!taskAccept.result.isError, taskAccept.result.content?.[0]?.text);

  // Accepting the task opens the combined-result review: a new immutable
  // delivery that reminds exactly once before the chat takes it.
  assert.ok(await waitForNotification(() => countType('begin_review') === 2), 'the combined-result handoff is a new immutable delivery');
  const combined = text(await call('coact_wait', { run_id: runId, wait_ms: 5000 }));
  assert.equal(combined.next_action, 'begin_review');
  assert.equal(combined.actions[0].task_id, '$run');
  const combinedRef = { run_id: runId, request_id: combined.actions[0].request_id, artifact_hash: combined.actions[0].artifact_hash };
  const combinedArtifactRef = { run_id: runId, artifact_hash: combined.actions[0].artifact_hash };
  await call('coact_review', { ...combinedRef, action: 'begin' });
  const startedCombined = text(await call('coact_artifact', { ...combinedArtifactRef, action: 'verify',
    command: [process.execPath, '-e', 'process.exit(0)'], wait_ms: 0, request_key: 'combined-independent' }));
  assert.equal(startedCombined.status, 'running');
  let combinedReport = null;
  for (let i = 0; i < 40 && !combinedReport; i++) { await sleep(100);
    const polled = text(await call('coact_artifact', { ...combinedArtifactRef, action: 'verify', command_id: startedCombined.command_id }));
    if (polled.id) combinedReport = polled;
  }
  assert.ok(combinedReport, 'the combined verification report is saved and readable');
  assert.equal(combinedReport.code, 0);
  const combinedDone = text(await call('coact_wait', { run_id: runId, task_id: '$run', command_id: startedCombined.command_id, wait_ms: 5000 }));
  assert.equal(combinedDone.next_action, 'verification_completed');

  // The final review response itself carries the terminal result: regular
  // monitoring ends with that response and no finished reminder follows it.
  const beforeAccept = notifications.length;
  const acceptedMsg = await call('coact_review', { ...combinedRef, action: 'accept',
    notes: 'Read the combined source and independently executed the required check', evidence: [combinedReport.id] });
  assert.ok(!acceptedMsg.result.isError, acceptedMsg.result.content?.[0]?.text);
  assert.equal(text(acceptedMsg).status, 'completed');
  await sleep(800);
  assert.equal(notifications.length, beforeAccept, 'a completed result already returned by review must stop monitoring without another wait');
  assert.equal(countType('finished'), 0, 'no finished reminder follows the final review response');
  const finalResult = text(await call('coact_wait', { run_id: runId, wait_ms: 0 }));
  assert.equal(finalResult.next_action, 'finished');
  assert.equal(finalResult.status, 'completed', 'the accepted delivery stays readable through wait');
  const quietAfterFinal = notifications.length;
  await sleep(500);
  assert.equal(notifications.length, quietAfterFinal, 'the terminal run stays quiet');

  // A second collaboration is stopped by the user from the browser while the
  // chat is idle: the terminal handoff is reconciled and reminded, then goes
  // quiet once the chat actually receives the finished result through its own
  // wait response.
  await call('coact_control', { run_id: runBId, action: 'resume' });
  assert.ok(await waitForNotification(() => countTypeFor(runBId, 'needs_attention') === 1), 'the second run reconciles its handoff after resume');
  const port = JSON.parse(readFileSync(join(data, 'service.json'), 'utf8')).port, base = `http://127.0.0.1:${port}`;
  const page = await new Promise((resolve, reject) => {
    const req = request(base + '/', { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, res => {
      let body = ''; res.on('data', part => { body += part; }); res.on('end', () => resolve({ headers: res.headers, status: res.statusCode })); });
    req.on('error', reject);req.end();
  });
  const cookie = page.headers['set-cookie'][0].split(';')[0];
  const csrf = (await (await fetch(base + '/api/runs', { headers: { cookie } })).json()).csrf;
  const finishedBefore = countTypeFor(runBId, 'finished');
  const cancelled = await fetch(base + '/api/control', { method: 'POST', headers: { cookie,
    'content-type': 'application/json', origin: base, 'x-coact-csrf': csrf }, body: JSON.stringify({ run_id: runBId, action: 'cancel' }) });
  assert.equal(cancelled.status, 200);
  assert.ok(await waitForNotification(() => countTypeFor(runBId, 'finished') > finishedBefore), 'the terminal handoff is reconciled for an idle chat');
  const done = text(await call('coact_wait', { run_id: runBId }));
  assert.equal(done.next_action, 'finished');assert.equal(done.status, 'cancelled');
  const quietCount = notifications.length;
  await sleep(700);
  assert.equal(notifications.length, quietCount, 'no reminders after the terminal result was delivered');
}, { timeout: 180000 });
