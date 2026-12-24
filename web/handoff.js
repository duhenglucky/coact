// A compact, deterministic view of persisted events. Every event stays available
// under exactly one stage; the projection never invents a conversation or result.
export const HANDOFF_EVENT_TYPES = Object.freeze([
  'handoff.reply', 'handoff.followup', 'adapter.error',
  'task.assigned', 'task.claimed', 'task.retry_requested', 'task.contract_changed',
  'review.requested', 'review.started', 'review.accepted', 'review.changes_requested',
  'approval.requested', 'approval.approved', 'approval.denied', 'leader.resumed',
  'run.completed', 'run.closed', 'run.cancelled', 'run.paused', 'integration.blocked', 'worker.operation_rejected', 'project.permissions_changed', 'verification.preflight_blocked',
  'artifact.submitted', 'verification.started', 'verification.completed', 'verification.interrupted', 'integration.started', 'integration.drift', 'coordination.note', 'title.changed'
]);
const interactionTypes = new Set(HANDOFF_EVENT_TYPES);

export function taskHandoff(run, taskId) {
  if (!taskId) return run;
  const task = (run.tasks || []).find(t => t.id === taskId);
  if (!task) throw new Error('Unknown task');
  const approvals = (run.approvals || []).filter(a => a.task_id === taskId);
  const approvalIds = new Set(approvals.map(a => a.id));
  return { ...run, tasks: [task], approvals, events: (run.events || []).filter(event =>
    event.payload?.task_id === taskId || approvalIds.has(event.payload?.approval_id)) };
}

export function handoffStages(run, time = Date.now()) {
  const events = [...new Map((run.events || []).map(event => [event.seq, event])).values()]
    .sort((a, b) => a.seq - b.seq);
  const first = type => events.find(event => event.type === type);
  const last = predicate => events.findLast(predicate);
  const candidates = [];
  const add = (key, title, event) => { if (event) candidates.push({ key, title, event }); };

  add('assignment', '分派任务', first('task.assigned'));
  add('execution', '接单并实现', first('task.claimed'));
  add('reply', '执行器回复', last(event => event.type === 'handoff.reply'));
  add('followup', '请求补交', last(event => event.type === 'handoff.followup'));
  add('rework', '验收与返工', last(event => event.type === 'review.changes_requested'));
  add('submission', '提交成果', last(event => event.type === 'review.requested' && event.payload?.task_id !== '$run'));
  const review = last(event => ['review.started', 'review.accepted'].includes(event.type)
    || (event.type === 'review.requested' && event.payload?.task_id === '$run'));
  add('review', review?.type === 'review.accepted' ? '独立验收通过' : '独立验收', review);
  const pending = new Set((run.approvals || [])
    .filter(approval => approval.status === 'pending' && !approval.used && Date.parse(approval.expires_at) > time)
    .map(approval => approval.id));
  add('approval', '等待你决定', last(event => event.type === 'approval.requested' && pending.has(event.payload?.approval_id)));
  if (run.status === 'attention') {
    add('attention', '需要处理', last(event => ['adapter.error', 'session.failed', 'integration.blocked'].includes(event.type)));
  }
  const finishType = run.closure ? 'run.closed' : run.status === 'completed' ? 'run.completed'
    : ['cancelled', 'cancelling'].includes(run.status) ? 'run.cancelled'
      : ['paused', 'pausing'].includes(run.status) ? 'run.paused' : null;
  const finish = finishType && last(event => event.type === finishType);
  add('delivery', finish?.type === 'run.closed' ? (finish.payload.kind === 'external' ? '已另行交付' : '已被替代') : finish?.type === 'run.completed' ? '完成交付' : finish?.type === 'run.paused' ? '已暂停' : '已停止', finish);

  const stages = [...new Map(candidates.map(stage => [stage.event.seq, stage])).values()]
    .sort((a, b) => a.event.seq - b.event.seq);
  // Keep exceptional decisions visible; acknowledgement is the first thing to
  // fold away when a long task has both a pending decision and a later outcome.
  while (stages.length > 6) {
    const index = ['execution', 'followup', 'reply', 'submission', 'assignment'].map(key => stages.findIndex(stage => stage.key === key)).find(index => index >= 0) ?? -1;
    if (index < 0) break;
    stages.splice(index, 1);
  }
  if (!stages.length && events.length) stages.push({ key: 'activity', title: '协作进展', event: events.at(-1) });
  return stages.map((stage, index) => {
    const start = index ? events.findIndex(event => event.seq === stage.event.seq) : 0;
    const end = index + 1 < stages.length ? events.findIndex(event => event.seq === stages[index + 1].event.seq) : events.length;
    const records = events.slice(start, end);
    return { ...stage, records, interactions: records.filter(event => interactionTypes.has(event.type) || event.seq === stage.event.seq) };
  });
}
