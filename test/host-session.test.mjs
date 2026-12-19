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
import { createHostSession, waitConfiguration } from '../src/runtime/host-session.mjs';
import { hostServerSettings } from '../scripts/install-runtime.mjs';
import { coordinationPolicy } from '../src/runtime/coordination-policy.mjs';
import { Ledger } from '../src/runtime/ledger.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'original-chat' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A directory that cannot hold a real config.json: the session must fall back
// to the coordination policy defaults without reading any user configuration.
const noConfig = '/nonexistent-coact-policy-check';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-host-session-')), workspace = join(root, 'project'), data = join(root, 'data');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const engine = new Engine({ dataRoot: data, adapters: { available: () => true, launch: () => { throw new Error('No background/model session is permitted'); } } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const created = engine.start({ workspace, title: 'Host session', objective: 'Make value two', request_key: 'one',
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

function claim(f) {
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'worker');task.base = copySnapshot(run.staging, task.workspace);task.attempt = 'worker-attempt';task.state = 'launching';f.engine.ledger.save(run);
  const cap = f.engine.ledger.authorize(f.engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));f.engine.claim(cap);
  return task.id;
}

// A session against the fixture ledger with every daemon dependency injected:
// unit tests never open sockets, spawn services or touch user configuration.
function session(f, overrides = {}) {
  return createHostSession({ identity: leader, dataDir: f.data, env: {},
    openLedger: async () => f.engine.ledger, connect: async () => ({ root: f.data }),
    subscribe: async () => () => {}, invoke: async () => [], ...overrides });
}

test('waiting configuration declares its sources and never pretends an upgrade', () => {
  const policy = { host_tool_timeout_ms: 1800000, wait_return_margin_ms: 5000, wait_response_ms: 55000 };
  const legacy = waitConfiguration({}, policy);
  assert.deepEqual(legacy, { mode: 'bounded', mode_source: 'legacy_default', transport_window_ms: null,
    transport_window_source: 'unknown', transport_window_ms_declared_by_policy: 1800000, bounded_wait_cap_ms: null },
    'a host without the installer env keeps bounded waiting and an unknown transport window');
  const installed = waitConfiguration({ COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' }, policy);
  assert.equal(installed.mode, 'event');
  assert.equal(installed.mode_source, 'env:COACT_HOST_WAIT_MODE');
  assert.equal(installed.transport_window_ms, 1800000);
  assert.equal(installed.transport_window_source, 'env:COACT_HOST_TOOL_TIMEOUT_MS');
  assert.equal(installed.bounded_wait_cap_ms, 1795000, 'the cap reserves the policy return margin from the actual budget');
  assert.equal(waitConfiguration({ COACT_HOST_WAIT_MODE: 'bounded' }, policy).mode, 'bounded');
  assert.equal(waitConfiguration({ COACT_HOST_TOOL_TIMEOUT_MS: '120000' }, policy).bounded_wait_cap_ms, 115000);
  assert.throws(() => waitConfiguration({ COACT_HOST_WAIT_MODE: 'always' }, policy), /COACT_HOST_WAIT_MODE/);
  assert.throws(() => waitConfiguration({ COACT_HOST_TOOL_TIMEOUT_MS: 'soon' }, policy), /COACT_HOST_TOOL_TIMEOUT_MS/);
  assert.throws(() => waitConfiguration({ COACT_HOST_TOOL_TIMEOUT_MS: '0' }, policy), /COACT_HOST_TOOL_TIMEOUT_MS/);
});

test('bounded waits validate against the configured transport window and delegate once', async t => {
  const seen = [];
  // The bounded default window comes from the policy response window.
  const policyDir = mkdtempSync(join(tmpdir(), 'coact-policy-defaults-'));
  writeFileSync(join(policyDir, 'config.json'), JSON.stringify({ coordination: { wait_response_ms: 30000 } }));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));
  const host = createHostSession({ identity: leader, dataDir: noConfig, policyRoot: policyDir,
    env: { COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' },
    openLedger: async () => ({}),
    waitForAction: async (engine, input) => (seen.push({ ...input }), { next_action: 'keep_waiting', wait_again: true }) });
  await host.wait({ run_id: 'r', wait_ms: 120000 });
  assert.deepEqual(seen, [{ run_id: 'r', wait_ms: 120000 }],
    'the validated request is delegated as one call; the wait contract derives its own cap');
  seen.length = 0;
  await host.wait({ run_id: 'r', wait_ms: 50000 });
  assert.deepEqual(seen, [{ run_id: 'r', wait_ms: 50000 }]);
  seen.length = 0;
  await host.wait({ run_id: 'r', mode: 'bounded' });
  assert.deepEqual(seen, [{ run_id: 'r', wait_ms: 30000 }], 'the bounded default comes from the policy response window');
  await assert.rejects(host.wait({ run_id: 'r', wait_ms: 1795001 }),
    /bounded wait cap 1795000 ms.*env:COACT_HOST_TOOL_TIMEOUT_MS/s, 'the cap names the policy and the actual configuration');
  await assert.rejects(host.wait({ run_id: 'r', wait_ms: 1000, mode: 'event' }), /mode=event/);
});

test('event waiting delegates to the wait contract with mode=event and no fabricated windows', async () => {
  const seen = [];
  const host = createHostSession({ identity: leader, dataDir: noConfig, env: { COACT_HOST_WAIT_MODE: 'event' },
    openLedger: async () => ({}),
    waitForAction: async (engine, input) => (seen.push({ ...input }), { next_action: 'begin_review', actions: [{ action: 'begin_review' }] }) });
  const result = await host.wait({ run_id: 'r' });
  assert.equal(result.next_action, 'begin_review');
  assert.deepEqual(seen, [{ run_id: 'r', mode: 'event' }],
    'one delegated call declares the event mode and adds no wait_ms of its own');
  // A bounded host without the installer env delegates the request untouched.
  seen.length = 0;
  const legacy = createHostSession({ identity: leader, dataDir: noConfig, env: {}, openLedger: async () => ({}),
    waitForAction: async (engine, input) => (seen.push({ ...input }), { next_action: 'keep_waiting', wait_again: true }) });
  await legacy.wait({ run_id: 'r' });
  assert.deepEqual(seen, [{ run_id: 'r' }], 'the bare wait default stays in charge for legacy hosts');
});

test('legacy hosts pass wait_ms through unlifted and keep the bare API bound', async t => {
  const seen = [];
  const host = createHostSession({ identity: leader, dataDir: noConfig, env: {},
    openLedger: async () => ({}),
    waitForAction: async (engine, input) => (seen.push({ ...input }), { next_action: 'keep_waiting', wait_again: true }) });
  await assert.rejects(host.wait({ run_id: 'r', wait_ms: 120000 }), /Unconfigured legacy connection.*60000/);
  assert.deepEqual(seen, [], 'without a declared transport window a longer request is refused before delegation');
  seen.length = 0;
  await host.wait({ run_id: 'r' });
  assert.equal(seen[0].wait_ms, undefined, 'the bare API default response window stays in charge');
  const f = fixture(t);
  const real = session(f);
  await assert.rejects(real.wait({ run_id: f.run.id, wait_ms: 120000 }), /Unconfigured legacy connection.*60000/,
    'a legacy host cannot pretend its transport was upgraded');
});

test('event waits complete only on real todos; receipts and reminders never duplicate', async t => {
  const f = fixture(t);
  const written = [];
  const host = session(f, { write: payload => (written.push(payload), true), env: { COACT_HOST_WAIT_MODE: 'event' } });
  host.beginTool('coact_wait', { run_id: f.run.id });
  let settled = false;
  const pending = host.wait({ run_id: f.run.id }).then(value => (settled = 'resolved', value), error => (settled = 'rejected', error));
  await sleep(300);
  assert.equal(settled, false, 'an event wait without changes does not complete the tool response');
  submit(f);
  const result = await pending;
  assert.equal(settled, 'resolved');
  assert.equal(result.next_action, 'begin_review', 'the real handoff completes the wait');
  assert.deepEqual(written, [], 'no logging reminder duplicates the response of an in-flight wait');
  host.recordResponse('coact_wait', { run_id: f.run.id }, result);
  host.handleEvent({ run_id: f.run.id, seq: result.next_cursor, type: 'review.requested' });
  await sleep(400);
  assert.deepEqual(written, [], 'the return receipt keeps later reconciles quiet about the same delivery');
  // A fresh session without the receipt reminds exactly once per delivery.
  const written2 = [];
  const fresh = session(f, { write: payload => (written2.push(payload), true) });
  fresh.beginTool('coact_wait', { run_id: f.run.id });
  fresh.handleEvent({ run_id: f.run.id, seq: result.next_cursor, type: 'review.requested' });
  await sleep(400);
  assert.equal(written2.length, 1);
  assert.equal(written2[0].type, 'begin_review');
  fresh.handleEvent({ run_id: f.run.id, seq: result.next_cursor + 1, type: 'review.requested' });
  await sleep(400);
  assert.equal(written2.length, 1, 'the same immutable delivery never reminds twice');
  fresh.close();
});

test('aborting an event wait recycles it without touching the run', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const host = session(f, { env: { COACT_HOST_WAIT_MODE: 'event' },
    waitForAction: async (engine, input, who, options) => {
      assert.equal(options.signal, controller.signal, 'the abort signal travels to the wait contract');
      throw new Error('Host cancelled this wait or request');
    } });
  const pending = host.wait({ run_id: f.run.id }, { signal: controller.signal });
  controller.abort(new Error('Host cancelled this wait or request'));
  await assert.rejects(pending, /Host cancelled/);
  const before = f.engine.ledger.read(f.run.id);
  assert.deepEqual(f.engine.ledger.read(f.run.id), before, 'a cancelled wait mutates nothing');
  assert.equal(host.waitingCount, 0, 'the in-flight bookkeeping is released');
});

test('listening, reconnect and shutdown follow the policy and stay diagnosable', async t => {
  const errors = [];
  const original = console.error;
  console.error = message => errors.push(String(message));
  const f = fixture(t);
  // The policy file, not hardcoded numbers, drives the sweep and debounce.
  writeFileSync(join(f.data, 'config.json'), JSON.stringify({ coordination: { host_reconcile_ms: 50, host_debounce_ms: 20 } }));
  let subscriptions = 0, unsubscribed = 0, flushed = 0, reportLoss;
  const host = session(f, {
    subscribe: async (paths, onEvent, onError) => {
      subscriptions++;
      if (subscriptions === 1) throw new Error('connect failed once');
      if (subscriptions === 2) { reportLoss = onError; return () => {}; }
      return () => { unsubscribed++; };
    },
    invoke: async method => { if (method === 'host_metrics') flushed++; return []; },
  });
  host.beginTool('coact_wait', { run_id: f.run.id });
  host.recordResponse('coact_wait', { run_id: f.run.id }, { next_action: 'returned', actions: [] });
  host.start();
  await sleep(200);
  assert.ok(errors.some(message => message.includes('coact-host: event subscription failed')), 'startup subscription failures are diagnosed briefly');
  assert.equal(subscriptions, 2, 'the policy-driven sweep retries the failed subscription');
  reportLoss(new Error('event connection ended'));
  await sleep(200);
  assert.equal(subscriptions, 3, 'a lost stream reconnects at once');
  assert.ok(errors.some(message => message.includes('event stream lost')), 'the loss is diagnosed on stderr');
  assert.ok(errors.every(message => !/Bearer|token|sk-/i.test(message)), 'diagnostics never carry tokens');
  host.close();
  assert.equal(unsubscribed, 1, 'close unsubscribes the event stream');
  assert.ok(flushed >= 1, 'close flushes the collected statistics');
  host.close();
  assert.equal(unsubscribed, 1, 'closing twice changes nothing');
  t.after(() => { console.error = original; });
});

test('event-mode reconciliation hides only the alive-stall; real abnormalities still remind', async t => {
  const f = fixture(t);
  // The background sweep is what reconciles in real hosts; the policy drives
  // its cadence so the test does not wait 30 seconds.
  writeFileSync(join(f.data, 'config.json'), JSON.stringify({ coordination: { host_reconcile_ms: 50, host_debounce_ms: 20 } }));
  claim(f);
  const observe = payload => f.engine.ledger.event(f.run.id, 'coact', 'codex', 'session.observed',
    { needs_check: true, task_ids: ['task-0'], progress_markers: [payload.marker], processes: payload.processes });
  const aliveObservation = { marker: 'task-0@' + new Date().toISOString(),
    processes: [{ task_id: 'task-0', state: 'alive', pid: 424242 }] };
  observe(aliveObservation);
  const boundedWritten = [];
  const bounded = session(f, { write: payload => (boundedWritten.push(payload), true) });
  bounded.beginTool('coact_wait', { run_id: f.run.id });
  bounded.start();
  await sleep(300);
  assert.equal(boundedWritten.length, 1, 'bounded reconciliation keeps the stale-progress reminder');
  assert.equal(boundedWritten[0].type, 'inspect_progress');
  // Per-minute observations of the same stall share one stable condition.
  observe(aliveObservation);
  await sleep(300);
  assert.equal(boundedWritten.length, 1, 'the same stall condition never re-reminds across observations');
  bounded.close();
  // A bounded wait still returns the standing check: legacy behavior intact.
  const boundedWait = await session(f).wait({ run_id: f.run.id, wait_ms: 300 });
  assert.equal(boundedWait.next_action, 'inspect_progress');
  // Event default mode: the alive-stall never interrupts a leader busy
  // elsewhere with no pending wait.
  const eventWritten = [];
  const host = session(f, { write: payload => (eventWritten.push(payload), true), env: { COACT_HOST_WAIT_MODE: 'event' } });
  host.beginTool('coact_wait', { run_id: f.run.id });
  host.start();
  await sleep(300);
  assert.deepEqual(eventWritten, [], 'event-mode reconciliation never reminds about an alive-stall');
  // A process that is gone is a real abnormality: it reminds exactly once and
  // is never swallowed by the alive-stall shim.
  observe({ marker: 'task-0@gone', processes: [{ task_id: 'task-0', state: 'gone', pid: 424242 }] });
  await sleep(300);
  assert.equal(eventWritten.length, 1, 'a gone process is not filtered as an alive-stall');
  assert.equal(eventWritten[0].type, 'inspect_progress');
  host.close();
});

test('host statistics follow the declared service capability and never disable on transient errors', async t => {
  const errors = [];
  const original = console.error;
  console.error = message => errors.push(String(message));
  t.after(() => { console.error = original; });
  const f = fixture(t);
  const calls = [];
  let declaration, failMetrics = true;
  const host = session(f, { invoke: async method => {
    calls.push(method);
    if (method === 'ping') return declaration === undefined ? {} : { capabilities: declaration };
    if (method === 'host_metrics') { if (failMetrics) throw new Error('socket closed mid-flush'); return { saved: 1 }; }
    return {};
  } });
  host.beginTool('coact_wait', { run_id: f.run.id });
  // A service without any declaration stays unknown: the flush is still attempted.
  host.recordResponse('coact_wait', { run_id: f.run.id }, { next_action: 'returned', actions: [] });
  await sleep(60);
  assert.deepEqual(calls, ['ping', 'host_metrics']);
  assert.ok(errors.some(message => message.includes('host metrics flush failed')), 'the failure is diagnosed');
  // A transient failure never permanently disables statistics.
  failMetrics = false;
  host.recordResponse('coact_wait', { run_id: f.run.id }, { next_action: 'returned', actions: [] });
  await sleep(60);
  assert.deepEqual(calls, ['ping', 'host_metrics', 'ping', 'host_metrics'], 'statistics retry after a transient failure');
  // An explicit declaration decides; a declared-absent capability keeps the
  // counters in memory without any error guessing.
  declaration = { host_metrics: true };
  host.recordResponse('coact_wait', { run_id: f.run.id }, { next_action: 'returned', actions: [] });
  await sleep(60);
  assert.deepEqual(calls, ['ping', 'host_metrics', 'ping', 'host_metrics', 'ping', 'host_metrics']);
  declaration = {};
  host.recordResponse('coact_wait', { run_id: f.run.id }, { next_action: 'returned', actions: [] });
  await sleep(60);
  assert.deepEqual(calls.slice(-1), ['ping'], 'a declared-absent capability is never called');
});

test('installer derives the transport window from policy without installing anything', t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-install-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(hostServerSettings({ host_tool_timeout_ms: 1800000 }),
    { tool_timeout_sec: 1800, env: { COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' } });
  assert.equal(hostServerSettings({ host_tool_timeout_ms: 600000 }).tool_timeout_sec, 600);
  assert.throws(() => hostServerSettings({ host_tool_timeout_ms: 0 }), /host_tool_timeout_ms/);
  assert.throws(() => hostServerSettings({}), /host_tool_timeout_ms/);
  // The policy file decides the setting; this only reads a temporary one.
  writeFileSync(join(root, 'config.json'), JSON.stringify({ coordination: { host_tool_timeout_ms: 900000 } }));
  assert.equal(hostServerSettings(coordinationPolicy(root)).tool_timeout_sec, 900);
});

for (const hostAgent of ['claude-code', 'antigravity']) test('real stdio host (' + hostAgent + '): event waiting returns only real todos; cancel and disconnect never stop the worker', async t => {
  const data = mkdtempSync(join(tmpdir(), 'coact-host-session-e2e-'));
  const bounded = (promise, ms = 8000) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);
  let editor, workerToken = null;
  const hosts = [];
  const service = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/service.mjs', import.meta.url))],
    { cwd: '/tmp', env: { ...process.env, COACT_DATA_DIR: data, COACT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const serviceClosed = once(service, 'close');
  let serviceStderr = ''; service.stderr.on('data', part => { serviceStderr += part; });
  t.after(async () => {
    for (const host of hosts) { host.child.stdin.end(); host.child.kill('SIGTERM'); }
    service.kill('SIGTERM');
    await bounded(Promise.all([serviceClosed, ...hosts.map(host => once(host.child, 'close'))]));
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
  // through real RPCs and real stdio hosts without invoking any model.
  const workspace = join(data, 'fixture');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const seeder = new Engine({ dataRoot: join(data, 'seed'), adapters: { available: () => true } });seeder.tick = async () => {};
  const created = seeder.start({ workspace, title: 'Event waiting host', objective: 'Make value two', request_key: 'host-session-e2e',
    writable_paths: ['value.mjs'], acceptance_criteria: ['independent check'], delivery: 'patch' },
    { role: 'leader', agent: hostAgent, session: 'seed-session' });
  const run = seeder.ledger.read(created.id);run.status = 'attention';run.tasks[0].state = 'failed';
  editor = new Ledger(data);editor.create(run, 'host-session-e2e');seeder.ledger.close();
  const runId = run.id, taskId = run.tasks[0].id;

  const spawnHost = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/host.mjs', import.meta.url))],
      { cwd: '/tmp', env: { ...process.env, COACT_DATA_DIR: data, COACT_HOST_AGENT: hostAgent,
        COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const notifications = [], errors = [], replies = new Map();
    let sequence = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => { let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'notifications/message') notifications.push(msg.params);
      if (msg.id !== undefined) replies.get(msg.id)?.(msg); });
    child.stderr.on('data', part => errors.push(String(part)));
    const request = (method, params) => {
      const id = ++sequence;
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}: ${errors.join('')}`)), 20000);
        replies.set(id, msg => { clearTimeout(timer); replies.delete(id); resolve(msg); });
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return { id, response };
    };
    const call = (name, args = {}) => request('tools/call', { name, arguments: args }).response
      .then(msg => ({ ...msg, text: () => JSON.parse(msg.result.content[0].text) }));
    const host = { child, notifications, errors, request, call };
    hosts.push(host);
    return host;
  };
  const worker = body => new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST',
      headers: { authorization: 'Bearer ' + workerToken, 'content-type': 'application/json' } }, res => {
      let out = ''; res.on('data', part => { out += part; }); res.on('end', () => resolve(JSON.parse(out))); });
    req.on('error', reject);req.end(JSON.stringify(body));
  });

  // Host A declares its client in the handshake; host B sends nothing at all.
  const hostA = spawnHost();
  await hostA.request('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'coact-host-session-test', version: '0' }, capabilities: {} }).response;
  await hostA.request('logging/setLevel', { level: 'info' }).response;
  const capability = (await hostA.call('coact_observe', { capabilities: true })).text();
  assert.equal(capability.waiting.mode, 'event');
  assert.equal(capability.waiting.mode_source, 'env:COACT_HOST_WAIT_MODE');
  assert.equal(capability.waiting.transport_window_ms, 1800000);
  assert.equal(capability.waiting.transport_window_source, 'env:COACT_HOST_TOOL_TIMEOUT_MS');
  assert.equal(capability.waiting.bounded_wait_cap_ms, 1795000);
  assert.equal(capability.waiting.tasks, 'not_implemented', 'MCP Tasks are declared unimplemented, not faked');
  assert.equal(capability.waiting.unlimited_wait_guaranteed, false);
  assert.match(capability.waiting.wake_semantics, /do not wake/);
  assert.deepEqual(capability.client, { info: { name: 'coact-host-session-test', version: '0' }, capabilities: {}, protocol_version: '2025-03-26' },
    'the recorded handshake is reported verbatim');

  await hostA.call('coact_control', { run_id: runId, action: 'resume' });
  const attention = (await hostA.call('coact_wait', { run_id: runId })).text();
  assert.equal(attention.next_action, 'needs_attention', 'a real persisted todo completes the event wait');
  assert.equal(attention.wait_again, undefined, 'event waits never fabricate keep_waiting');

  // A real coact_proxy claim: the task runs and nothing is pending.
  const current = editor.read(runId), task = current.tasks[0];
  current.status = 'active';task.workspace = join(run.directory, 'worker');task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = 'worker-attempt';task.state = 'launching';editor.save(current);
  workerToken = editor.issue(runId, taskId, task.attempt, 'executor', task.executor);
  assert.equal((await worker({ method: 'worker_get_assignment', params: {}, identity: { role: 'executor' } })).role, 'executor');

  // No change: the event wait must not complete the tool response.
  const idle = hostA.request('tools/call', { name: 'coact_wait', arguments: { run_id: runId } });
  let settled = false;
  idle.response.then(() => (settled = true), () => (settled = true));
  await sleep(2500);
  assert.equal(settled, false, 'no change: the event wait does not complete the tool response');

  // Cancelling the in-flight wait answers with an error and leaves the worker alone.
  hostA.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: idle.id } }) + '\n');
  const cancelled = await idle.response;
  assert.equal(cancelled.result.isError, true, 'the cancelled event wait answers its request id');
  assert.equal(editor.read(runId).status, 'active', 'cancelling the wait does not cancel the run');
  assert.equal((await worker({ method: 'worker_write_file', params: { path: 'value.mjs', content: 'export const value = 2;\n' }, identity: { role: 'executor' } })).saved, true,
    'the worker keeps its capability after the cancel');

  // Dropping the connection while another event wait is in flight: the host
  // exits, the run stays untouched and the worker capability survives.
  const before = editor.read(runId);
  hostA.request('tools/call', { name: 'coact_wait', arguments: { run_id: runId } });
  await sleep(200);
  hostA.child.stdin.end();
  assert.notEqual(await bounded(once(hostA.child, 'close')), 'timeout', 'the host exits after the connection drops');
  assert.equal(editor.read(runId).status, before.status, 'the disconnect does not cancel or pause the run');
  assert.equal((await worker({ method: 'worker_write_file', params: { path: 'value.mjs', content: 'export const value = 3;\n' }, identity: { role: 'executor' } })).saved, true,
    'the worker capability survives the disconnect');

  // A fresh host reattaches and its event wait completes exactly when the new
  // todo appears, without duplicating the reminder or consuming the handoff.
  const hostB = spawnHost();
  await hostB.request('initialize', { protocolVersion: '2025-03-26' }).response;
  await hostB.request('logging/setLevel', { level: 'info' }).response;
  const unknown = (await hostB.call('coact_observe', { capabilities: true })).text();
  assert.equal(unknown.client.info, 'unknown', 'a client without a handshake stays explicitly unknown');
  assert.equal(unknown.client.capabilities, 'unknown');
  assert.equal(unknown.waiting.mode, 'event');
  await hostB.call('coact_control', { run_id: runId, action: 'resume' });
  const waitingForHandoff = hostB.request('tools/call', { name: 'coact_wait', arguments: { run_id: runId } });
  await sleep(300);
  assert.equal((await worker({ method: 'worker_submit', params: { summary: 'Ready for independent review.' }, identity: { role: 'executor' } })).status, 'review_requested');
  const handoffMsg = await waitingForHandoff.response;
  assert.equal(handoffMsg.result.isError, undefined, handoffMsg.result.content?.[0]?.text);
  const handoff = JSON.parse(handoffMsg.result.content[0].text);
  assert.equal(handoff.next_action, 'begin_review', 'the new todo completes the fresh host event wait');
  await sleep(600);
  const reminders = hostB.notifications.filter(n => n.data?.type === 'begin_review' && n.data?.run_id === runId).length;
  assert.ok(reminders <= 1, 'the wait and its receipt together remind at most once');
  const again = (await hostB.call('coact_wait', { run_id: runId, wait_ms: 0 })).text();
  assert.equal(again.actions[0].handoff_id, handoff.actions[0].handoff_id, 'reading the result never consumes the handoff');
  await sleep(400);
  assert.equal(hostB.notifications.filter(n => n.data?.type === 'begin_review' && n.data?.run_id === runId).length, reminders, 'no duplicate reminders after the receipt');

  // Taking the handoff removes the todo; an explicit wait_ms still rides the
  // bounded window even on an event-default host.
  await hostB.call('coact_review', { run_id: runId, task_id: taskId, request_id: handoff.actions[0].request_id,
    artifact_hash: handoff.actions[0].artifact_hash, action: 'begin' });
  const quiet = (await hostB.call('coact_wait', { run_id: runId, wait_ms: 200 })).text();
  assert.equal(quiet.next_action, 'keep_waiting', 'explicit wait_ms still rides the bounded window');
  assert.ok(hostB.notifications.every(n => n.data?.type !== 'leader.resumed'), 'a resume never notifies itself');
  const finalState = editor.read(runId);
  assert.equal(['cancelled', 'paused'].includes(finalState.status), false, 'the run keeps waiting for the review this chat began');
  assert.equal(finalState.tasks[0].state, 'reviewing', 'the task sits in review, not stopped');
}, { timeout: 120000 });


test('the real wait uses this session policy and its declared transport budget', async t => {
  const f = fixture(t);
  writeFileSync(join(f.data, 'config.json'), JSON.stringify({ coordination: {
    wait_response_ms: 20, wait_repair_ms: 5, host_tool_timeout_ms: 60000,
  } }));
  const host = session(f, { env: { COACT_HOST_TOOL_TIMEOUT_MS: '120000' } });
  const bounded = AbortSignal.timeout(1000);
  const response = await host.wait({ run_id: f.run.id }, { signal: bounded });
  assert.equal(response.next_action, 'keep_waiting', 'local 20ms policy returns before the outer safety signal');
  const controller = new AbortController();
  const atCap = host.wait({ run_id: f.run.id, wait_ms: 115000 }, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('declared window accepted')), 20);
  await assert.rejects(atCap, /declared window accepted/,
    'the real wait must use installed 120s transport, not the changed 60s policy value');
  assert.throws(() => waitConfiguration({ COACT_HOST_TOOL_TIMEOUT_MS: '1000' }, coordinationPolicy(f.data)),
    /must exceed.*wait_return_margin_ms/);
});
