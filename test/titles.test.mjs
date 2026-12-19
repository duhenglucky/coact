import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { displayTitle, cleanTitle, eventTaskTitle } from '../web/titles.js';
import { Engine } from '../src/runtime/engine.mjs';

test('titles prefer explicit names; old objectives omit noisy hashes and constraints without mutating records', () => {
  const old = { objective: 'Demo independent modules on ' + 'a'.repeat(40) + ': two DISJOINT tasks. Keep existing work.' };
  assert.equal(displayTitle(old), 'Demo independent modules'); assert.equal(old.title, undefined);
  assert.equal(displayTitle({ title: '并行开发与验收', objective: old.objective }), '并行开发与验收');
  assert.equal(displayTitle({ objective: '# 任务\n\n修复缓存命中率。完整要求……' }), '修复缓存命中率');
  assert.equal(cleanTitle('  修复  缓存\n统计  '), '修复 缓存 统计');
  assert.throws(() => cleanTitle('  ')); assert.throws(() => cleanTitle('长'.repeat(81)));
});
test('legacy shared environment preambles yield distinct task goals instead of identical truncated titles', () => {
  const intro = 'Demo main baseline ' + 'a'.repeat(40) + ', repository /workspace/project. You are a worker.\n';
  const trace = displayTitle({ id: 'trace-carrier', objective: intro + 'M1-T01-A1: Minimum cross-process/network traceparent propagation groundwork. More constraints.' });
  const bench = displayTitle({ id: 'parallel-evidence', objective: intro + 'M1-T02-A1: Build minimum parallel-performance evidence assessment. More constraints.' });
  assert.notEqual(trace, bench); assert.match(trace, /traceparent/); assert.match(bench, /parallel-performance/); assert.ok(!trace.includes('baseline')); assert.ok(!bench.includes('/workspace'));
});
test('handoffs identify their own subtask and distinguish overall collaboration', () => {
  const run = { tasks: [{ id: 'trace', title: '贯通追踪上下文' }, { id: 'bench', title: '补充并行验证基准' }] };
  assert.equal(eventTaskTitle(run, { payload: { task_id: 'bench' } }), '补充并行验证基准');
  assert.equal(eventTaskTitle(run, { payload: { task_id: '$run' } }), '整体协作');
  assert.equal(eventTaskTitle(run, { payload: { task_id: 'archived-task' } }), 'archived-task');
});
test('run and subtask names persist independently; rename retains contract, request, evidence and finished state', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-titles-')), workspace = join(root, 'project'); mkdirSync(workspace); writeFileSync(join(workspace, 'x'), 'x');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'titles' };
  const created = engine.start({ workspace, title: '补齐追踪和性能证据', objective: 'Full unabridged objective', request_key: 'title', tasks: [{ key: 'trace', title: '贯通追踪上下文', objective: 'Long task requirements', executor: 'claude-code', writable_paths: ['x'], acceptance_criteria: ['assert tracing'] }] }, leader);
  const run = engine.ledger.read(created.id); run.status = 'completed'; run.tasks[0].request_id = 'request'; run.tasks[0].reviews = [{ decision: 'accepted', evidence: ['proof'] }]; engine.ledger.save(run);
  await engine.control({ run_id: run.id, action: 'rename', title: 'Demo 追踪与并行验证' }, leader);
  await engine.control({ run_id: run.id, task_id: 'trace', action: 'rename', title: '补齐追踪上下文传递' }, leader);
  const after = engine.ledger.read(run.id);
  assert.equal(after.title, 'Demo 追踪与并行验证'); assert.equal(after.tasks[0].title, '补齐追踪上下文传递');
  assert.deepEqual({ ...after, title: run.title, tasks: after.tasks.map(t => ({ ...t, title: run.tasks[0].title })), revision: run.revision }, run);
  assert.equal(engine.observe({ run_id: run.id }, leader)[0].tasks[0].title, '补齐追踪上下文传递');
  await assert.rejects(engine.control({ run_id: run.id, action: 'rename', title: '' }, leader));
  await assert.rejects(engine.control({ run_id: run.id, action: 'rename', title: 'Other' }, { ...leader, session: 'wrong' }));
  assert.equal(engine.ledger.events(run.id).filter(e => e.type === 'title.changed').length, 2);
});
