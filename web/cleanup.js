// 手动清理临时工作区的界面：预览精确的 Coact 自有目录、确认后执行、
// 如实呈现清理中／成功／失败与“此前已清理”状态。纯函数可独立测试；
// 网络读写通过调用方注入的 api/send 钩子完成，本模块不直接访问系统。

const KIND_LABELS = {
  workspace: '托管工作区', 'task-workspace': '任务工作区', 'review-workspace': '独立验收副本',
  staging: '组合成果暂存区', 'integration-copy': '集成验证副本', 'verification-copy': '验证环境副本' };
const ROLE_LABELS = { task: '任务', reviewer: '独立验收', integration: '集成候选', verifier: '验证仓库' };

export function scopeLabel(scope) {
  const kind = KIND_LABELS[scope?.kind] || scope?.kind || '目录';
  return scope?.kind === 'workspace' && scope.role ? `${kind} · ${ROLE_LABELS[scope.role] || scope.role}` : kind;
}

// 预览摘要：blocked 显示原因；有可清理项时给出准确计数。
export function describePreview(preview) {
  if (!preview) return { state: 'idle', text: '' };
  if (preview.status === 'cleaning') return { state: 'cleaning', text: preview.reason || '正在清理，可继续查看其他页面。' };
  if (preview.status === 'blocked') return { state: 'blocked', text: preview.reason || '当前不能清理。' };
  const { removable = 0, absent = 0, blocked = 0 } = preview.counts || {};
  if (!removable && !blocked) return { state: 'clean', text: absent ? '没有可清理的临时目录；记录在册的目录已不存在。' : '此范围没有记录在册的临时工作区。' };
  const parts = [];
  if (removable) parts.push(`${removable} 个目录可清理`);
  if (absent) parts.push(`${absent} 个已不存在（将记为已清理）`);
  if (blocked) parts.push(`${blocked} 个路径存在风险，已拒绝`);
  return { state: removable ? 'ready' : 'partial', text: parts.join(' · ') + '。' };
}

// 执行结果摘要：部分失败时保持真实状态并允许重试。
export function describeResults(result) {
  const summary = result?.summary || {};
  const parts = [];
  if (summary.removed) parts.push(`已删除 ${summary.removed} 个目录`);
  if (summary.already_cleaned) parts.push(`${summary.already_cleaned} 个本就不存在`);
  if (summary.failed) parts.push(`${summary.failed} 个失败`);
  if (summary.blocked) parts.push(`${summary.blocked} 个被拒绝`);
  const unfinished = (summary.failed || 0) + (summary.blocked || 0);
  const state = unfinished ? (summary.removed || summary.already_cleaned ? 'partial' : 'failed') : 'success';
  return { state, text: (parts.join(' · ') || '没有需要处理的目录') + (unfinished ? '；可重新获取预览并重试未完成的部分。' : '。') };
}

export function receiptLine(receipt) {
  if (!receipt?.completed_at) return null;
  const time = new Date(receipt.completed_at);
  if (Number.isNaN(time.getTime())) return null;
  return `上次清理：${time.toLocaleString('zh-CN', { hour12: false })}`;
}

const el = (tag, text, cls) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; };

// 每个协作／子任务范围一份界面状态，跨自动刷新保留展开与结果。
const states = new Map();
function scopeState(key) {
  if (!states.has(key)) states.set(key, { open: false, preview: null, loading: false, cleaning: false, result: null, error: null });
  return states.get(key);
}
function pruneStates(runId) {
  for (const [key, state] of states) if (!key.startsWith(runId + '|') && !state.cleaning && !state.loading) states.delete(key);
}

async function loadPreview(state, run, taskId, api) {
  state.loading = true; state.error = null;
  try {
    const params = new URLSearchParams({ run: run.id });
    if (taskId) params.set('task', taskId);
    state.preview = await api('/api/cleanup?' + params);
  } catch (error) { state.error = error.message; state.preview = null; }
  finally { state.loading = false; }
}

export function renderCleanup(root, run, { taskId = null, api, send, refresh, compact = false } = {}) {
  const key = run.id + '|' + (taskId || '');
  // A completed request may render an old, detached panel after navigation.
  // It must not discard the currently visible collaboration's UI state.
  if (root.isConnected) pruneStates(run.id);
  const state = scopeState(key);
  root.replaceChildren();
  root.append(el('h3', compact ? '清理此任务工作区' : '清理临时工作区', 'co-cleanup-title'),
    el('p', compact ? '删除此子任务的独立工作副本；成果与验收记录保留。' : '删除本协作的独立工作副本与验证副本；成果、基线与验收记录保留。', 'co-quiet'));
  const toggle = el('button', state.open ? '收起' : '查看可清理项', 'co-button co-cleanup-toggle');
  toggle.type = 'button'; toggle.disabled = state.loading || state.cleaning;
  toggle.onclick = async () => {
    state.open = !state.open;
    // Always refetch on expand so the confirmation digest is bound to the
    // collaboration's current revision, never to a cached preview.
    if (state.open && !state.loading && !state.cleaning) await loadPreview(state, run, taskId, api);
    renderCleanup(root, run, { taskId, api, send, refresh, compact });
  };
  const actions = el('div', undefined, 'co-actions');
  actions.append(toggle); root.append(actions);
  if (!state.open) return;
  const body = el('div', undefined, 'co-cleanup-body');
  if (state.loading) body.append(el('p', '正在读取可清理目录…', 'co-quiet'));
  else if (state.error) body.append(el('p', state.error, 'co-verification-warning'));
  else if (state.preview) {
    const view = describePreview(state.preview);
    if (view.state === 'blocked' || view.state === 'cleaning') body.append(el('p', view.text, 'co-verification-warning'));
    else {
      const list = el('div', undefined, 'co-cleanup-paths');
      for (const scope of state.preview.scopes) {
        const row = el('div', undefined, 'co-cleanup-path' + (scope.blocked ? ' is-blocked' : !scope.present ? ' is-absent' : ''));
        row.append(el('code', scope.path || '（路径记录缺失）', 'co-cleanup-code'), el('span', scopeLabel(scope), 'co-cleanup-kind'));
        if (scope.blocked) row.append(el('span', scope.reason, 'co-cleanup-reason'));
        else if (!scope.present) row.append(el('span', '已不存在', 'co-cleanup-reason'));
        list.append(row);
      }
      body.append(list, el('p', view.text, 'co-quiet'),
        el('p', '正式成果、冻结基线、会话与验证日志、验收记录不在此列，保留不动。', 'co-quiet'));
      const line = receiptLine(state.preview.receipt);
      if (line) body.append(el('p', line, 'co-quiet'));
      if (view.state === 'ready' || view.state === 'partial') {
        const confirmButton = el('button', state.cleaning ? '正在清理…' : '确认清理', 'co-button co-danger co-cleanup-confirm');
        confirmButton.type = 'button'; confirmButton.disabled = state.cleaning;
        confirmButton.onclick = async () => {
          if (state.cleaning) return;
          if (!confirm('确认删除列出的 Coact 临时目录？删除后无法恢复；成果、基线与验收记录保留。')) return;
          state.cleaning = true; state.result = null; state.error = null;
          renderCleanup(root, run, { taskId, api, send, refresh, compact });
          try {
            state.result = await send('/api/cleanup', { run_id: run.id, ...(taskId ? { task_id: taskId } : {}),
              expected_digest: state.preview?.digest, confirmed: true });
            await loadPreview(state, run, taskId, api); // fresh post-state: already-cleaned view
            await refresh();
          } catch (error) { state.error = error.message; }
          finally { state.cleaning = false; renderCleanup(root, run, { taskId, api, send, refresh, compact }); }
        };
        const confirmActions = el('div', undefined, 'co-actions');
        confirmActions.append(confirmButton); body.append(confirmActions);
      }
    }
  }
  if (state.cleaning) body.append(el('p', '正在清理临时目录，可继续切换页面；完成后会显示结果。', 'co-quiet'));
  if (state.result) {
    const outcome = describeResults(state.result);
    body.append(el('p', outcome.text, 'co-cleanup-result is-' + outcome.state));
  }
  root.append(body);
}
