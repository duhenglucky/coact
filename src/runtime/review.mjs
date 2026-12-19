import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { now, requireText } from './config.mjs';
import { manifest, manifestHash, readArtifact, applyArtifact, copySnapshot } from './files.mjs';

// Review/acceptance extracted from Engine. The workflow stays the original one
// — authorize, bind the request/artifact, then either begin (with its
// persisted receipt and takeover rules) or validate independent evidence and
// record the decision — split into small private helpers by responsibility.
// Every state mutation still goes through the caller's engine (`engine.ledger`,
// `engine.task`, `engine.evaluateTaskPlan`, …), so Engine.review remains a thin
// `this` delegate with unchanged semantics, events and persisted records.

// Terminal run statuses: no review can be recorded on a finished run. Mirrors
// the engine's terminal set locally so this module never imports the engine
// back.
const TERMINAL_RUN_STATUSES = new Set(['completed', 'cancelled', 'failed']);

// Construct the reviewer's independent workspace from the frozen submission:
// every file is copied and verified byte-for-byte against the submitted
// snapshot hash, and the copy is bound to the review request and artifact
// digest. Later drift fails the immutable-submission check, so the review
// workspace can never silently diverge from what was submitted.
function prepareReviewWorkspace(run, task, input) {
  if (!task.submitted_snapshot) return;
  const artifact = task.artifacts.at(-1);
  if (!artifact || artifact.digest !== input.artifact_hash) throw new Error('Stale artifact for the review workspace');
  readArtifact(artifact);
  const workspace = join(run.directory, 'reviews', task.id, input.request_id, 'workspace');
  if (existsSync(workspace)) {
    let intact = false;
    try { intact = manifestHash(manifest(workspace)) === task.submitted_snapshot; } catch { intact = false; }
    if (intact) { task.review_workspace = workspace; task.review_request_id = input.request_id;
      task.review_artifact_hash = artifact.digest; return; }
    rmSync(workspace, { recursive: true, force: true });
  }
  copySnapshot(task.workspace, workspace);
  if (manifestHash(manifest(workspace)) !== task.submitted_snapshot)
    throw new Error('Review workspace does not match the frozen submission');
  task.review_workspace = workspace; task.review_request_id = input.request_id; task.review_artifact_hash = artifact.digest;
}

// Begin/takeover. The persisted receipt is what later waits read to keep an
// owned review quiet for its own session; it is written only by this precise
// begin — notification delivery alone never owns a review.
function beginReview(engine, run, task, input, who) {
  const target = task || run, artifact = task ? task.artifacts.at(-1) : run.artifact;
  const state = task ? task.state : run.status;
  const session = who.session || who.attempt;
  if (state === 'reviewing') {
    const owner = target.review_owner;
    // A repeated begin by the session that already owns this exact request
    // and artifact is an idempotent no-op. A 'reviewing' state WITHOUT a
    // persisted receipt (older records, a managed reviewer's leftover) or
    // owned by a session that explicitly resumed away is taken over by
    // this precise begin.
    if (owner && owner.agent === who.agent && owner.session === session
      && owner.request_id === target.request_id && owner.artifact_hash === artifact.digest)
      return engine.publicRun(run);
  } else if (state !== 'review_requested') throw new Error('Review is not pending');
  if (task) {
    // The independent review happens on its OWN workspace: a real copy of
    // the frozen submission, bound to this request and artifact hash. The
    // reviewer never shares the executor's live task workspace.
    prepareReviewWorkspace(run, task, input);
    task.state = 'reviewing';
  } else run.status = 'reviewing';
  target.review_owner = { agent: who.agent, session, request_id: target.request_id, artifact_hash: artifact.digest, started_at: now() };
  engine.ledger.save(run); engine.ledger.event(run.id, who.agent, task?.executor || null, 'review.started', { task_id: task?.id || '$run', request_id: target.request_id });
  return engine.publicRun(run);
}

// Independent-evidence validation for a decision. Notes are required; every
// cited evidence id must be a real report from the reviewer (never the
// executor) that is still fresh against the CURRENT artifact, and an accept
// must cover every required verification command with distinct real
// executions. An unsatisfied task verification plan blocks acceptance.
function validateEvidence(engine, run, task, input, who) {
  const state = task ? task.state : run.status;
  if (state !== 'reviewing' || !['accept', 'changes'].includes(input.action)) throw new Error('Begin the current review before recording a decision');
  requireText(input.notes, 'review notes', 8000);
  if (!Array.isArray(input.evidence) || !input.evidence.length || input.evidence.some(e => typeof e !== 'string' || !e.trim())) throw new Error('Independent review evidence is required');
  const reports = task?.reports || run.final_reports;
  for (const evidence of input.evidence) {
    if (evidence.startsWith('manual:')) continue;
    const report = reports.find(r => r.id === evidence);
    if (!report || report.identity.role === 'executor') throw new Error('Evidence must come from the reviewer, not the executor');
    if (input.action === 'accept' && (report.contract_revision !== (task?.contract_revision || run.contract_revision || 1) || report.code !== 0 || report.timed_out || report.input_hash !== report.result_hash || report.input_hash !== manifestHash(manifest(task ? task.workspace : run.staging))))
      throw new Error('Verification failed or its workspace changed; verify the current artifact again');
  }
  if (input.action !== 'accept') return;
  if (!input.evidence.some(e => !e.startsWith('manual:'))) throw new Error('This task requires independent execution evidence');
  // EVERY required verification command needs its own distinct actual
  // execution, consumed by the report's real identity (report.id — one
  // actual command execution is one report identity). A duplicated
  // command needs a second distinct execution, the same report id listed
  // twice can never satisfy two commands, and executor self-test passes
  // never replace reviewer checks. A task-scoped verification plan is
  // evaluated instead, with the same unique-consumption rule.
  // Legacy verification_commands keep their own unique-consumption check;
  // a task verification plan is evaluated ADDITIONALLY, so coexisting
  // plans and commands can never let either requirement be ignored. One
  // actual execution (one report id, one producing command_id) is consumed
  // once: the same report id listed twice can never satisfy two commands.
  const commands = task?.verification_commands.length ? task.verification_commands : run.final_commands;
  const pool = input.evidence.filter(e => !e.startsWith('manual:')).map(id => reports.find(r => r.id === id));
  const used = new Set();
  for (const argv of commands) {
    const report = pool.find(r => r && !used.has(r.id) && !(r.command_id && used.has('command:' + r.command_id))
      && JSON.stringify(r.argv) === JSON.stringify(argv));
    if (!report) throw new Error(`Independent execution evidence must cover every required verification command with a distinct reviewer execution; no unused evidence matches: ${argv.join(' ')}`);
    used.add(report.id);
    if (report.command_id) used.add('command:' + report.command_id);
  }
  if (task?.verification_plan) {
    const result = engine.evaluateTaskPlan(task, who, run);
    if (!result.complete)
      throw new Error('Task verification plan is not satisfied; acceptance is blocked: '
        + result.gates.filter(g => g.required && !(g.state === 'passed' || g.state === 'not_applicable' || (g.baseline_only && g.state === 'code_failure')))
          .map(g => `${g.gate_id} ${g.state}${g.reason ? ' (' + g.reason + ')' : ''}`).join('; '));
  }
}

// Persist the decision and apply its effects: the review record and task/run
// state move in one ledger transaction, then the recorded decision drives
// rework (with its round limit), acceptance application to staging, overall
// integration or the attention handback.
async function recordDecision(engine, run, task, input, who) {
  const target = task || run, artifact = task ? task.artifacts.at(-1) : run.artifact;
  const record = { at: now(), request_id: input.request_id, artifact_hash: input.artifact_hash,
    contract_revision: task?.contract_revision || run.contract_revision || 1, decision: input.action === 'accept' ? 'accepted' : 'changes_requested',
    reviewer: { agent: who.agent, session: who.session || who.attempt, native_session: (task?.review_worker || run.review_worker)?.native_session || null,
      managed: who.role === 'reviewer' }, notes: input.notes, evidence: input.evidence };
  if (input.action === 'accept' && (task?.submitted_snapshot || run.submitted_snapshot) !== manifestHash(manifest(task ? task.workspace : run.staging)))
    throw new Error('Reviewed files changed after submission; a new submission is required');
  engine.ledger.transaction(() => {
    if (task) task.reviews.push(record); else (run.reviews ||= []).push(record);
    if (task) { task.state = record.decision; if (input.action === 'accept') task.staging_applied = false; } else run.status = record.decision;
    engine.ledger.save(run); engine.ledger.event(run.id, who.agent, task?.executor || null, 'review.' + record.decision, { task_id: task?.id || '$run', ...record });
  });
  if (task && input.action === 'changes') {
    engine.ledger.revoke(run.id, task.id);
    if (task.round >= run.max_reworks) { run.status = 'attention'; run.last_error = 'Rework limit reached'; }
    else { task.round++; task.state = 'queued'; task.request_id = null; }
    engine.ledger.save(run);
  } else if (task && input.action === 'accept') {
    try { applyArtifact(artifact, run.staging, { resume: true }); task.staging_applied = true; engine.ledger.save(run); }
    catch (error) { run.status = 'attention'; run.last_error = error.message; engine.ledger.save(run); throw error; }
  } else if (!task && input.action === 'accept') {
    if (run.delivery === 'patch') { run.status = 'completed'; run.result = { delivery: 'patch', artifact, integrated: false }; engine.ledger.save(run); }
    else await engine.integrate(run.id);
  } else { run.status = 'attention'; run.last_error = 'Overall review requested changes; leader must update the task contract'; engine.ledger.save(run); }
  queueMicrotask(() => engine.tick()); return engine.publicRun(engine.ledger.read(run.id));
}

export async function recordReview(engine, input, who) {
  engine.assertNotCleaning(input.run_id, input.task_id === '$run' ? null : input.task_id || null);
  if (input.task_id === '$run') input = { ...input, task_id: undefined };
  const run = engine.ledger.read(input.run_id), task = input.task_id ? engine.task(run, input.task_id) : null;
  if (run.status === 'paused' || TERMINAL_RUN_STATUSES.has(run.status)) throw new Error('Run is paused or finished');
  // The managed reviewer capability or the current leader session authorizes
  // a review; anything else is refused before any state is written.
  if (who.role === 'reviewer') {
    engine.reviewer(run, who);
    if (who.run_id !== run.id || who.task_id !== (task?.id || '$run') || who.attempt !== (task?.request_id || run.request_id)) throw new Error('Wrong reviewer capability');
  } else engine.leader(run, who);
  const target = task || run, artifact = task ? task.artifacts.at(-1) : run.artifact;
  if (!artifact || input.request_id !== target.request_id || input.artifact_hash !== artifact.digest) throw new Error('Stale review request or artifact');
  readArtifact(artifact);
  if (input.action === 'begin') return beginReview(engine, run, task, input, who);
  validateEvidence(engine, run, task, input, who);
  return recordDecision(engine, run, task, input, who);
}
