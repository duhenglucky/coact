// Render the published handbook subset as text. Diagrams and repository
// navigation stay in the Markdown edition, with prose for the same topics.
export function designSections(source) {
  return source.replace(/^```[\s\S]*?^```[ \t]*$/gm, '')
    .split(/^## /m).slice(1).flatMap(section => {
      const [title, ...lines] = section.trim().split('\n');
      if (title.trim() === '源码导航') return [];
      return [{ title: title.trim(), blocks: lines.join('\n').trim().split(/\n\s*\n/) }];
    });
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function inline(tag, text) {
  const result = node(tag);
  for (const part of text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g)) {
    if (part.startsWith('`')) result.append(node('code', part.slice(1, -1)));
    else if (part.startsWith('**')) result.append(node('strong', part.slice(2, -2)));
    else if (part.startsWith('[') && part.includes('](')) result.append(part.slice(1, part.indexOf('](')));
    else result.append(part);
  }
  return result;
}

function renderBlock(block) {
  const lines = block.split('\n');
  if (block.startsWith('### ')) return inline('h3', block.slice(4));
  if (block.startsWith('|')) {
    const table = node('table');
    const [labels, , ...rows] = lines.map(line => line.split('|').slice(1, -1).map(s => s.trim()));
    const head = table.createTHead().insertRow();
    for (const label of labels) head.append(inline('th', label));
    const body = table.createTBody();
    for (const row of rows) {
      const tr = body.insertRow();
      row.forEach((text, i) => {
        const cell = inline(i ? 'td' : 'th', text);
        cell.dataset.label = labels[i];
        tr.append(cell);
      });
    }
    return table;
  }
  if (/^(-|\d+\.) /.test(block)) {
    const list = node(block.startsWith('-') ? 'ul' : 'ol');
    for (const line of lines) list.append(inline('li', line.replace(/^(-|\d+\.) /, '')));
    return list;
  }
  return inline('p', block);
}

function limits(label, values) {
  const line = node('div', undefined, 'guide-limits');
  line.append(node('strong', label));
  if (!values) {
    line.append(node('span', '未读取到配置'));
    return line;
  }
  for (const [key, name] of [['max_parallel', '最大并发'], ['max_tasks', '子任务上限']]) {
    const field = node('span', name);
    field.append(node('b', values[key] === 0 ? '不限' : values[key] ?? '未记录'));
    line.append(field);
  }
  return line;
}

export function renderDesign(root, { guide, defaults, current }, runId) {
  const topics = designSections(guide);
  if (!topics.length) throw Error('未找到协作设计章节');
  const nav = node('nav');
  nav.setAttribute('aria-label', '设计章节');
  const select = node('select');
  select.setAttribute('aria-label', '选择设计章节');
  const article = node('article');
  function show(topic) {
    root.dataset.topic = select.value = topic.title;
    for (const button of nav.children) button.setAttribute('aria-pressed', String(button.textContent === topic.title));
    article.replaceChildren(node('h2', topic.title));
    if (topic.title === '并行调度') {
      const box = node('div', undefined, 'guide-settings');
      box.append(limits('新协作默认值', defaults));
      if (runId) box.append(limits('所选协作 · ' + runId.slice(0, 8), current));
      article.append(box);
    }
    article.append(...topic.blocks.map(renderBlock));
  }
  for (const topic of topics) {
    const button = node('button', topic.title);
    button.type = 'button';
    button.onclick = () => show(topic);
    nav.append(button);
    select.append(node('option', topic.title));
  }
  select.onchange = () => show(topics[select.selectedIndex]);
  show(topics.find(topic => topic.title === root.dataset.topic) || topics[0]);
  root.replaceChildren(nav, select, article);
}
