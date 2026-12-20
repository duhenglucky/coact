import { classifyRun } from './run-filter.js';

// Explain existing workflow state. This projection never changes a task,
// approves an operation or treats a historical review as a completed delivery.
export function attentionGuide(run, now = Date.now()) {
  if (!run || classifyRun(run, now) !== 'attention') return null;
  const pending = (run.approvals || []).some(a => a.status === 'pending' && !a.used && Date.parse(a.expires_at) > now);
  const task = (run.tasks || []).find(t => ['failed', 'attention', 'waiting_user'].includes(t.state));
  const review = run.reviews?.at(-1)?.decision === 'changes_requested' ? run.reviews.at(-1)
    : task?.reviews?.at(-1)?.decision === 'changes_requested' ? task.reviews.at(-1) : null;
  const error = typeof run.last_error === 'string' ? run.last_error : '';
  let title = '需要负责人核查', reason = '当前状态未能自动继续，需要 Leader 查看记录后决定下一步。';
  let owner = 'leader', actions = ['copy', 'reviews'], steps = ['复制下方处理请求，发到负责此项目的 Agent 聊天。', '请 Leader 检查最近错误、执行进程与验收记录，确定恢复或调整方案。'];
  const nativeBlocked = (run.tasks || []).find(t => t.execution_blocker === 'native_requires_project_full_access');
  if (nativeBlocked) {
    title = '原生执行等待项目授权'; owner = 'user'; actions = [];
    reason = '此任务由 Agent 使用自己的开发工具执行，首版需要本项目已有的完全访问授权。Coact 不会替你开启。';
    steps = ['在本页项目权限区查看“完全访问”的实际范围。', '同意时由你开启；不希望授予时请 Leader 改用兼容的受控执行模式。已有会话不会自动切换模式。'];
  } else if (run.freeze_blocked) {
    title = '整体成果冻结受阻';reason = error;actions = ['copy','retry_freeze'];
    steps = ['请负责人核对合并候选的文件范围并排除错误。','确认后仅重新冻结整体成果，保留子任务验收记录。'];
  } else if (pending) {
    title = '等待你决定是否授权'; reason = '有尚未决定且未过期的操作请求，批准前不会执行。'; owner = 'user'; actions = ['approvals'];
    steps = ['打开授权请求，查看具体命令、工作目录和影响。', '选择允许本次或拒绝；拒绝后由 Leader 调整方案，不需要反复点击继续。'];
  } else if (run.status === 'paused') {
    title = '协作已暂停'; reason = '任务处于暂停状态，尚未自动恢复。'; owner = 'user'; actions = ['resume', 'copy'];
    steps = ['需要继续时点击“恢复暂停”。', '恢复只解除暂停；已有失败、退回或冲突仍须按记录处理。'];
  } else if (review) {
    title = review === run.reviews?.at(-1) ? '整体验收退回，等待调整' : '子任务验收退回，等待调整';
    reason = (run.tasks || []).length && run.tasks.every(t => ['accepted', 'completed'].includes(t.state))
      ? '子任务均已验收，但整体成果仍被退回，需要 Leader 处理整体约定或集成问题。'
      : '验收方已给出修改意见，需要 Leader 确认调整范围后继续。';
    steps = ['查看下方退回意见，确认需要修复的具体问题。', '复制处理请求交给 Leader，由它调整任务约定或整理新成果，再独立验证。', '如果成果已在别处交付，可核对后结束此旧协作；记录保留，不会改成验收通过。'];
  } else if (/Integration conflict|Concurrent changes|destination|target.*changed/i.test(error)) {
    title = '集成遇到代码冲突'; reason = '目标项目有新改动，Coact 保留了原文件并停止自动覆盖。';
    steps = ['将处理请求交给 Leader，核对目标改动和待交付成果。', '由 Leader 合并双方修改、重新验证，再确认交付；单击继续不会解决冲突。'];
  } else if (/Rework limit reached/.test(error)) {
    title = '已达到约定的返工次数'; reason = '自动返工已停止，需要 Leader 判断是否继续修复或调整约定。';
    steps = ['请 Leader 查看最后一次退回意见和已有成果。', '明确新的修复范围和返工安排后再继续，不要直接重复启动相同任务。'];
  } else if (task) {
    title = '执行中断或失败'; reason = '任务 ' + task.id + ' 尚未正常完成，需要先检查错误和已有成果。';
    const live = (run.processes || []).some(p => p.task_id === task.id && p.state !== 'exited');
    if (!live) actions.push('retry');
    steps = ['查看错误与验收记录，确认是环境问题、实现问题还是连接中断。', live ? '仍有进程未确认退出，先让 Leader 核实，不要重复分派。' : '确认阻塞已解决后，可以重新分派此任务；这会启动一次新的 Agent 调用。'];
  } else if (run.status === 'waiting_user' || run.summary?.needs_user) {
    title = '等待明确下一步'; reason = '当前没有可直接批准的有效请求，需要 Leader 核对已过期或已决定的操作。';
  }
  if (!pending && !['completed', 'cancelled'].includes(run.status)) actions.push('cancel');
  const notes = typeof review?.notes === 'string' ? review.notes : null;
  const prompt = `请使用 Coact 检查任务 ${run.id}（项目：${run.workspace}）。当前阻塞：${title}。${task ? '涉及子任务：'+task.id+'。' : ''}\n${(notes || error).slice(0, 2400)}\n请先核对实际进程、已有成果和验收意见，说明调整范围后处理；保留项目新改动，不要盲目重跑或覆盖冲突。若已另行交付，请核对后协助结束旧协作，保留原验收记录。`;
  return { title, reason, owner, owner_agent: run.leader, steps, actions, task_id: task?.id || null, notes, error: error || null, prompt };
}
