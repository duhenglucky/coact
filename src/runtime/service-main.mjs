import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { StorageScan } from './storage.mjs';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { same, jsonBody, json } from './http.mjs';
import { spawn } from 'node:child_process';
import { Engine } from './engine.mjs';
import { closeReview } from './closure.mjs';
import { artifactIndex } from './progressive.mjs';
import { compactVerification } from './context.mjs';
import { waitForAction } from './wait.mjs';
import { toHandledReports } from './notifications.mjs';
import { HANDOFF_EVENT_TYPES } from '../../web/handoff.js';
import { summarizeUsage } from './usage.mjs';
import { Adapters, processAlive, processStamp } from './adapters.mjs';
import { isKnownAgent } from './agents.mjs';
import { APP_ROOT, DATA_ROOT, prepareData, BUILD, VERSION, hash, projectPermissions, setProjectPermissions } from './config.mjs';

const paths = prepareData(DATA_ROOT), lock = join(DATA_ROOT, 'service.lock');
try { mkdirSync(lock, { mode: 0o700 }); }
catch (error) {
  if (error.code !== 'EEXIST') throw error;
  let owner; try { owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')); } catch {}
  if (!owner || processAlive(owner)) process.exit(0);
  rmSync(lock, { recursive: true }); mkdirSync(lock, { mode: 0o700 });
}
writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, stamp: processStamp(process.pid) }), { mode: 0o600 });
if (existsSync(paths.socket)) unlinkSync(paths.socket);
const engine = new Engine({ dataRoot: DATA_ROOT, adapters: new Adapters() }); engine.recover();
const storage = new StorageScan(engine);
const notified = new Set(); let uiPort;
function openDetail(runId) {
  const selected = runId ? engine.ledger.read(runId).id : null;
  const target = `http://127.0.0.1:${uiPort}` + (selected ? '/?run=' + encodeURIComponent(selected) : '/');
  if (process.env.COACT_HEADLESS !== '1') {
    const child = spawn('/usr/bin/open', [target], { stdio: 'ignore' }); child.once('error', error => console.error(error.message)); child.unref();
  }
  return { detail_url: target, browser_open_requested: true, selected_run_id: selected || null };
}
engine.onApproval = run => { if (!notified.has(run)) { notified.add(run); openDetail(run); } };
async function call(method, input, who, cap, signal) {
  if (method === 'ping') return { version: VERSION, pid: process.pid, ui: `http://127.0.0.1:${uiPort}`,
    installation_directory: APP_ROOT, built_at: BUILD.built_at, active_sessions: engine.children.size, active_commands: engine.commands.size,
    active_cleanups: engine.cleanups.size,
    // Explicit support declaration so a host can detect the metrics RPC
    // instead of parsing 'Unknown operation' errors. Only actually implemented
    // capabilities are declared: host-side event waiting stays an access-layer
    // capability and MCP Tasks are not claimed here.
    capabilities: { host_metrics: true } };
  if (cap) {
    if (method === 'worker_identity') return { role: cap.role, run_id: cap.run_id, task_id: cap.task_id,
      execution_mode: cap.role === 'executor' ? engine.task(engine.ledger.read(cap.run_id), cap.task_id).execution_mode || 'coact_proxy' : 'coact_proxy' };
    if (cap.role === 'executor' && engine.task(engine.ledger.read(cap.run_id), cap.task_id).execution_mode === 'native'
        && !['worker_identity', 'worker_get_assignment', 'worker_read_context', 'worker_submit'].includes(method))
      throw new Error('Native executors use native development tools; this capability only grants coordination');
    if (method === 'worker_get_assignment') return engine.claim(cap);
    if (method === 'worker_read_context') return engine.context(cap, input);
    if (method === 'worker_read_file') return engine.read(cap, input);
    if (method === 'worker_write_file') return engine.write(cap, input);
    if (method === 'worker_submit') return engine.submit(cap, input);
    if (method === 'worker_verify') return engine.workerVerify(cap, input);
    if (method === 'worker_inspect_artifact') {
      const ref = { ...input, run_id: cap.run_id, task_id: cap.task_id };
      return artifactIndex(engine.artifact(ref, cap), ref);
    }
    if (method === 'worker_review') { await engine.review({ ...input, run_id: cap.run_id, task_id: cap.task_id }, cap); return { recorded: true, decision: input.action, request_id: input.request_id, artifact_hash: input.artifact_hash }; }
    throw new Error('Capability does not grant this operation');
  }
  // This Unix-socket operation requires the local owner's key, not an Agent
  // identity. Worker capabilities are rejected above and HTTP never exposes it.
  if (method === 'open_browser') return openDetail(input.run_id);
  if (method === 'repair_legacy_submission') return engine.repairLegacySubmission(input.run_id, input.task_id);
  if (who?.role !== 'leader' || !isKnownAgent(who.agent) || typeof who.session !== 'string') throw new Error('Invalid host identity');
  if (method === 'update') {
    if (engine.children.size || engine.commands.size || engine.cleanups.size || engine.ledger.active().some(r => r.status === 'integrating')) return { accepted: false, reason: 'Active work is retained; update after it finishes' };
    engine.adapters = null; setTimeout(shutdown, 30); return { accepted: true };
  }
  // Service-internal host statistics: only the trusted local leader key can
  // reach this, workers are rejected above. Counts are aggregate counters —
  // never per-event progress noise, never tokens.
  if (method === 'host_metrics') {
    if (input?.read) return { sessions: input.run_id ? engine.ledger.hostMetrics(String(input.run_id)) : engine.ledger.hostMetrics() };
    return { saved: engine.ledger.saveHostMetrics(input?.entries, `${who.agent}:${who.session}`) };
  }
  if (method === 'start') {
    const run = engine.start(input, who);
    return { ...engine.observe({ run_id: run.id }, who)[0], detail_url: `http://127.0.0.1:${uiPort}/?run=${run.id}` };
  }
  if (method === 'wait') {
    // handledReports/handledProgress travel as arrays over RPC and must reach
    // pendingActions as Sets (interface agreement with the wait contract).
    const input2 = { ...input };
    for (const key of ['handledReports', 'handledProgress']) {
      const ids = toHandledReports(input?.[key]);
      if (ids) input2[key] = ids;
    }
    return waitForAction(engine, input2, who, { signal });
  }
  if (method === 'observe') {
    if (input.capabilities) return { adapters: engine.adapters.capabilities(), data_directory: DATA_ROOT, detail_url: `http://127.0.0.1:${uiPort}`, command_sandbox: process.platform === 'darwin' ? 'probed_on_execution' : 'unavailable' };
    const deadline = Date.now() + Math.min(30000, Math.max(0, input.wait_ms || 0));
    let result;
    do {
      result = engine.observe(input, who);
      if (input.section || !input.run_id || result[0]?.events?.length || result[0]?.next_action !== 'active' || Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 200));
    } while (Date.now() < deadline);
    return result.map(run => ({ ...run, detail_url: `http://127.0.0.1:${uiPort}/?run=${run.id}` }));
  }
  if (method === 'control') {
    if (input.action === 'open_detail') return openDetail(input.run_id);
    const result = await engine.control(input, who);
    if (input.action === 'note') return result;
    return { ...engine.observe({ run_id: input.run_id }, who)[0], ...(result.process_confirmation ? { process_confirmation: result.process_confirmation } : {}) };
  }
  if (method === 'artifact') {
    if (input.action !== 'verify') return artifactIndex(engine.artifact(input, who), input);
    const report = compactVerification(await engine.execute(input.run_id, input.task_id, input, who));
    return { ...report, details: { tool: 'coact_observe', run_id: input.run_id, task_id: input.task_id,
      section: report.approval_required ? 'approvals' : 'reports', report_id: report.id } };
  }
  if (method === 'review') { await engine.review(input, who); return engine.observe({ run_id: input.run_id }, who)[0]; }
  throw new Error('Unknown operation');
}
const rpc = createServer(async (req, res) => {
  try {
    if (req.url === '/events' && req.method === 'GET') {
      if (!same(req.headers.authorization?.replace(/^Bearer /, ''), paths.key)) throw new Error('Trusted host required for event subscription');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }); res.write(': connected\n\n');
      const notify = event => res.write('data: ' + JSON.stringify(event) + '\n\n');
      engine.ledger.on('event', notify);
      const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000); heartbeat.unref();
      res.once('close', () => { clearInterval(heartbeat); engine.ledger.off('event', notify); }); return;
    }
    if (req.url !== '/rpc' || req.method !== 'POST') { json(res, 404, { error: 'Not found' }); return; }
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    const host = same(token, paths.key), cap = host ? null : engine.ledger.authorize(token);
    const body = await jsonBody(req);
    const runId = cap?.run_id || body.params?.run_id;
    const role = cap?.role || body.identity?.role || 'leader';
    const metricTool = String(body.method).slice(0, 80) + (body.params?.section ? '.' + String(body.params.section).slice(0, 40)
      : body.method === 'observe' ? '.status' : body.method === 'worker_read_file' ? (body.params?.query !== undefined ? '.search' : body.params?.files ? '.batch' : '.content') : '');
    try {
      const controller = new AbortController(), disconnected = () => controller.abort(new Error('Host connection closed; tasks continue'));
      res.once('close', disconnected);
      let result;
      try { result = await call(body.method, body.params || {}, body.identity, cap, controller.signal); }
      finally { res.off('close', disconnected); }
      if (runId && body.params?.path && ['artifact', 'worker_inspect_artifact'].includes(body.method) && typeof result.content === 'string')
        engine.ledger.recordRead({ run_id: runId, task_id: cap?.task_id || body.params.task_id || '$run', role, attempt: cap?.attempt || body.identity.session }, body.params.path, result.file_hash, result.offset, result.content);
      if (runId) engine.ledger.measure(runId, cap?.task_id || body.params?.task_id, role, metricTool, Buffer.byteLength(JSON.stringify(result)));
      json(res, 200, result);
    } catch (error) {
      if (runId) engine.ledger.measure(runId, cap?.task_id || body.params?.task_id, role, metricTool, Buffer.byteLength(JSON.stringify({ error: error.message })), true);
      throw error;
    }
  } catch (error) { json(res, 400, { error: error.message }); }
});
// The browser thread serves the overview directly from a read-only ledger.
async function handleDetailRequest({ method, path, input, csrf, validator }, reply) {
  const url = new URL(path, 'http://localhost');
  if (url.pathname === '/api/storage' && method === 'GET') { reply(200, { ...storage.state, csrf }); return; }
  if (url.pathname === '/api/storage' && method === 'POST' && input.action === 'scan') { reply(200, { ...storage.start(), csrf }); return; }
  if (method === 'GET' && url.pathname === '/api/capabilities') { reply(200, { adapters: engine.adapters.capabilities() }); return; }
  if (method === 'GET' && url.pathname === '/api/project-permissions') {
    const workspace = url.searchParams.get('workspace');
    if (!workspace) { reply(400, { error: 'workspace query parameter is required' }); return; }
    try { reply(200, { permissions: projectPermissions(workspace, DATA_ROOT) }); }
    catch (error) { reply(400, { error: error.message }); }
    return;
  }
  if (method === 'GET' && url.pathname === '/api/runs') {
    const id = url.searchParams.get('run');
    const page = id ? null : engine.ledger.runPage(url.searchParams.has('before') ? JSON.parse(url.searchParams.get('before')) : null);
    const runs = id ? [engine.ledger.read(id)] : page.runs;
    const detail = {
      csrf, ...(page ? { runs_page: { total:page.total, next_cursor:page.next_cursor } } : {}),
      runs:runs.map(run => ({ ...engine.publicRun(run),
        events:url.searchParams.get('events') === '0' ? [] : engine.ledger.events(run.id, Math.max(0, Number(url.searchParams.get('cursor')) || 0)),
        approvals:engine.ledger.approvals(run.id) }))
    };
    if (id && url.searchParams.get('events') === '0') {
      // The ledger revision covers the persisted contract, artifacts and reports.
      // Compare independent live projections too, but ignore elapsed milliseconds.
      const {revision,status,approvals,permissions,processes,summary,monitoring,usage,review_followup} = detail.runs[0];
      const etag = 'W/"' + hash(JSON.stringify({id,csrf,revision,status,approvals,permissions,processes,summary,monitoring,usage,review_followup},
        (key, value) => key === 'age_ms' ? undefined : value)) + '"';
      if (validator === etag) reply(304,null,etag);
      else reply(200,detail,etag);
    } else reply(200,detail);
    return;
  }
  if (method === 'GET' && url.pathname === '/api/events') {
    const run = engine.ledger.read(url.searchParams.get('run')), task_id = url.searchParams.get('task') || undefined;
    if (task_id) engine.task(run, task_id);
    reply(200, engine.ledger.eventPage(run.id, { task_id,
      cursor: Math.max(0, Number(url.searchParams.get('cursor')) || 0),
      types: url.searchParams.get('mode') === 'all' ? undefined : HANDOFF_EVENT_TYPES }));return;
  }
  if (method === 'GET' && url.pathname === '/api/usage') {
    const run = engine.ledger.read(url.searchParams.get('run'));
    const runs = engine.ledger.usageRuns(run.workspace, 10000);
    reply(200, { run_id: run.id, workspace: run.workspace, run: engine.usage([run]), project: summarizeUsage(runs),
      efficiency: engine.ledger.efficiency(run.id), project_limit: 10000, project_truncated: runs.length === 10000 }); return;
  }
  // Manual workspace cleanup is a browser-only maintenance action: preview and
  // execution live behind the local page session (and CSRF for the write),
  // and no Agent RPC or MCP method exposes deletion of any kind.
  if (method === 'GET' && url.pathname === '/api/cleanup') {
    const run = engine.ledger.read(url.searchParams.get('run'));
    const task_id = url.searchParams.get('task') || null;
    if (task_id) engine.task(run, task_id);
    reply(200, await engine.cleanupPreview(run.id, task_id)); return;
  }
  if (method === 'GET' && url.pathname === '/api/artifact') {
    const run = engine.ledger.read(url.searchParams.get('run'));
    reply(200, engine.artifact({ run_id: run.id, task_id: url.searchParams.get('task') || undefined, path: url.searchParams.get('path') || undefined,
      artifact_hash: url.searchParams.get('hash') || undefined, offset: Math.max(0, Number(url.searchParams.get('offset')) || 0) },
    { role: 'leader', agent: run.leader, session: run.leader_session })); return;
  }
  if (method === 'POST') {
    if (url.pathname === '/api/project-permissions') {
      // {run_id, full_access, expected_revision} is accepted: the workspace
      // is derived from the run's actual recorded project, never from an
      // arbitrary caller path alone.
      let workspace = input.workspace;
      if (!workspace && input.run_id) { try { workspace = engine.ledger.read(input.run_id).workspace; } catch { } }
      if (typeof workspace !== 'string' || !workspace) { reply(400, { error: 'workspace or run_id must name the project' }); return; }
      if (typeof input.full_access !== 'boolean') { reply(400, { error: 'full_access must be a boolean' }); return; }
      // Enabling Full access requires one explicit risk confirmation; disabling
      // is always allowed and only affects future commands.
      if (input.full_access && input.confirm_risk !== true) { reply(400, { error: 'Enabling Full access requires confirm_risk: true after the risk confirmation' }); return; }
      try {
        // The RESOLVED workspace (from run_id when given) is used for both
        // the update and the error-path re-read: a partially computed local
        // variable must never fall back to the raw caller input.
        const permissions = setProjectPermissions(workspace, { full_access: input.full_access, expected_revision: input.expected_revision }, DATA_ROOT);
        engine.nativePermissionsChanged(permissions.workspace);
        if (input.run_id) {
          try { const run = engine.ledger.read(input.run_id); engine.ledger.event(run.id, 'user', run.leader, 'project.permissions_changed',
            { workspace: permissions.workspace, full_access: permissions.full_access, revision: permissions.revision }); } catch { }
        }
        reply(200, { permissions });
      } catch (error) {
        let current = null; try { current = projectPermissions(workspace, DATA_ROOT); } catch { }
        reply(409, { error: error.message, permissions: current });
      }
      return;
    }
    if (url.pathname === '/api/approval') {
      await engine.approvalDecision(input.id, input.decision); reply(200, { saved: true }); return;
    }
    if (url.pathname === '/api/cleanup') {
      // {run_id, task_id?, expected_digest, confirmed:true} — the digest comes
      // from a fresh preview and is revalidated inside the engine, so a stale
      // preview or a run that changed in between is rejected with 409.
      if (input.confirmed !== true) { reply(400, { error: 'cleanup requires confirmed:true' }); return; }
      try { reply(200, await engine.cleanupWorkspaces({ run_id: input.run_id, task_id: input.task_id || null, expected_digest: input.expected_digest, confirmed: input.confirmed })); }
      catch (error) { reply(error.code === 'stale_cleanup_preview' ? 409 : 400, { error: error.message }); }
      return;
    }
    if (url.pathname === '/api/close-review') {
      try { reply(200, closeReview(engine, input)); }
      catch (error) { reply(409, { error: error.message }); }
      return;
    }
    if (url.pathname === '/api/control' && ['pause', 'resume', 'cancel', 'retry', 'retry_freeze', 'rename'].includes(input.action)) {
      const run = engine.ledger.read(input.run_id);
      engine.ledger.event(run.id, 'user', run.leader, 'user.control', { action: input.action, task_id: input.task_id });
      reply(200, await engine.control(input, { role: 'leader', agent: run.leader, session: run.leader_session })); return;
    }
  }
  reply(403, { error: 'Only trusted user actions from the local page are accepted' });
}
let preferredPort = 59595;
try {
  const previous = JSON.parse(readFileSync(paths.receipt, 'utf8'));
  if (!processAlive(previous) && Number.isInteger(previous.port)) preferredPort = previous.port;
} catch {}
const web = new Worker(new URL('./web-server.mjs', import.meta.url), { workerData: { port: preferredPort } });
[uiPort] = await once(web, 'message');
web.on('message', async ({ request, port }) => {
  const reply = (status, body, etag) => port.postMessage({ status, body, etag });
  try { await handleDetailRequest(request, reply); }
  catch (error) { reply(400, { error: error.message }); }
  finally { port.close(); }
});
await new Promise((resolve, reject) => { rpc.once('error', reject); rpc.listen(paths.socket, resolve); });
chmodSync(paths.socket, 0o600);
writeFileSync(paths.receipt, JSON.stringify({ pid: process.pid, stamp: processStamp(process.pid), port: uiPort, version: VERSION }), { mode: 0o600 });
const timer = setInterval(() => engine.tick().catch(error => console.error(error.message)), 1000); timer.unref();
engine.tick().catch(error => console.error(error.message));
function shutdown() {
  clearInterval(timer); rpc.close(); web.terminate(); engine.ledger.close();
  try { unlinkSync(paths.socket); rmSync(lock, { recursive: true }); } catch {}
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, shutdown);
