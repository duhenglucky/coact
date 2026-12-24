// Public CLI usage only. Never derive counts from prompts, thoughts or private logs.
const fields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'estimated_cost_usd'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const modelName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/.test(value) && !value.includes('://') ? value : null;
const sum = values => {
  if (!values.length || values.some(v => v === null)) return null;
  const total = values.reduce((a, b) => a + b, 0);
  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER ? total : null;
};
const empty = () => Object.fromEntries(fields.map(key => [key, null]));

function claudeRow(model, usage, camel = false, final = true) {
  const input = count(usage?.[camel ? 'inputTokens' : 'input_tokens']);
  const read = count(usage?.[camel ? 'cacheReadInputTokens' : 'cache_read_input_tokens']);
  const write = count(usage?.[camel ? 'cacheCreationInputTokens' : 'cache_creation_input_tokens']);
  return { model: modelName(model), input_tokens: sum([input, read, write]),
    output_tokens: final ? count(usage?.[camel ? 'outputTokens' : 'output_tokens']) : null,
    cache_read_tokens: read, cache_write_tokens: write, reasoning_tokens: null,
    estimated_cost_usd: camel ? money(usage?.costUSD) : null };
}

function combine(rows) {
  return Object.fromEntries(fields.map(key => [key, sum(rows.map(row => row[key]))]));
}

// Each launch gets one observer. Claude result totals replace step samples;
// Codex completed-turn samples are additive, keyed by turn, never by token count.
export function createUsageObserver(agent, emit) {
  let model = null, turn = 0, terminal = false, ended = false, resultRows = null, cost = null, failed = false;
  let missingUsage = false;
  let result = false, includesSubagents = false, last = '';
  const completedTurns = new Set();
  const samples = new Map();
  function publish() {
    const rows = resultRows ?? [...samples.values()];
    const grouped = new Map();
    for (const row of rows) {
      const key = row.model ?? '';
      const group = grouped.get(key) || []; group.push(row); grouped.set(key, group);
    }
    const models = [...grouped].map(([name, group]) => ({ model: name || null, ...combine(group) }));
    const totals = combine(models);
    if (cost !== null) totals.estimated_cost_usd = cost;
    const reported = models.length > 0 && models.every(row => row.input_tokens !== null && row.output_tokens !== null);
    const missingTurns = agent === 'codex' && turn > completedTurns.size;
    const snapshot = { version: 1, agent, source: 'native-reported', coverage: terminal && ended && reported && !missingUsage && !failed && !missingTurns && (agent !== 'claude-code' || includesSubagents) ? 'reported' : models.length ? 'partial' : 'unknown',
      finished: ended, includes_native_subagents: includesSubagents, totals, models };
    const encoded = JSON.stringify(snapshot);
    if (encoded !== last) { last = encoded; emit({ type: 'adapter.usage', usage: snapshot }); }
  }
  return {
    nextTurn() {
      if (agent === 'antigravity' && terminal && !ended) {
        terminal = false;
        publish();
      }
    },
    observe(event) {
      if (agent === 'codex') {
        if (event.type === 'turn.started') { turn++; terminal = false; }
        if (event.type === 'thread.started') model = modelName(event.model);
        if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
          const u = event.usage;
          const key = typeof event.turn_id === 'string' ? event.turn_id : typeof event.turn?.id === 'string' ? event.turn.id : String(turn);
          completedTurns.add(key);
          samples.set(key, { model: modelName(event.model) || model, input_tokens: count(u.input_tokens), output_tokens: count(u.output_tokens),
            cache_read_tokens: count(u.cached_input_tokens), cache_write_tokens: null, reasoning_tokens: count(u.reasoning_output_tokens), estimated_cost_usd: null });
          terminal = true; publish();
        }
      } else if (agent === 'antigravity' && event.event === 'init') {
        model = modelName(event.init?.model);
      } else if (agent === 'antigravity' && event.event === 'result' && !terminal) {
        terminal = true;
        const u = event.result?.usage;
        failed = event.result?.status !== 'SUCCESS';
        if (u && (!failed || u.input_tokens || u.output_tokens)) {
          samples.set(++turn, {model:modelName(event.result.model) ?? model,input_tokens:count(u.input_tokens),
            output_tokens:count(u.output_tokens),cache_read_tokens:count(u.cache_read_tokens),
            cache_write_tokens:null,reasoning_tokens:count(u.thinking_tokens),estimated_cost_usd:null});
        } else missingUsage = true;
        publish();
      } else if (agent === 'claude-code') {
        if (event.type === 'system' && event.subtype === 'init') model = modelName(event.model);
        if (event.type === 'assistant' && !event.parent_tool_use_id && typeof event.message?.id === 'string' && event.message.usage) {
          // Assistant output is a placeholder on some CLI versions; the result
          // is authoritative. Message IDs deduplicate parallel tool blocks.
          samples.set(event.message.id, claudeRow(event.message.model || model, event.message.usage, false, false));
          publish();
        }
        if (event.type === 'result') {
          result = true; terminal = true; failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success');
          const map = event.modelUsage;
          const rows = map && typeof map === 'object' && !Array.isArray(map)
            ? Object.entries(map).filter(([, u]) => u && typeof u === 'object').map(([name, u]) => claudeRow(name, u, true)) : [];
          // Some crash results contain zeroed totals. Preserve previously
          // observed spend instead of replacing it with a false zero.
          const zeroedError = failed && rows.every(row => (row.input_tokens ?? 0) === 0 && (row.output_tokens ?? 0) === 0);
          if (!zeroedError) {
            if (rows.length) { resultRows = rows; includesSubagents = true; }
            else if (event.usage && typeof event.usage === 'object') resultRows = [claudeRow(model, event.usage)];
            cost = money(event.total_cost_usd);
          }
          publish();
        }
      }
    },
    finish({ code } = {}) { ended = true; if (code !== 0 || (agent === 'claude-code' && !result)) failed = true; publish(); }
  };
}

export function registerUsageSession(run, { task_id, role, attempt_id, agent }) {
  const key = JSON.stringify([task_id, role, attempt_id]);
  run.usage_sessions ||= {};
  run.usage_sessions[key] ||= { task_id, role, attempt_id, agent, usage: null };
  return key;
}

export function recordUsage(run, identity, usage) {
  const key = registerUsageSession(run, identity);
  // Copy a strict allowlist even though the source is our adapter, not a worker tool.
  const clean = row => ({ ...Object.fromEntries(fields.map(f => [f, f === 'estimated_cost_usd' ? money(row?.[f]) : count(row?.[f])])) });
  if (usage?.version !== 1 || usage.agent !== identity.agent) return;
  run.usage_sessions[key].usage = { version: 1, coverage: ['reported', 'partial'].includes(usage.coverage) ? usage.coverage : 'unknown',
    finished: usage.finished === true, source: 'native-reported', includes_native_subagents: usage.includes_native_subagents === true,
    totals: clean(usage.totals), models: Array.isArray(usage.models) ? usage.models.slice(0, 128).map(row => ({ model: modelName(row?.model), ...clean(row) })) : [] };
}

export function summarizeUsage(runs) {
  if (!Array.isArray(runs)) runs = [runs];
  const sessions = runs.flatMap(run => Object.values(run.usage_sessions || {}).map(session => ({ run_id: run.id, ...session })));
  const rows = sessions.flatMap(session => (session.usage?.models.length ? session.usage.models : [{ model: null, ...empty() }])
    .map(row => ({ ...row, run_id: session.run_id, task_id: session.task_id, role: session.role, attempt_id: session.attempt_id, agent: session.agent,
      coverage: session.usage?.coverage || 'unknown', finished: session.usage?.finished === true })));
  const totals = {};
  for (const field of fields) {
    const values = sessions.map(s => s.usage?.totals[field] ?? null);
    const known = values.filter(v => v !== null);
    totals[field] = { value: known.length ? known.reduce((a, b) => a + b, 0) : null,
      complete: values.length > 0 && known.length === values.length && sessions.every(s => s.usage?.coverage === 'reported') && runs.every(r => Object.keys(r.usage_sessions || {}).length > 0) };
  }
  return { source: 'native-reported', run_count: runs.length, session_count: sessions.length, reported_sessions: sessions.filter(s => s.usage?.coverage === 'reported').length,
    partial_sessions: sessions.filter(s => s.usage?.coverage === 'partial').length, unknown_sessions: sessions.filter(s => !s.usage || s.usage.coverage === 'unknown').length,
    historical_runs: runs.filter(r => !Object.keys(r.usage_sessions || {}).length).length, totals, rows,
    phases: ['executor', 'reviewer'].map(role => {
      const selected = sessions.filter(s => s.role === role);
      return { phase: role === 'executor' ? 'development' : 'review', session_count: selected.length,
        totals: Object.fromEntries(fields.map(field => {
          const values = selected.map(s => s.usage?.totals[field] ?? null), known = values.filter(v => v !== null);
          return [field, { value: known.length ? known.reduce((a, b) => a + b, 0) : null,
            complete: selected.length > 0 && known.length === selected.length && selected.every(s => s.usage?.coverage === 'reported') && runs.every(r => Object.keys(r.usage_sessions || {}).length > 0) }];
        })) };
    }),
    leader: { coverage: 'unavailable', reason: '当前聊天的 Leader 用量未接入；合计仅覆盖 Coact 管理的会话。' } };
}
