// Actual temporary Git repository and prepared verifier; never touches the main repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';
let gitBinary, gitError;
try { gitBinary = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(); execFileSync(gitBinary, ['--version']); }
catch (error) { gitError = error; }
for (const taskScoped of [false, true]) for (const mismatch of [false, true]) test((taskScoped ? 'task review: ' : 'run integration: ') + (mismatch ? 'a verifier pinned to another Git commit cannot satisfy the requested diff base'
  : 'real Git baseline, independent verifier and applied-target gates use the same pinned commit'), async t => {
  if (gitError) { t.skip('Git unavailable; host Git verification required'); return; }
  if (!sandboxAvailable(tmpdir())) { t.skip('Verified platform sandbox unavailable; host Git flow verification required'); return; }
  const root = mkdtempSync(join(tmpdir(), 'coact-git-flow-')), workspace = join(root, 'project'); mkdirSync(workspace);
  let engine; t.after(() => { engine?.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const git = (...args) => execFileSync(gitBinary, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-C', workspace, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'check.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);\n");
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'git-flow', version: '1.0.0' }));
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'A'); const a = git('rev-parse', 'HEAD');
  writeFileSync(join(workspace, 'note.txt'), 'newer commit B\n'); git('add', '.'); git('commit', '-qm', 'B'); const b = git('rev-parse', 'HEAD');
  mkdirSync(join(workspace, 'node_modules'));
  const pnpm = join(root, 'pnpm'); mkdirSync(join(pnpm, 'bin'), { recursive: true });
  writeFileSync(join(pnpm, 'package.json'), JSON.stringify({ name: 'pnpm', version: '9.0.0' }));
  writeFileSync(join(pnpm, 'bin/pnpm.cjs'), '#!/usr/bin/env node\n'); // Metadata only, never executed.
  const dataRoot = join(root, 'data'); mkdirSync(dataRoot);
  const preparedBase = mismatch ? b : a;
  writeFileSync(join(dataRoot, 'config.json'), JSON.stringify({ development_environments: { [workspace]: {
    dependencies: 'copy', pnpm: join(pnpm, 'bin/pnpm.cjs'), outputs: ['coverage'], git_base: preparedBase
  } } }));
  assert.equal(sandboxAvailable(workspace), true);
  engine = new Engine({ dataRoot, adapters: { available: () => true } }); engine.tick = async () => {};
  const leader = { role: 'leader', agent: 'codex', session: 'git-flow-leader' }, check = [process.execPath, 'check.mjs'];
  const diff = [process.execPath, '-e', 'const assert=require("node:assert/strict");assert.equal(require("node:child_process").execFileSync(' + JSON.stringify(gitBinary) + ',["rev-parse","HEAD"],{encoding:"utf8"}).trim(),' + JSON.stringify(preparedBase) + ');'];
  const created = engine.start({ workspace, request_key: 'git-flow', objective: 'Pinned Git verification', coverage_base: a,
    executor: 'claude-code', writable_paths: ['value.mjs'], acceptance_criteria: ['value two and actual pinned Git baseline'], verification_commands: [check],
    ...(taskScoped ? { tasks: [{ key:'implementation', executor:'claude-code', objective:'Pinned task review',
      writable_paths:['value.mjs'], acceptance_criteria:['Actual Git base matches'], verification_commands:[check],
      verification_plan:{gates:[{id:'task-diff',layer:'V2',command:diff,requires_diff_base:true}]} }] }
      : { verification_plan: { gates: [{ id: 'diff', layer: 'V3', command: diff, requires_diff_base: true }] } })
  }, leader);
  await engine.ensureBaseline(engine.ledger.read(created.id));
  let run = engine.ledger.read(created.id), task = run.tasks[0];
  assert.equal(run.workspace_baseline.coverage_base, a);
  assert.equal(run.workspace_baseline.head, b);
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = 'fixture-executor'; task.state = 'launching'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  engine.claim(cap); engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  const submitted = engine.submit(cap, { summary: 'Actual source and pinned Git review.' });
  const ref = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  const verify = async (taskId, command = check) => {
    let r = await engine.execute(run.id, taskId, { command, wait_ms: 0 }, leader);
    while(r.status === 'running') { await new Promise(resolve => setTimeout(resolve, 25)); r = await engine.execute(run.id, taskId, { command_id: r.command_id }, leader); }
    assert.equal(r.code, 0, r.error || r.stderr); return r.id;
  };
  await engine.review({ ...ref, action: 'begin' }, leader); await engine.artifact({ ...ref, path: 'value.mjs' }, leader);
  const taskEvidence=[await verify(task.id)];
  if (taskScoped) {
    const checkAndAccept=async()=>{taskEvidence.push(await verify(task.id,diff));return engine.review({...ref,action:'accept',notes:'Actual pinned task Git verifier checked.',evidence:taskEvidence},leader)};
    if(mismatch){await assert.rejects(checkAndAccept(),/Git baseline|Task verification plan/);return;}
    await checkAndAccept();
  } else await engine.review({ ...ref, action: 'accept', notes: 'Read source; independent real test passed.', evidence: taskEvidence }, leader);
  await Engine.prototype.tick.call(engine); run = engine.ledger.read(run.id);
  const overall = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await engine.review({ ...overall, action: 'begin' }, leader); await engine.artifact({ ...overall, path: 'value.mjs' }, leader);
  await engine.review({ ...overall, action: 'accept', notes: 'Review candidate; all diff-base gates remain required.', evidence: [await verify(null)] }, leader);
  while(engine.ledger.read(run.id).status === 'integrating') { await Engine.prototype.tick.call(engine); await new Promise(resolve => setTimeout(resolve, 25)); }
  const final = engine.ledger.read(run.id);
  if(mismatch) assert.notEqual(final.status, 'completed', 'The actual verifier Git base differs from the declared coverage base');
  else { assert.equal(final.status, 'completed', final.last_error); assert.ok(final.final_evidence.filter(e => e.gate_id.startsWith('diff')).every(e => e.binding.diff_base_commit === a)); }
});
