import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';
// Real task-scoped report collection and independent review. Temporary data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
for (const stale of [false, true]) test(stale ? 'task acceptance rejects reused collector output'
  : 'task V1 reports and collector provenance can satisfy independent V2 acceptance', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-task-reports-')), workspace = join(root, 'project'); mkdirSync(workspace);
  let engine; t.after(() => { engine?.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(sandboxAvailable(workspace), true);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'check.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);\n");
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'task-reports', version: '1.0.0' }));
  mkdirSync(join(workspace, 'node_modules'));
  const pnpmRoot = join(root, 'pnpm'); mkdirSync(join(pnpmRoot, 'bin'), { recursive: true });
  writeFileSync(join(pnpmRoot, 'package.json'), JSON.stringify({ name: 'pnpm', version: '9.0.0' }));
  writeFileSync(join(pnpmRoot, 'bin/pnpm.cjs'), '#!/usr/bin/env node\n'); // Metadata, never executed.
  const dataRoot = join(root, 'data'); mkdirSync(dataRoot);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ development_environments: { [workspace]: {
    dependencies: 'copy', pnpm: join(pnpmRoot, 'bin/pnpm.cjs'), outputs: ['coverage']
  } } }));
  engine = new Engine({ dataRoot, adapters: { available: () => true } }); engine.tick = async () => {};
  const leader = { role: 'leader', agent: 'codex', session: 'task-reports-reviewer' };
  const collector = [process.execPath, '-e', 'const fs=require("node:fs");fs.mkdirSync("coverage",{recursive:true});if(!fs.existsSync("coverage/collected")){fs.writeFileSync("coverage/summary.json",JSON.stringify({passed:true}));fs.writeFileSync("coverage/collected","yes");}'];
  const threshold = [process.execPath, '-e', 'const r=JSON.parse(require("node:fs").readFileSync("coverage/summary.json"));require("node:assert/strict").equal(r.passed,true);'];
  const check = [process.execPath, 'check.mjs'];
  const reportSpec = [{ path: 'coverage/summary.json', type: 'json' }];
  const created = engine.start({ workspace, objective: 'Task report provenance', request_key: 'task-reports', delivery: 'patch',
    tasks: [{ key: 'implementation', executor: 'claude-code', objective: 'value two', writable_paths: ['value.mjs'], acceptance_criteria: ['value two'],
      verification_plan: { gates: [
        { id: 'collect', layer: 'V1', command: collector, expected_reports: reportSpec },
        { id: 'threshold', layer: 'V1', command: threshold, coverage: { collection_gate: 'collect' } },
        ...(stale ? [{ id: 'second-collect', layer: 'V1', command: collector, expected_reports: reportSpec }] : []),
        { id: 'independent', layer: 'V2', command: check }
      ] } }]
  }, leader);
  const run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = 'fixture-executor'; task.state = 'launching'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  engine.claim(cap); engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const execute = async (command, who) => {
    let r = await engine.execute(run.id, task.id, { command, wait_ms: 0 }, who);
    while(r.status === 'running') { await new Promise(resolve => setTimeout(resolve, 25)); r = await engine.execute(run.id, task.id, { command_id: r.command_id }, who); }
    assert.equal(r.code, 0, r.error || r.stderr); return r.id;
  };
  await execute(collector, cap); await execute(threshold, cap); if(stale) await execute(collector, cap);
  const submitted = engine.submit(cap, { summary: 'Task self-test and actual report collection finished; independent review required.' });
  const ref = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await engine.review({ ...ref, action: 'begin' }, leader); await engine.artifact({ ...ref, path: 'value.mjs' }, leader);
  const decision = () => engine.review({ ...ref, action: 'accept', notes: 'Actual source independently checked.', evidence: [reviewerEvidence] }, leader);
  const reviewerEvidence = await execute(check, leader);
  if(stale) { await assert.rejects(decision()); assert.notEqual(engine.ledger.read(run.id).tasks[0].state, 'accepted'); }
  else { await decision(); const scope = engine.publicRun(engine.ledger.read(run.id)).summary.verification.scopes.find(s => s.task_id === task.id);
    assert.equal(scope.complete, true); assert.ok(scope.gates.every(g => g.state === 'passed')); }
});
