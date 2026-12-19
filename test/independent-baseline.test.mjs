// Input freezing must hold even if the user edits while a task is queued.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { manifestHash } from '../src/runtime/files.mjs';
test('queued work keeps the input frozen when the run was created', async t => {
  const root = mkdtempSync('/tmp/coact-input-check-'), project = join(root, 'project');
  mkdirSync(project); writeFileSync(join(project, 'input.txt'), 'original input\n');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: {
    available: () => true,
    launch: () => { throw new Error('Fixture stops at the adapter boundary; no model is called'); }
  } });
  engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'input-fixture' };
  const created = await engine.start({ workspace: project, objective: 'Frozen input fixture', request_key: 'input-check',
    executor: 'claude-code', delivery: 'patch', writable_paths: ['input.txt'], acceptance_criteria: ['Preserve frozen input'] }, leader);
  const before = engine.ledger.read(created.id);
  writeFileSync(join(project, 'input.txt'), 'later user edit\n');
  const baseline = await engine.ensureBaseline(before);
  if (baseline) assert.equal(baseline.input_digest, manifestHash(before.base), 'The later user edit cannot replace the frozen run input');
  else assert.equal(engine.ledger.read(created.id).workspace_baseline?.failed, true, 'Copy fallback must record why managed baseline capture was refused');
  await engine.launch(before, before.tasks[0]);
  const launched = engine.ledger.read(created.id);
  assert.ok(launched.workspace_baseline, 'Launching must preserve the recorded baseline or fallback provenance');
  assert.equal(manifestHash(launched.tasks[0].base), manifestHash(before.base));
  assert.equal(readFileSync(join(launched.tasks[0].workspace, 'input.txt'), 'utf8'), 'original input\n');
  assert.equal(readFileSync(join(project, 'input.txt'), 'utf8'), 'later user edit\n');
});
