import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { processStamp, processState, processAlive } from '../src/runtime/adapters.mjs';
import { signalGroup, sandboxAvailable } from '../src/runtime/commands.mjs';

const who = { role: 'leader', agent: 'codex', session: 'test-leader' };
const bounded = (promise, ms = 5000) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'coact-lifecycle-')), workspace = join(root, 'workspace'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  const created = engine.start({ workspace, objective: 'change value', request_key: 'one', writable_paths: ['value.mjs'], acceptance_criteria: ['value is two'] }, who);
  const run = engine.ledger.read(created.id), task = run.tasks[0]; task.workspace = join(run.directory, 'worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = 'one'; task.state = 'launching'; engine.ledger.save(run);
  const token = engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = engine.ledger.authorize(token); engine.claim(cap);
  return { root, workspace, engine, id: run.id, task, cap, token };
}
test('restart reattaches a live process without relaunch; pause/resume/cancel use actual process state', async t => {
  const f = setup(); let launches = 0, recovered;
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  // Exit listener registered before any wait or exited-state check.
  const closed = once(child, 'close');
  await once(child, 'spawn');
  const worker = { pid: child.pid, stamp: processStamp(child.pid), role: 'executor', agent: 'claude-code', deadline: Date.now() - 60000 };
  try {
    if (!worker.stamp) { t.skip('sandbox_environment: process metadata (ps) is unavailable in this sandbox; live reattachment needs host-level verification'); return; }
    const run = f.engine.ledger.read(f.id); run.tasks[0].worker = worker; run.attempt_timeout_ms = 1; f.engine.ledger.save(run);
    recovered = new Engine({ dataRoot: join(f.root, 'data'), adapters: { available: () => true, launch: () => { launches++; throw new Error('must not relaunch'); } } });
    recovered.recover(); await recovered.tick(); assert.equal(launches, 0); assert.equal(recovered.children.size, 1);
    assert.ok(processAlive(worker), 'a past historical deadline must not kill the reattached worker');
    assert.equal(recovered.ledger.read(f.id).attempt_timeout_ms, undefined);
    assert.equal(recovered.ledger.read(f.id).tasks[0].worker.deadline, undefined);
    recovered.ledger.db.prepare('UPDATE timeline SET at=? WHERE run_id=?').run('2020-01-01T00:00:00.000Z', f.id);
    const observed = recovered.publicRun(recovered.ledger.read(f.id));
    assert.equal(observed.monitoring.execution_time_limit, null); assert.equal(observed.monitoring.needs_check, true);
    await recovered.tick(); assert.ok(processAlive(worker), 'lack of progress must not terminate a live process');
    await recovered.control({ run_id: f.id, action: 'pause' }, who);
    for (let i = 0; i < 30 && processState(worker) !== 'paused'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(processState(worker), 'paused'); assert.equal(recovered.publicRun(recovered.ledger.read(f.id)).status, 'paused');
    await recovered.control({ run_id: f.id, action: 'resume' }, who);
    assert.ok(processAlive(worker));
    const closed = once(child, 'close'); await recovered.control({ run_id: f.id, action: 'cancel' }, who); await closed;
    await recovered.tick(); assert.equal(recovered.ledger.read(f.id).status, 'cancelled'); assert.equal(recovered.children.size, 0);
    assert.throws(() => recovered.ledger.authorize(f.token), /revoked/);
  } finally {
    // Clean the exact owned ChildProcess even if stamp metadata observation failed.
    if (processAlive(worker)) signalGroup(worker.pid, 'SIGKILL');
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { } await bounded(closed); }
    for (const handle of recovered?.children.values() || []) clearTimeout(handle.timer);
    recovered?.ledger.close(); f.engine.ledger.close(); rmSync(f.root, { recursive: true, force: true });
  }
});
test('long verification returns a job ID, survives coordinator recovery, truncates output without killing and deduplicates retries', async t => {
  const f = setup(); let recovered;
  try {
    if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
    const command = [process.execPath, '-e', "process.stdout.write('x'.repeat(1100000));setTimeout(()=>{require('node:fs').writeFileSync('value.mjs','export const value = 2;\\n')},200)"];
    const result = await f.engine.execute(f.id, f.task.id, { command, request_key: 'long-build', wait_ms: 0 }, f.cap);
    assert.equal(result.status, 'running'); assert.ok(result.command_id);
    assert.throws(() => f.engine.write(f.cap, { path: 'value.mjs', content: 'racing' }), /active verification/);
    recovered = new Engine({ dataRoot: join(f.root, 'data'), adapters: { available: () => true } });
    recovered.recover();
    // This test's executor is manually driven; restore its state without starting a native agent.
    const run = recovered.ledger.read(f.id); run.status = 'active'; run.tasks[0].state = 'running'; recovered.ledger.save(run);
    let report;
    for (let i = 0; i < 100; i++) {
      report = await recovered.execute(f.id, f.task.id, { command_id: result.command_id }, f.cap);
      if (report.status === 'completed') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(report.status, 'completed'); assert.equal(report.code, 0, report.stderr); assert.equal(report.output_truncated, true);
    assert.equal(report.timed_out, false); assert.ok(report.stdout.length <= 1024 * 1024);
    const repeated = await recovered.execute(f.id, f.task.id, { command, request_key: 'long-build' }, f.cap);
    assert.equal(repeated.id, report.id); assert.equal(repeated.duplicate, true);
    assert.match(readFileSync(join(f.task.workspace, 'value.mjs'), 'utf8'), /value = 2/);
    assert.equal(recovered.ledger.read(f.id).tasks[0].reports.length, 1);
  } finally {
    for (const command of recovered?.commands.values() || f.engine.commands.values()) if (processAlive(command)) signalGroup(command.pid, 'SIGKILL');
    recovered?.ledger.close(); f.engine.ledger.close(); rmSync(f.root, { recursive: true, force: true });
  }
});
test('network operation has no effects before approval; approved operation executes exactly once', async t => {
  const f = setup();
  try {
    if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
    const command = [process.execPath, '-e', "require('node:fs').writeFileSync('value.mjs','export const value = 2;\\n')"];
    const request = await f.engine.execute(f.id, f.task.id, { command, network: true }, f.cap);
    assert.equal(request.executed, false); assert.match(readFileSync(join(f.task.workspace, 'value.mjs'), 'utf8'), /value = 1/);
    const run = f.engine.ledger.read(f.id); run.tasks[0].state = 'waiting_user'; f.engine.ledger.save(run);
    await f.engine.approvalDecision(request.approval_required.id, 'approved');
    assert.match(readFileSync(join(f.task.workspace, 'value.mjs'), 'utf8'), /value = 2/);
    const latest = f.engine.ledger.read(f.id); assert.equal(latest.tasks[0].reports.length, 1);
    assert.equal(latest.tasks[0].state, 'queued');
    await assert.rejects(f.engine.approvalDecision(request.approval_required.id, 'approved'), /pending/);
  } finally { f.engine.ledger.close(); rmSync(f.root, { recursive: true, force: true }); }
});
test('unknown launch after restart needs attention and never silently retries', () => {
  const f = setup();
  try {
    f.engine.recover(); const run = f.engine.ledger.read(f.id);
    assert.equal(run.status, 'attention'); assert.equal(run.tasks[0].state, 'attention');
  } finally { f.engine.ledger.close(); rmSync(f.root, { recursive: true, force: true }); }
});
test('only explicit controls pause, resume and cancel an unbounded command; cancellation stays terminal', async t => {
  const f = setup();
  try {
    if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
    await f.engine.execute(f.id, f.task.id, { command: [process.execPath, '-e', 'setInterval(()=>{},1000)'], wait_ms: 0 }, f.cap);
    const handle = f.engine.ledger.read(f.id).tasks[0].command;
    await f.engine.control({ run_id: f.id, action: 'pause' }, who);
    for (let i = 0; i < 50 && processState(handle) !== 'paused'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(processState(handle), 'paused');
    await f.engine.control({ run_id: f.id, action: 'resume' }, who); assert.equal(processState(handle), 'alive');
    await f.engine.control({ run_id: f.id, action: 'cancel' }, who);
    for (let i = 0; i < 100 && processAlive(handle); i++) await new Promise(r => setTimeout(r, 10));
    await Engine.prototype.tick.call(f.engine);
    assert.equal(processAlive(handle), false); assert.equal(f.engine.ledger.read(f.id).status, 'cancelled');
    assert.equal(f.engine.ledger.read(f.id).tasks[0].command, null);
  } finally {
    for (const command of f.engine.commands.values()) if (processAlive(command)) signalGroup(command.pid, 'SIGKILL');
    f.engine.ledger.close(); rmSync(f.root, { recursive: true, force: true });
  }
});
