// Coordination policy: the single trusted configuration for wait/monitoring
// thresholds. These tests verify the defaults, the illegal-value validation,
// the host timeout/margin relationship on the MERGED policy (defaults and user
// overrides alike), and that the engine and adapters actually FOLLOW the
// configured values (wiring, not just the loader).
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { Adapters, processStamp } from '../src/runtime/adapters.mjs';
import { NATIVE_EXECUTION, PROXY_EXECUTION } from '../src/runtime/native-execution.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { COORDINATION_DEFAULTS, coordinationPolicy } from '../src/runtime/coordination-policy.mjs';

function root(t, coordination, raw = false) {
  const root = mkdtempSync(join(tmpdir(), 'coact-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (coordination !== undefined)
    writeFileSync(join(root, 'config.json'), raw ? coordination : JSON.stringify({ coordination }), 'utf8');
  return root;
}

test('a data root without config.json yields the documented defaults, as a fresh copy per call', t => {
  const first = coordinationPolicy(root(t, undefined));
  assert.deepEqual(first, COORDINATION_DEFAULTS);
  first.wait_response_ms = 1;
  assert.equal(coordinationPolicy(root(t, undefined)).wait_response_ms, COORDINATION_DEFAULTS.wait_response_ms,
    'mutating one returned policy never corrupts the frozen defaults or the next read');
  assert.equal(Object.isFrozen(COORDINATION_DEFAULTS), true);
});

test('a trusted coordination override changes only its own field and keeps the remaining defaults', t => {
  const policy = coordinationPolicy(root(t, { progress_stale_ms: 123456, host_reconcile_ms: 4321 }));
  assert.equal(policy.progress_stale_ms, 123456);
  assert.equal(policy.host_reconcile_ms, 4321);
  const rest = { ...policy, progress_stale_ms: COORDINATION_DEFAULTS.progress_stale_ms, host_reconcile_ms: COORDINATION_DEFAULTS.host_reconcile_ms };
  assert.deepEqual(rest, COORDINATION_DEFAULTS);
});

test('a legal custom wait relationship is accepted even when every field is overridden', t => {
  const policy = coordinationPolicy(root(t, {
    host_tool_timeout_ms: 70000, wait_response_ms: 60000, wait_return_margin_ms: 5000,
  }));
  assert.equal(policy.host_tool_timeout_ms, 70000);
  assert.ok(policy.wait_response_ms <= policy.host_tool_timeout_ms - policy.wait_return_margin_ms,
    'the custom values keep one full wait window plus its margin inside the host tool timeout');
});

test('a wait window exactly equal to timeout minus margin is the accepted boundary', t => {
  const policy = coordinationPolicy(root(t, {
    host_tool_timeout_ms: 65000, wait_response_ms: 60000, wait_return_margin_ms: 5000,
  }));
  assert.equal(policy.wait_response_ms, policy.host_tool_timeout_ms - policy.wait_return_margin_ms,
    'equality leaves the wait returning exactly inside the timeout, so it is legal');
});

for (const [label, coordination, pattern] of [
  ['timeout shorter than margin', { host_tool_timeout_ms: 1000, wait_return_margin_ms: 5000 }, /host_tool_timeout_ms.*greater than wait_return_margin_ms/],
  ['timeout equal to margin', { host_tool_timeout_ms: 5000, wait_return_margin_ms: 5000 }, /host_tool_timeout_ms.*greater than wait_return_margin_ms/],
  ['default wait exceeds a shrunken timeout window', { host_tool_timeout_ms: 58000 }, /wait_response_ms.*must not exceed host_tool_timeout_ms - wait_return_margin_ms/],
  ['custom wait exceeds the custom timeout window', { host_tool_timeout_ms: 60000, wait_response_ms: 56000, wait_return_margin_ms: 5000 }, /wait_response_ms.*must not exceed host_tool_timeout_ms - wait_return_margin_ms/],
]) test(`a merged policy that breaks the wait relationship is rejected: ${label}`, t => {
  assert.throws(() => coordinationPolicy(root(t, coordination)), pattern);
});

for (const source of ['"just a string"', '[1,2,3]', '42', 'true', 'null']) test(`a config.json whose outer layer is ${source} is rejected, never silently defaulted`, t => {
  assert.throws(() => coordinationPolicy(root(t, source, true)), /config\.json must be a JSON object/);
});

test('an explicit coordination:null is malformed, not a request for the defaults', t => {
  assert.throws(() => coordinationPolicy(root(t, '{ "coordination": null }', true)), /coordination must be an object/);
});

test('the host tool timeout covers the wait window with its return margin; stale threshold is coarser than the observation cadence', () => {
  const policy = COORDINATION_DEFAULTS;
  // A host tool call may outlive one full wait response: the wait must return
  // (with its margin to deliver the result) well inside the tool timeout.
  assert.ok(policy.host_tool_timeout_ms > policy.wait_response_ms + policy.wait_return_margin_ms,
    `host_tool_timeout_ms ${policy.host_tool_timeout_ms} must exceed wait_response_ms + wait_return_margin_ms ${policy.wait_response_ms + policy.wait_return_margin_ms}`);
  // One full wait plus its return margin stays inside the 60s wait_ms protocol bound.
  assert.ok(policy.wait_response_ms + policy.wait_return_margin_ms <= 60000);
  // Staleness can only be observed by observations that are strictly finer.
  assert.ok(policy.progress_stale_ms > policy.progress_observation_ms);
});

for (const [label, coordination, pattern] of [
  ['unknown field', { no_such_window_ms: 1000 }, /Unknown coordination policy: no_such_window_ms/],
  ['zero wait', { wait_response_ms: 0 }, /coordination\.wait_response_ms must be a positive integer/],
  ['negative cadence', { host_reconcile_ms: -5 }, /coordination\.host_reconcile_ms must be a positive integer/],
  ['fractional cadence', { native_progress_ms: 1.5 }, /coordination\.native_progress_ms must be a positive integer/],
  ['non-numeric cadence', { host_debounce_ms: '200' }, /coordination\.host_debounce_ms must be a positive integer/],
  ['array coordination', ['wait_response_ms'], /coordination must be an object/],
  ['string coordination', 'fast', /coordination must be an object/],
]) test(`illegal coordination config is rejected with a precise error: ${label}`, t => {
  assert.throws(() => coordinationPolicy(root(t, coordination)), pattern);
});

test('an unreadable config.json is a loud failure, never silently-defaulted coordination', t => {
  const broken = root(t, '{ "coordination": ', true);
  assert.throws(() => coordinationPolicy(broken), /Cannot read Coact coordination policy/);
});

// ---- Engine wiring ---------------------------------------------------------

const leader = { role: 'leader', agent: 'codex', session: 'policy-fixture' };
function engineFixture(t, coordination) {
  const base = mkdtempSync(join(tmpdir(), 'coact-policy-engine-')), dataRoot = join(base, 'data'), workspace = join(base, 'project');
  mkdirSync(dataRoot); mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  if (coordination !== undefined) writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ coordination }), 'utf8');
  const engine = new Engine({ dataRoot, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const run = engine.start({ workspace, objective: 'Policy wiring fixture', request_key: 'policy', executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['value is two'], verification_commands: [] }, leader);
  return { base, dataRoot, engine, run };
}

function liveStaleTask(t, f) {
  // Liveness needs real process stamps (/bin/ps); without them this scenario
  // is skipped honestly as pending host-level verification, never a pass.
  const stamp = processStamp(process.pid);
  if (!stamp) { t.skip('Process stamps unavailable; liveness-based stale monitoring requires host-level verification'); return false; }
  const current = f.engine.ledger.read(f.run.id);
  current.tasks[0].worker = { pid: process.pid, stamp, role: 'executor' };
  f.engine.ledger.save(current);
  // The task's last substantive event is ten minutes old: far beyond any
  // configured small threshold, far inside a deliberately large one.
  f.engine.ledger.db.prepare("UPDATE timeline SET at=? WHERE type='task.assigned' AND json_extract(payload,'$.task_id')=?")
    .run(new Date(Date.now() - 10 * 60000).toISOString(), current.tasks[0].id);
  return true;
}

test('public monitoring follows the configured host reconcile cadence and stale threshold, not hardcoded values', t => {
  const f = engineFixture(t, { host_reconcile_ms: 1234, progress_stale_ms: 3600000 });
  if (!liveStaleTask(t, f)) return;
  const first = f.engine.publicRun(f.engine.ledger.read(f.run.id)).monitoring;
  assert.equal(first.poll_after_ms, 1234, 'the advised poll cadence is the configured host reconcile interval');
  assert.equal(first.needs_check, false, 'a ten-minute-old task is NOT stale under a configured one-hour threshold (the hardcoded five minutes would flag it)');
  assert.equal(first.execution_time_limit, null, 'monitoring never introduces an execution deadline');
  writeFileSync(join(f.dataRoot, 'config.json'), JSON.stringify({ coordination: { host_reconcile_ms: 1234, progress_stale_ms: 1000 } }), 'utf8');
  const second = f.engine.publicRun(f.engine.ledger.read(f.run.id)).monitoring;
  assert.equal(second.needs_check, true, 'the same task is stale once the configured threshold is one second');
  assert.equal(second.execution_time_limit, null);
});

test('the default five-minute stale threshold still applies without any configuration', t => {
  const f = engineFixture(t, undefined);
  if (!liveStaleTask(t, f)) return;
  const monitoring = f.engine.publicRun(f.engine.ledger.read(f.run.id)).monitoring;
  assert.equal(monitoring.poll_after_ms, COORDINATION_DEFAULTS.host_reconcile_ms);
  assert.equal(monitoring.needs_check, true, 'a ten-minute-old live task is stale under the default five-minute threshold');
});

test('tick re-observation follows the configured progress_observation_ms cadence', async t => {
  const base = mkdtempSync(join(tmpdir(), 'coact-policy-tick-')), dataRoot = join(base, 'data'), workspace = join(base, 'project');
  mkdirSync(dataRoot); mkdirSync(workspace);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ coordination: { progress_observation_ms: 2000 } }), 'utf8');
  const engine = new Engine({ dataRoot, adapters: { available: () => true } });
  t.after(() => { engine.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const run = engine.start({ workspace, objective: 'Observation cadence fixture', request_key: 'cadence',
    executor: 'claude-code', writable_paths: ['value.mjs'], acceptance_criteria: ['value is two'], verification_commands: [] }, leader);
  // A live child key makes the run observable; the handle itself is never
  // touched by tick (proxy mode, not restored). The single parallel slot is
  // held by that child so the scheduler cannot launch the queued task — this
  // fixture's adapter stub deliberately has no launch method.
  engine.children.set(run.id + '/implementation/executor', { pid: process.pid, stamp: processStamp(process.pid) || 'fixture', execution_mode: PROXY_EXECUTION });
  const current = engine.ledger.read(run.id); current.max_parallel = 1; engine.ledger.save(current);
  engine.ledger.event(run.id, 'coact', run.leader, 'session.observed', { note: 'seed observation' });
  // Five seconds old: past the configured 2s cadence, inside the default 60s.
  engine.ledger.db.prepare("UPDATE timeline SET at=? WHERE run_id=? AND type='session.observed'")
    .run(new Date(Date.now() - 5000).toISOString(), run.id);
  await engine.tick();
  const observed = engine.ledger.events(run.id).filter(e => e.type === 'session.observed');
  assert.equal(observed.length, 2, 'tick re-observed because the last observation exceeds the CONFIGURED cadence (the default 60s would not have)');
});

// ---- Adapter wiring --------------------------------------------------------

const CLI = `#!/usr/bin/env node
if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
process.stdin.resume();process.stdin.on('end',()=>{
  const tool=()=>console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read'}]}}));
  tool();
  setTimeout(()=>{tool();setTimeout(()=>process.exit(0),30);},250);
});`;

test('adapter native progress follows the configured native_progress_ms cadence', async t => {
  const base = mkdtempSync(join(tmpdir(), 'coact-policy-adapter-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const previous = process.env.COACT_CLAUDE_PATH;
  t.after(() => { if (previous === undefined) delete process.env.COACT_CLAUDE_PATH; else process.env.COACT_CLAUDE_PATH = previous; });
  writeFileSync(join(base, 'claude-fixture'), CLI, { mode: 0o755 });
  process.env.COACT_CLAUDE_PATH = join(base, 'claude-fixture');
  const launch = async (dataRoot, directory) => {
    const project = join(base, 'project-' + basename(directory)); mkdirSync(project);
    writeFileSync(join(project, 'value.mjs'), 'export const value = 1;\n');
    setProjectPermissions(project, { full_access: true, expected_revision: 0 }, dataRoot);
    const events = [];
    const exit = await new Promise(resolve => new Adapters().launch({ agent: 'claude-code', workspace: project, directory,
      dataRoot, project, execution_mode: NATIVE_EXECUTION, token: 'fixture', onEvent: e => events.push(e), onExit: resolve }));
    assert.equal(exit.code, 0, exit.reason);
    return events.filter(e => e.type === 'adapter.native_progress');
  };
  const configured = join(base, 'configured-data');
  mkdirSync(configured);
  writeFileSync(join(configured, 'config.json'), JSON.stringify({ coordination: { native_progress_ms: 200 } }), 'utf8');
  const withPolicy = await launch(configured, join(base, 'session-configured'));
  assert.equal(withPolicy.length, 2, 'the second tool request 250ms later exceeds the configured 200ms cadence and emits its own progress');
  const unconfigured = join(base, 'default-data'); mkdirSync(unconfigured);
  const withDefault = await launch(unconfigured, join(base, 'session-default'));
  assert.equal(withDefault.length, 1, 'the same stream stays at one progress event under the default 30s cadence');
});
