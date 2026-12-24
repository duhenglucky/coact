import { openPreferences } from './preferences.js';
import { renderDesign } from './design.js';
import { displayTitle, cleanTitle, eventTaskTitle } from './titles.js';
import { attentionGuide, projectAccessRequest } from './attention.js';
import { renderUsage } from './usage.js';
import { handoffStages, taskHandoff, HANDOFF_EVENT_TYPES } from './handoff.js';
import { filterRuns, RUN_FILTERS, taskDisplayState, runDisplayState, taskActivityCounts } from './run-filter.js';
import { verificationLayers, verificationLabels } from './verification.js';
import { openStorage } from './storage.js';
import { renderCleanup } from './cleanup.js';
const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
let runId = query.get('run'), page = query.get('view') || (runId ? 'handoff' : 'home'), csrf, currentRun, loading = false, eventCache = [], signature = '', adapterData, runListUpdatedAt = 0, showAllRecords = false;
let runFilter = RUN_FILTERS.includes(query.get('filter')) ? query.get('filter') : 'all', runListCache = [];
let runListTotal = 0, runListCursor = null, runListLoading = false;
let handoffTaskId = query.get('task') || '', eventCursor = 0, refreshQueued = false;
let pagedHistorySupported = true;
const selectedTask = run => run?.tasks.find(task => task.id === handoffTaskId);
function syncTaskParam(url) { if (handoffTaskId) url.searchParams.set('task', handoffTaskId);else url.searchParams.delete('task'); }
function renderTaskPicker(run) {
  const select = $('handoff-task'), options = [['', '整个协作 · '+run.tasks.length+' 个子任务'],
    ...run.tasks.map(task => [task.id, displayTitle(task)])];
  const signature = JSON.stringify(options);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...options.map(([value, label]) => { const option = el('option', label);option.value = value;return option; }));
    select.dataset.options = signature;
  }
  select.value = handoffTaskId;
  const task = selectedTask(run), state = task && taskDisplayState(run, task);
  $('handoff-task-summary').textContent = task ? `${displayTitle(task)} · ${agent(task.executor)} 实现 → ${agent(run.leader)} 验收 · ${state.state === 'closed' ? '已结束' : states[state.state] || state.state}`
    : '查看整体交接，或选择一个子任务查看它的完整过程。';
}
async function selectHandoffTask(id) {
  handoffTaskId = id;eventCache = [];eventCursor = 0;signature = '';
  const url = new URL(location.href);syncTaskParam(url);history.replaceState(null, '', url);
  $('handoff-count').textContent = '正在读取交接记录…';
  await refresh(true);
}
let runUpdatePending = false, usageUpdatePending = false;
function readingDetails() {
  const visible = node => node.getClientRects().length > 0;
  if ([...document.querySelectorAll('main details[open], .co-verification-details:not([hidden]), #permission-confirmation:not([hidden])')].some(visible)) return true;
  const focused = document.activeElement;
  if (focused?.matches('input, textarea, [contenteditable="true"]') && focused.closest('main') && visible(focused)) return true;
  const selection = window.getSelection();
  const selected = selection?.anchorNode?.parentElement;
  return !!selection && !selection.isCollapsed && !!selected?.closest('main') && visible(selected);
}
function updateReadingNotice() {
  $('reading-update').hidden = isGlobal() || (!runUpdatePending && !usageUpdatePending);
}
const filterLabels = { all: '全部', active: '进行中（含验收）', review: '待验收', stale: '等待接手', attention: '需处理', done: '已结束' };
const names = { codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', officeagent: 'Office Agent', customagent: 'Custom Agent', coact: 'Coact', user: '你' };
const agent = id => names[id] || id || 'Coact';
const states = {active:'协作中',queued:'等待执行',launching:'正在连接',running:'正在实现',review_requested:'等待接收 review',reviewing:'正在验收',accepted:'验收通过',changes_requested:'需要返工',integrating:'正在集成验证',completed:'已完成',paused:'已暂停',pausing:'正在暂停',cancelling:'正在停止',cancelled:'已停止',failed:'执行失败',attention:'需要处理',waiting_user:'等待授权'};
const labels = {'run.closed':'协作收口','handoff.reply':'执行器回复','handoff.followup':'同会话补交','title.changed':'更新任务标题','run.created':'建立协作','task.assigned':'下发任务','task.claimed':'确认接单','artifact.submitted':'保存成果版本','review.requested':'提交成果并请求 review','review.started':'接收并开始 review','review.accepted':'验收通过','review.changes_requested':'退回修复','verification.started':'开始验证','verification.completed':'保存验证证据','verification.cancelled':'验证已停止','approval.requested':'请求你的授权','approval.approved':'授权已批准','approval.denied':'拒绝操作','session.exited':'执行会话退出','session.failed':'执行端启动失败','adapter.error':'原生连接错误','adapter.retry':'执行端正在续接','integration.started':'集成成果','integration.blocked':'集成需处理','run.completed':'完成集成与验证','run.cancelled':'停止任务','run.paused':'暂停任务','leader.resumed':'接续协调会话','task.retry_requested':'重新分派','task.contract_changed':'更新任务约定','worker.operation_rejected':'操作被拒绝','workspace.baseline_captured':'保存任务输入','workspace.baseline_fallback':'使用独立文件副本','workspace.cleanup':'清理临时工作区','project.permissions_changed':'更新项目权限','verification.preflight_completed':'完成前置检查','verification.preflight_blocked':'前置检查需处理'};
const keyEvents = new Set(['run.closed','task.assigned','task.claimed','review.requested','review.started','review.accepted','review.changes_requested','session.failed','adapter.error','adapter.retry','approval.requested','approval.approved','approval.denied','integration.started','integration.blocked','run.completed','run.cancelled','run.paused','leader.resumed','task.retry_requested','task.contract_changed','worker.operation_rejected','project.permissions_changed','verification.preflight_blocked']);
const short = (s = '', limit = 70) => { const line = s.split(/\r?\n/)[0]; return line.length > limit ? line.slice(0, limit) + '…' : line; };
function el(tag, text, cls) { const node = document.createElement(tag); if(text !== undefined) node.textContent = text; if(cls) node.className = cls; return node; }
function detail(title, text) { const d=el('details');d.append(el('summary',title),el('pre',text));return d; }
function fail(error){$('error').hidden=false;$('error').textContent=error.message;}
function feedback(text){$('feedback').textContent=text;}
async function api(path, options){const r=await fetch(path,options);const data=await r.json();if(!r.ok)throw Error(data.error||'请求失败');return data;}
async function readHistoryPage(run, scope) {
  const params = new URLSearchParams({run:run.id,cursor:String(eventCursor),mode:showAllRecords?'all':'handoff'});
  if (handoffTaskId) params.set('task', handoffTaskId);
  if (pagedHistorySupported) {
    const response = await fetch('/api/events?' + params);
    const data = await response.json();
    if (response.ok) return data;
    const unsupported = response.status === 404 || (response.status === 403 && data.error === 'Only trusted user actions from the local page are accepted');
    if (!unsupported) throw Error(data.error || '读取交接记录失败');
    pagedHistorySupported = false;
  }
  // A busy older daemon stays running. Read its paged history without restarting
  // workers, skipping noisy events locally until a useful page is available.
  const events = [];let cursor = eventCursor;
  while (true) {
    const data = await api('/api/runs?' + new URLSearchParams({run:run.id,cursor:String(cursor)}));
    if (scope !== handoffTaskId + ':' + showAllRecords) return null;
    const raw = data.runs[0]?.events || [];
    const scoped = taskHandoff({...run,events:raw}, handoffTaskId).events;
    events.push(...scoped.filter(event => showAllRecords || HANDOFF_EVENT_TYPES.includes(event.type)));
    if (events.length >= 200) return {events:events.slice(0,200),next_cursor:events[199].seq,has_more:true};
    if (raw.length) cursor = raw.at(-1).seq;
    if (raw.length < 200) return {events,next_cursor:cursor,has_more:false};
  }
}
async function send(path,body){return api(path,{method:'POST',headers:{'content-type':'application/json','x-coact-csrf':csrf},body:JSON.stringify(body)});}
function button(text,action,primary=false){const b=el('button',text,'co-button'+(primary?' co-primary':''));b.type='button';b.onclick=async()=>{b.disabled=true;try{await action();await refresh();}catch(e){fail(e);}finally{b.disabled=false;}};return b;}
function syncFilterParam(url){if(runFilter!=='all')url.searchParams.set('filter',runFilter);else url.searchParams.delete('filter');}
let designRequest = 0;
async function loadDesign() {
  const request = ++designRequest;
  const root = $('design-guide');
  try {
    const data = await api('/api/design' + (runId ? '?run=' + encodeURIComponent(runId) : ''));
    if (request === designRequest && page === 'system') renderDesign(root, data, runId);
  } catch (error) {
    if (request === designRequest && page === 'system') root.textContent = '读取协作设计失败，请刷新重试。' + error.message;
  }
}
function isGlobal() { return ['storage','system','preferences'].includes(page); }
const compactLayout = matchMedia('(max-width: 720px)');
function setSidebar(open) {
  $('sidebar').hidden = !open;
  document.querySelector('.co-main').inert = open && compactLayout.matches;
  $('sidebar-toggle').setAttribute('aria-expanded', String(open));
}
setSidebar(!compactLayout.matches);
compactLayout.addEventListener('change', e => setSidebar(!e.matches));
$('sidebar-toggle').onclick = () => setSidebar($('sidebar').hidden);
$('drawer-shade').onclick = () => {
  setSidebar(false);
  $('sidebar-toggle').focus();
};
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('sidebar').hidden &&
      (compactLayout.matches || $('sidebar').contains(event.target))) {
    setSidebar(false);
    $('sidebar-toggle').focus();
  }
});
const workspaceViews = ['live', 'handoff', 'settings'];
const workspaceView = view => workspaceViews.includes(view) ? view : 'handoff';
const settingsMenu = $('settings-menu');
function closeSettings() {
  if (!settingsMenu.open) return;
  settingsMenu.open = false;
  settingsMenu.querySelector('summary').focus({preventScroll: true});
}
document.addEventListener('click', event => {
  if (!settingsMenu.contains(event.target)) settingsMenu.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeSettings();
});
settingsMenu.addEventListener('focusout', event => {
  if (event.relatedTarget && !settingsMenu.contains(event.relatedTarget)) settingsMenu.open = false;
});
let lastWorkspaceView = workspaceView(page);
$('workspace-link').onclick = () => {
  showPage(lastWorkspaceView);
  window.scrollTo(0, 0);
};
settingsMenu.querySelectorAll('[data-setting]').forEach(button => {
  button.onclick = () => {
    closeSettings();
    showPage(button.dataset.setting);
    window.scrollTo(0, 0);
  };
});
function showPage(next){
  if(!['home','live','handoff','approvals','agents','settings','system','usage','storage','preferences'].includes(next))next=runId?'handoff':'home';
  const leavingGuide = isGlobal() && !['storage','system','preferences'].includes(next);
  const changeDestination = workspaceView(page) !== workspaceView(next);
  page = next;
  const inWorkspace = workspaceViews.includes(page);
  if (inWorkspace) lastWorkspaceView = page;
  $('workspace-tabs').hidden = !inWorkspace;
  $('workspace-link').setAttribute('aria-pressed', String(inWorkspace));
  settingsMenu.querySelectorAll('[data-setting]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.setting === page));
  });
  if (page === 'home') $('home-link').setAttribute('aria-current', 'page');
  else $('home-link').removeAttribute('aria-current');
  if (compactLayout.matches && !$('sidebar').hidden) {
    setSidebar(false);
    $('sidebar-toggle').focus({ preventScroll: true });
  }
  document.querySelectorAll('[data-panel]').forEach(p=>p.hidden=p.dataset.panel!==page);
  document.querySelectorAll('[data-page]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.page===page)));
  const url=new URL(location.href);
  if(page==='home'||page==='storage'){runId=null;currentRun=undefined;handoffTaskId='';url.searchParams.delete('view');url.searchParams.delete('run');if(page==='storage')url.searchParams.set('view','storage');}
  else{url.searchParams.set('view',page);if(runId)url.searchParams.set('run',runId);}
  syncFilterParam(url);syncTaskParam(url);history.replaceState(null,'',url);
  const chooseProject = inWorkspace && !runId;
  $('home-content').hidden=page!=='home' && !chooseProject;
  if (changeDestination && runListUpdatedAt) renderRunList(runListCache);
  if (currentRun) renderAttention(currentRun);
  if (page !== 'settings' && permissionPrompt) {
    permissionPrompt = false;
    if (currentRun) renderPermissions(currentRun);
  }
  const globalPage=['agents','system','preferences'].includes(page);
  $('run-content').hidden=isGlobal()||page==='home'||(!currentRun&&!globalPage);
  $('empty').hidden=chooseProject||page==='home'||page==='storage'||!!currentRun||globalPage;
  $('feedback').hidden = page === 'system' || page === 'preferences';
  if(page==='preferences')openPreferences($('preferences'));
  updateReadingNotice();
  if(page==='system')loadDesign();
  if(leavingGuide && runId && !currentRun)refresh(true);
  if(page==='storage')openStorage($('storage-manager'));
  heading();if(page==='agents')loadAgents();if(page==='usage'&&currentRun)loadUsage(currentRun).catch(fail);
}
function heading(){
  if (page === 'preferences') {
    $('title').textContent = '全局设置';
    document.title = '全局设置 · Coact';
    $('overline').textContent = 'Coact / 本机配置';
    $('subtitle').textContent = '设置新协作的默认值。当前协作的并发度和各项目的完全访问授权保持不变。';
    $('rename-run').hidden = true;
    return;
  }
  if (page === 'system') {
    $('title').textContent = '协作设计';
    document.title = '协作设计 · Coact';
    $('overline').textContent = 'Coact / 本机协同';
    $('subtitle').textContent = '发起方拆分任务并独立验收，执行者提交成果，风险操作由你授权。';
    $('rename-run').hidden = true;
    return;
  }
  const run=currentRun;const titles={storage:'存储管理',home:'协作总览',live:run?displayTitle(run):'协同现场',handoff:run?displayTitle(run):'任务详情',approvals:'等待你决定',agents:'你的 Agent 工具箱',settings:run?displayTitle(run):'项目设置',usage:'用量统计'};const subtitles={storage:'查看本机空间占用，回收已结束协作的临时副本。',home:'从这里查看所有协作、任务交接与交付结果。',live:'查看任务约定、不可变成果和独立验收证据。',handoff:'分派、接单、交付与 review，每次交接都有接收方与回执。',approvals:'查看待确认的操作；项目执行权限在项目设置中管理。',agents:'查看各应用的任务分派、执行和验收能力。',settings:runId?'核对项目路径后，选择此项目的执行权限。':'选择一项协作，管理对应项目的完全访问权限。',usage:'按协作、项目、Agent 和模型查看已上报的 Token 消耗。'};$('title').textContent=titles[page];document.title=(run?displayTitle(run)+' · ':'')+'Coact';$('rename-run').hidden=!run||!['live','handoff'].includes(page);const task=selectedTask(run);$('run-objective').textContent=task?task.objective+'\n\n验收条件：\n'+task.criteria.join('\n'):run?.objective||'';$('subtitle').textContent=!runId && ['handoff','live'].includes(page) ? '选择一项协作，查看'+titles[page]+'。' : subtitles[page];$('overline').textContent=run?'本机项目 / '+run.workspace.split('/').filter(Boolean).at(-1)+' / '+(workspaceViews.includes(page)?'协作详情':'协作记录'):'本机协同 / 真实数据';}
async function renameTitle(run, task) {
  const value = prompt(task ? '子任务标题（建议：模块 + 要完成的事情）' : '协作标题（建议：项目 + 目标）', displayTitle(task || run));
  if (value === null) return;
  await send('/api/control', { run_id: run.id, ...(task ? { task_id: task.id } : {}), action: 'rename', title: cleanTitle(value) });
  runListUpdatedAt = 0;
}
$('rename-run').onclick = async () => { try { if (currentRun) { await renameTitle(currentRun); await refresh(true); } } catch (error) { fail(error); } };
function renderMembers(run) {
  $('handoff-leader').textContent = agent(run.leader);
  $('handoff-participants').replaceChildren();
  const executors = new Set(run.tasks.map(task => task.executor).filter(Boolean));
  for (const id of new Set([run.leader, ...executors].filter(Boolean))) {
    const chip = el('span', undefined, 'co-member-chip');
    const roles = [id === run.leader ? '协调 / 验收' : '', executors.has(id) ? '实现' : ''].filter(Boolean);
    chip.append(el('strong', agent(id)), el('span', roles.join(' · ')));
    $('handoff-participants').append(chip);
  }
}
function renderVerification(run) {
  const root = $('verification-progress');
  const matrix = run.summary?.verification;
  const layers = verificationLayers(handoffTaskId && matrix ? {scopes:matrix.scopes.filter(scope=>scope.task_id===handoffTaskId)} : matrix);
  root.replaceChildren();
  const head = el('div', undefined, 'co-panel-head');
  head.append(el('h3', '验证进度'), el('span', '展开阶段，查看具体检查与证据', 'co-quiet'));
  root.append(head);
  if (layers.every(layer => !layer.gates.length)) {
    root.append(el('p', '此任务未配置分层验证。已有命令结果与验收意见仍保留在交接记录中。', 'co-quiet'));
    delete root.dataset.selected;
    return;
  }
  const stages = el('div', undefined, 'co-verification-stages');
  const panel = el('div', undefined, 'co-verification-details');
  panel.id = 'verification-stage-details';
  const buttons = new Map();
  const select = id => {
    root.dataset.selected = root.dataset.selected === id ? '' : id;
    showSelected();
  };
  function showSelected() {
    panel.replaceChildren();
    const selected = layers.find(layer => layer.id === root.dataset.selected);
    panel.hidden = !selected;
    for (const [id, button] of buttons) button.setAttribute('aria-expanded', String(id === selected?.id));
    if (!selected) return;
    panel.append(el('h4', `${selected.id} · ${selected.name}`));
    if (!selected.gates.length) panel.append(el('p', '此阶段未配置检查；不代表已经通过。', 'co-quiet'));
    for (const gate of selected.gates) {
      const row = el('article', undefined, 'co-verification-gate');
      const top = el('div', undefined, 'co-verification-gate-head');
      top.append(el('strong', gate.gate_id || '未命名检查'),
        el('span', verificationLabels[gate.state], `co-verification-state is-${gate.state}`));
      row.append(top, el('p', `${gate.task_id ? '任务 '+gate.task_id : '整体验证'} · ${gate.required ? '必需检查' : '可选检查'}`, 'co-quiet'));
      if (gate.preflight === true)
        row.append(el('p', '首次基线记录：展示开发前的实际检查结果；集成时仍须重新验证。', 'co-quiet'));
      if (gate.baseline_only && gate.state === 'code_failure')
        row.append(el('p', '原始基线已有失败；不能据此豁免最终验证。', 'co-verification-warning'));
      const evidenceId = gate.evidence_id || (gate.preflight === true ? gate.preflight_outcome?.report_id : null);
      if (gate.reason || evidenceId) row.append(detail('查看判定与证据编号',
        [gate.reason ? '判定依据：'+gate.reason : '', evidenceId ? '证据：'+evidenceId : '尚无有效通过证据'].filter(Boolean).join('\n')));
      panel.append(row);
    }
  }
  for (const layer of layers) {
    const tile = el('button', undefined, 'co-verification-stage is-'+layer.state);
    tile.type = 'button';
    tile.setAttribute('aria-controls', panel.id);
    tile.append(el('span', layer.id, 'co-verification-code'), el('strong', layer.name),
      el('span', verificationLabels[layer.state], 'co-verification-state'),
      el('span', layer.gates.length ? `${layer.passed}/${layer.gates.length} 项通过 · ${layer.required} 项必需` : '尚无检查约定', 'co-quiet'));
    tile.onclick = () => select(layer.id);
    buttons.set(layer.id, tile); stages.append(tile);
  }
  root.append(stages, panel); showSelected();
}
function buildRunFilters() {
  const bar = $('run-filters');
  bar.replaceChildren();
  const select = el('select');select.id = 'run-filter';select.setAttribute('aria-label', '筛选协作状态');
  for (const key of RUN_FILTERS) { const option = el('option', filterLabels[key]);option.value = key;select.append(option); }
  select.value = runFilter;select.onchange = () => setFilter(select.value);bar.append(select);
}
function setFilter(next) {
  if (!RUN_FILTERS.includes(next)) next = 'all';
  if (next === runFilter) return;
  runFilter = next;
  const url = new URL(location.href);
  syncFilterParam(url);
  history.replaceState(null, '', url);
  $('run-filter').value = runFilter;
  runListUpdatedAt = 0;runListCursor = null;runListCache = [];
  $('run-list').replaceChildren(el('li','正在筛选全部协作…','co-run-empty'));
  $('home-runs').replaceChildren(el('p','正在筛选全部协作…','co-empty'));
  $('more-runs').hidden = $('home-more-runs').hidden = true;
  loadRunList().catch(fail);
}
function renderRunList(runs) {
  runListCache = runs;
  const items = runs.map(run => currentRun?.id === run.id && currentRun.revision > run.revision ? currentRun : run);
  const now = Date.now();
  for (const option of $('run-filter').options) {
    const text = filterLabels[option.value];if (option.textContent !== text) option.textContent = text;
  }
  $('run-filter').value = runFilter;
  $('more-runs').hidden = !runListCursor;
  $('home-more-runs').hidden = !runListCursor;
  $('run-list').replaceChildren();
  const visible = filterRuns(items, runFilter, now);
  const total = `共 ${runListTotal} 项协作`;
  const scope = runFilter === 'all' ? total
    : total + (runListCursor ? ` · 已显示 ${visible.length} 项` : ` · 匹配 ${visible.length} 项`);
  $('run-filter-scope').textContent = scope;
  $('home-total').textContent = scope;
  renderHome(visible, now);
  if (!runListTotal) $('run-list').append(el('li', '还没有协作任务', 'co-run-empty'));
  else if (!visible.length) $('run-list').append(el('li', `“${filterLabels[runFilter]}”分类下没有任务`, 'co-run-empty'));
  for (const run of visible) {
    const item = el('li');
    const link = el('a', undefined, 'co-run-item');
    const params = { run: run.id, view: workspaceView(page) };
    if (runFilter !== 'all') params.filter = runFilter;
    link.href = '/?' + new URLSearchParams(params);
    link.dataset.state = runDisplayState(run, now);
    link.title = displayTitle(run) + '\n' + run.objective;
    if (run.id === runId) link.setAttribute('aria-current', 'page');
    link.append(el('span', displayTitle(run), 'co-run-title'));
    const meta = el('span', undefined, 'co-run-meta');
    meta.append(el('span', reviewLabel(run)), el('span', agent(run.leader)));
    const progress = taskActivityCounts([run], now);
    if (progress.total) link.append(el('span', taskCountText(progress), 'co-run-task-counts'));
    link.append(meta); const guide = attentionGuide(run, now); if (guide) link.append(el('span', guide.title + ' · ' + (guide.owner === 'user' ? '由你决定' : agent(run.leader) + ' 处理'), 'co-run-reason')); item.append(link); $('run-list').append(item);
  }
}
function reviewLabel(run) {
  if (run.closure) return run.closure.kind === 'external' ? '已另行交付' : '已被替代';
  if (run.review_followup && !attentionGuide(run)) return '等待接手';
  return states[runDisplayState(run)] || run.status;
}
function stateBadge(state, fallback = state) {
  const badge = el('span', states[state] || fallback, 'co-status');
  badge.dataset.state = state;
  return badge;
}
function renderHome(runs, now) {
  $('home-runs').replaceChildren();
  for (const run of runs) {
    const card=el('a',undefined,'co-home-run');
    card.href='/?'+new URLSearchParams({run:run.id,view:workspaceView(page),...(runFilter==='all'?{}:{filter:runFilter})});
    const top=el('div',undefined,'co-home-run-top');
    top.append(el('h2',displayTitle(run)),el('span', reviewLabel(run), 'co-status co-neutral'));
    top.lastElementChild.dataset.state = runDisplayState(run, now);
    card.append(top,el('p',`${run.workspace.split('/').filter(Boolean).at(-1)} · Leader ${agent(run.leader)} · ${run.tasks.length} 个子任务`,'co-quiet'));
    if (page === 'settings') card.append(el('p',run.workspace,'co-quiet'));
    if (projectAccessRequest(run)) card.append(el('span','等待项目授权 · 完全访问','co-run-reason'));
    const meta=el('div',undefined,'co-home-run-meta'),time=el('time',new Date(run.created_at).toLocaleString('zh-CN',{hour12:false}));time.dateTime=run.created_at;
    meta.append(el('span','ID · '+run.id),time);card.append(meta);$('home-runs').append(card);
  }
  if(!runs.length)$('home-runs').append(el('p',runListTotal?'当前筛选下没有协作。':'还没有协作。在 Agent 聊天中使用 Coact 发起第一个任务。','co-empty'));
  $('empty').textContent=runListTotal?'请从协作总览或左侧列表选择一项协作。':'还没有协作任务。在 Agent 聊天中使用 Coact 发起第一个任务。';
}
const runListPages = new Map();
async function listPage(cursor, filter) {
  const key = JSON.stringify([filter, cursor]);
  const previous = runListPages.get(key);
  const query = '?' + new URLSearchParams({filter, ...(cursor ? {before: JSON.stringify(cursor)} : {})});
  const response = await fetch('/api/run-list' + query, {
    headers: previous ? { 'If-None-Match': previous.etag } : {}
  });
  if (response.status === 304 && previous) return previous.data;
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '协作列表加载失败');
  runListPages.set(key, { etag: response.headers.get('etag'), data });
  return data;
}
async function loadRunList(more = false) {
  if (runListLoading || (more && !runListCursor)) return;
  const filter = runFilter;
  runListLoading = true;$('more-runs').disabled = true;$('home-more-runs').disabled = true;
  try {
    const target = more ? 20 : Math.max(20, runListCache.length);
    const collected = [];let cursor = more ? runListCursor : null, data;
    do {
      data = await listPage(cursor, filter);
      if (filter !== runFilter) return;
      collected.push(...data.runs);cursor = data.runs_page?.next_cursor || null;
    } while (!more && collected.length < target && cursor);
    // Older busy services retain their running workers; don't present their
    // limited page size as a total while waiting for the service update.
    if (!data.runs_page) throw Error('协作列表更新等待执行中的任务结束，请稍后刷新。');
    const totalChanged = runListTotal !== data.runs_page.total || !!runListCursor !== !!cursor;
    runListTotal = data.runs_page.total;runListCursor = cursor;
    const merged = more ? [...runListCache, ...collected] : collected;
    const unique = [...new Map(merged.map(run => [run.id, run])).values()];
    unique.sort((a,b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    if (!runListUpdatedAt || totalChanged || unique.length !== runListCache.length || unique.some((row, i) => row !== runListCache[i])) renderRunList(unique);
    runListUpdatedAt = Date.now();$('error').hidden = true;
  } finally { runListLoading = false;if(filter!==runFilter)loadRunList().catch(fail);$('more-runs').disabled = false;$('home-more-runs').disabled = false; }
}
function taskCountText(counts) {
  return [['developing','开发中'],['review','待验收或验收中'],['queued','待执行'],['accepted','已验收'],['attention','需处理'],['paused','暂停'],['other','其他']]
    .filter(([key]) => counts[key]).map(([key, label]) => `${label} ${counts[key]}`).join(' · ') || '暂无';
}
function message(event,run){const p=event.payload,t=run.tasks.find(t=>t.id===p.task_id);switch(event.type){case 'run.closed':return p.reason+' · '+p.evidence;case 'handoff.reply':case 'handoff.followup':return (p.message || '未返回正文') + (p.truncated ? '…（仅保留前 32000 字符）' : '');case'title.changed':return '标题已更新为「'+p.title+'」。';case'workspace.baseline_captured':return '已保存本轮任务的输入版本，后续实现和验收以该版本为起点。';case'workspace.baseline_fallback':return '已改用独立文件副本继续协作；具体原因可展开原始事件查看。';case'project.permissions_changed':return p.full_access?'你已开启本项目的完全访问，后续命令使用当前用户权限。':'你已关闭本项目的完全访问，后续受控命令按受控策略执行；原生开发会话已请求停止，实际退出另行核对。';case'verification.preflight_completed':return p.code===0?'前置检查执行通过，已保存本次记录。':'前置检查执行结束，但未通过；后续验收仍需满足约定的检查。';case'verification.preflight_blocked':return '前置检查未能完成，需要查看具体原因；该记录不代表验证通过。';case'worker.operation_rejected':{const reasons={summary_validation:'提交说明不符合长度或格式要求',stale_file:'文件已变化，请重新读取后编辑',write_scope:'超出了约定的文件范围',verification_pending:'验证尚未结束',assignment_state:'当前任务状态不允许此操作',invalid_operation:'请求参数不符合操作约定'};return `Coact 拒绝了${p.operation==='submit'?'提交':'写入'}：${reasons[p.reason_category]||'请求未通过检查'}。`;}case'adapter.retry':return p.kind==='output_limit_retry'?'原生客户端触发输出长度限制，正在续接生成。这不代表已有代码交付。':'原生客户端正在重试请求，尚无新交付。';case'task.assigned':return p.objective+(p.criteria?.length?'\n验收：'+p.criteria.join('；'):'');case'task.claimed':return '执行者已通过接单工具确认任务，开始在独立工作副本中处理。';case'review.requested':return p.summary||'子任务已通过独立验收，组合成果已冻结，等待负责人进行最终 review。';case'review.started':return '验收方已确认接收此请求，开始检查当前成果版本。';case'review.accepted':case'review.changes_requested':return p.notes||'验收结论已记录并绑定本次成果。';case'approval.requested':return '此操作需要你的明确授权，未批准前不会执行：\n'+JSON.stringify(p.operation?.command);case'run.completed':return p.integrated?'成果已集成回目标项目，并通过最终验证。\n'+(p.files||[]).join('\n'):'本次任务已交付，详细结果见成果记录。';case'integration.started':return '组合成果验收通过，开始核对目标基线、应用差异并独立复验。';case'session.exited':return '执行会话已退出'+(p.reason?'（'+p.reason+'）':'')+'，是否交付以提交及验收记录为准。';case'approval.approved':return '你已允许此项具体操作，授权仅本次有效。';case'approval.denied':return '你已拒绝此项操作，执行者不能绕过授权继续。';default:return p.reason||p.message||p.meaning||(t?short(t.objective,120):labels[event.type]||event.type);}}
function stageSummary(stage, run) {
  const event = stage.event, p = event.payload || {};
  const clip = (text, limit = 116) => { const value = String(text || '').replace(/\s+/g, ' ').trim(); return value.length > limit ? value.slice(0, limit) + '…' : value; };
  switch (stage.key) {
    case 'reply': return (p.decision === 'blocked' ? '执行器报告受阻。' : p.decision === 'missing' ? '尚未提交验收。' : '已请求交接，验收状态以交接记录为准。') + clip(p.message);
    case 'followup': return '已在原会话请求补交一次，未重新派发任务。';
    case 'assignment': return clip(p.objective || run.objective);
    case 'execution': return '已确认任务，开始在独立工作副本中实现。';
    case 'rework': {
      const rounds = run.events.filter(e => e.type === 'review.changes_requested').length;
      return `验收发现问题，交回修复${rounds > 1 ? `（共 ${rounds} 次）` : ''}。` + clip(p.notes, 96);
    }
    case 'submission': {
      const artifact = run.tasks.flatMap(task => task.artifacts).find(a => a.digest === p.artifact_hash);
      return `已提交成果${artifact ? ' v' + artifact.version : ''}，请求 ${agent(event.recipient || run.leader)} 检查源码并独立验证。`;
    }
    case 'review': return event.type === 'review.accepted' ? '已完成独立验收，结论通过。验证证据与评审意见已保存。'
      : event.type === 'review.started' ? '已接收 review 请求，正在检查实际成果并独立验证。' : '组合成果已就绪，等待负责人进行整体验收。';
    case 'approval': return '有一项操作需要你明确授权，批准前不会执行。';
    case 'delivery': return event.type === 'run.closed' ? clip(p.reason) : event.type === 'run.completed'
      ? (p.integrated ? `交付完成，已集成 ${(p.files || []).length} 个文件。` : '交付结果已保存。')
      : event.type === 'run.paused' ? '协作已暂停，已有成果和交接记录保留。' : '停止指令已记录，实际进程状态见运行记录。';
    default: return clip(message(event, run));
  }
}

function traceEntry(event, run, full = false) {
  const article = el('article', undefined, 'co-trace-entry');
  const head = el('div', undefined, 'co-trace-head');
  head.append(el('strong', agent(event.actor)));
  if (event.recipient) head.append(el('span', '→', 'co-direction'), el('span', agent(event.recipient)));
  head.append(el('span', eventTaskTitle(run, event), 'co-event-task'), el('span', labels[event.type] || event.type, 'co-message-kind'));
  const time = el('time', new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false }));
  time.dateTime = event.at; head.append(time);
  article.append(head);
  if (full) article.append(el('p', message(event, run), 'co-trace-copy'));
  const raw = el('details', undefined, 'co-event-data');
  raw.dataset.seq = String(event.seq);
  raw.append(el('summary', `原始事件 #${event.seq}`));
  raw.ontoggle = () => {
    if (raw.open && raw.children.length === 1) {
      raw.append(el('pre', JSON.stringify(event.payload, null, 2)));
      const reports = [...run.tasks.flatMap(task => task.reports || []), ...(run.final_reports || [])];
      const report = reports.find(item => item.id === event.payload?.evidence_id);
      if (report) raw.append(el('p', report.identity?.role === 'executor' ? '执行者自测报告' : '验收者独立验证报告', 'co-stage-heading'),
        el('pre', JSON.stringify(report, null, 2)));
    }
  };
  article.append(raw);
  return article;
}

function renderTimeline(run) {
  run = taskHandoff(run, handoffTaskId);
  const opened = new Set([...$('timeline').querySelectorAll('details[data-stage][open]')].map(d => d.dataset.stage));
  const openData = new Set([...$('timeline').querySelectorAll('.co-event-data[open]')].map(d => d.dataset.seq));
  const openRecords = new Set([...$('timeline').querySelectorAll('.co-stage-records[open]')].map(d => d.dataset.stage));
  const restoredEntry = (event, full = false) => {
    const row = traceEntry(event, run, full), raw = row.querySelector('.co-event-data');
    if (openData.has(raw.dataset.seq)) raw.open = true;
    return row;
  };
  $('timeline').replaceChildren();
  $('show-raw').setAttribute('aria-pressed', String(showAllRecords));
  $('show-raw').textContent = showAllRecords ? '返回关键交互' : '全部记录';
  $('timeline-title').textContent = (handoffTaskId ? '子任务 · ' : '') + (showAllRecords ? '完整记录' : '关键交互');
  const stages = handoffStages(run);
  $('handoff-count').textContent = showAllRecords ? `已加载 ${run.events.length} 条真实事件，点开查看原始内容。`
    : `${stages.length} 个关键步骤 · 已加载 ${run.events.length} 条交接记录，可展开详情。`;
  if (showAllRecords) {
    for (const event of run.events) {
      const item = restoredEntry(event, keyEvents.has(event.type));
      const raw = item.querySelector('.co-event-data');
      if (openData.has(raw.dataset.seq)) raw.open = true;
      $('timeline').append(item);
    }
  } else for (const [index, stage] of stages.entries()) {
    const event = stage.event;
    const side = event.actor === run.leader ? 'leader' : event.actor === 'coact' ? 'system' : 'worker';
    const article = el('article', undefined, 'co-chat-step co-chat-' + side);
    article.id = 'event-' + event.seq;
    article.dataset.stage = stage.key;
    article.dataset.actor = event.actor;
    const header = el('div', undefined, 'co-chat-head');
    const avatar = el('span', event.actor === 'claude-code' ? 'CC' : event.actor === 'codex' ? 'C' : event.actor === 'antigravity' ? 'A' : event.actor === 'user' ? '你' : '↗', 'co-chat-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    header.append(avatar, el('strong', agent(event.actor)));
    if (event.recipient) header.append(el('span', '→', 'co-direction'), el('span', agent(event.recipient)));
    const bubble = el('div', undefined, 'co-chat-bubble');
    const taskTitles = [...new Set(stage.records.map(e => eventTaskTitle(run, e)))];
    bubble.append(el('strong', taskTitles.slice(0, 2).join(' · ') + (taskTitles.length > 2 ? ` 等 ${taskTitles.length} 项` : ''), 'co-handoff-task-title'));
    bubble.append(el('span', String(index + 1).padStart(2, '0') + ' · ' + stage.title, 'co-chat-label'), el('p', stageSummary(stage, run), 'co-chat-copy'));
    const time = el('time', new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false }));
    time.dateTime = event.at;
    const expansion = el('details', undefined, 'co-stage-details');
    expansion.dataset.stage = stage.key;
    expansion.append(el('summary', `查看此阶段 · ${stage.interactions.length} 次交互 / ${stage.records.length} 条记录`));
    let built = false;
    expansion.ontoggle = () => {
      if (!expansion.open || built) return;
      built = true;
      const thread = el('div', undefined, 'co-stage-thread');
      thread.append(el('p', '此阶段的完整交互', 'co-stage-heading'));
      for (const interaction of stage.interactions) thread.append(restoredEntry(interaction, true));
      const records = el('details', undefined, 'co-stage-records');
      records.dataset.stage = stage.key;
      records.append(el('summary', `底层运行记录（${stage.records.length} 条）`));
      records.ontoggle = () => {
        if (records.open && records.children.length === 1) {
          const list = el('div');
          for (const record of stage.records) list.append(restoredEntry(record));
          records.append(list);
        }
      };
      thread.append(records); expansion.append(thread);
      if (openRecords.has(stage.key)) records.open = true;
    };
    article.append(header, bubble, time, expansion);
    $('timeline').append(article);
    if (opened.has(stage.key)) expansion.open = true;
  }
  if (!run.events.length) $('timeline').append(el('p', handoffTaskId ? '此子任务尚无交接记录。' : '等待第一条交接记录。', 'co-empty'));
}

function sourceView(){showPage('live');$('results').scrollIntoView({behavior:'smooth',block:'start'});}
function renderSide(run){const cleanupHooks={api,send,refresh:()=>refresh(true)};const cleanupBox=()=>{const node=el('div',undefined,'co-cleanup');const task=selectedTask(run);renderCleanup(node,run,{...cleanupHooks,taskId:task?.id||null,compact:!!task});return node;};if(run.status==='cancelled'){const box=$('next-action');box.replaceChildren(el('h3',run.closure ? reviewLabel(run) : '协作已结束','co-side-heading'),el('p','此协作已停止后续执行，子任务结束前的状态作为历史保留。'),button('查看成果与历史验收',sourceView,true),detail('查看成果位置',run.summary?.delivery||run.workspace),cleanupBox());return;}if(attentionGuide(run)){const side=$('next-action');side.replaceChildren(el('h3','先处理当前阻塞','co-side-heading'),el('p','原因、负责方和下一步已列在页面上方。'),button('查看处理指引',()=>{$('attention-guide').scrollIntoView({behavior:'smooth',block:'start'});},true),detail('查看成果位置',run.summary?.delivery||run.workspace),cleanupBox());return;}const box=$('next-action');box.replaceChildren();const done=run.status==='completed';box.append(el('h3',done?'本次协作已完成':`下一步由 ${agent(run.summary?.responsible||run.leader)} 处理`,'co-side-heading'));const task=selectedTask(run)||run.tasks.find(t=>['review_requested','reviewing','running','failed'].includes(t.state))||run.tasks[0];const overall=!handoffTaskId&&['review_requested','reviewing'].includes(run.status);const reviewState=overall?run.status:task?.state;const artifact=overall?run.artifact:task?.artifacts.at(-1);const field=(title,value)=>{const d=el('dl',undefined,'co-kv');d.append(el('dt',title),el('dd',value));box.append(d);};field('本轮交接',artifact?`成果 v${artifact.version} · ${states[reviewState]||reviewState}`:states[reviewState]||'等待执行');field('投递与回执',done?(run.result?.integrated?'实现、review 与最终集成均已保存记录。':'实现、review 与补丁交付均已保存记录；Coact 未自动合入原项目，外部手动合入状态未记录。'):reviewState==='review_requested'?`请求已保存并排队；${agent(run.leader)} 尚未确认接收。`:reviewState==='reviewing'?'验收方已确认接收，尚未记录最终结论。':'以左侧真实事件与进程记录为准。');const actions=el('div',undefined,'co-actions');actions.append(button(done?'查看成果与验收':'查看待处理成果',sourceView,true),button('从下发任务重新看',()=>{showPage('handoff');const first=$('timeline').querySelector('.co-chat-step, .co-trace-entry');first?.scrollIntoView({behavior:'smooth',block:'start'});first?.classList.add('is-highlighted');}));box.append(actions);const receipt=el('div',undefined,'co-receipt');receipt.append(el('h3','运行与交付'),el('p',run.summary?.delivery_note||run.summary?.phase||states[run.status]),el('p',run.monitoring?.note||'事件自动跟进；长任务不设执行时限。','co-quiet'),detail('查看成果位置',run.summary?.delivery||run.workspace));box.append(receipt);const controls=el('div',undefined,'co-actions');for(const [action,text]of[['pause','暂停'],['resume','继续'],['cancel','停止任务']]){const b=button(text,async()=>{if(action==='cancel'&&!confirm('停止后续执行并保留已有成果？已发生的操作不会自动撤销。'))return;await send('/api/control',{run_id:run.id,action});});b.disabled=['completed','cancelled','failed'].includes(run.status);if(action==='cancel')b.classList.add('co-danger');controls.append(b);}if(!['completed','cancelled','failed'].includes(run.status))box.append(controls);if(run.last_error)box.append(el('p',run.last_error,'co-error-bar'));if(task?.state==='review_requested'){const help=detail('在原聊天继续验收',`使用 Coact 继续本项目最近任务。检查实际源码、独立验证并保存验收结论。`);box.append(help);}box.append(cleanupBox(),el('p','执行者提交不等于验收通过；风险操作仍由你单独授权。','co-note'));}
function skippedLinksDetail(skipped) {
  return detail(`依赖副本跳过 ${skipped.count} 个失效的 pnpm 链接`,
    '原项目未改动。如果验证提示缺少模块，请核对依赖安装。下面列出最多 3 个示例。\n' + skipped.examples.join('\n'));
}
function renderTasks(run) {
  $('tasks').replaceChildren();
  for (const [i, t] of run.tasks.entries()) {
    const display = taskDisplayState(run, t);
    const card = el('div', undefined, 'co-task-contract');
    card.dataset.taskId = t.id;
    const top = el('div', undefined, 'co-task-top');
    top.append(el('strong', `T-${String(i + 1).padStart(2, '0')}`), stateBadge(display.state, display.state === 'closed' ? '已结束' : display.state));
    card.append(top, el('h3', displayTitle(t)),
      el('p', `${agent(t.executor)} 实现 → ${agent(run.leader)} 验收`, 'co-quiet'));
    card.append(el('p', t.execution_mode === 'native' ? 'Agent 原生工具执行 · Coact 负责交接' : 'Coact 受控工具执行（兼容模式）', 'co-quiet'));
    if (t.native_environment?.skipped_pnpm_links) card.append(skippedLinksDetail(t.native_environment.skipped_pnpm_links));
    if (t.native_submission && !t.request_id)
      card.append(el('p', '交付已登记，等待原生会话退出及交接检查；尚未请求验收。', 'co-quiet'));
    if (display.previous_state)
      card.append(el('p', `结束前：${states[display.previous_state] || display.previous_state}（历史记录）`, 'co-quiet'));
    const progress = t.monitoring || run.monitoring?.tasks?.find(item => item.task_id === t.id);
    if (progress) {
      const lastAt = progress.last_progress_at || progress.at;
      const last = lastAt && new Date(lastAt);
      if (last && !Number.isNaN(last.getTime())) {
        const line = el('p', '最近实质进展：', 'co-quiet');
        const time = el('time', last.toLocaleString('zh-CN', { hour12: false }));
        time.dateTime = last.toISOString(); line.append(time); card.append(line);
      }
      const needsCheck = progress.needs_check ?? (progress.age_ms >= 300000 &&
        run.processes?.some(process => process.task_id === t.id && process.state === 'alive'));
      if (needsCheck && !display.previous_state && ['launching', 'running', 'reviewing'].includes(t.state))
        card.append(el('p', '此任务暂未产生新进展，需要查询确认；仍在运行，不会自动终止。', 'co-verification-warning'));
    }
    const taskActions = el('div', undefined, 'co-actions');
    taskActions.append(button('修改子任务标题', () => renameTitle(run, t)));
    taskActions.append(button('查看此任务详情', async () => { showPage('handoff');await selectHandoffTask(t.id);$('handoff-task').scrollIntoView({behavior:'smooth',block:'start'}); }));
    card.append(taskActions, detail('完整任务与验收条件', t.objective + '\n\n' + t.criteria.join('\n') + '\n\n允许修改：\n' + t.writable_paths.join('\n')));
    if (!['completed', 'cancelled'].includes(run.status) && ['failed', 'attention', 'waiting_user'].includes(t.state))
      card.append(button('查看处理指引', () => {showPage('handoff');$('attention-guide').scrollIntoView({behavior:'smooth',block:'start'});}));
    if (t.workspace_cleanup)
      card.append(el('p', '此任务的临时工作区已手动清理；成果版本、验收记录与冻结基线保留。后续重新分派需按指引新建协作。', 'co-quiet'));
    if (['accepted', 'completed'].includes(t.state)) {
      const cleanupNode = el('div', undefined, 'co-cleanup co-cleanup-task');
      renderCleanup(cleanupNode, run, { taskId: t.id, api, send, refresh: () => refresh(true), compact: true });
      card.append(cleanupNode);
    }
    $('tasks').append(card);
  }
}
function verificationFileRecords(tasks) {
  const groups = [];
  for (const task of tasks) {
    const reports = (task.reports || []).filter(report => report.verification_environment?.skipped_pnpm_links || report.dependency_preparation || report.source_validation &&
      (report.source_validation.new_files_count || report.source_validation.changes.length || report.source_validation.metadata_changes?.length));
    if (!reports.length) continue;
    const group = el('details', undefined, 'co-results-group co-verification-files');
    group.append(el('summary', displayTitle(task) + ' · 验证文件记录（' + reports.length + ' 次）'));
    group.ontoggle = () => {
      if (!group.open || group.children.length > 1) return;
      for (const report of reports) {
        const data = report.source_validation || {changes:[],new_files_count:0}, entry = el('details');
        const outcome=report.executed === false ? '验证未执行' : report.evidence_status === 'rejected' ? '证据拒收' : '源码校验通过';
        entry.append(el('summary', (report.argv || []).join(' ') + ' · ' + outcome),
          el('p', '进程退出码：' + (report.process_exit_code ?? '未执行或无退出码') + ' · 报告：' + report.id, 'co-quiet'));
        const skipped = report.verification_environment?.skipped_pnpm_links;
        if (skipped) entry.append(skippedLinksDetail(skipped));
        if(report.dependency_preparation) {
          const setup=report.dependency_preparation;
          entry.append(el('p','依赖来源：交付版本的冻结锁文件 · '+(setup.mode === 'requested-install' ? '按请求准备' : '离线准备')+(setup.status === 'completed' ? '完成' : setup.status === 'rejected' ? '被拒收' : '失败')+' · 准备退出码：'+(setup.process_exit_code ?? '无退出码')));
          entry.append(detail('依赖准备记录',(setup.command || []).join(' ')+'\n\n'+(setup.stdout || '')+'\n'+(setup.stderr || '')));
        }
        if (data.changes.length) entry.append(detail('冻结输入变化（' + data.changes.length + ' 项）', data.changes.map(c => c.kind + ' · ' + c.path).join('\n')));
        if (data.new_files_count) entry.append(detail('本次新增或更新的生成文件（' + data.new_files_count + ' 项）', data.new_files.map(file => file.path).join('\n')));
        if (data.metadata_changes?.length) entry.append(detail('环境调整记录（' + data.metadata_changes.length + ' 项）', data.metadata_changes.map(change => (change.kind === 'mode' ? '文件权限调整' : change.kind) + ' · ' + change.path).join('\n')));
        group.append(entry);
      }
    };
    groups.push(group);
  }
  return groups;
}
function renderResults(run){$('results').replaceChildren();const selected=selectedTask(run),tasks=selected?[selected]:run.tasks;if(selected)$('results').append(el('h3',displayTitle(selected)),button('查看整个协作成果',()=>selectHandoffTask('')));const reviews=[...tasks.flatMap(t=>t.reviews),...(!selected?run.reviews||[]:[])];for(const r of reviews){const card=el('article',undefined,'co-review-card');card.dataset.state=r.decision;card.append(el('strong',agent(r.reviewer.agent)+(r.reviewer.managed?' · 托管验收会话':'')+' · '+(states[r.decision]||r.decision)),el('p',r.notes),detail('独立验证证据',r.evidence.join('\n')+'\n\n成果：'+r.artifact_hash));$('results').append(card);}if(!reviews.length)$('results').append(el('p','尚无验收结论。提交和进程退出均不代表验收通过。','co-quiet'));$('results').append(...verificationFileRecords([...tasks,...(!selected?[{title:'组合验收',reports:run.final_reports||[]}]:[])]));for(const t of tasks)for(const a of t.artifacts){const group=el('details',undefined,'co-results-group');group.dataset.hash=a.digest;group.append(el('summary',`${displayTitle(t)} · 成果 v${a.version} · 查看文件`));for(const file of a.delta){const d=el('details',undefined,'co-file-preview');d.append(el('summary',file.path+(file.after?'':'（已删除）')));const content=el('pre','');let offset=0,started=false;const load=button('读取后续内容',async()=>{const params=new URLSearchParams({run:run.id,task:t.id,hash:a.digest,path:file.path,offset:String(offset)});const data=await api('/api/artifact?'+params);content.textContent+=data.deleted?'此版本删除了此文件。':data.content;offset+=data.content?.length||0;load.hidden=data.deleted||offset>=data.total;});d.append(content,load);d.ontoggle=()=>{if(d.open&&!started){started=true;load.click();}};group.append(d);}$('results').append(group);}if(!selected&&run.result)$('results').append(detail('最终交付记录',JSON.stringify(run.result,null,2)));}
function approvalCurrent(a) {
  return Date.parse(a.expires_at) > Date.now();
}
function approvalPending(a) {
  return a.status === 'pending' && !a.used && approvalCurrent(a);
}
function renderApprovals(run) {
  const pending = run.approvals.filter(approvalPending);
  const count = pending.length + Number(!!projectAccessRequest(run));
  $('approval-count').hidden = !count;
  $('approval-count').textContent = count;
  const root = $('approval-items');
  root.replaceChildren();
  if (!count) root.append(el('p', '暂无需要你决定的操作。', 'co-empty'));
  for (const a of pending) {
    const op = a.operation, card = el('section', undefined, 'co-approval co-approval-wide');
    card.append(el('h3', agent(op.agent) + ' 请求执行此操作'), el('p', '任务：' + a.task_id),
      el('pre', JSON.stringify(op.command)), el('p', '目录：' + (op.cwd || run.workspace)),
      el('p', op.network ? '此命令需要新增网络权限，实际限制以受控执行策略为准。' : '此操作需要你的授权。'),
      el('p', '仅本次有效。可信项目可在项目设置中开启完全访问，后续不再逐条申请权限。', 'co-quiet'));
    const actions = el('div', undefined, 'co-actions');
    actions.append(button('允许本次', () => send('/api/approval', {id:a.id,decision:'approved'}), true),
      button('拒绝', () => send('/api/approval', {id:a.id,decision:'denied'})));
    card.append(actions);root.append(card);
  }
}
let permissionPrompt = false, permissionSaving = false, permissionProject;
function renderPermissions(run) {
  const setting = run.permissions;
  const supported = setting?.supported !== false && typeof setting?.full_access === 'boolean' && Number.isInteger(setting.revision) && typeof setting.workspace === 'string';
  if (permissionProject !== run.workspace || !supported) permissionPrompt = false;
  permissionProject = run.workspace;
  $('permission-project').textContent = '当前项目 · ' + (setting?.workspace || run.workspace);
  const toggle = $('full-access-toggle');
  toggle.disabled = !supported || permissionSaving;
  toggle.setAttribute('aria-checked', String(supported && setting.full_access));
  $('permission-state').textContent = !supported ? (setting?.supported === false ? '暂时无法读取此项目的权限设置。' : '当前服务尚未提供此设置。')
    : permissionSaving ? '正在保存…' : setting.full_access ? '已开启 · 当前用户权限' : '已关闭 · 受控执行';
  $('permission-confirmation').hidden = !permissionPrompt || (supported && setting.full_access);
  $('permission-confirm').disabled = permissionSaving;
  $('permission-cancel').disabled = permissionSaving;
  toggle.onclick = () => {
    if (!supported || permissionSaving) return;
    if (setting.full_access) return saveFullAccess(false);
    permissionPrompt = true;renderPermissions(currentRun);
    $('permission-confirmation').scrollIntoView({block:'nearest'});
    $('permission-confirm').focus({preventScroll:true});
  };
  $('permission-cancel').onclick = () => {permissionPrompt = false;renderPermissions(currentRun);toggle.focus();};
  $('permission-confirm').onclick = () => saveFullAccess(true);
}
async function saveFullAccess(enabled) {
  if (permissionSaving || !currentRun?.permissions || (enabled && !permissionPrompt)) return;
  const run = currentRun;
  permissionSaving = true;renderPermissions(run);
  try {
    const response = await send('/api/project-permissions', {run_id:run.id,full_access:enabled,expected_revision:run.permissions.revision,
      ...(enabled ? {confirm_risk:true} : {})});
    const setting = response.permissions;
    if (setting?.workspace === run.permissions.workspace && setting.full_access === enabled && Number.isInteger(setting.revision)) {
      run.permissions = setting;
      if (currentRun.id === run.id) currentRun.permissions = setting;
    }
    permissionPrompt = false;
    await refresh(true);
  } catch (error) {permissionPrompt = false;fail(error);}
  finally {permissionSaving = false;renderPermissions(currentRun);}
}
function render(run){currentRun=run;$('empty').hidden=true;$('run-content').hidden=false;heading();renderTaskPicker(run);renderAttention(run);if(runListCache.length)renderRunList(runListCache);renderMembers(run);renderVerification(run);renderPermissions(run);const pending=projectAccessRequest(run)||run.approvals.some(approvalPending);const deliveryStatus=run.summary?.delivery_note||run.summary?.phase||states[run.status];$('phase').textContent=['completed','cancelled'].includes(run.status)?'协作已结束 / '+deliveryStatus:'当前轮到：'+agent(run.summary?.responsible||run.leader)+' / '+deliveryStatus;$('status-note').textContent=run.status==='completed'?(run.result?.integrated?'成果已独立验收并集成到目标项目。':'成果已独立验收，补丁已交付；Coact 未自动合入原项目，外部手动合入状态未记录。'):pending?'有操作等待你的明确授权，未批准前不会执行。':'本机真实记录；提交、验收与集成分别留档。';const versions=run.tasks.reduce((n,t)=>n+t.artifacts.length,0);$('version').textContent=`${run.tasks.length} 项任务 · ${versions} 次交付`;$('leader').textContent='负责人 · '+agent(run.leader);$('task-summary').textContent=run.tasks.filter(t=>t.state==='accepted').length+' 项已验收 / '+run.tasks.length+' 项任务';$('status').dataset.state=runDisplayState(run);$('status').textContent=reviewLabel(run);if(run.closure)$('status-note').textContent='原验收记录已保留，未追加通过结论。';renderTimeline(run);renderSide(run);renderTasks(run);renderResults(run);renderApprovals(run);feedback('任务记录已保存在本机。'+run.workspace);}
async function loadAgents(){if(!adapterData){try{adapterData=(await api('/api/capabilities')).adapters;}catch(e){fail(e);return;}}$('agents').replaceChildren();for(const a of adapterData){const card=el('article',undefined,'co-agent');card.append(el('h3',agent(a.agent),'co-agent-name'),el('span',a.automatic?'CLI 可用':a.status==='leader_only'?'Leader 接入':a.status==='not_adapted'?'待适配':'不可用','co-status '+(a.automatic?'co-active':'co-neutral')),el('p',a.version||(a.status==='leader_only'?'在 Antigravity 发起，分派给 Codex 和 Claude Code，由原聊天独立验收。':'保留扩展入口，当前不自动调度。'),'co-agent-meta'));if(a.agent==='antigravity')card.append(el('p',a.automatic?'可发起协作，也可由 Codex 指派，与 Claude Code 并行开发。执行需项目完全访问。':a.reason,'co-agent-meta'));if(a.automatic)card.append(el('p','登录和模型连接：实际调用时验证','co-agent-meta'));if(a.automatic||a.status==='leader_only')card.append(detail('接入能力',(a.capabilities||[]).join('\n')));$('agents').append(card);}}
let cachedDetail;
async function fetchDetail(id, force) {
  const previous = cachedDetail?.id === id && !force ? cachedDetail : null;
  const response = await fetch('/api/runs?events=0&run=' + encodeURIComponent(id), {
    headers:previous?.etag ? {'If-None-Match':previous.etag} : {}
  });
  if (response.status === 304 && previous) return previous.data;
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '读取协作详情失败');
  cachedDetail = {id, data, etag:response.headers.get('etag')};
  return data;
}
async function refresh(force=false) {
  if (isGlobal()) {
    try { if (force || Date.now() - runListUpdatedAt > 15000) await loadRunList(); } catch (e) { fail(e); }
    return;
  }
  if (loading) { refreshQueued ||= force;return; }
  if (!force && document.hidden) return;
  loading = true;
  const scope = handoffTaskId + ':' + showAllRecords;
  try {
    if (!runId) {
      if (force || Date.now()-runListUpdatedAt>15000) await loadRunList();
      feedback('协作记录保存在本机。选择一项查看交接与成果。');$('error').hidden=true;return;
    }
    if (!force && ['live','handoff'].includes(page) && ['completed','cancelled'].includes(currentRun?.status)
        && !runUpdatePending) {
      if (Date.now()-runListUpdatedAt>15000) await loadRunList();
      if (!runListCache.some(r => r.id === runId && r.revision > currentRun.revision)) return;
    }
    const requested = runId;
    const data = await fetchDetail(requested, force);
    if (requested !== runId) return;
    if (isGlobal()) return;
    csrf = data.csrf;
    const run = data.runs.find(r => r.id === runId) || data.runs[0];
    if (run) {
      if (scope !== handoffTaskId + ':' + showAllRecords) return;
      if (handoffTaskId && !selectedTask(run)) { handoffTaskId = '';eventCache = [];eventCursor = 0;const url=new URL(location.href);syncTaskParam(url);history.replaceState(null,'',url);refreshQueued = true;return; }
      const historyPage = await readHistoryPage(run, scope);
      if (isGlobal()) return;
      if (scope !== handoffTaskId + ':' + showAllRecords) return;
      const known = new Set(eventCache.map(e => e.seq));
      eventCache.push(...historyPage.events.filter(e => !known.has(e.seq)));eventCursor = historyPage.next_cursor;
      const next = scope + ':' + !!run.review_followup + ':' + cachedDetail?.etag + ':' + run.revision + ':' + run.permissions?.revision + ':' + run.status + ':' + (eventCache.at(-1)?.seq || 0) + ':' + run.approvals.map(a => a.id + a.status + a.used + approvalCurrent(a)).join();
      if (force || next !== signature) {
        if (!force && readingDetails()) runUpdatePending = true;
        else {
          const { scrollX, scrollY } = window;
          render({...run, events: [...eventCache]});signature = next;runUpdatePending = false;
          $('more-events').hidden = !historyPage.has_more;
          window.scrollTo(scrollX, scrollY);
        }
      }
    } else {
      $('empty').hidden = false;$('run-content').hidden = !['system', 'agents'].includes(page);
      feedback('尚未创建任务。页面已就绪，启动协作后会自动显示。');
    }
    if (Date.now() - runListUpdatedAt > 15000) {
      await loadRunList();
    }
    if (page === 'usage' && currentRun) await loadUsage(currentRun, force);
    updateReadingNotice();$('error').hidden = true;
  } catch (e) { fail(e); }
  finally { loading = false;if (refreshQueued) { refreshQueued = false;refresh(true); } }
}
document.querySelectorAll('[data-page]').forEach(button => {
  button.onclick = () => {
    showPage(button.dataset.page);
    window.scrollTo(0, 0);
  };
});
$('show-raw').onclick=()=>{showAllRecords=!showAllRecords;eventCache=[];eventCursor=0;signature='';refresh(true);};$('handoff-task').onchange=()=>selectHandoffTask($('handoff-task').value);$('more-runs').onclick=$('home-more-runs').onclick=()=>loadRunList(true).catch(fail);$('refresh').onclick=()=>{if(page==='system')loadDesign();runListUpdatedAt=0;refresh(true);};$('more-events').onclick=()=>refresh(true);$('apply-reading-update').onclick=()=>refresh(true);

let usageScope = 'run', usageData, usageSignature = '';
function drawUsage() {
  if (!usageData) return;
  const container = $('usage-content'), expanded = container.querySelector('details')?.open;
  renderUsage(container, usageData, {scope: usageScope, agentName: agent, onScope: scope => {usageScope = scope;drawUsage();}});
  if (expanded) container.querySelector('details').open = true;
}
async function loadUsage(run, force = false) {
  const data = await api('/api/usage?run=' + encodeURIComponent(run.id));
  if (currentRun?.id !== run.id || page !== 'usage') return;
  const next = JSON.stringify(data);
  if (next === usageSignature) return;
  if (!force && readingDetails()) usageUpdatePending = true;
  else {usageSignature = next; usageData = data; usageUpdatePending = false; drawUsage();}
  updateReadingNotice();
}



let attentionSignature = '';
function renderFollowup(run) {
  const root = $('review-followup');
  root.hidden = !['live','handoff'].includes(page) || !!attentionGuide(run) || !(run.review_followup || run.can_close_review || run.closure);
  if (root.hidden) return;
  const key = JSON.stringify([run.id,run.revision,run.review_followup,run.can_close_review]);
  if (root.dataset.key === key) return;
  root.dataset.key = key;
  root.replaceChildren();
  const record = run.closure;
  if (record) {
    root.append(el('strong', reviewLabel(run) + ' · ' + new Date(record.at).toLocaleString('zh-CN')),
      el('p',record.reason), el('p',record.evidence,'co-quiet'));
    if (record.successor) {
      const link = el('a','查看替代协作');
      link.href = '/?' + new URLSearchParams({run:record.successor,view:'handoff'});
      root.append(link);
    }
    root.append(detail('收口时的状态和成果摘要', JSON.stringify(record,null,2)));
    return;
  }
  const pending = run.review_followup;
  if (pending) {
    const at = new Date(pending.since).toLocaleString('zh-CN');
    const scope = pending.task_id === '$run' ? '整体验收' : pending.count + ' 项子任务验收';
    root.append(el('strong','等待接手 · ' + scope),
      el('p','最早一项自 ' + at + ' 起未记录新的验收进展。请先向 ' + agent(run.leader) + ' 核实，原聊天可能仍在工作。'));
    const prompt = '请使用 Coact 核对协作 ' + run.id + '（项目 ' + run.workspace + '）的待验收项。检查实际进程、报告和主仓交付证据。若仍需验收，请由原 Leader 继续；跨会话接手先确认。不要重跑开发或自动合入旧成果。';
    const copy = el('button','复制跟进请求','co-button');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(prompt); feedback('已复制，请粘贴到负责项目的聊天。'); }
      catch { window.prompt('复制跟进请求',prompt); }
    };
    root.append(copy);
  }
  if (!run.can_close_review) return;
  const details = el('details');
  details.append(el('summary','已有其他交付？记录证据并结束此协作'));
  const form = el('form');
  const add = (title, node, max) => {
    const label = el('label',title);
    node.required = true;
    if (max) node.maxLength = max;
    label.append(node); form.append(label); return label;
  };
  const kind = el('select');
  kind.append(new Option('已另行交付','external'),new Option('已被替代','superseded'));
  add('结束方式',kind);
  const successor = el('input');
  const target = add('同项目已完成的替代协作 ID',successor,80);
  kind.onchange = () => { target.hidden = successor.disabled = kind.value !== 'superseded'; };
  kind.onchange();
  const reason = el('textarea'), evidence = el('textarea');
  add('收口原因',reason,2000);
  add('交付位置与核对证据（提交、文件或验证记录）',evidence,3000);
  const submit = el('button','确认收口','co-button');
  submit.type = 'submit';
  const error = el('p','','co-verification-warning');
  error.setAttribute('role','alert');
  form.append(el('p','结束整项协作，保留原验收和工作区。不会合入代码或标记验收通过。','co-quiet'),submit,error);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !confirm('确认将「' + displayTitle(run) + '」标记为“' + kind.selectedOptions[0].text + '”？结束后不能继续原协作。')) return;
    submit.disabled = true;
    try {
      await send('/api/close-review',{run_id:run.id,expected_revision:run.revision,confirmed:true,
        kind:kind.value,reason:reason.value,evidence:evidence.value,successor:successor.value.trim()});
      runListUpdatedAt = 0;
      await refresh(true);
    } catch (e) { error.textContent = e.message; submit.disabled = false; }
  };
  details.append(form); root.append(details);
}
function renderAttention(run) {
  renderFollowup(run);
  const guide = attentionGuide(run), root = $('attention-guide');
  root.hidden = !guide || page === 'settings' || page === 'agents';
  const signature = JSON.stringify([run.id, guide]);
  if (signature === attentionSignature) return;
  attentionSignature = signature; root.replaceChildren();
  if (!guide) return;
  root.append(el('p', guide.owner === 'user' ? '需要你决定' : '由 ' + agent(guide.owner_agent) + ' 负责处理', 'co-attention-owner'), el('h2', guide.title), el('p', guide.reason));
  if (guide.actions.includes('settings')) root.append(el('p', '项目 · ' + run.workspace, 'co-access-project'));
  const steps = el('ol'); guide.steps.forEach(step => steps.append(el('li', step))); root.append(steps);
  if (guide.notes) root.append(detail('查看本次退回意见', guide.notes));
  if (guide.error) root.append(detail('查看原始错误', guide.error));
  const actions = el('div', undefined, 'co-actions');
  for (const action of guide.actions) {
    if (action === 'copy') actions.append(button('复制给 ' + agent(run.leader) + ' 的处理请求', async () => {
      try { await navigator.clipboard.writeText(guide.prompt); feedback('已复制。粘贴到负责此项目的 Agent 聊天即可继续处理。'); }
      catch { promptText.hidden = false; promptText.focus(); promptText.select(); feedback('请手动复制下方处理请求，发到负责此项目的聊天。'); }
    }, true));
    if (action === 'reviews') actions.append(button('查看验收与成果', () => {showPage('live');$('results').scrollIntoView({behavior:'smooth',block:'start'});}));
    if (action === 'settings') actions.append(button('前往项目设置 · 完全访问', () => {
      showPage('settings');
      $('permission-title').scrollIntoView({block:'center'});
      $('full-access-toggle').focus({preventScroll:true});
    }, true));
    if (action === 'approvals') actions.append(button('查看授权请求', () => showPage('approvals'), true));
    if (action === 'resume') actions.append(button('恢复暂停', () => send('/api/control', {run_id:run.id, action:'resume'}), true));
    if (action === 'retry_freeze') actions.append(button('重新冻结整体成果',async () => {
      await send('/api/control',{run_id:run.id,action:'retry_freeze'});
    }));
    if (action === 'retry') actions.append(button('重新分派任务 ' + guide.task_id, async () => {
      if (!confirm('确认阻塞已解决并重新分派此任务？这会启动一次新的 Agent 调用，可能产生用量。')) return;
      await send('/api/control', {run_id:run.id,task_id:guide.task_id,action:'retry'});
    }));
    if (action === 'cancel') actions.append(button('结束此协作（保留记录）', async () => {
      if (!confirm('结束此协作并停止仍在运行的相关进程？已有验收和交接记录保留，状态记为已取消，不会标记验收通过。')) return;
      await send('/api/control', {run_id:run.id,action:'cancel'});
    }));
  }
  const promptText = el('textarea', guide.prompt, 'co-attention-prompt'); promptText.readOnly = true; promptText.rows = 7; promptText.hidden = true;
  promptText.setAttribute('aria-label', '给 Leader 的处理请求'); root.append(actions, promptText);
  if (guide.owner === 'leader') root.append(el('p', '当前不是等待你批准风险操作；涉及授权时会单独列出具体请求。', 'co-quiet'));
}
buildRunFilters();showPage(page);refresh(true);setInterval(refresh,2500);
