import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';
import { createPlan } from '../src/runtime/verification.mjs';
// Leader-owned acceptance probes. Run from the reviewed candidate directory.
// Temporary projects only; real command workers, no model or live service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

async function fixture(t, duplicate = false, delivery = 'patch', slow = false) {
  const root = mkdtempSync(join(tmpdir(), 'coact-leader-gates-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(sandboxAvailable(workspace), true, 'Real platform execution is required; unavailable is not a pass');
  writeFileSync(join(workspace, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(workspace, 'untouched.txt'), 'original user input\n');
  for (const file of ['first.mjs', 'second.mjs']) writeFileSync(join(workspace, file),
    "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);\n" +
    (slow && file === 'second.mjs' ? 'await new Promise(resolve => setTimeout(resolve, 1500));\n' : ''));
  const commands = [[process.execPath, 'first.mjs'], [process.execPath, duplicate ? 'first.mjs' : 'second.mjs']];
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {}; t.after(() => engine.ledger.close());
  const leader = { role: 'leader', agent: 'codex', session: randomUUID() };
  const created = await engine.start({ workspace, objective: 'Independent required-check fixture', request_key: randomUUID(),
    executor: 'claude-code', delivery, writable_paths: ['value.mjs'],
    acceptance_criteria: ['Every declared independent check is required'], verification_commands: commands }, leader);
  const run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  await engine.claim(cap); await engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  async function execute(command, who = leader, taskId = task.id) {
    let report = await engine.execute(run.id, taskId, { command, request_key: randomUUID(), wait_ms: 0 }, who);
    while (report.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 25));
      report = await engine.execute(run.id, taskId, { command_id: report.command_id }, who);
    }
    assert.equal(report.code, 0, report.stderr || JSON.stringify(report));
    return report;
  }
  // Both executor checks really pass. Their evidence must not fill reviewer gates.
  for (const command of commands) await execute(command, cap);
  const submitted = await engine.submit(cap, { summary: 'Both executor checks passed. Independent reviewer checks remain required.' });
  const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await engine.review({ ...reference, action: 'begin' }, leader);
  assert.equal((await engine.artifact({ ...reference, path: 'value.mjs' }, leader)).content, 'export const value = 2;\n');
  return { engine, run, task, commands, execute, leader, reference, workspace };
}

test('candidate commands retain the plan that authorized their execution', async t => {
  const f = await fixture(t, false, 'apply', true);
  const evidence = [];
  for (const command of f.commands) evidence.push((await f.execute(command)).id);
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Actual task tests passed.', evidence }, f.leader);
  await Engine.prototype.tick.call(f.engine);
  let run = f.engine.ledger.read(f.run.id);
  const ref = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await f.engine.review({ ...ref, action: 'begin' }, f.leader);
  await f.engine.artifact({ ...ref, path: 'value.mjs' }, f.leader);
  const finalEvidence = [];
  for (const command of f.commands) finalEvidence.push((await f.execute(command, f.leader, null)).id);
  await f.engine.review({ ...ref, action: 'accept', notes: 'Actual candidate checks passed; integration gates remain.', evidence: finalEvidence }, f.leader);
  let changed = false, originalCommand;
  while ((run = f.engine.ledger.read(f.run.id)).status === 'integrating') {
    if (!changed && run.command) {
      // Trusted fixture transition, not a claim that public revise permits
      // active plan edits. A running command must preserve its original plan.
      const prior = run.final_plan;
      originalCommand = run.command.id;
      run.final_plan = createPlan({ id: prior.id, revision: prior.revision + 1,
        gates: prior.gates, inputs: { changed_validation_contract: true } });
      f.engine.ledger.save(run); changed = true;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    await Engine.prototype.tick.call(f.engine);
  }
  assert.equal(changed, true, 'The contract must change while a real command is active');
  assert.ok(run.final_reports.some(r => r.command_id === originalCommand && r.code === 0), 'Actual command completed successfully');
  assert.notEqual(run.status, 'completed', 'An old command cannot become evidence under the revised plan');
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n', 'Stale candidate evidence cannot write the target');
});

for (const duplicate of [false, true]) test(duplicate
  ? 'repeated required commands need distinct executions; one report cannot count twice'
  : 'passing executor checks and one reviewer check cannot waive the remaining reviewer check', async t => {
  const f = await fixture(t, duplicate);
  const first = await f.execute(f.commands[0]);
  await assert.rejects(f.engine.review({ ...f.reference, action: 'accept',
    notes: 'Adversarial acceptance with incomplete independent evidence must be refused.', evidence: [first.id] }, f.leader));
  assert.notEqual(f.engine.ledger.read(f.run.id).tasks[0].state, 'accepted');
  if (duplicate) await assert.rejects(f.engine.review({ ...f.reference, action: 'accept',
    notes: 'Repeating an evidence ID must not count as a second execution.', evidence: [first.id, first.id] }, f.leader));
  const second = await f.execute(f.commands[1]);
  assert.notEqual(first.id, second.id);
  await f.engine.review({ ...f.reference, action: 'accept',
    notes: 'Both required independent command executions now passed.', evidence: [first.id, second.id] }, f.leader);
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].state, 'accepted');
});

test('incomplete candidate verification cannot write the target; full verification finishes the applied result', async t => {
  const f = await fixture(t, false, 'apply');
  const taskReports = [];
  for (const command of f.commands) taskReports.push((await f.execute(command)).id);
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Both task checks independently passed.', evidence: taskReports }, f.leader);
  await Engine.prototype.tick.call(f.engine);
  let run = f.engine.ledger.read(f.run.id);
  assert.equal(run.status, 'review_requested');
  const reference = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await f.engine.review({ ...reference, action: 'begin' }, f.leader);
  assert.equal((await f.engine.artifact({ ...reference, path: 'value.mjs' }, f.leader)).content, 'export const value = 2;\n');
  const first = await f.execute(f.commands[0], f.leader, null);
  await assert.rejects(f.engine.review({ ...reference, action: 'accept',
    notes: 'A required candidate check is missing; no target write is permitted.', evidence: [first.id] }, f.leader));
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 1;\n');
  const second = await f.execute(f.commands[1], f.leader, null);
  await f.engine.review({ ...reference, action: 'accept', notes: 'Both independent candidate checks passed.', evidence: [first.id, second.id] }, f.leader);
  do {
    await Engine.prototype.tick.call(f.engine);
    run = f.engine.ledger.read(f.run.id);
    if (run.status !== 'integrating') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (true);
  assert.equal(run.status, 'completed', run.last_error);
  assert.equal(run.result.integrated, true);
  assert.equal(readFileSync(join(f.workspace, 'value.mjs'), 'utf8'), 'export const value = 2;\n');
  assert.ok(run.result.reports.length >= 2, 'actual target verification has its own reports');
  assert.ok(run.result.reports.every(report => report.code === 0));
  assert.ok(run.result.reports.every(report => ![first.id, second.id, ...taskReports].includes(report.id)), 'V4 must execute fresh checks');
});

test('a user edit to an unpatched file during target verification invalidates completion and is preserved', async t => {
  const f = await fixture(t, false, 'apply', true);
  const taskReports = [];
  for (const command of f.commands) taskReports.push((await f.execute(command)).id);
  await f.engine.review({ ...f.reference, action: 'accept', notes: 'Task checked independently.', evidence: taskReports }, f.leader);
  await Engine.prototype.tick.call(f.engine);
  let run = f.engine.ledger.read(f.run.id);
  const reference = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await f.engine.review({ ...reference, action: 'begin' }, f.leader);
  await f.engine.artifact({ ...reference, path: 'value.mjs' }, f.leader);
  const candidateReports = [];
  for (const command of f.commands) candidateReports.push((await f.execute(command, f.leader, null)).id);
  let reviewSettled = false;
  const decision = f.engine.review({ ...reference, action: 'accept', notes: 'Candidate checked independently.', evidence: candidateReports }, f.leader)
    .then(value => ({ value }), error => ({ error })).finally(() => { reviewSettled = true; });
  // Wait for an observable application, with no execution deadline.
  while (readFileSync(join(f.workspace, 'value.mjs'), 'utf8').includes('value = 1')) {
    await new Promise(resolve => setTimeout(resolve, 25));
    await Engine.prototype.tick.call(f.engine);
    run = f.engine.ledger.read(f.run.id);
    if (reviewSettled && run.status !== 'integrating') {
      const result = await decision;
      assert.fail(result.error?.message || run.last_error || 'Target was not applied');
    }
  }
  assert.equal(f.engine.ledger.read(f.run.id).status, 'integrating');
  writeFileSync(join(f.workspace, 'untouched.txt'), 'concurrent user edit\n');
  const result = await decision; if (result.error) throw result.error;
  do {
    await Engine.prototype.tick.call(f.engine);
    run = f.engine.ledger.read(f.run.id);
    if (run.status !== 'integrating') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (true);
  assert.notEqual(run.status, 'completed', 'The actual delivered source differs from the verified target snapshot');
  assert.equal(readFileSync(join(f.workspace, 'untouched.txt'), 'utf8'), 'concurrent user edit\n');
});
