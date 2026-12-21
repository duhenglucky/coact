import { VERSION } from './config.mjs';
import { createInterface } from 'node:readline';

export const text = { type: 'string' };
const strings = { type: 'array', items: text };
export const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const command = { type: 'array', items: text, minItems: 1 };
const verification = { type: 'array', items: command };
const schedulingLimit = { type: 'integer', minimum: 0, description: '0 means unlimited; positive values are configurable limits without a fixed product ceiling.' };
// Task verification plans carry every layer: V1/V2 gates are task-scoped by
// design (executor selftest / independent review), V0/V3/V4 are honored where
// configured. Run-level plans still refuse unscoped V1/V2 at execution.
const gateSchema = schema({ id: text, layer: { enum: ['V0', 'V1', 'V2', 'V3', 'V4'] }, command, cwd: text, required: { type: 'boolean' },
  baseline_only: { type: 'boolean' }, requires_diff_base: { type: 'boolean' }, description: text,
  coverage: schema({ collection_gate: text }, ['collection_gate']),
  expected_reports: { type: 'array', items: schema({ path: text, type: text }, ['path', 'type']) },
  required_scenarios: strings }, ['id', 'layer', 'command']);
const verificationPlan = { type: 'object', properties: { gates: { type: 'array', items: gateSchema } }, required: ['gates'], additionalProperties: false };
const executionModeSchema = { enum: ['native', 'coact_proxy'], description: 'Antigravity (agy) supports native only. Claude Code supports native or coact_proxy. Codex uses coact_proxy. Native uses the agent’s own tools. Requires a supported adapter and existing project Full access. coact_proxy retains the legacy restricted tools. Existing tasks never switch automatically.' };
const taskSchema = schema({ key: text, title: { type: 'string', maxLength: 80 }, objective: text, executor: text, writable_paths: strings,
  execution_mode: executionModeSchema, acceptance_criteria: strings, dependencies: strings, verification_commands: verification, verification_plan: verificationPlan },
  ['key', 'objective', 'executor', 'writable_paths', 'acceptance_criteria']);
const ref = { run_id: text, task_id: text };
export const hostTools = [
  { name: 'coact_start', description: 'Delegate real local project work. The invoking agent/session becomes leader by default. Automatically checks adapters and creates isolated snapshots. Provide a concise outcome-based title for the run and every task, in the user language; keep detailed requirements in objective. For parallel work use tasks with disjoint writable_paths, e.g. executors antigravity and claude-code, and explicit acceptance criteria. Start only explicitly requested collaboration; reuse request_key when retrying an uncertain call.',
    inputSchema: schema({ title: { type: 'string', maxLength: 80 }, objective: text, workspace: text, request_key: text, executor: text,
      writable_paths: strings, acceptance_criteria: strings, verification_commands: verification, execution_mode: executionModeSchema,
      tasks: { type: 'array', items: taskSchema }, delivery: { enum: ['apply', 'patch'] }, background_review: { type: 'boolean' },
      verification_plan: verificationPlan, coverage_base: text,
      max_reworks: { type: 'integer', minimum: 0 }, max_tasks: schedulingLimit, max_parallel: schedulingLimit,
      effort: { enum: ['low', 'medium', 'high'] } }, ['objective', 'workspace', 'request_key']) },
  { name: 'coact_observe', description: 'Progressive reading: default returns a small status/task index, never historical report bodies. Use next_cursor + if_revision for unchanged polling. Set section with run_id and optional task_id/report_id for paged full details; follow next_offset or reuse if_digest. Read full criteria/review notes before acting. Identify the actual project from trusted host context. Missing run_id lists recent project runs; capabilities=true probes local adapters without model calls. Bounded waiting returns control within 30 seconds.',
    inputSchema: schema({ run_id: text, workspace: text, cursor: { type: 'integer', minimum: 0 }, wait_ms: { type: 'integer', minimum: 0, maximum: 30000 }, capabilities: { type: 'boolean' }, section: { enum: ['contract', 'tasks', 'reviews', 'reports', 'artifact', 'events', 'approvals', 'messages', 'usage', 'metrics', 'result', 'verification'] }, task_id: text, report_id: text, if_revision: { type: 'integer', minimum: 0 }, task_offset: { type: 'integer', minimum: 0 }, run_offset: { type: 'integer', minimum: 0 }, if_digest: text, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 } }, []), annotations: { readOnlyHint: true } },
  { name: 'coact_wait', description: 'Keep this original leader chat active while local tasks run; no background reviewer is launched. mode=bounded (the default for hosts without COACT_HOST_WAIT_MODE=event) waits about 55 seconds by default and returns keep_waiting when its window elapses with nothing to hand over: call again without ending the turn or starting duplicate work. mode=event returns only real pending review, approval, blocker or final delivery handoffs, never fabricates keep_waiting, and rejects wait_ms. Neither mode promises unlimited waiting: each call is bounded by the transport window configured at install, and stream notifications do not wake this chat. Use command_id to wait for an existing verification and fetch its saved report; this never reruns it. Read full contract/source and independently verify before accepting. Pending handoffs survive missed notifications and are acknowledged only by coact_review(begin).',
    inputSchema: schema({ ...ref, mode: { enum: ['event', 'bounded'] }, command_id: text, cursor: { type: 'integer', minimum: 0 }, wait_ms: { type: 'integer', minimum: 0 }, action_offset: { type: 'integer', minimum: 0 } }, ['run_id']), annotations: { readOnlyHint: true } },
  { name: 'coact_control', description: 'Pause, resume, cancel, retry a failed attempt or explicitly transfer leader. retry_freeze retries a blocked overall freeze without rerunning development. Resume reattaches this invoking host session. action=revise can update writable_paths or verification_commands; omit task_id to revise final integration only. For a native submission blocked at scope validation after confirmed exit, pass only task_id and writable_paths (plus optional reason) to revalidate the original submission without restarting. Other task revisions requeue the attempt. Writable paths accept literal paths and a trailing /** as a recursive directory alias. action=rename changes only the title; action=note records a supplement without restarting or changing the contract. Check actual process confirmation before claiming stopped.',
    inputSchema: schema({ ...ref, action: { enum: ['pause', 'resume', 'cancel', 'retry', 'transfer', 'revise', 'reassign', 'background', 'retry_freeze', 'retry_integration', 'limits', 'open_detail', 'note', 'rename'] }, reason: text, title: { type: 'string', maxLength: 80 }, writable_paths: strings,
      executor: text, objective: text, acceptance_criteria: strings, verification_commands: verification, execution_mode: executionModeSchema, background_review: { type: 'boolean' },
      max_reworks: { type: 'integer', minimum: 0 },
      max_tasks: schedulingLimit, max_parallel: schedulingLimit, effort: { enum: ['low', 'medium', 'high'] } }, ['action']) },
  { name: 'coact_artifact', description: 'Inspect immutable submitted files and acceptance criteria. action=verify executes an independent local command in the verified workspace sandbox and stores evidence. Read actual source before executing it. Network access requires a separate user decision; this tool cannot approve.',
    inputSchema: schema({ ...ref, action: { enum: ['inspect', 'verify'] }, path: text, index_offset: { type: 'integer', minimum: 0 }, artifact_hash: text, version: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 },
      command, command_id: text, wait_ms: { type: 'integer', minimum: 0, maximum: 1000 }, network: { type: 'boolean' }, approval_id: text, request_key: text }, ['run_id']) },
  { name: 'coact_review', description: 'Leader or designated managed reviewer begins and completes independent review of the exact request and artifact hash. Evidence IDs must come from reviewer verification; manual observations use manual: prefix. Omitting task_id reviews the combined result. Acceptance is distinct from integration.',
    inputSchema: schema({ ...ref, action: { enum: ['begin', 'accept', 'changes'] }, request_id: text, artifact_hash: text, notes: text, evidence: strings }, ['run_id', 'action', 'request_id', 'artifact_hash']) }
];
export function workerTools(role, executionMode = 'coact_proxy') {
  const get = { name: 'get_assignment', description: 'Acknowledge your assignment. Returns a small contract and the latest review FIRST. Follow read_context for complete truncated contract/review text; historical outputs are never embedded.', inputSchema: schema({}) };
  const context = { name: 'read_context', description: 'Read full assignment context in bounded pages. Concatenate content using next_offset until null, then parse JSON. reports lists summaries; use report_id for full output. Default page is 6 KB; request limit up to 30000 when full reading is necessary; if_digest returns unchanged without repeating text. Always read truncated contract and rework notes before acting.', inputSchema: schema({ section: { enum: ['contract', 'files', 'reviews', 'reports', 'artifact', 'approvals', 'messages'] }, report_id: text, if_digest: text, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 } }, ['section']) };
  const verify = { name: 'verify', description: 'Run an argv command without an execution time limit. Long commands return status=running and command_id. Poll verify with command_id only until completed before writing or submitting; get_assignment lists report summaries; read_context reports with report_id retrieves complete output. Network requires human approval. Reuse request_key on uncertain retries to avoid duplicate execution.', inputSchema: schema({ command, command_id: text, wait_ms: { type: 'integer', minimum: 0, maximum: 1000 }, network: { type: 'boolean' }, approval_id: text, request_key: text }, []) };
  if (role === 'reviewer') return [get, context,
    { name: 'inspect_artifact', description: 'Read the actual immutable submitted artifact and criteria. Default returns a small changed-file index; follow next_index_offset with index_offset. Use path for complete file content, offset/limit for pages. Read_context contract/reviews for full criteria and notes.', inputSchema: schema({ path: text, index_offset: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 } }, []) }, verify,
    { name: 'review', description: 'Record your independent decision, bound to the current request and artifact. Evidence IDs from verify or manual: observations are required.',
      inputSchema: schema({ action: { enum: ['begin', 'accept', 'changes'] }, request_id: text, artifact_hash: text, notes: text, evidence: strings }, ['action', 'request_id', 'artifact_hash', 'notes', 'evidence']) }];
  const executor = [get, context,
    { name: 'read_file', description: 'Read progressively: use query for literal search, start_line/end_line for relevant ranges, or files to batch related reads within a shared limit. Default 6 KB, explicit limit up to 30000 bytes. Use if_digest to avoid rereading unchanged content. offset counts UTF-16 characters, NOT lines; limit bounds the character span and UTF-8 bytes (at least one Unicode code point). To continue use the returned next_offset exactly; null means complete.', inputSchema: schema({ path: text, files: { type: 'array', minItems: 1, items: schema({ path: text, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 }, if_digest: text }, ['path']) },
      query: text, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 }, if_digest: text,
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30000 } }, []) },
    { name: 'write_file', description: 'Create a file with content, or edit an existing file with edits and expected_digest from read_file. Prefer edits for existing files, especially large files: each {old_text,new_text} replaces one exact unique match, sequentially; all edits succeed together or nothing is written. Never send content together with edits. To delete one file, use action=delete and its expected_digest from read_file, without content or edits. Retains writable_paths and protected-path checks.', inputSchema: schema({ path: text, action: { enum: ['delete'] }, content: text, expected_digest: text, edits: { type: 'array', minItems: 1, items: schema({ old_text: text, new_text: text }) } }, ['path']) }, verify,
    { name: 'submit', description: executionMode === 'native' ? 'Queue submission, then stop all work and exit immediately. Coact freezes the actual source only after the native session and owned processes exit. submission_pending_exit is not review acceptance.' : 'Freeze this version and atomically request the leader to review. Never approve your own work.', inputSchema: schema({ summary: { type: 'string', maxLength: 4000 } }) }];
  return executionMode === 'native' ? executor.filter(tool => ['get_assignment', 'read_context', 'submit'].includes(tool.name)) : executor;
}
// Exported for tests: the exact validator the stdio protocol applies.
export function valid(value, shape) {
  if (shape.enum && !shape.enum.includes(value)) return false;
  if (shape.type === 'string') return typeof value === 'string' && (shape.maxLength === undefined || value.length <= shape.maxLength);
  if (shape.type === 'boolean') return typeof value === 'boolean';
  if (shape.type === 'integer') return Number.isInteger(value) && value >= (shape.minimum ?? -Infinity) && value <= (shape.maximum ?? Infinity);
  if (shape.type === 'array') return Array.isArray(value) && value.length >= (shape.minItems || 0) && value.every(item => valid(item, shape.items));
  if (shape.type === 'object') return !!value && typeof value === 'object' && !Array.isArray(value)
    && shape.required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => Object.hasOwn(shape.properties, key) && valid(value[key], shape.properties[key]));
  return true;
}
export function serveStdio({ tools, call, name = 'coact', onClose = () => {} }) {
  const lines = createInterface({ input: process.stdin });
  let initialized = false, logging = false;
  const requests = new Map();
  const send = value => { try { process.stdout.write(JSON.stringify(value) + '\n'); return true; } catch { return false; } };
  const reply = (id, body) => send({ jsonrpc: '2.0', id, ...body });
  // Standard MCP progress notifications, only for callers that supplied a
  // progress token: they report liveness and never extend any timeout.
  const progressFor = token => token === undefined || token === null ? undefined
    : ({ progress, total, message } = {}) => {
      if (!initialized || process.stdout.destroyed) return false;
      return send({ jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: token, progress, ...(total === undefined ? {} : { total }), ...(message ? { message } : {}) } });
    };
  // Returns whether the line was actually written to the local notification
  // stream — never a claim that a model received or read it.
  lines.notify = data => {
    if (!initialized || !logging || process.stdout.destroyed) return false;
    try { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', logger: 'coact', data } }) + '\n'); return true; }
    catch { return false; }
  };
  lines.on('line', async line => {
    let msg;
    try { if (Buffer.byteLength(line) > 3 * 1024 * 1024) throw new Error(); msg = JSON.parse(line); }
    catch { reply(null, { error: { code: -32700, message: 'Invalid JSON' } }); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') { reply(null, { error: { code: -32600, message: 'Invalid request' } }); return; }
    if (!Object.hasOwn(msg, 'id')) {
      if (msg.method === 'notifications/cancelled') requests.get(msg.params?.requestId)?.abort(new Error('Host cancelled this wait or request'));
      return;
    }
    if (msg.method === 'initialize') { initialized = true;
      const protocolVersion = ['2024-11-05', '2025-03-26', '2025-06-18'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-03-26';
      // The handshake is recorded verbatim: a client that sends no clientInfo
      // or capabilities stays explicitly unknown instead of being guessed at.
      lines.client = { info: msg.params?.clientInfo ?? null, capabilities: msg.params?.capabilities ?? null, protocolVersion };
      reply(msg.id, { result: { protocolVersion, capabilities: { tools: {}, logging: {} }, serverInfo: { name, version: VERSION } } }); return; }
    if (msg.method === 'logging/setLevel') { logging = ['debug', 'info', 'notice'].includes(msg.params?.level); reply(msg.id, { result: {} }); return; }
    if (msg.method === 'ping') { reply(msg.id, { result: {} }); return; }
    if (msg.method === 'tools/list') { reply(msg.id, { result: { tools } }); return; }
    if (msg.method !== 'tools/call') { reply(msg.id, { error: { code: -32601, message: 'Method not found' } }); return; }
    const controller = new AbortController();requests.set(msg.id, controller);
    try {
      const tool = tools.find(t => t.name === msg.params?.name), args = msg.params?.arguments || {};
      // The authenticated backend rejects oversized submissions before freezing
      // any files and records the content-free denial on the task timeline.
      if (tool?.name === 'submit' && typeof args.summary === 'string' && args.summary.length > 4000) {
        await call(tool.name, args);
        throw new Error(`submission summary is too long (actual ${args.summary.length}, max 4000)`);
      }
      if (!tool || !valid(args, tool.inputSchema)) throw new Error('Tool unavailable for this role or invalid arguments');
      const result = await call(tool.name, args, { signal: controller.signal, progress: progressFor(msg.params?._meta?.progressToken) });
      reply(msg.id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
    } catch (error) { reply(msg.id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } }); }
    finally { requests.delete(msg.id); }
  });
  lines.once('close', () => { for (const controller of requests.values()) controller.abort(new Error('Host connection closed'));onClose(); }); return lines;
}

// The recorded handshake, or explicit unknowns when the client sent nothing:
// the host reports what it actually saw and never invents client abilities.
export const clientSummary = lines => {
  const client = lines?.client;
  return { info: client?.info ?? 'unknown', capabilities: client?.capabilities ?? 'unknown',
    protocol_version: client?.protocolVersion ?? 'unknown' };
};
