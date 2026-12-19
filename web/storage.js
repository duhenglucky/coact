const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const size = bytes => bytes == null ? '未统计' : (bytes / 1024 ** 3).toFixed(2) + ' GiB';
let root, state, csrf, timer, batch, cleaning = false, error = '';
const selected = new Set(), outcomes = new Map();
async function request(path, body) {
  const response = await fetch(path, body ? { method: 'POST', headers: {
    'content-type': 'application/json', 'x-coact-csrf': csrf
  }, body: JSON.stringify(body) } : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '请求失败');
  if (result.csrf) csrf = result.csrf;
  return result;
}
function action(text, callback, disabled = false) {
  const button = el('button', text, 'co-button'); button.type = 'button'; button.disabled = disabled;
  button.onclick = async () => {
    button.disabled = true;
    try { error = ''; await callback(); } catch (e) { error = e.message; }
    draw();
  };
  return button;
}
async function update() {
  clearTimeout(timer);
  try {
    state = await request('/api/storage');
    draw();
    if (state.status === 'scanning') timer = setTimeout(update, 2500);
  } catch (e) { error = e.message; draw(); }
}
async function scan() {
  selected.clear(); outcomes.clear(); batch = null;
  state = await request('/api/storage', { action: 'scan' });
  draw(); await update();
}
async function clean() {
  const rows = state.rows.filter(row => selected.has(row.id) && row.selectable);
  if (!rows.length || !confirm(`确认清理选中的 ${rows.length} 项协作？将删除下方预览列出的临时工作副本，删除后无法恢复。正式成果、冻结基线与验收日志保留。已清理的已验收子任务无法原地返工，需要新建协作。`)) return;
  batch = { total: rows.length, completed: 0, removed: 0, failed: 0, blocked: 0, current: '' };
  cleaning = true; draw();
  try {
    for (const row of rows) {
      batch.current = row.title;
      outcomes.set(row.id, '正在清理…'); draw();
      try {
        const result = await request('/api/cleanup', { run_id: row.id, confirmed: true, expected_digest: row.preview.digest });
        const s = result.summary;
        batch.removed += s.removed; batch.failed += s.failed; batch.blocked += s.blocked;
        outcomes.set(row.id, `已删除 ${s.removed} 个目录，已不存在 ${s.already_cleaned} 个，失败 ${s.failed} 个，拒绝 ${s.blocked} 个`);
      } catch (e) { batch.failed++; outcomes.set(row.id, '未完成 · ' + e.message); }
      batch.completed++; selected.delete(row.id); row.selectable = false; draw();
    }
  } finally { cleaning = false; batch.current = ''; draw(); }
  // Refresh disk measurements and cleanup receipts after every batch, including partial failures.
  state = await request('/api/storage', { action: 'scan' });
  draw(); await update();
}
function draw() {
  if (!root) return;
  // Keep existing expanded path previews while progress changes.
  const expanded = new Set([...root.querySelectorAll('details[open]')].map(n => n.dataset.id));
  root.replaceChildren();
  const total = (state?.rows || []).reduce((n, r) => n + (r.bytes || 0), 0);
  const removable = (state?.rows || []).filter(r => r.selectable).reduce((n, r) => n + r.removable_bytes, 0);
  const metrics = el('div', undefined, 'co-storage-metrics');
  for (const [label, value, note] of [
    ['目录占用', state?.rows.length ? size(total) : '待扫描', '本机协作工作区'],
    ['可回收空间', state?.rows.length ? size(removable) : '待扫描', '已结束协作的临时副本'],
    ['协作记录', String(state?.total || 0), state?.status === 'scanning' ? `已扫描 ${state.completed} 项` : '成果与验收记录保留']
  ]) {
    const metric = el('div', undefined, 'co-storage-metric');
    metric.append(el('span', label), el('strong', value), el('small', note));metrics.append(metric);
  }
  root.append(metrics);
  const busy = state?.status === 'scanning';
  const actions = el('div', undefined, 'co-actions');
  actions.append(action(busy ? `正在扫描 ${state.completed}/${state.total}` : '扫描 / 重新统计', scan, busy || cleaning || !state));
  if (state?.status === 'ready') {
    actions.append(action('全选可清理项', () => { for (const r of state.rows) if (r.selectable) selected.add(r.id); }, cleaning));
    actions.append(action('取消选择', () => selected.clear(), cleaning));
    const cleanButton = action(cleaning ? '正在批量清理…' : `清理所选（${selected.size}）`, clean, cleaning || !selected.size);
    cleanButton.classList.add('co-primary');actions.append(cleanButton);
  }
  const feedback = el('div', undefined, 'co-storage-feedback');
  feedback.append(actions);
  if (batch) {
    const message = cleaning
      ? `正在清理 ${batch.completed + 1}/${batch.total} 项 · ${batch.current}。大目录可能需要几分钟，请保持此页面打开。`
      : `本次清理已结束 · 已处理 ${batch.completed}/${batch.total} 项，已删除 ${batch.removed} 个目录，失败 ${batch.failed} 个，跳过 ${batch.blocked} 个。`;
    const status = el('p', message, 'co-cleanup-result');status.setAttribute('role', 'status');feedback.append(status);
    if (!cleaning && busy) feedback.append(el('p', '正在重新统计清理后的占用…'));
  } else {
    const receipts = (state?.rows || []).map(row => row.preview?.receipt).filter(Boolean);
    const removed = receipts.reduce((n, receipt) => n + (receipt.results || []).filter(item => item.status === 'removed').length, 0);
    if (removed) feedback.append(el('p', `已保存的清理记录 · ${receipts.length} 项协作，已删除 ${removed} 个目录。`, 'co-cleanup-result'));
  }
  root.append(feedback);
  if (error || state?.error) root.append(el('p', error || state.error, 'co-error-bar'));
  if (!state?.rows.length) return;
  const note = busy ? `正在扫描 ${state.completed}/${state.total} 项，空间统计持续更新。`
    : cleaning ? '正在清理，空间统计将在结束后自动更新。'
    : '按占用从大到小排列。共享磁盘块会影响实际释放量。';
  root.append(el('p', note, 'co-storage-note'));
  const table = el('div', undefined, 'co-storage-list');
  for (const row of [...state.rows].sort((a,b) => (b.bytes || 0) - (a.bytes || 0))) {
    const card = el('article', undefined, 'co-storage-row');
    const head = el('div', undefined, 'co-storage-row-head');
    const label = el('label');
    const check = el('input'); check.type = 'checkbox';check.checked = selected.has(row.id);
    check.disabled = cleaning || busy || !row.selectable;
    check.onchange = () => { if (check.checked) selected.add(row.id); else selected.delete(row.id); draw(); };
    const name = el('div', undefined, 'co-storage-name');
    name.append(el('strong', row.title));
    const statusNames = { completed:'已完成', cancelled:'已取消', failed:'已失败', reviewing:'验收中', attention:'需处理' };
    name.append(el('span', row.reason || row.error || statusNames[row.status] || row.status, 'co-quiet'));
    label.append(check, name);head.append(label);
    const sizes = el('div', undefined, 'co-storage-sizes');
    sizes.append(el('strong', size(row.bytes)), el('span', row.removable_bytes ? '可回收 ' + size(row.removable_bytes) : '保留记录', 'co-quiet'));
    head.append(sizes);
    const link = el('a', '查看协作 ↗');link.href = '/?run=' + encodeURIComponent(row.id) + '&view=handoff';head.append(link);card.append(head);
    const details = el('details');details.dataset.id = row.id;details.open = expanded.has(row.id);
    details.append(el('summary', `查看目录范围（${row.scopes.length} 项可清理）`));
    for (const scope of row.scopes) details.append(el('p', size(scope.bytes) + ' · ' + scope.path, 'co-storage-path'));
    for (const scope of row.preview?.scopes || []) if (scope.blocked) details.append(el('p', '跳过 · ' + (scope.path || '') + ' · ' + scope.reason, 'co-storage-path'));
    card.append(details);
    if (outcomes.has(row.id)) card.append(el('p', outcomes.get(row.id), 'co-cleanup-result'));
    else if (row.preview?.receipt?.completed_at) details.append(el('p', '上次清理完成于 ' + new Date(row.preview.receipt.completed_at).toLocaleString('zh-CN'), 'co-quiet'));
    table.append(card);
  }
  root.append(table);
}
export function openStorage(container) { root = container; draw(); if (!cleaning) update(); }
