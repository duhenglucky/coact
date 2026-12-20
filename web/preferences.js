const schedule = [
  ['max_parallel','最大并发','每项协作同时运行的执行器和托管验收会话数。1 为串行，0 不限。'],
  ['max_tasks','子任务上限','限制一项协作能拆成多少个子任务。0 不限，超出上限时拒绝创建。']
];
const snapshot = [
  ['max_file_bytes','单文件大小','单个源码文件的上限，按字节填写。'],
  ['max_total_bytes','快照总大小','单份输入快照的文件总量，按字节填写。'],
  ['max_files','文件数量','单份输入快照最多包含的文件数。']
];
const timings = [
  ['wait_response_ms','普通等待窗口','兼容模式下一次等待的时长。'],
  ['wait_repair_ms','等待补查间隔','事件丢失时重新核对持久记录。'],
  ['host_tool_timeout_ms','宿主工具窗口','修改后需要重新安装接入并重载宿主。'],
  ['wait_return_margin_ms','返回预留时间','给返回结果和宿主通信留出时间。'],
  ['host_reconcile_ms','宿主对账间隔','定期检查遗漏的交接。'],
  ['host_debounce_ms','通知合并间隔','合并短时间内的重复通知。'],
  ['progress_stale_ms','进度检查阈值','长时间没有实质进展时提示检查。'],
  ['progress_observation_ms','进程观测间隔','核实活跃会话的进程状态。'],
  ['native_progress_ms','原生进度间隔','限制原生 Agent 进度记录频率。']
];

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function action(text, fn) {
  const el = node('button',text,'co-button');
  el.type = 'button';
  el.onclick = fn;
  return el;
}
function panel(title, help, open = false) {
  const section = node(open ? 'section' : 'details');
  section.append(node(open ? 'h2' : 'summary',title), node('p',help));
  return section;
}
async function request(options) {
  const response = await fetch('/api/preferences',options);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '无法读取配置');
  return data;
}
function render(root, data, notice = '') {
  const form = node('form');
  const values = structuredClone(data.values);
  const inputs = [];
  const status = node('span',notice);
  status.setAttribute('role','status');
  const save = node('button','保存设置','co-button co-primary');
  save.type = 'submit';
  save.disabled = true;
  const dirty = () => { save.disabled = false;status.textContent = '尚未保存'; };
  form.oninput = dirty;
  function rows(section, list, group) {
    const defaults = group ? data.defaults[group] : data.defaults;
    const current = group ? values[group] : values;
    const grid = node('div',undefined,'pref-grid');
    for (const [key, label, hint] of list) {
      const field = node('label');
      const input = node('input');
      const min = group === 'coordination' ? 1 : 0;
      Object.assign(input,{type:'number',name:key,required:true,min,step:1,value:current[key]});
      const recommended = defaults[key];
      const unit = key.endsWith('_ms') ? ' ms' : key.endsWith('_bytes') ? ' 字节' : '';
      const display = recommended === 0 ? '不限' : key.endsWith('_bytes')
        ? (recommended / 1048576) + ' MiB' : recommended + unit;
      field.append(node('strong',label),node('small','推荐 '+display),input,node('span',hint));
      grid.append(field);
      inputs.push({input, current, key, recommended});
    }
    section.append(grid);
  }

  const limits = panel('并行调度','建议从 2 个并发开始。项目较大或内存紧张时选 1，独立的小任务可试 4。',true);
  rows(limits,schedule);
  const location = panel('配置目录','只保存 config.json。换目录会保留旧副本，历史协作、工作区和授权留在原处。',true);
  const path = node('input');
  path.name = 'directory';path.value = data.directory;path.required = true;
  path.setAttribute('aria-label','配置目录');
  const pathRow = node('div',undefined,'pref-path');
  pathRow.append(path,action('默认目录',()=>{path.value=data.default_directory;dirty();}));
  location.append(pathRow,node('p','请使用自己管理的专用目录，支持 ~/ 开头的路径。'));
  const files = panel('源码快照','0 表示不限。优先排除构建产物，再按项目需要提高上限。');
  rows(files,snapshot,'snapshot_limits');
  const time = panel('等待与进度','单位为毫秒。工具窗口至少覆盖普通等待窗口和返回预留时间。子任务没有执行时限。');
  rows(time,timings,'coordination');
  const projects = panel('项目验证环境','仅用于需要 pnpm 依赖的项目。填写项目绝对路径到验证配方的 JSON 映射。请只使用可信工具，完全访问需在项目设置中单独授权。');
  const area = node('textarea');
  area.name = 'development_environments';area.spellcheck = false;
  area.setAttribute('aria-label','项目验证环境 JSON');
  area.value = JSON.stringify(values.development_environments,null,2);
  const example = node('details');
  example.append(node('summary','查看填写示例'),node('pre',JSON.stringify({
    '/path/to/project':{dependencies:'copy',pnpm:'/path/to/pnpm',outputs:['coverage','dist']}
  },null,2)));
  projects.append(area,node('p','每个项目需提供 dependencies（copy）、pnpm 可执行文件绝对路径和 outputs 数组。无项目配置时填写 {}。'),example);
  const footer = node('div',undefined,'pref-actions');
  const reset = action('恢复推荐值',()=>{
    for (const {input,recommended} of inputs) input.value = recommended;
    dirty();status.textContent = '仅恢复数值，保存后生效';
  });
  const reload = action('重新读取',()=>{
    if (save.disabled || confirm('放弃未保存的修改，重新读取配置？')) openPreferences(root,true);
  });
  footer.append(status,reload,reset,save);
  form.append(limits,location,files,time,projects,footer);
  form.onsubmit = async e => {
    e.preventDefault();
    for (const {input,current,key} of inputs) current[key] = input.valueAsNumber;
    try { values.development_environments = JSON.parse(area.value); }
    catch { status.textContent = '项目验证环境的 JSON 格式有误';projects.open = true;return; }
    const directory = path.value.trim();
    const changes = [];
    if (directory !== data.directory) changes.push('更换配置目录，旧文件保留。');
    if (JSON.stringify(values.development_environments) !== JSON.stringify(data.values.development_environments))
      changes.push('更改项目验证环境可能影响后续运行的工具和输出路径。请确认项目与 pnpm 路径可信。');
    if (!values.max_parallel && data.values.max_parallel) changes.push('不限并发可能同时启动大量进程，增加内存与模型用量。');
    if (changes.length && !confirm(changes.join('\n')+'\n确认保存？')) return;
    save.disabled = true;
    const timeoutChanged = values.coordination.host_tool_timeout_ms !== data.values.coordination.host_tool_timeout_ms;
    try {
      form.inert = true;
      const result = await request({method:'POST',headers:{'content-type':'application/json','x-coact-csrf':data.csrf},
        body:JSON.stringify({values,directory,revision:data.revision})});
      render(root,result,timeoutChanged ? '已保存，需更新宿主接入' : '已保存');
    } catch (error) { save.disabled=false;status.textContent=error.message; }
    finally { form.inert=false; }
  };
  form.addEventListener('invalid',e=>{const details=e.target.closest('details');if(details)details.open=true;},true);
  root.replaceChildren(form);
}
export async function openPreferences(root, force = false) {
  if (!force && root.querySelector('form button[type=submit]:enabled, form[inert]')) return;
  root.textContent='正在读取配置…';
  try { render(root,await request()); }
  catch (error) { root.replaceChildren(node('p',error.message),action('重新读取',()=>openPreferences(root,true))); }
}
