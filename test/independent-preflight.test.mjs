// Real baseline command must finish before an adapter can receive the task.
// Disposable project, actual Node execution, no model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../src/runtime/engine.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';

for (const taskScoped of [false, true]) test(`${taskScoped ? 'task' : 'run'} V0 really checks the frozen input before launching an executor`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-preflight-')), workspace = join(root, 'project');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'baseline.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,1); console.log('baseline actually ran');\n");
  assert.equal(sandboxAvailable(workspace), true, 'Real platform execution is required');
  let launchCount = 0, atLaunch;
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true,
    launch() { launchCount++; atLaunch = engine.publicRun(engine.ledger.read(run.id)); throw new Error('Fixture stopped at adapter boundary; no model called'); }
  } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const verification_plan = { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, 'baseline.mjs'] }] };
  const taskInput = { executor: 'claude-code', writable_paths: ['value.mjs'], acceptance_criteria: ['source is reviewed'] };
  const run = engine.start({ workspace, request_key: 'preflight', objective: 'Check original source first', ...taskInput,
    ...(taskScoped ? { tasks: [{ ...taskInput, key: 'implementation', objective: 'Check original source first', verification_plan }] }
      : { verification_plan })
  }, { role: 'leader', agent: 'codex', session: 'preflight-leader' });
  while (!launchCount) {
    await Engine.prototype.tick.call(engine);
    const current = engine.ledger.read(run.id);
    if (!launchCount && ['attention', 'failed', 'cancelled'].includes(current.status)) assert.fail(current.last_error || current.status);
    if (!launchCount) await new Promise(resolve => setTimeout(resolve, 25));
  }
  const gate = atLaunch.summary?.verification?.scopes?.flatMap(s => s.gates || []).find(g => g.gate_id === 'baseline');
  assert.equal(gate?.state, 'passed', 'The adapter cannot launch before configured baseline execution is complete');
  const current = engine.ledger.read(run.id);
  const reports = [...(current.final_reports || []), ...(current.preflight?.reports || []), ...current.tasks.flatMap(t => t.reports || [])];
  assert.ok(reports.some(r => r.code === 0 && r.stdout?.includes('baseline actually ran')), 'An actual baseline command report must be stored');
  assert.equal(launchCount, 1);
});

for (const bothPreflights of [false, true]) test(bothPreflights ? 'two independent preflights actually progress concurrently' : 'a long task baseline does not serialize another independent task', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-preflight-parallel-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'input.txt'), 'parallel fixture\n');
  assert.equal(sandboxAvailable(workspace), true);
  let runId, sawB = false, sawA = false, aWasAlreadyChecked = false;
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true,
    launch({ directory }) {
      if (directory.includes('/sessions/a/')) sawA = true;
      if (directory.includes('/sessions/b/')) {
        sawB = true;
        aWasAlreadyChecked = engine.ledger.read(runId).tasks.find(t => t.id === 'a').reports.length > 0;
      }
      throw new Error('Stopped at fixture adapter boundary; no model called');
    }
  } }); engine.tick = async () => {};
  t.after(async () => {
    // Let this owned, finite fixture command finish; no model or task deadline.
    while (engine.commands.size) {
      for (const key of engine.commands.keys()) engine.collectCommand(key);
      if (engine.commands.size) await new Promise(resolve => setTimeout(resolve, 25));
    }
    engine.ledger.close(); rmSync(root, { recursive: true, force: true });
  });
  const taskInput = key => ({ key, executor: 'claude-code', objective: key, writable_paths: [key + '.txt'], acceptance_criteria: ['fixture only'] });
  const run = engine.start({ workspace, request_key: 'parallel-preflight', objective: 'Independent preflights', max_parallel: 2,
    tasks: [{ ...taskInput('a'), verification_plan: { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'setTimeout(()=>{},1500)'] }] } }, { ...taskInput('b'), ...(bothPreflights ? { verification_plan: { gates: [{ id: 'baseline-b', layer: 'V0', command: [process.execPath, '-e', 'console.log("fast-baseline")'] }] } } : {}) }]
  }, { role: 'leader', agent: 'codex', session: 'parallel-preflight-leader' }); runId = run.id;
  while (!sawA && !sawB) {
    await Engine.prototype.tick.call(engine);
    if (!sawA && !sawB) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(sawB, true, 'The unrelated fast task must be scheduled before the slow baseline completes');
  assert.equal(aWasAlreadyChecked, false, 'Task B must not wait for task A baseline completion');
});

for (const taskScoped of [false, true]) test(`${taskScoped ? 'task' : 'run'} preflight survives coordinator recovery without duplicate execution`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-preflight-recovery-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'input.txt'), 'baseline fixture\n');
  assert.equal(sandboxAvailable(workspace), true);
  let launches = 0;
  const adapters = { available: () => true, launch() { launches++; throw new Error('Fixture adapter boundary; no model'); } };
  let engine = new Engine({ dataRoot: join(root, 'data'), adapters }); engine.tick = async () => {};
  t.after(async () => {
    while(engine.commands.size) {
      for(const key of engine.commands.keys()) engine.collectCommand(key);
      if(engine.commands.size) await new Promise(resolve => setTimeout(resolve, 25));
    }
    engine.ledger.close(); rmSync(root, { recursive: true, force: true });
  });
  const verification_plan = { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'console.log("baseline-once");setTimeout(()=>{},1500)'] }] };
  const task = { key: 'implementation', executor: 'claude-code', objective: 'fixture', writable_paths: ['answer.txt'], acceptance_criteria: ['fixture'] };
  const run = engine.start({ workspace, request_key: 'recover-preflight', objective: 'Recover running baseline',
    tasks: [{ ...task, ...(taskScoped ? { verification_plan } : {}) }], ...(!taskScoped ? { verification_plan } : {})
  }, { role: 'leader', agent: 'codex', session: 'recovery-reviewer' });
  // Initialization may yield its own scheduling turn; wait for the real
  // command start, while asserting no executor has been launched.
  while (!engine.commands.size && !launches) {
    await Engine.prototype.tick.call(engine);
    const state = engine.ledger.read(run.id);
    if (['attention', 'failed', 'cancelled'].includes(state.status)) assert.fail(state.last_error || state.status);
  }
  assert.equal(launches, 0, 'Scheduling must yield while baseline is still running');
  assert.equal(engine.commands.size, 1, 'Baseline command must be persisted before coordinator recovery');
  const originalId = [...engine.commands.values()][0].id;
  engine.ledger.close();
  engine = new Engine({ dataRoot: join(root, 'data'), adapters }); engine.tick = async () => {}; engine.recover();
  assert.equal(engine.commands.size, 1);
  assert.equal([...engine.commands.values()][0].id, originalId, 'Recovery must adopt the actual command');
  while(!launches) {
    await Engine.prototype.tick.call(engine);
    const state = engine.ledger.read(run.id);
    if(!launches && ['attention', 'failed', 'cancelled'].includes(state.status)) assert.fail(state.last_error || state.status);
    if(!launches) await new Promise(resolve => setTimeout(resolve, 25));
  }
  const state = engine.ledger.read(run.id);
  const reports = [...(state.final_reports || []), ...(state.preflight?.reports || []), ...state.tasks.flatMap(t => t.reports || [])];
  const commandIds = new Set(reports.filter(r => r.stdout?.includes('baseline-once')).map(r => r.command_id));
  assert.deepEqual([...commandIds], [originalId]);
  assert.equal(launches, 1);
});

for (const action of ['pause', 'cancel']) test(`a ${action} during real task preflight prevents executor launch`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-preflight-control-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'input.txt'), 'fixture'); assert.equal(sandboxAvailable(workspace), true);
  let launches = 0;
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true,
    launch() { launches++; throw new Error('Fixture adapter boundary; no model'); } } }); engine.tick = async () => {};
  const leader = { role: 'leader', agent: 'codex', session: 'control-reviewer' };
  const run = engine.start({ workspace, request_key: action, objective: 'Control preflight', tasks: [{ key: 'implementation',
    executor: 'claude-code', objective: 'fixture', writable_paths: ['answer.txt'], acceptance_criteria: ['fixture'],
    verification_plan: { gates: [{ id: 'baseline', layer: 'V0', command: [process.execPath, '-e', 'setTimeout(()=>console.log("baseline finished"),1500)'] }] }
  }] }, leader);
  t.after(async () => {
    if(engine.ledger.read(run.id).status === 'paused') await engine.control({ run_id: run.id, action: 'resume' }, leader);
    while(engine.commands.size) {
      if(engine.ledger.read(run.id).status === 'cancelled') await Engine.prototype.tick.call(engine);
      else for(const key of engine.commands.keys()) engine.collectCommand(key);
      if(engine.commands.size) await new Promise(resolve => setTimeout(resolve, 25));
    }
    engine.ledger.close(); rmSync(root, { recursive: true, force: true });
  });
  while(!engine.commands.size && !launches) await Engine.prototype.tick.call(engine);
  assert.equal(launches, 0); assert.equal(engine.commands.size, 1);
  const id = [...engine.commands.values()][0].id;
  await engine.control({ run_id: run.id, action }, leader);
  await Engine.prototype.tick.call(engine);
  assert.equal(launches, 0); assert.equal(engine.ledger.read(run.id).status, action === 'pause' ? 'paused' : 'cancelled');
  if(action === 'pause') {
    await engine.control({ run_id: run.id, action: 'resume' }, leader);
    while(!launches) { await Engine.prototype.tick.call(engine); if(!launches) await new Promise(resolve => setTimeout(resolve,25)); }
    const reports = engine.ledger.read(run.id).tasks[0].reports;
    assert.deepEqual([...new Set(reports.filter(r => r.stdout?.includes('baseline finished')).map(r => r.command_id))], [id]);
    assert.equal(launches, 1);
  } else {
    while(engine.commands.size) { await Engine.prototype.tick.call(engine); if(engine.commands.size) await new Promise(resolve=>setTimeout(resolve,25)); }
    assert.equal(launches, 0);
  }
});
