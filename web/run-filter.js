// 纯函数：为侧栏“当前协作”列表提供状态筛选。
// 只读取传入的 run 数据，不修改输入，不访问系统或网络；时间一律由调用方传入。

// 侧栏筛选类别；classifyRun 只返回其中的状态类（不含 all 和 stale）
export const RUN_FILTERS = ['all', 'active', 'review', 'stale', 'attention', 'done'];

// 已结束：终态优先，子任务残留状态或历史 review 都不能改变它
const DONE = new Set(['completed', 'cancelled']);
// 需处理：等待用户或负责人介入
const ATTENTION = new Set(['attention', 'failed', 'paused', 'waiting_user']);
// 待验收：整体或非终态子任务正在等待/进行 review
const REVIEW = new Set(['review_requested', 'reviewing']);
// 进行中：其余合法活动态；未知状态一律按需处理，不静默当作正常
const ACTIVE = new Set(['active', 'queued', 'launching', 'running', 'accepted', 'changes_requested', 'integrating', 'pausing', 'cancelling']);

// 有效授权 = pending 且未消费且未过期（expires_at > now 且 !used）
function waitingOnUser(run, now) {
  if (run?.summary?.needs_user) return true;
  if (run?.tasks?.some(task => task.execution_blocker)) return true;
  return (Array.isArray(run?.approvals) ? run.approvals : []).some(approval =>
    approval && approval.status === 'pending' && !approval.used
    && Number.isFinite(Date.parse(approval.expires_at)) && Date.parse(approval.expires_at) > now);
}

export function classifyRun(run, now = Date.now()) {
  const status = typeof run?.status === 'string' ? run.status : '';
  if (DONE.has(status)) return 'done';
  // 未知整体状态一律归 attention，且先于子任务判断：待验收子任务不能掩盖未知状态
  if (!ATTENTION.has(status) && !REVIEW.has(status) && !ACTIVE.has(status)) return 'attention';
  if (ATTENTION.has(status) || waitingOnUser(run, now)) return 'attention';
  const tasks = Array.isArray(run?.tasks) ? run.tasks : [];
  if (REVIEW.has(status) || tasks.some(task => REVIEW.has(task?.state))) return 'review';
  return 'active';
}

// 协作结束不会改写子任务账本；展示时将未收口状态明确标为历史。
export function taskDisplayState(run, task) {
  if (DONE.has(run?.status) && !['accepted', 'completed', 'cancelled', 'failed'].includes(task?.state))
    return { state: 'closed', previous_state: task?.state };
  return { state: task?.state };
}

// active 是流程状态；列表与详情应体现实际等待/进行中的验收。
export function runDisplayState(run, now = Date.now()) {
  if (classifyRun(run, now) === 'review')
    return run.status === 'reviewing' || run.tasks?.some(task => task.state === 'reviewing') ? 'reviewing' : 'review_requested';
  return run?.status;
}

// Subtask counts are independent of the primary collaboration label.
export function taskActivityCounts(runs, now = Date.now()) {
  const counts = { total: 0, developing: 0, review: 0, queued: 0, accepted: 0, attention: 0, paused: 0, other: 0 };
  const categories = { running: 'developing', launching: 'developing', reviewing: 'review', review_requested: 'review',
    queued: 'queued', accepted: 'accepted', completed: 'accepted', failed: 'attention', attention: 'attention',
    waiting_user: 'attention', changes_requested: 'attention', paused: 'paused' };
  for (const run of Array.isArray(runs) ? runs : []) {
    if (DONE.has(run?.status)) continue;
    for (const task of Array.isArray(run?.tasks) ? run.tasks : []) {
      counts.total++;
      const finished = ['accepted', 'completed', 'cancelled', 'failed'].includes(task.state);
      const approval = (run.approvals || []).some(a => a.task_id === task.id && a.status === 'pending' && !a.used && Date.parse(a.expires_at) > now);
      const category = !finished && ['paused', 'pausing'].includes(run.status) ? 'paused'
        : !finished && (approval || task.execution_blocker || run.status === 'failed') ? 'attention' : categories[task.state] || 'other';
      counts[category]++;
    }
  }
  return counts;
}

// Keep one primary label for action prompts, but allow overlapping list filters.
// Both SQLite pagination and the web view must apply this predicate.
export function matchesRunFilter(run, filter, now = Date.now()) {
  if (filter === 'all') return true;
  const primary = classifyRun(run, now);
  if (filter === 'stale') return primary === 'review' && !!run.review_followup;
  if (filter === primary) return true;
  if (filter !== 'active') return false;
  if (primary === 'review') return true;
  // A blocked task need not stop another worker in the same collaboration.
  if (primary !== 'attention' || !['active', 'running', 'attention', 'waiting_user'].includes(run?.status)) return false;
  return taskActivityCounts([run], now).developing > 0;
}

export function filterRuns(runs, filter = 'all', now = Date.now()) {
  const list = Array.isArray(runs) ? runs : [];
  // 未知筛选回退 all；返回新数组，保留原顺序与对象引用
  const category = RUN_FILTERS.includes(filter) ? filter : 'all';
  return category === 'all' ? [...list] : list.filter(run => matchesRunFilter(run, category, now));
}
