import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'scheduling-tests' };
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-scheduling-')), workspace = join(root, 'project'), dataRoot = join(root, 'data');
  mkdirSync(workspace); writeFileSync(join(workspace, 'README.md'), 'Scheduling fixture');
  const launches = [];
  const engine = new Engine({ dataRoot, adapters: { available: () => true, launch: input => {
    launches.push(input); return { pid: 900000 + launches.length, stamp: 'test-double', role: input.role };
  } } });
  engine.tick = async () => {}; // Drive real scheduling deterministically, without starting model processes.
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const task = key => ({ key, objective: key, executor: 'claude-code', writable_paths: [key + '.mjs'], acceptance_criteria: ['exists'] });
  let request = 0;
  const start = (count, extra = {}) => engine.start({ workspace, objective: 'Parallel project', request_key: 'request-' + ++request,
    tasks: Array.from({ length: count }, (_, i) => task('task' + i)), ...extra }, leader);
  return { engine, launches, start, task, dataRoot, tick: () => Engine.prototype.tick.call(engine) };
}

test('plans exceed twelve tasks; defaults, persistent configuration and explicit unlimited overrides work', t => {
  const { engine, start, dataRoot } = setup(t);
  const initial = start(20); assert.equal(initial.tasks.length, 20); assert.equal(initial.max_tasks, 0); assert.equal(initial.max_parallel, 2);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ max_tasks: 16, max_parallel: 7 }));
  assert.throws(() => start(17), /configured max_tasks/);
  const configured = start(16); assert.equal(configured.max_parallel, 7); assert.equal(configured.max_tasks, 16);
  const unlimited = start(25, { max_tasks: 0, max_parallel: 0 }); assert.equal(unlimited.tasks.length, 25); assert.equal(unlimited.max_parallel, 0);
  assert.equal(engine.ledger.read(initial.id).max_parallel, 2, 'changing defaults leaves existing runs unchanged');
});

test('scheduler starts more than two workers, honors dependencies and refills only free slots', async t => {
  const { engine, start, task, tick } = setup(t);
  const run = start(0, { max_parallel: 3, tasks: ['a', 'b', 'c', 'd'].map(task).concat({ ...task('dependent'), dependencies: ['a', 'b', 'c', 'd'] }) });
  await tick(); assert.equal(engine.children.size, 3);
  assert.deepEqual(engine.ledger.read(run.id).tasks.map(t => t.state), ['launching', 'launching', 'launching', 'queued', 'queued']);
  let current = engine.ledger.read(run.id); current.tasks[0].state = 'accepted'; current.tasks[0].worker = null; engine.ledger.save(current);
  engine.children.delete(run.id + '/a/executor'); await tick();
  assert.equal(engine.children.size, 3); assert.equal(engine.ledger.read(run.id).tasks[3].state, 'launching');
  assert.equal(engine.ledger.read(run.id).tasks[4].state, 'queued');
  current = engine.ledger.read(run.id);
  for (const item of current.tasks.slice(1, 4)) { item.state = 'accepted'; item.worker = null; engine.children.delete(run.id + '/' + item.id + '/executor'); }
  engine.ledger.save(current); await tick();
  assert.equal(engine.ledger.read(run.id).tasks[4].state, 'launching'); assert.equal(engine.children.size, 1);
});

test('zero parallel limit schedules all eligible tasks and another run is not blocked by a hidden global ceiling', async t => {
  const { engine, start, tick } = setup(t);
  const first = start(15, { max_parallel: 0 }), second = start(5, { max_parallel: 4 });
  await tick(); assert.equal(engine.children.size, 19);
  assert.equal(engine.ledger.read(first.id).tasks.filter(t => t.state === 'launching').length, 15);
  assert.equal(engine.ledger.read(second.id).tasks.filter(t => t.state === 'launching').length, 4);
  const review = engine.ledger.read(second.id); review.status = 'review_requested'; review.background_review = true;
  review.request_id = 'overall-review'; review.max_parallel = 0; engine.ledger.save(review);
  await tick(); assert.ok(engine.children.has(second.id + '/$run/reviewer'), 'overall reviewers have no hidden global two-worker cap');
});

test('live limit changes preserve active workers, apply on next scheduling and survive coordinator reload', async t => {
  const { engine, start, tick, dataRoot } = setup(t), run = start(6, { max_parallel: 4 });
  await tick(); assert.equal(engine.children.size, 4);
  await engine.control({ run_id: run.id, action: 'limits', max_parallel: 1 }, leader); await tick();
  assert.equal(engine.children.size, 4, 'lowering a limit does not terminate existing work');
  await engine.control({ run_id: run.id, action: 'limits', max_parallel: 0, max_tasks: 0 }, leader); await tick();
  assert.equal(engine.children.size, 6);
  const reopened = new Engine({ dataRoot });
  try { assert.equal(reopened.ledger.read(run.id).max_parallel, 0); assert.equal(reopened.ledger.read(run.id).max_tasks, 0); }
  finally { reopened.ledger.close(); }
  assert.equal(engine.ledger.events(run.id).filter(e => e.type === 'policy.limits').at(-1).payload.max_parallel, 0);
});

test('invalid limits and malformed configuration fail before writes; existing DAG and ownership checks remain', async t => {
  const { engine, start, task, dataRoot } = setup(t);
  for (const value of [-1, 1.5, '3', null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => start(1, { max_parallel: value }), /nonnegative safe integer/);
    assert.throws(() => start(1, { max_tasks: value }), /nonnegative safe integer/);
  }
  const run = start(4);
  await assert.rejects(engine.control({ run_id: run.id, action: 'limits', max_parallel: 8, max_tasks: 3 }, leader), /existing task count/);
  assert.equal(engine.ledger.read(run.id).max_parallel, 2);
  assert.throws(() => start(0, { max_parallel: 0, tasks: [task('a'), { ...task('b'), writable_paths: ['a.mjs'] }] }), /Overlapping/);
  assert.throws(() => start(0, { tasks: [{ ...task('a'), dependencies: ['a'] }] }), /Invalid dependency/);
  writeFileSync(join(dataRoot, 'config.json'), '{broken'); assert.throws(() => start(1), /config.json/);
  writeFileSync(join(dataRoot, 'config.json'), '{"max_parallel":-1}'); assert.throws(() => start(1), /nonnegative safe integer/);
});
