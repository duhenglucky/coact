import { createInterface } from 'node:readline';
import { spawnSync } from 'node:child_process';
import { Store, DEFAULT_DB, ROOT } from './store.mjs';

const role = process.argv[2];
if (!['worker', 'coordinator'].includes(role)) throw new Error('Explicit worker or coordinator role required');
const dbPath = process.env.COACT_DB || DEFAULT_DB;
const store = new Store(dbPath);
const taskId = process.env.COACT_TASK;
const token = process.env.COACT_TOKEN;
if (role === 'worker') store.authorize(taskId, token);
const objectSchema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: 'string' };
const idSchema = objectSchema({ task_id: text });
const tools = role === 'worker' ? [
  { name: 'get_task', description: 'Receive and acknowledge your single assigned task. Returns its contract.', inputSchema: objectSchema({}) },
  { name: 'submit_for_review', description: 'Atomically submit module source and create a review request addressed to Codex. Cannot approve your own work.',
    inputSchema: objectSchema({ content: text, summary: text }) }
] : [
  { name: 'health_check', description: 'Verify the real Coact connection and installed Claude CLI. Returns trusted local paths for the demo. This does not verify model authentication.', inputSchema: objectSchema({}), annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'list_tasks', description: 'List the latest ten actual Coact task records. Use creation order to identify the latest task; running means last recorded state, not a live process check.', inputSchema: objectSchema({}), annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'task_status', description: 'Read a Coact task, its submitted source and review state.', inputSchema: idSchema },
  { name: 'task_events', description: 'Read durable sender-to-recipient handoff records.', inputSchema: idSchema },
  { name: 'start_review', description: 'Acknowledge the worker review request as Codex. Inspect the actual source before executing it.', inputSchema: idSchema },
  { name: 'complete_review', description: 'Record Codex review with the exact request ID, artifact hash and independent evidence.', inputSchema: objectSchema({ task_id: text, request_id: text, artifact_hash: text,
    decision: { type: 'string', enum: ['accepted', 'changes_requested'] }, notes: text, evidence: { type: 'array', items: text, minItems: 1 } }) }
];
function call(name, args) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error('Tool unavailable for this role');
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k)) ||
      tool.inputSchema.required.some(k => !(k in args))) throw new Error('Invalid tool arguments');
  if (role === 'worker') return name === 'get_task' ? store.claim(taskId, token) : store.submit(taskId, token, args);
  if (name === 'health_check') {
    const cli = process.env.COACT_CLAUDE_PATH || 'claude';
    const probe = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 10000 });
    return { coact: 'connected', node_version: process.version, node_executable: process.execPath,
      project_directory: ROOT, database: dbPath, claude_cli: probe.status === 0 ? 'available' : 'unavailable',
      data_directory: process.env.COACT_DATA_DIR || null,
      claude_version: probe.status === 0 ? probe.stdout.trim() : null, claude_executable: cli,
      model_authentication: 'not checked; verified only by an actual task',
      scope: 'fixed sample only; no arbitrary repository tasks or automatic wakeup' };
  }
  if (name === 'list_tasks') return store.db.prepare('SELECT id,state,created_at,request_id FROM tasks ORDER BY created_at DESC LIMIT 10').all();
  if (typeof args.task_id !== 'string') throw new Error('task_id must be a string');
  if (name === 'task_status') return store.task(args.task_id);
  if (name === 'task_events') return store.events(args.task_id);
  if (name === 'start_review') return store.beginReview(args.task_id);
  const { task_id, ...review } = args;
  return store.completeReview(task_id, review);
}
function reply(id, value) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...value }) + '\n'); }
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let msg;
  try { if (Buffer.byteLength(line) > 150000) throw new Error(); msg = JSON.parse(line); }
  catch { reply(null, { error: { code: -32700, message: 'Invalid JSON message' } }); return; }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { reply(msg?.id ?? null, { error: { code: -32600, message: 'Invalid request' } }); return; }
  if (!('id' in msg)) return;
  if (msg.method === 'initialize') {
    const versions = ['2025-03-26', '2024-11-05'];
    reply(msg.id, { result: { protocolVersion: versions.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'coact', version: '0.1.0' } } });
  } else if (msg.method === 'ping') reply(msg.id, { result: {} });
  else if (msg.method === 'tools/list') reply(msg.id, { result: { tools } });
  else if (msg.method === 'tools/call') {
    try { const result = call(msg.params?.name, msg.params?.arguments || {}); reply(msg.id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }); }
    catch (error) { reply(msg.id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } }); }
  } else reply(msg.id, { error: { code: -32601, message: 'Method not supported' } });
});
lines.on('close', () => store.close());
