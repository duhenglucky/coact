// Actual task self-test and independent review, with truthful role/workspace binding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { createPlan } from '../src/runtime/verification.mjs';
for (const scenario of ['complete', 'stale', 'legacy', 'plan_changed', 'legacy_intent']) test(scenario === 'stale'
  ? 'task self-test evidence from an older source cannot certify the submitted source'
  : scenario === 'legacy' ? 'explicit task plan cannot waive the legacy required reviewer command'
  : scenario === 'legacy_intent' ? 'a recovered legacy intent without a start-time plan cannot acquire the current binding'
  : scenario === 'plan_changed' ? 'an in-flight command cannot be relabeled as evidence for a revised task plan'
  : 'configured task V1/V2 retain real executor/reviewer identities and appear in their own public scope', async t => {
  const changedAfterSelfTest = scenario === 'stale';
  const root = mkdtempSync('/tmp/coact-task-plan-'), project = join(root, 'project');
  mkdirSync(project); writeFileSync(join(project, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(project, 'check.mjs'), "import assert from 'node:assert/strict'; import {value} from './value.mjs'; assert.equal(value,2);await new Promise(r=>setTimeout(r,200));\n");
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'task-plan-reviewer' };
  const command = [process.execPath, 'check.mjs'];
  const legacyCommand = [process.execPath, '-e', 'import("./check.mjs")'];
  const run = await engine.start({ workspace: project, objective: 'Task gate provenance', request_key: randomUUID(), delivery: 'patch',
    tasks: [{ key: 'task', executor: 'claude-code', objective: 'Set value to two', writable_paths: ['value.mjs'],
      acceptance_criteria: ['value is two'], verification_commands: scenario === 'legacy' ? [legacyCommand] : [], verification_plan: { gates: [
        { id: 'self', layer: 'V1', command }, ...(changedAfterSelfTest ? [] : [{ id: 'independent', layer: 'V2', command }])
      ] } }] }, leader);
  const pending = engine.publicRun(engine.ledger.read(run.id)).summary?.verification?.scopes?.find(s => s.task_id === 'task');
  await t.test('the public task scope shows all configured pending gates', () => {
    assert.ok(pending, 'The configured task plan cannot be silently discarded');
    assert.equal(pending.complete, false);
    assert.equal(pending.gates.find(g => g.gate_id === 'self')?.state, 'not_run');
    if (!changedAfterSelfTest) assert.equal(pending.gates.find(g => g.gate_id === 'independent')?.state, 'not_run');
    assert.ok(pending.gates.every(g => g.state === 'not_run'));
  });
  const current = engine.ledger.read(run.id), task = current.tasks[0];
  task.workspace = join(current.directory, 'fixture-worker'); task.base = copySnapshot(current.staging, task.workspace);
  task.attempt = randomUUID(); task.state = 'launching'; engine.ledger.save(current);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  await engine.claim(cap); await engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n' });
  let changedPlan = false;
  const execute = async (who, argv = command) => {
    let result = await engine.execute(run.id, task.id, { command: argv, request_key: randomUUID(), wait_ms: 0 }, who);
    if (['plan_changed', 'legacy_intent'].includes(scenario) && who === cap && !changedPlan) {
      assert.equal(result.status, 'running');
      // A trusted fixture contract transition while an actual command runs;
      // collection must retain the plan that authorized the command at start.
      const updated = engine.ledger.read(run.id), target = updated.tasks[0], prior = target.verification_plan;
      target.verification_plan = createPlan({ id: prior.id, revision: prior.revision + 1, gates: prior.gates, inputs: { revision_reason: 'new task validation contract' } });
      if (scenario === 'legacy_intent') {
        // Trusted legacy-recovery fixture: the real command is active, but its
        // persisted intent predates start-time plan snapshots. Never re-sign it.
        delete target.command.operation.verification_plan;
        delete target.command.operation.gate_contract;
        const handle = engine.commands.get(run.id + '/' + task.id);
        delete handle.operation.verification_plan;
        delete handle.operation.gate_contract;
      }
      engine.ledger.save(updated); changedPlan = true;
    }
    while (result.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 25));
      result = await engine.execute(run.id, task.id, { command_id: result.command_id }, who);
    }
    assert.equal(result.code, 0, result.error || result.stderr); return result;
  };
  const self = await execute(cap);
  if (changedAfterSelfTest)
    await engine.write(cap, { path: 'value.mjs', content: 'export const value = 2;\n// Source changed after the self-test\n' });
  const submitted = await engine.submit(cap, { summary: 'Actual task self-test passed; independent review remains.' });
  const ref = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
  await engine.review({ ...ref, action: 'begin' }, leader);
  await engine.artifact({ ...ref, path: 'value.mjs' }, leader);
  await assert.rejects(engine.review({ ...ref, action: 'accept', notes: 'Executor report cannot stand in for review.', evidence: [self.id] }, leader));
  const independent = await execute(leader);
  assert.equal(self.identity.role, 'executor'); assert.equal(self.identity.session, task.attempt);
  assert.equal(independent.identity.agent, 'codex'); assert.equal(independent.identity.session, leader.session);
  await t.test('independent review uses a separate source copy', () =>
    assert.notEqual(self.cwd, independent.cwd, 'Independent review executes in its own source copy'));
  if (changedAfterSelfTest || ['plan_changed', 'legacy_intent'].includes(scenario)) {
    await assert.rejects(engine.review({ ...ref, action: 'accept', notes: 'An old self-test cannot certify this submitted version.', evidence: [independent.id] }, leader));
    assert.notEqual(engine.ledger.read(run.id).tasks[0].state, 'accepted');
    return;
  }
  const evidence = [independent.id];
  if (scenario === 'legacy') {
    await assert.rejects(engine.review({ ...ref, action: 'accept', notes: 'Legacy required command is still missing.', evidence }, leader));
    evidence.push((await execute(leader, legacyCommand)).id);
  }
  await engine.review({ ...ref, action: 'accept', notes: 'Actual task source and every independent test passed.', evidence }, leader);
  const final = engine.publicRun(engine.ledger.read(run.id)).summary.verification.scopes.find(s => s.task_id === task.id);
  assert.equal(final.complete, true); assert.ok(final.gates.every(g => g.state === 'passed'));
});
