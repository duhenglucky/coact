import { displayTitle } from '../../web/titles.js';
import { clipText, reportSummary, textPage } from './context.mjs';
import { hash } from './config.mjs';

// Model-facing status is an index, never a serialization of the workflow ledger.
export const STATUS_BYTES = 7800; // reserve space for the service's detail_url/envelope
const terminal = new Set(['completed', 'cancelled', 'failed']);
export function nextAction(run, who) {
  return terminal.has(run.status) ? run.status : run.leader_session !== who.session ? 'resume_required_for_coordination'
    : ['review_requested', 'reviewing'].includes(run.status) || run.tasks.some(t => ['review_requested', 'reviewing'].includes(t.state)) ? 'review_required' : run.status;
}
export function pagedValue(value, input = {}) {
  const text = JSON.stringify(value, null, 2), digest = hash(text);
  if (input.if_digest === digest) return { digest, unchanged: true };
  return { digest, ...textPage(text, input) };
}
function reviewRef(target) {
  const a = target.artifacts?.at(-1) || target.artifact, r = target.reviews?.at(-1);
  return { request_id: target.request_id, artifact_hash: a?.digest,
    review: r ? { decision: r.decision, notes: clipText(r.notes, 180), notes_more: Buffer.byteLength(r.notes || '') > 180 } : undefined };
}
export function compactRun(run, ledger, who, input = {}, processState, followup) {
  const processes = [...run.tasks.flatMap(t => [t.worker, t.review_worker, t.command].filter(Boolean).map(p => ({ ...p, task_id: t.id }))),
    ...[run.review_worker, run.command].filter(Boolean).map(p => ({ ...p, task_id: '$run' }))]
    .map(p => ({ task_id: p.task_id, role: p.role || 'verification', pid: p.pid, state: processState(p) }));
  const live = processes.filter(p => p.state !== 'exited');
  const status = run.status === 'cancelled' && live.length ? 'cancelling'
    : (run.pending_pause || run.status === 'paused' && live.some(p => p.state === 'alive')) ? 'pausing' : run.status;
  const page = ledger.eventIndex(run.id, input.cursor || 0, 5);
  const progress = ledger.progress(run.id);
  const needs_check = live.some(p => Date.now() - Date.parse(ledger.progress(run.id, p.task_id === '$run' ? null : p.task_id)?.at || run.created_at) >= 5 * 60000);
  const common = { ...(followup && {review_followup:followup}), ...(run.closure ? { closure: {kind:run.closure.kind, at:run.closure.at, successor:run.closure.successor} } : {}),
    monitoring: { last_progress_at: progress?.at || run.created_at, needs_check }, id: run.id, revision: run.revision, status, next_action: nextAction(run, who),
    events: page.events, next_cursor: page.next_cursor, events_more: page.more, history_omitted: page.history_omitted,
    execution_time_limit: null, poll_after_ms: 30000, processes: live.slice(0, 6), processes_total: live.length };
  if (input.if_revision === run.revision && !page.events.length) return { ...common, unchanged: true };
  const start = Math.max(0, input.task_offset || 0);
  const approvals = ledger.approvals(run.id).filter(a => a.status === 'pending');
  const result = { ...common, workspace: clipText(run.workspace, 300), leader: run.leader, title: displayTitle(run),
    delivery: run.delivery, result: run.result ? { integrated: run.result.integrated, artifact_hash: run.result.artifact_hash || run.result.artifact?.digest, files_total: run.result.files?.length } : undefined,
    objective: clipText(run.objective, 350), ...reviewRef(run), last_error: clipText(run.last_error, 300),
    tasks: [], tasks_page: { offset: start, total: run.tasks.length, next_offset: null },
    task_counts: Object.fromEntries([...new Set(run.tasks.map(t => t.state))].map(state => [state, run.tasks.filter(t => t.state === state).length])),
    approvals: approvals.slice(0, 3).map(a => ({ id: a.id, task_id: a.task_id, status: a.status, expires_at: a.expires_at })), approvals_total: approvals.length,
    details: { tool: 'coact_observe', run_id: run.id, sections: ['contract', 'tasks', 'reviews', 'reports', 'artifact', 'events', 'approvals', 'messages', 'usage', 'metrics', 'result', 'verification'],
      instruction: 'Set section and optional task_id/report_id. Details are paged; follow next_offset. For status use next_cursor and if_revision; task_offset pages the task index. Read full criteria and relevant review notes before acting.' } };
  for (const task of run.tasks.slice(start, start + 6)) {
    result.tasks.push({ title: displayTitle(task), id: clipText(task.id, 150), state: task.state, executor: task.executor,
      execution_mode: task.execution_mode || 'coact_proxy', execution_blocker: task.execution_blocker,
      objective: clipText(task.objective, 180), ...reviewRef(task), reports_total: task.reports?.length || 0,
      latest_report: task.reports?.length ? { id: task.reports.at(-1).id, code: task.reports.at(-1).code, failure_kind: task.reports.at(-1).failure_kind } : undefined });
    if (Buffer.byteLength(JSON.stringify(result)) > STATUS_BYTES) { result.tasks.pop(); break; }
  }
  const end = start + result.tasks.length;
  result.tasks_page.next_offset = end < run.tasks.length ? end : null;
  return result;
}
export function contextValue(run, task, section, input, ledger, usage) {
  const target = task || run, reports = task?.reports || run.final_reports || [];
  switch (section) {
    case 'contract': return { objective: target.objective, criteria: task?.criteria || run.final_criteria,
      execution_mode: task?.execution_mode || 'coact_proxy',
      writable_paths: task?.writable_paths, verification_commands: task?.verification_commands || run.final_commands,
      verification_plan: task?.verification_plan || run.final_plan, coverage_base: run.coverage_base, contract_revision: target.contract_revision || 1 };
    case 'tasks': return run.tasks.map(t => ({ id: t.id, title: displayTitle(t), state: t.state, objective: t.objective, executor: t.executor,
      dependencies: t.dependencies, ...reviewRef(t) }));
    case 'reviews': return target.reviews || [];
    case 'reports': {
      if (!input.report_id) return reports.map(reportSummary);
      const report = reports.find(r => r.id === input.report_id);
      if (!report) throw new Error('Unknown verification report for this scope; specify its task_id');
      return report;
    }
    case 'artifact': return task?.artifacts?.at(-1) || run.artifact || null;
    case 'approvals': return ledger.approvals(run.id).filter(a => !task || a.task_id === task.id);
    case 'messages': return ledger.messages(run.id, task?.id);
    case 'result': return { ...(run.closure ? {closure:run.closure} : {}), delivery: run.delivery, result: run.result || null, integration: run.integration || null };
    case 'usage': return usage();
    case 'metrics': return ledger.efficiency(run.id);
    case 'events': return ledger.events(run.id, input.cursor || 0);
    default: throw new Error('Unknown detail section');
  }
}

export function artifactIndex(artifact, input = {}) {
  if (input.path) return artifact;
  const delta = artifact.delta || [], start = Math.max(0, input.index_offset || 0);
  const result = { digest: artifact.digest, request_id: artifact.request_id, version: artifact.version,
    directory: artifact.directory, criteria: artifact.criteria?.slice(0, 6).map(c => clipText(c, 400)),
    criteria_truncated: artifact.criteria?.length > 6 || artifact.criteria?.some(c => Buffer.byteLength(c) > 400),
    delta: [], files_total: delta.length, next_index_offset: null,
    reports: artifact.reports?.slice(-3).map(r => ({ id: r.id, code: r.code, status: r.status, failure_kind: r.failure_kind })),
    details: { tool: 'coact_observe', run_id: input.run_id, task_id: input.task_id, section: 'artifact',
      instruction: 'Full criteria/contract: section=contract. Full reviews: section=reviews. Page this index with index_offset; read actual files by path before executing them.' } };
  for (const item of delta.slice(start, start + 12)) {
    result.delta.push(item);
    if (Buffer.byteLength(JSON.stringify(result)) > STATUS_BYTES) { result.delta.pop(); break; }
  }
  const end = start + result.delta.length;
  result.next_index_offset = end < delta.length && result.delta.length ? end : null;
  if (end < delta.length && !result.delta.length) result.index_in_details_only = true;
  return result;
}
