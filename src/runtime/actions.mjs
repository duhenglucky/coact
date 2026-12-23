import { clipText } from './context.mjs';
import { hash } from './config.mjs';

const terminal = new Set(['completed', 'cancelled', 'failed']);
const reviewStates = new Set(['review_requested', 'reviewing']);

function sameCondition(a, b) {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

// The tasks one observation asks about. An event wait never ends for a task
// that is merely alive: ordinary progress and a quiet five minutes are not
// handoffs, so an alive process with no failure keeps waiting. A process whose
// state cannot be confirmed (unknown or gone) still earns one deduplicated
// check. Explicit failures return through their own attention actions above,
// and nothing here kills or reassigns a running task.
function observationTasks(payload, eventMode) {
  const processes = Array.isArray(payload.processes) ? payload.processes : [];
  let taskIds = Array.isArray(payload.task_ids) && payload.task_ids.length ? payload.task_ids : ['$run'];
  if (eventMode) taskIds = taskIds.filter(taskId => processes.find(p => p.task_id === taskId)?.state !== 'alive');
  return { taskIds, processes };
}

// The dedup condition one observation presents. Bounded callers keep the
// legacy whole-observation markers. An event wait narrows them to one identity
// per returned task — its own last substantive progress marker plus the
// observed process state and pid — so a delivered check can never acknowledge
// a sibling that was merely alive (that sibling's later real abnormality stays
// visible), while a task that recovered and left again under a new pid or
// state is a genuinely new check and the same abnormality re-observed is the
// same, quiet reminder.
function conditionMarkers(engine, run, payload, eventMode) {
  const { taskIds } = observationTasks(payload, eventMode);
  const markers = Array.isArray(payload.progress_markers) ? payload.progress_markers : [];
  const ledgerMarker = taskId => taskId + '@' + (engine.ledger.progress(run.id, taskId === '$run' ? null : taskId)?.at || run.created_at);
  if (!eventMode) return markers.length ? markers : taskIds.map(ledgerMarker);
  return taskIds.map(taskId => {
    const base = markers.find(marker => typeof marker === 'string' && marker.startsWith(taskId + '@')) ?? ledgerMarker(taskId);
    const process = (Array.isArray(payload.processes) ? payload.processes : []).find(p => p.task_id === taskId);
    const abnormal = process?.state === undefined ? null : [process.state, process.pid].filter(part => part !== undefined).join(':');
    return abnormal ? `${base}@${abnormal}` : base;
  });
}

// Stale-progress reminders are deduped by the to-check CONDITION, never by the
// observation seq: the same unchanged slow tasks stay quiet across new
// observations, while a moved progress marker (real progress happened, the task
// went stale again) is a genuinely new reminder. Abnormal exits are unrelated
// persisted state that always returns through its own attention actions, and a
// condition the host never delivered is never permanently swallowed.
function progressAction(engine, run, input) {
  const observation = engine.ledger.db.prepare("SELECT seq,at,payload FROM timeline WHERE run_id=? AND type='session.observed' ORDER BY seq DESC LIMIT 1").get(run.id);
  const payload = observation ? JSON.parse(observation.payload) : null;
  if (!observation || observation.seq <= (input.cursor || 0) || !payload.needs_check) return [];
  const eventMode = input.mode === 'event';
  const { taskIds, processes } = observationTasks(payload, eventMode);
  if (!taskIds.length) return [];
  // Sibling progress must never mask a named stale task: each named task is
  // judged by its OWN last substantive progress against the observation — the
  // way the whole run used to be judged — so task B moving on can never erase
  // task A's to-check condition. A task whose own progress moved past the
  // observation has really resumed; only an observation without task identity
  // keeps the original run-level check.
  const observedAt = Date.parse(observation.at);
  const resumed = taskId => {
    const at = Date.parse(engine.ledger.progress(run.id, taskId === '$run' ? null : taskId)?.at);
    return Number.isFinite(at) && at > observedAt;
  };
  if (taskIds.every(resumed)) return [];
  const markers = conditionMarkers(engine, run, payload, eventMode);
  const handled = input.handledProgress ?? engine.handledProgress, remember = typeof handled?.has === 'function';
  if (remember && markers.length && markers.every(marker => handled.has(marker))) return [];
  if (!remember) {
    // Hosts without a delivered-conditions memory fall back to the persisted
    // observations: an unchanged condition the checked cursor already covered
    // is the same reminder, not a new todo. Bounded compares the legacy
    // whole-payload markers; an event wait compares the narrowed per-task
    // identities, so a covered check of one task never quiets a condition
    // about a different task — and an anchor whose every process was alive
    // covered nothing.
    const anchor = input.cursor ? engine.ledger.db.prepare("SELECT payload FROM timeline WHERE run_id=? AND type='session.observed' AND seq<=? ORDER BY seq DESC LIMIT 1").get(run.id, input.cursor) : null;
    const anchorPayload = anchor ? JSON.parse(anchor.payload) : null;
    if (anchorPayload?.needs_check) {
      const covered = eventMode ? conditionMarkers(engine, run, anchorPayload, true)
        : Array.isArray(anchorPayload.progress_markers) && anchorPayload.progress_markers.length ? anchorPayload.progress_markers : null;
      if (covered?.length && sameCondition(covered, markers)) return [];
    }
  }
  // A brief per-task process status and the observation identity travel with
  // the reminder, so the leader can locate the task without re-querying the
  // whole collaboration.
  const brief = processes
    .filter(p => taskIds.includes(p.task_id)).map(p => ({ task_id: p.task_id, state: p.state, pid: p.pid }));
  return [{ action: 'inspect_progress', observation_seq: observation.seq, task_ids: taskIds,
    ...(taskIds.length === 1 ? { task_id: taskIds[0] } : {}), progress_markers: markers,
    ...(brief.length ? { processes: brief } : {}),
    details: { tool: 'coact_observe', run_id: run.id, observation_at: observation.at,
      ...(payload.note ? { note: clipText(String(payload.note), 300) } : {}),
      ...(taskIds.length === 1 ? { task_id: taskIds[0] } : {}) } }];
}

// A review receipt (review_owner, persisted by the review begin call) is the
// only acknowledgement: a notification being delivered never owns the work.
// The receipt matches only the exact session that began THIS request on THIS
// artifact version, so a new version or a resumed session always re-prompts.
function ownsReview(target, who, artifact) {
  const owner = target.review_owner;
  return Boolean(owner && owner.agent === who.agent && owner.session === who.session
    && owner.request_id === target.request_id && owner.artifact_hash === artifact.digest);
}

// Independent checks that completed while THIS session owned the current
// review are new results — but freshness is bound precisely to the CURRENT
// review, not to the completion moment. The command's review identity is
// frozen at START (request, artifact version, frozen source) and travels onto
// the collected report, so a check that started under an older request or
// version keeps that older binding even when it only completes after a
// takeover or a new submission: it is never re-branded as a new result of the
// current review, and a report with no parseable completion time can never
// prove freshness. All three start-bound identities must be EXACTLY equal: a
// record missing any of them (a legacy receipt from before the binding
// existed) cannot prove it belongs to THIS review, no matter when it
// completed, so a missing field is never read as a wildcard match. Such old
// or unbound records stay readable by explicit
// command_id — only the proactive re-surface is filtered. Executor
// self-tests, other sessions and a different contract revision are never
// re-surfaced either. Reports the host already delivered
// (engine.handledReports, an optional Set of report ids) stay quiet, while
// every report remains readable by explicit command_id; without the Set the
// same recoverable read is offered again — returning an action never consumes
// the report.
function freshVerificationReports(engine, target, who, startedAt, artifact, input) {
  const revision = target.contract_revision || 1, handled = input.handledReports ?? engine.handledReports;
  const since = Date.parse(startedAt), source = artifact?.source_hash || target.submitted_snapshot;
  const fresh = [];
  for (let index = (target.reports || []).length - 1; index >= 0; index--) {
    const report = target.reports[index];
    if (typeof handled?.has === 'function' && handled.has(report.id)) continue;
    if (report.identity?.role === 'executor' || report.identity?.agent !== who.agent
      || report.identity?.session !== who.session) continue;
    if ((report.contract_revision ?? 1) !== revision) continue;
    if (report.review_request_id !== target.request_id) continue;
    if (report.artifact_hash !== artifact.digest) continue;
    if (!source || report.input_hash !== source) continue;
    const at = Date.parse(report.at);
    if (!Number.isFinite(at) || (Number.isFinite(since) && at < since)) continue;
    fresh.push(report);
  }
  return fresh;
}

function verificationAction(target, report) {
  return { action: 'verification_completed', task_id: target.id, command_id: report.command_id, report_id: report.id,
    code: report.code, failure_kind: report.failure_kind,
    details: { section: 'reports', task_id: target.id, report_id: report.id } };
}

// Read persisted workflow state, not delivery cursors: a notification being
// delivered is never an acknowledgement of the work. No claims or launches.
// input.mode === 'event' only narrows stale-progress checks to processes whose
// state cannot be confirmed; every other todo is mode independent.
export function pendingActions(engine, run, who, input = {}) {
  if (terminal.has(run.status)) return [{ action: 'finished', status: run.status,
    ...(run.closure && {closure: {kind:run.closure.kind}}),
    result: run.result ? { integrated: run.result.integrated, delivery: run.result.delivery } : null,
    details: { section: 'result' } }];
  if (run.leader !== who.agent || run.leader_session !== who.session)
    return [{ action: 'resume_required_for_coordination', leader: run.leader }];
  if (run.status === 'paused' || run.pending_pause) return [{ action: 'paused' }];
  const approvals = engine.ledger.approvals(run.id).filter(a => a.status === 'pending' && !a.used && Date.parse(a.expires_at) > Date.now());
  if (approvals.length) return approvals.map(a => ({ action: 'approval_required', task_id: a.task_id, approval_id: a.id,
    details: { section: 'approvals' } }));
  const blocked = run.tasks.filter(task => task.execution_blocker);
  if (blocked.length) return blocked.map(task => ({ action: 'needs_attention', task_id: task.id, reason: task.execution_blocker,
    instruction: 'Native execution requires the existing project Full access switch. Coact cannot enable it for the user. No native model session has been started for the blocked attempt.' }));
  if (run.status === 'attention' || run.status === 'waiting_user') return [{ action: 'needs_attention', reason: clipText(run.last_error, 350) }];
  const allTargets = [...run.tasks, { ...run, id: '$run', reports: run.final_reports }];
  let targets = input.task_id ? [input.task_id === '$run' ? allTargets.at(-1) : engine.task(run, input.task_id)] : allTargets;
  if (input.command_id) {
    let pending = false;
    for (const target of targets) {
      const report = target.reports?.find(r => r.command_id === input.command_id);
      if (report) return [{ action: 'verification_completed', task_id: target.id, command_id: input.command_id,
        report_id: report.id, code: report.code, failure_kind: report.failure_kind,
        details: { section: 'reports', task_id: target.id, report_id: report.id } }];
      if (target.command?.id === input.command_id) pending = true;
    }
    if (!pending) throw new Error('Unknown verification command in this scope; inspect saved reports before retrying');
    // A slow check must not hide a sibling delivery: the same original chat
    // can inspect another ready artifact while this command keeps running.
    targets = allTargets;
  }
  const actions = [];
  for (const target of targets) {
    const overall = target.id === '$run', state = overall ? target.status : target.state;
    if (!reviewStates.has(state) || target.command) continue;
    // A managed reviewer is not this original-chat workflow; never invite a
    // second reviewer to race a worker that already owns this request.
    if (target.review_worker) continue;
    const artifact = overall ? run.artifact : target.artifacts?.at(-1);
    if (!artifact || !target.request_id) continue;
    if (ownsReview(target, who, artifact)) {
      // This original chat already began this exact review version: no repeated
      // continue_review, so waiting on a sibling stays quiet about it. Only
      // genuinely new independent results of the taken-over review return;
      // new deliveries, approvals and blockers are unaffected above.
      for (const report of freshVerificationReports(engine, target, who, target.review_owner.started_at, artifact, input))
        actions.push(verificationAction(target, report));
      continue;
    }
    actions.push({ action: state === 'reviewing' ? 'continue_review' : 'begin_review', task_id: target.id,
      title: clipText(target.title || target.objective, 120), request_id: target.request_id, artifact_hash: artifact.digest,
      handoff_id: hash([run.id, target.id, target.request_id, artifact.digest].join(':')),
      details: { section: 'contract', task_id: target.id } });
  }
  return actions.length ? actions : progressAction(engine, run, input);
}
