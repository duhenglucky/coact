import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';
// Real command/output provenance; disposable fixtures, no models.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

for (const scenario of ['complete', 'missing', 'stale', 'symlink']) test(scenario === 'missing' ? 'zero exit without a configured report cannot complete delivery'
  : scenario === 'stale' ? 'a second collector cannot reuse an earlier report as freshly produced evidence'
  : scenario === 'symlink' ? 'a report symlink outside the owned command copy cannot count as generated evidence'
  : 'actual report collection and coverage provenance remain mandatory in target mirrors', async t => {
  const missing = scenario === 'missing', stale = scenario === 'stale', symlink = scenario === 'symlink';
  const root = mkdtempSync(join(tmpdir(), 'coact-reports-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'check.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);\n");
  assert.equal(sandboxAvailable(workspace), true);
  // A copied-dependency fixture supplies a real output directory. Its pnpm
  // metadata is never executed; every validation command below is actual Node.
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'reports-fixture', version: '1.0.0' }));
  mkdirSync(join(workspace, 'node_modules'));
  mkdirSync(join(workspace, 'coverage')); writeFileSync(join(workspace, 'coverage/summary.json'), '{"passed":true,"stale":true}');
  const pnpmRoot = join(root, 'pnpm'); mkdirSync(join(pnpmRoot, 'bin'), { recursive: true });
  writeFileSync(join(pnpmRoot, 'package.json'), JSON.stringify({ name: 'pnpm', version: '9.0.0' }));
  writeFileSync(join(pnpmRoot, 'bin/pnpm.cjs'), '#!/usr/bin/env node\n');
  const dataRoot = join(root, 'data'); mkdirSync(dataRoot);
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ development_environments: {
    [workspace]: { dependencies: 'copy', pnpm: join(pnpmRoot, 'bin/pnpm.cjs'), outputs: ['coverage'] }
  } }));
  const engine = new Engine({ dataRoot, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'reports-reviewer' };
  const check = [process.execPath, 'check.mjs'];
  const outsideReport = join(root, 'outside-report.json'); writeFileSync(outsideReport, '{"passed":true}');
  const collector = [process.execPath, '-e', symlink ? `const fs=require('node:fs');fs.mkdirSync('coverage',{recursive:true});fs.symlinkSync(${JSON.stringify(outsideReport)},'coverage/summary.json');console.log('link-created');` : missing ? 'console.log("no new report generated")' : stale
    ? 'const fs=require("node:fs");fs.mkdirSync("coverage",{recursive:true});if(!fs.existsSync("coverage/collector-ran")){fs.writeFileSync("coverage/summary.json",JSON.stringify({passed:true}));fs.writeFileSync("coverage/collector-ran","yes");}'
    : 'const fs=require("node:fs");fs.mkdirSync("coverage",{recursive:true});fs.writeFileSync("coverage/summary.json",JSON.stringify({passed:true}));'];
  const created = engine.start({ workspace, objective: 'Actual report collection', request_key: randomUUID(), executor: 'claude-code',
    writable_paths: ['value.mjs'], acceptance_criteria: ['value is two'], verification_commands: [check],
    verification_plan: { gates: [
      { id: 'collect', layer: 'V3', command: collector,
        expected_reports: [{ path: 'coverage/summary.json', type: 'json' }] },
      ...(!symlink ? [{ id: 'threshold', layer: 'V3', command: [process.execPath, '-e', 'const assert=require("node:assert/strict"),fs=require("node:fs");const r=JSON.parse(fs.readFileSync("coverage/summary.json"));assert.equal(r.passed,true);assert.equal(r.stale,undefined);'], coverage: { collection_gate: 'collect' } }] : []),
      ...(stale ? [{ id: 'second-collect', layer: 'V3', command: collector, expected_reports: [{ path: 'coverage/summary.json', type: 'json' }] }] : [])
    ] }
  }, leader);
  if (!missing && !stale && !symlink) await t.test('default target mirrors retain the report and collector requirements', () => {
    const plan = engine.ledger.read(created.id).final_plan;
    assert.deepEqual(plan.gates.find(g => g.id === 'collect-target')?.expected_reports, [{ path: 'coverage/summary.json', type: 'json' }]);
    assert.equal(plan.gates.find(g => g.id === 'threshold-target')?.coverage?.collection_gate, 'collect-target');
  });
  let run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  engine.claim(cap); engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submission = engine.submit(cap, { summary: 'Review actual source.' });
  const taskRef = { run_id: run.id, task_id: task.id, request_id: submission.request_id, artifact_hash: submission.artifact_hash };
  const verify = async taskId => {
    let result = await engine.execute(run.id, taskId, { command: check, wait_ms: 0 }, leader);
    while (result.status === 'running') { await new Promise(r => setTimeout(r, 25)); result = await engine.execute(run.id, taskId, { command_id: result.command_id }, leader); }
    assert.equal(result.code, 0, result.error || result.stderr); return result.id;
  };
  await engine.review({ ...taskRef, action: 'begin' }, leader);
  await engine.artifact({ ...taskRef, path: 'value.mjs' }, leader);
  await engine.review({ ...taskRef, action: 'accept', notes: 'Actual source and test inspected.', evidence: [await verify(task.id)] }, leader);
  await Engine.prototype.tick.call(engine); run = engine.ledger.read(run.id);
  const overall = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await engine.review({ ...overall, action: 'begin' }, leader);
  await engine.artifact({ ...overall, path: 'value.mjs' }, leader);
  await engine.review({ ...overall, action: 'accept', notes: 'Candidate reviewed; all declared gates still required.', evidence: [await verify(null)] }, leader);
  while (engine.ledger.read(run.id).status === 'integrating') { await Engine.prototype.tick.call(engine); await new Promise(r => setTimeout(r, 25)); }
  const final = engine.ledger.read(run.id);
  if (symlink) assert.equal(final.final_evidence.find(e => e.gate_id === 'collect')?.artifacts?.length || 0, 0, 'Collector evidence cannot include an outside symlink target');
  if (symlink) assert.ok(final.final_reports.some(r => r.code === 0 && r.stdout?.includes('link-created')), 'The actual collector must create the link; command failure does not exercise report collection');
  if (missing || stale || symlink) { assert.notEqual(final.status, 'completed', 'A missing or stale expected report cannot prove a fresh collection'); assert.match(final.last_error, /report|gate/i); }
  else {
    assert.equal(final.status, 'completed', final.last_error);
    assert.ok(final.final_evidence.find(e => e.gate_id === 'collect')?.artifacts.some(a => a.path === 'coverage/summary.json'));
    assert.equal(final.final_evidence.find(e => e.gate_id === 'threshold')?.coverage?.collection_gate_id, 'collect');
  }
});
