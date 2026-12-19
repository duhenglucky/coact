// Naming is metadata: never spend a model call or change the task contract.
export function cleanTitle(value) {
  if (typeof value !== 'string') throw new Error('标题必须是文字');
  const title = value.replace(/\s+/g, ' ').trim();
  if (!title || title.length > 80) throw new Error('标题请填写 1–80 个字符');
  return title;
}
export function displayTitle(item = {}) {
  if (typeof item.title === 'string' && item.title.trim()) return item.title.trim();
  const lines = String(item.objective || '').split(/\r?\n/).map(s => s.replace(/^\s*(?:#+\s*|[-*>]\s+)/, '').trim()).filter(Boolean);
  const heading = /^(?:(?:[A-Z]\d+)(?:-[A-Z]?\d+)+|任务(?:目标)?|目标|title|objective|task|goal)\s*[:：]\s*/i;
  const named = lines.find(line => heading.test(line));
  const meaningful = lines.find(line => !/^(?:任务|目标|objective|task)\s*[:：]?$/i.test(line)
    && !/\bbaseline\b|\brepository\s+\/|^(?:you are|read (?:entire|all)|do not|请先阅读)/i.test(line));
  const text = (named?.replace(heading, '') || meaningful || item.id?.replace(/[-_]/g, ' ') || lines[0] || '')
    .replace(/\b(?:on|at|基于)\s+[a-f\d]{12,64}\b/gi, '')
    .replace(/\b[a-f\d]{32,64}\b/gi, '')
    .replace(/^(?:请(?:帮我)?|请你)\s*/, '').replace(/\s+/g, ' ').trim();
  const sentence = text.split(/[。！？!?；;]|\.(?:\s|$)/)[0].trim();
  // A long clause after ':' is usually constraints rather than the name.
  const colon = sentence.search(/[:：]/), phrase = colon >= 12 ? sentence.slice(0, colon).trim() : sentence;
  const chars = [...phrase];
  let clipped = chars.slice(0, 51).join('');
  if (chars.length > 52 && /[A-Za-z]$/.test(clipped) && /[A-Za-z]/.test(chars[51]) && clipped.lastIndexOf(' ') > 24) clipped = clipped.slice(0, clipped.lastIndexOf(' '));
  return chars.length > 52 ? clipped.trimEnd() + '…' : phrase || (item.id === '$run' ? '整体验收' : '未命名任务');
}
export function eventTaskTitle(run, event) {
  const id = event.payload?.task_id;
  if (!id || id === '$run') return '整体协作';
  const task = run.tasks?.find(t => t.id === id);
  return task ? displayTitle(task) : id;
}
