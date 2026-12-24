const labels = { input_tokens: '输入 Token', output_tokens: '输出 Token', cache_read_tokens: '缓存读取', cache_write_tokens: '缓存写入', reasoning_tokens: '推理 Token', estimated_cost_usd: '费用估算 · USD' };
const fields = Object.keys(labels);
const status = { reported: '已上报', partial: '部分数据', unknown: '未知' };
const roles = { executor: '执行者', reviewer: '托管验收者' };
const number = value => value === null || value === undefined ? '未知' : value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
function formatted(field, metric) {
  if (metric?.value === null || metric?.value === undefined) return '未知';
  const value = field === 'estimated_cost_usd' ? '$' + metric.value.toFixed(4) : number(metric.value);
  return (metric.complete ? '' : '≥ ') + value;
}

// Token-weighted, paired samples only. A partial ratio is not a lower bound:
// missing sessions could move its numerator and denominator in either direction.
export function cacheHitRate(rows = [], historical = false) {
  const valid = rows.filter(r => Number.isSafeInteger(r.input_tokens) && r.input_tokens >= 0
    && Number.isSafeInteger(r.cache_read_tokens) && r.cache_read_tokens >= 0 && r.cache_read_tokens <= r.input_tokens);
  if (!valid.length) return { value: null, state: 'unknown', cached: null, input: null };
  const input = valid.reduce((n, r) => n + r.input_tokens, 0), cached = valid.reduce((n, r) => n + r.cache_read_tokens, 0);
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(cached)) return { value: null, state: 'unknown', cached: null, input: null };
  if (!input) return { value: null, state: 'no_input', cached, input };
  return { value: cached / input, state: historical || valid.length !== rows.length || valid.some(r => r.coverage !== 'reported') ? 'partial' : 'reported', cached, input };
}
export function formatCacheHitRate(rate) {
  return rate.state === 'no_input' ? '无输入' : rate.value === null ? '未知' : (rate.value * 100).toFixed(1) + '%' + (rate.state === 'partial' ? '（已知部分）' : '');
}

export function usageGroups(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.agent, row.model]);
    const group = groups.get(key) || { agent: row.agent, model: row.model, rows: [] };
    group.rows.push(row); groups.set(key, group);
  }
  return [...groups.values()].map(group => ({ agent: group.agent, model: group.model, cache_hit_rate: cacheHitRate(group.rows), totals: Object.fromEntries(fields.map(field => {
    const known = group.rows.map(r => r[field]).filter(v => v !== null && v !== undefined);
    return [field, { value: known.length ? known.reduce((a, b) => a + b, 0) : null,
      complete: known.length === group.rows.length && group.rows.every(r => r.coverage === 'reported') }];
  })) }));
}

// Keep the number as the accessible label. Missing data has no progress arc.
function cacheRing(value) {
  const svg = name => document.createElementNS('http://www.w3.org/2000/svg', name);
  const ring = svg('svg');
  ring.setAttribute('viewBox', '0 0 100 100');
  ring.setAttribute('aria-hidden', 'true');
  for (const layer of ['track', 'progress']) {
    if (layer === 'progress' && !value) continue;
    const circle = svg('circle');
    circle.setAttribute('cx', '50');
    circle.setAttribute('cy', '50');
    circle.setAttribute('r', '43');
    if (layer === 'progress') {
      circle.setAttribute('pathLength', '100');
      circle.setAttribute('stroke-dasharray', String(value * 100) + ' 100');
    }
    ring.append(circle);
  }
  return ring;
}

export function renderUsage(container, data, { scope = 'run', onScope, agentName = x => x } = {}) {
  const node = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
  container.replaceChildren();
  const tabs = node('div', undefined, 'co-actions');
  for (const [key, label] of [['run', '当前协作'], ['project', '整个项目']]) {
    const b = node('button', label, 'co-button' + (scope === key ? ' co-primary' : '')); b.type = 'button';
    b.setAttribute('aria-pressed', String(scope === key)); b.onclick = () => onScope(key); tabs.append(b);
  }
  const summary = data[scope];
  container.append(tabs, node('p', data.workspace, 'co-quiet'));
  container.append(node('p', `覆盖 ${summary.run_count} 次协作、${summary.session_count} 个受管会话：${summary.reported_sessions} 个已上报，${summary.partial_sessions} 个部分数据，${summary.unknown_sessions} 个未知。`, 'co-usage-intro'));
  if (summary.historical_runs) container.append(node('p', `${summary.historical_runs} 次历史协作未采集用量，无法补算；下方仅汇总已记录的数据。`, 'co-usage-note'));
  if (scope === 'project' && data.project_truncated) container.append(node('p', `当前仅统计最近 ${data.project_limit} 次项目协作。`, 'co-usage-note'));
  container.append(node('p', summary.leader.reason, 'co-usage-note'));
  container.append(node('p', 'Coact 启动的 Codex 执行者／托管验收会话会自动计入；当前 Leader 聊天需要宿主另行提供对应聊天的用量。账号总用量不能当作某次任务的消耗。', 'co-quiet'));
  const cards = node('div', undefined, 'co-usage-cards');
  const hit = cacheHitRate(summary.rows, summary.historical_runs > 0), hitCard = node('article', undefined, 'co-usage-card');
  hitCard.append(node('span', '缓存命中率 · Token'), node('strong', formatCacheHitRate(hit)));
  hitCard.title = '缓存读取 Token ÷ 总输入 Token' + (hit.input !== null ? `（${number(hit.cached)} / ${number(hit.input)}）` : '；输入或缓存数据缺失');
  if (hit.value !== null) hitCard.append(cacheRing(hit.value));
  cards.append(hitCard);
  for (const field of fields) { const card = node('article', undefined, 'co-usage-card'); card.append(node('span', labels[field]), node('strong', formatted(field, summary.totals[field]))); cards.append(card); }
  container.append(cards);
  function table(headers, rows) {
    const wrap = node('div', undefined, 'co-usage-scroll'), t = node('table', undefined, 'co-usage-table');
    const head = node('thead'), tr = node('tr'); headers.forEach(text => { const th = node('th', text); th.scope = 'col'; tr.append(th); }); head.append(tr); t.append(head);
    const body = node('tbody'); for (const values of rows) { const row = node('tr'); values.forEach(text => row.append(node('td', text))); body.append(row); }
    t.append(body); wrap.append(t); return wrap;
  }
  if (summary.phases?.length) {
    container.append(node('h2', '按开发与验收阶段', 'co-usage-heading'));
    container.append(table(['阶段', '会话数', '输入 Token', '缓存读取', '输出 Token'], summary.phases.map(p => [p.phase === 'development' ? '开发（含返工）' : '独立验收', number(p.session_count), ...['input_tokens', 'cache_read_tokens', 'output_tokens'].map(f => formatted(f, p.totals[f]))])));
    container.append(node('p', '阶段按受管会话角色归属，不能进一步推断某次文件读取或工具调用消耗了多少 Token。', 'co-quiet'));
  }
  container.append(node('h2', '按 Agent 与模型', 'co-usage-heading'));
  const groups = usageGroups(summary.rows);
  if (!groups.length) container.append(node('p', '尚无用量记录。更新后的新受管会话会自动采集；未知不代表没有消耗。', 'co-empty'));
  else container.append(table(['Agent', '模型', '缓存命中率', ...fields.map(f => labels[f])], groups.map(g => [agentName(g.agent), g.model || '未上报', formatCacheHitRate(g.cache_hit_rate), ...fields.map(f => formatted(f, g.totals[f]))])));
  const details = node('details', undefined, 'co-usage-details'); details.append(node('summary', `展开任务与会话明细（${summary.session_count} 个会话）`));
  details.append(table(['任务', 'Agent / 角色', '执行轮次', '模型', '状态', '输入', '输出', '缓存命中率'], summary.rows.map(r => [r.task_id === '$run' ? '整体验收' : r.task_id,
    agentName(r.agent) + ' / ' + (roles[r.role] || r.role), r.attempt_id?.slice(0, 8) || '未知', r.model || '未上报', status[r.coverage] || '未知', number(r.input_tokens), number(r.output_tokens), formatCacheHitRate(cacheHitRate([r]))])));
  if (scope === 'run' && data.efficiency) {
    const efficiency = node('details', undefined, 'co-usage-details'); efficiency.append(node('summary', '展开读取与工具响应统计'));
    efficiency.append(node('p', '仅统计本次更新后的调用；响应大小是 JSON 字节，不是 Token。重复读取按同角色、同轮次、同文件与内容指纹计算，独立验收分开统计。', 'co-quiet'));
    const phase = { development: '开发', review: '验收', coordination: '协调' };
    efficiency.append(table(['阶段', '工具', '调用数', '响应字节', '最大响应', '失败数'], data.efficiency.tools.map(r => [phase[r.phase] || r.phase, r.tool, number(r.calls), number(r.response_bytes), number(r.largest_response_bytes), number(r.failures)])));
    efficiency.append(table(['读取角色', '读取次数', '读取字节', '重复区间字节'], data.efficiency.reads.map(r => [roles[r.role] || r.role, number(r.calls), number(r.bytes), number(r.repeated_bytes)])));
    if (data.efficiency.host?.length) {
      const sum = pick => data.efficiency.host.reduce((total, row) => total + pick(row), 0);
      efficiency.append(node('h4', '协作通知与等待'));
      efficiency.append(table(['项目', '次数'], [
        ['生成的提醒动作（含重试）', sum(row => row.notifications?.generated || 0)],
        ['通知写入', sum(row => row.notifications?.written || 0)],
        ['重复或等待中的提醒已抑制', sum(row => row.notifications?.suppressed || 0)],
        ['通知写入失败', sum(row => row.notifications?.failed || 0)],
        ['等待返回', sum(row => row.waits?.returned || 0)],
        ['无变化等待到期', sum(row => row.waits?.timeouts || 0)],
        ['本地后台对账', sum(row => row.background_queries || 0)],
        ['宿主工具调用', sum(row => Object.values(row.tool_calls || {}).reduce((total, n) => total + n, 0))]
      ].map(([label, value]) => [label, number(value)])));
      efficiency.append(node('p', '通知写入不代表模型实际被打断，调用次数也不能折算为 Token。旧版本未采集的数据不补估。', 'co-quiet'));
    }
    container.append(efficiency);
  }
  container.append(details, node('p', '缓存命中率按 Token 计算：缓存读取 ÷ 总输入；缓存写入不算命中，缺失数据只计算已知部分。输入已包含缓存读取／写入；推理是输出明细，不重复相加。“≥”表示仅有部分已上报数据。费用来自原应用估算，未提供时显示未知，不能作为实际账单。失败与返工按各次受管会话计入。', 'co-usage-note'));
}
