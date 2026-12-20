import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { now, projectPermissions } from './config.mjs';
import { applyArtifact, freezeArtifact, manifest, manifestHash } from './files.mjs';
import { NATIVE_OBSERVATION_ERROR } from './adapters.mjs';
import { executionMode, NATIVE_EXECUTION } from './native-execution.mjs';

// One collaboration owns its errors. A failed freeze must never stop
// siblings from progressing or produce a partial review request.
export async function advanceRun(engine, run, policy, observedNativeRoots) {
  if (engine.cleanups.has(run.id)) return;
  // Old services stored transient monitoring errors as a workflow blocker.
  // Clear only that exact marker once each native attempt is observable or
  // has a confirmed handoff, leaving other workflow blockers alone.
  if (run.status === 'attention' && run.last_error === NATIVE_OBSERVATION_ERROR && !run.pending_pause && !run.integration && !run.request_id
      && !run.tasks.some(t => t.execution_blocker || ['failed', 'attention', 'waiting_user', 'paused'].includes(t.state))) {
    const native = run.tasks.filter(t => executionMode(t) === NATIVE_EXECUTION && t.state !== 'queued');
    if (native.length && native.every(t => t.worker ? observedNativeRoots.has(run.id + '/' + t.id + '/executor')
      : (t.native_submission?.exited && t.native_submission.attempt === t.attempt)
        || (['review_requested', 'reviewing', 'accepted'].includes(t.state) && t.request_id && t.artifacts.length))) {
      run.status = 'active'; delete run.last_error; engine.ledger.save(run);
      engine.ledger.event(run.id, 'coact', run.leader, 'session.observed', { task_ids: native.map(t => t.id), native_observation: 'restored' });
    }
  }
  if (run.status === 'integrating' && run.integration) { await engine.advanceIntegration(run.id); return; }
  if (run.status === 'active' || run.status === 'attention') { await engine.ensureBaseline(run); run = engine.ledger.read(run.id); }
  if ([...engine.children.keys(), ...engine.commands.keys()].some(key => key.startsWith(run.id + '/')) &&
      Date.now() - Date.parse(engine.ledger.lastObservation(run.id) || 0) >= policy.progress_observation_ms) {
    const snapshot = engine.publicRun(run);
    // The to-check identity travels with the observation: WHICH live
    // tasks are stale, each as of its own last substantive progress
    // marker. The original-chat wait dedups reminders by this condition
    // instead of every new observation seq, while real progress (a moved
    // marker) makes a task that resumed and went stale again promptable.
    const stale = snapshot.processes.filter(p => p.state === 'alive' && engine.staleSince(run, p.task_id) >= policy.progress_stale_ms);
    const taskIds = [...new Set(stale.map(p => p.task_id))];
    const progressMarkers = [...new Set(stale.map(p =>
      p.task_id + '@' + (engine.ledger.progress(run.id, p.task_id === '$run' ? null : p.task_id)?.at || run.created_at)))];
    engine.ledger.event(run.id, 'coact', run.leader, 'session.observed', {
      processes: snapshot.processes, last_progress_at: snapshot.monitoring.last_progress_at,
      needs_check: snapshot.monitoring.needs_check,
      ...(taskIds.length ? { task_ids: taskIds, progress_markers: progressMarkers } : {}),
      note: snapshot.monitoring.note,
      meaning: '仅核实进程状态，不代表有新成果；不设置执行期限或自动终止。' });
  }
  if (run.status === 'attention' && run.tasks.some(task => task.state === 'queued' && task.dependencies.every(id => engine.task(run, id).state === 'accepted'))) {
    run.status = 'active'; engine.ledger.save(run);
  }
  if (run.status === 'active') for (const task of run.tasks) if (task.state === 'accepted' && task.staging_applied === false) {
    try { applyArtifact(task.artifacts.at(-1), run.staging, { resume: true }); task.staging_applied = true; engine.ledger.save(run); }
    catch (error) { run.status = 'attention'; run.last_error = error.message; engine.ledger.save(run); }
  }
  if (run.status === 'review_requested' && run.background_review && !run.review_worker &&
      (run.max_parallel === 0 || [...engine.children.keys()].filter(key => key.startsWith(run.id + '/')).length < run.max_parallel)) {
    const key = run.id + '/$run/reviewer', token = engine.ledger.issue(run.id, '$run', run.request_id, 'reviewer', run.leader);
    engine.saveUsage(run.id, { task_id: '$run', role: 'reviewer', attempt_id: run.request_id, agent: run.leader });
    try {
      const handle = engine.adapters.launch({ agent: run.leader, workspace: run.staging, effort: run.effort,
        directory: join(run.directory, 'sessions', 'overall', run.request_id), token, dataRoot: engine.root, role: 'reviewer',
        onEvent: data => {
          if (data.type === 'adapter.usage') {
            engine.saveUsage(run.id, { task_id: '$run', role: 'reviewer', attempt_id: run.request_id, agent: run.leader }, data.usage);
          }
          if (data.session_id) { const latest = engine.ledger.read(run.id); if (latest.review_worker) { latest.review_worker.native_session = data.session_id; engine.ledger.save(latest); } }
          engine.ledger.event(run.id, run.leader, null, data.type, { task_id: '$run', role: 'reviewer', ...data });
        },
        onExit: result => engine.exited(run.id, '$run', 'reviewer', key, result) });
      engine.children.set(key, handle); run = engine.ledger.read(run.id); run.review_worker = { pid: handle.pid, stamp: handle.stamp, agent: run.leader, role: 'reviewer', started_at: now() }; engine.ledger.save(run);
    } catch (error) { run.background_review = false; run.last_error = error.message; engine.ledger.save(run); }
  }
  // Drain confirmed native exits independently of sibling failures.
  // Attention still prevents new launches and overall delivery, while
  // each pending handoff retains its own source/attempt/gate checks.
  if (['active', 'attention'].includes(run.status)) for (const candidate of run.tasks) {
    run = engine.ledger.read(run.id);
    if (!['active', 'attention'].includes(run.status)) break;
    const task = engine.task(run, candidate.id);
    if (task.state === 'running' && executionMode(task) === NATIVE_EXECUTION && task.native_submission?.exited)
      await engine.advanceNativeSubmission(run, task);
  }
  run = engine.ledger.read(run.id);
  if (run.status !== 'active') return;
  // A grant can be re-enabled after the previous CLI finished stopping.
  if (run.tasks.some(t => t.execution_blocker) && projectPermissions(run.workspace, engine.root).full_access) {
    engine.nativePermissionsChanged(run.workspace); run = engine.ledger.read(run.id);
  }
  // Run-level V0 baseline preflight: every configured baseline gate must
  // be recorded BEFORE the first executor of this run starts. One
  // launch/collection step per tick — other tasks and other runs are
  // never blocked by a slow baseline.
  if (engine.ensureRunPreflight(run)) { run = await engine.advanceRunPreflight(run) || run; return; }
  for (const candidate of run.tasks) {
    run = engine.ledger.read(run.id); const task = engine.task(run, candidate.id);
    const active = [...engine.children.keys()].filter(key => key.startsWith(run.id + '/')).length;
    if (run.max_parallel > 0 && active >= run.max_parallel) continue;
    if (task.state === 'launching' && task.preflight?.some(g => g.state !== 'done')) {
      // Advance the task's V0 preflight one step; launches yield the
      // scheduler immediately, so other tasks keep moving this tick.
      run = await engine.advanceTaskPreflight(run, task) || run; continue;
    }
    if (task.state === 'launching' && task.preflight?.every(g => g.state === 'done') && !task.worker) {
      run = await engine.advanceTaskPreflight(run, task) || run; continue;
    }
    if (task.state === 'queued' && task.dependencies.every(id => engine.task(run, id).state === 'accepted')) await engine.launch(run, task);
    else if (run.background_review && task.state === 'review_requested' && !engine.children.has(run.id + '/' + task.id + '/executor')) await engine.launch(run, task, 'reviewer');
  }
  run = engine.ledger.read(run.id);
  if (run.tasks.every(t => t.state === 'accepted') && !run.artifact) {
    run.artifact = freezeArtifact(run.staging, run.base, join(run.directory, 'artifacts', 'overall', randomUUID()), [...run.tasks.flatMap(t => t.writable_paths), ...(run.final_writable_paths || [])]);
    run.submitted_snapshot = manifestHash(manifest(run.staging));
    run.request_id = randomUUID(); run.status = 'review_requested';
    run.artifact.request_id = run.request_id; run.artifact.criteria = [...run.final_criteria];
    run.artifact.version = (run.artifacts_history?.length || 0) + 1; (run.artifacts_history ||= []).push(run.artifact);
    engine.ledger.transaction(() => {
      engine.ledger.save(run);
      engine.ledger.event(run.id, 'coact', run.leader, 'review.requested', { task_id: '$run', request_id: run.request_id, artifact_hash: run.artifact.digest, delivery: 'queued' });
    });
  }
}
