import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../src/runtime/engine.mjs';
import { processStamp } from '../src/runtime/adapters.mjs';

test('one progressing task cannot conceal another live task with stale substantive progress', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-progress-check-')), workspace = join(root, 'project');
  mkdirSync(workspace); writeFileSync(join(workspace, 'input.txt'), 'fixture');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'progress-fixture' };
  const created = await engine.start({ workspace, objective: 'Progress isolation', request_key: 'progress',
    tasks: ['a', 'b'].map(key => ({ key, objective: key, executor: 'claude-code',
      writable_paths: [key + '.txt'], acceptance_criteria: ['fixture'] })) }, leader);
  const run = engine.ledger.read(created.id), old = new Date(Date.now() - 10 * 60000).toISOString();
  run.created_at = old;
  // The current test process is a real live process used only as an observation
  // fixture. No engine child handle is registered and no control signal is sent.
  for (const task of run.tasks) {
    task.state = 'running'; task.attempt = task.id;
    task.worker = { pid: process.pid, stamp: processStamp(process.pid), role: 'executor',
      agent: 'claude-code', started_at: old, attempt: task.attempt };
  }
  engine.ledger.save(run);
  engine.ledger.db.prepare('UPDATE timeline SET at=? WHERE run_id=?').run(old, run.id);
  engine.ledger.event(run.id, 'claude-code', 'codex', 'file.written', { task_id: 'b', path: 'b.txt' });
  engine.ledger.event(run.id, 'claude-code', 'codex', 'adapter.activity', { task_id: 'a', kind: 'text_stream', substantive_progress: false });
  const observed = engine.publicRun(engine.ledger.read(run.id));
  assert.equal(observed.monitoring.execution_time_limit, null);
  assert.equal(observed.monitoring.needs_check, true, 'Task A is stale even though task B wrote a file and A has transport activity');
  assert.equal(observed.tasks.find(task => task.id === 'a').state, 'running', 'Observation must not cancel or retry A');
});
