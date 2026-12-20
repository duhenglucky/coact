import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { APP_ROOT } from '../src/runtime/config.mjs';
import { designSections } from '../web/design.js';
import { createInterface } from 'node:readline';
import { Engine } from '../src/runtime/engine.mjs';
import { processAlive } from '../src/runtime/adapters.mjs';
import { sandboxAvailable } from '../src/runtime/commands.mjs';

const bounded = (promise, ms = 5000) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('timeout'), ms))]);

function browserPage(url, site = 'none', dest = 'document') {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest, 'sec-fetch-site': site } }, res => {
      let body = ''; res.on('data', part => { body += part; }); res.on('end', () => resolve({ headers: res.headers, body, status: res.statusCode }));
    });
    req.on('error', reject); req.end();
  });
}

test('real service + host stdio: discovery, private data, CSRF rejection and no approval tool', async t => {
  const data = mkdtempSync(join(tmpdir(), 'coact-service-test-'));
  const child = spawn(process.execPath, [join(APP_ROOT, 'src/runtime/service.mjs')], { cwd: APP_ROOT, env: { ...process.env, COACT_DATA_DIR: data, COACT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  // The exit listener is registered BEFORE any wait or exited-state check, so
  // cleanup can never wait forever on a child that already exited.
  const closed = once(child, 'close');
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => { child.kill('SIGTERM'); await bounded(closed); rmSync(data, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !existsSync(join(data, 'service.json')); i++) await new Promise(r => setTimeout(r, 30));
  if (!existsSync(join(data, 'service.json'))) {
    await bounded(closed);
    if (/listen[^\n]*(?:EPERM|EACCES)|(?:EPERM|EACCES)[^\n]*listen/i.test(stderr)) {
      t.skip(`Local service listen is forbidden by this environment; host verification required: ${stderr.slice(0, 300)}`);
      return;
    }
  }
  assert.ok(existsSync(join(data, 'service.json')), stderr);
  const { port } = JSON.parse(readFileSync(join(data, 'service.json'), 'utf8')), base = `http://127.0.0.1:${port}`;
  const page = await fetch(base); assert.equal(page.status, 200);
  assert.equal(page.headers.get('set-cookie'), null, 'anonymous HTTP clients cannot self-issue an approval session');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const pageSource = await page.text();
  assert.match(pageSource, /data-page="handoff"/);
  assert.match(pageSource, /id="home-content"/);
  assert.doesNotMatch(pageSource, /location\.replace|正在打开本机工作台/, 'HTTP serves the workbench, never the local-file launcher or a redirect loop');
  assert.doesNotMatch(pageSource, /coact-file-entry|data-coact-file|<style>|<script>/, 'Local-file fallback and inline scripts/styles are stripped from the CSP-protected HTTP page');
  assert.match(pageSource, /href="\/style\.css\?v=/);
  assert.match(pageSource, /src="\/app\.js\?v=/);
  const verificationModule = await fetch(base + '/verification.js');
  assert.equal(verificationModule.status, 200, 'the handoff page verification module is served');
  assert.match(await verificationModule.text(), /export /);
  const opened = await browserPage(base);
  const cookie = opened.headers['set-cookie'][0].split(';')[0];
  assert.equal((await fetch(base + '/pair', { method: 'POST' })).status, 401, 'pairing endpoint is removed');
  const external = await browserPage(base, 'cross-site', 'iframe');
  assert.equal(external.headers['set-cookie'], undefined, 'an embedded cross-site frame cannot bootstrap an approval session');
  const forbidden = await fetch(base + '/api/approval', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: 'https://untrusted.example' }, body: '{"id":"forged","decision":"approved"}' });
  assert.equal(forbidden.status, 403);
  assert.equal((await fetch(base + '/api/runs')).status, 401);
  const list = await fetch(base + '/api/runs', { headers: { cookie } }); assert.equal(list.status, 200);
  const body = await list.json(); assert.equal(body.runs.length, 0); assert.ok(body.csrf);
  assert.deepEqual(body.runs_page, {total:0,next_cursor:null});
  assert.equal((await fetch(base + '/design.js')).status, 200);
  assert.equal((await fetch(base + '/api/design')).status, 401);
  const design = async id => (await fetch(base + '/api/design?run=' + id, { headers: { cookie } })).json();
  const guide = readFileSync(join(APP_ROOT, 'design', 'README.md'), 'utf8');
  const chapters = designSections(guide);
  assert.equal(chapters[0].title, '并行调度');
  assert.ok(chapters.some(c => c.title === '五层验证' && c.blocks.some(b => b.includes('V4'))));
  assert.doesNotMatch(JSON.stringify(chapters), /mermaid|源码导航|sequenceDiagram/);
  assert.deepEqual(await design('missing'), { guide, defaults: {max_tasks:0, max_parallel:2}, current:null });
  const settingsURL = base + '/api/preferences';
  assert.equal((await fetch(settingsURL)).status,401);
  const settings = await (await fetch(settingsURL,{headers:{cookie}})).json();
  assert.equal(settings.values.max_parallel,2);
  const headers = {cookie, origin:base, 'content-type':'application/json'};
  const update = () => fetch(settingsURL,{method:'POST',headers,body:JSON.stringify(settings)});
  assert.equal((await update()).status,403);
  headers['x-coact-csrf'] = settings.csrf;
  settings.values.max_parallel=7;
  assert.equal((await update()).status,200);
  assert.equal((await update()).status,400);
  assert.equal((await design('missing')).defaults.max_parallel,7);
  rmSync(join(data,'config.json'));
  const workspace = join(data, 'fixture'); mkdirSync(workspace); writeFileSync(join(workspace, 'input.txt'), 'fixture');
  // A stopped fixture contract permits an actual MCP event test without invoking any model.
  const fixture = new Engine({ dataRoot: join(data, 'seed'), adapters: { available: () => true } }); fixture.tick = async () => {};
  const seeded = fixture.start({ workspace, objective: 'event delivery', request_key: 'events', writable_paths: ['output.txt'], acceptance_criteria: ['inspect events'] },
    { role: 'leader', agent: 'claude-code', session: 'seed-session' });
  const run = fixture.ledger.read(seeded.id); run.status = 'attention'; run.tasks[0].state = 'failed';
  // Copy only the stopped contract into the service ledger.
  const { Ledger } = await import('../src/runtime/ledger.mjs'); const ledger = new Ledger(data); ledger.create(run, 'event-fixture'); ledger.close(); fixture.ledger.close();
  const detailUrl = base + '/api/runs?events=0&run=' + run.id;
  const detail = await fetch(detailUrl, {headers:{cookie}});
  const etag = detail.headers.get('etag');
  assert.ok(etag);
  await detail.arrayBuffer();
  const repeat = await fetch(detailUrl, {headers:{cookie,'if-none-match':etag}});
  assert.equal(repeat.status,304);
  assert.equal(await repeat.text(),'');
  const config = join(data, 'config.json');
  writeFileSync(config, JSON.stringify({ max_tasks: 10, max_parallel: 4, unrelated: 'private' }));
  const current = {max_tasks: run.max_tasks, max_parallel: run.max_parallel};
  assert.deepEqual(await design(run.id), {guide, defaults:{max_tasks:10,max_parallel:4}, current});
  writeFileSync(config, '{invalid private data');
  assert.deepEqual(await design(run.id), {guide, defaults:null, current});
  rmSync(config);
  const host = spawn(process.execPath, [join(APP_ROOT, 'src/runtime/host.mjs')], { cwd: '/tmp', env: { ...process.env, COACT_DATA_DIR: data, COACT_HOST_AGENT: 'claude-code' }, stdio: ['pipe', 'pipe', 'pipe'] });
  host.stderr.resume(); const hostClosed = once(host, 'close'); const lines = createInterface({ input: host.stdout }); const pending = new Map(); let sequence = 0;
  const notifications = [];
  lines.on('line', line => { const msg = JSON.parse(line); if (msg.method === 'notifications/message') notifications.push(msg.params); pending.get(msg.id)?.(msg); });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => reject(new Error('MCP timeout')), 10000);
    pending.set(id, msg => { clearTimeout(timer); pending.delete(id); resolve(msg); });
    host.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    const init = (await call('initialize', { protocolVersion: '2025-03-26' })).result;
    assert.equal(init.serverInfo.version, '0.2.0'); assert.deepEqual(init.capabilities.logging, {});
    await call('logging/setLevel', { level: 'info' });
    const tools = (await call('tools/list')).result.tools;
    assert.deepEqual(tools.map(t => t.name), ['coact_start', 'coact_observe', 'coact_wait', 'coact_control', 'coact_artifact', 'coact_review']);
    const blocked = await call('tools/call', { name: 'approve', arguments: {} }); assert.equal(blocked.result.isError, true);
    const result = await call('tools/call', { name: 'coact_observe', arguments: {} }); assert.equal(result.result.isError, undefined);
    assert.equal(JSON.parse(result.result.content[0].text)[0].id, run.id);
    await call('tools/call', { name: 'coact_control', arguments: { run_id: run.id, action: 'resume' } });
    for (let i = 0; i < 100 && !notifications.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(notifications.some(n => n.level === 'info' && n.data.run_id === run.id && n.data.type === 'needs_attention'),
      'persisted handoff state reaches host MCP notifications as a reconciled pending action');
    assert.ok(notifications.every(n => n.data?.type !== 'leader.resumed'),
      'a successful resume is confirmed by its own response and never echoes itself');
    const { freezeArtifact, manifest } = await import('../src/runtime/files.mjs');
    const editor = new Ledger(data);
    try {
      let current = editor.read(run.id);current.status = 'active';current.tasks[0].state = 'running';editor.save(current);
      const before = editor.read(run.id);
      const cancelWait = call('tools/call', { name: 'coact_wait', arguments: { run_id: run.id, wait_ms: 5000 } }), waitId = sequence;
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.ok(!(await call('ping')).error, 'the original MCP connection remains responsive during a pending wait');
      host.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: waitId } }) + '\n');
      assert.equal((await cancelWait).result.isError, true);
      assert.deepEqual(editor.read(run.id), before, 'cancelling the wait does not cancel or restart execution');
      const expected = freezeArtifact(workspace, manifest(workspace), join(data, 'wait-artifact'), ['output.txt']);
      const waiting = call('tools/call', { name: 'coact_wait', arguments: { run_id: run.id, wait_ms: 5000 } });
      await new Promise(resolve => setTimeout(resolve, 40));
      current = editor.read(run.id);current.tasks[0].state = 'review_requested';current.tasks[0].request_id = 'fixture-review-request';current.tasks[0].artifacts = [expected];editor.save(current);
      const start = Date.now();
      // This real service event wakes the HTTP waiter; external DB edits alone
      // are covered separately by the one-second safety-check regression.
      await call('tools/call', { name: 'coact_control', arguments: { run_id: run.id, action: 'rename', title: 'Ready for original-chat review' } });
      const received = await waiting;assert.equal(received.result.isError, undefined);
      const handoff = JSON.parse(received.result.content[0].text);
      assert.equal(handoff.next_action, 'begin_review');assert.equal(handoff.actions[0].artifact_hash, expected.digest);
      assert.equal(handoff.background_review, false);assert.ok(Date.now() - start < 1500);
      assert.ok(Buffer.byteLength(received.result.content[0].text) < 2000);
      assert.equal(editor.db.prepare("SELECT COUNT(*) AS n FROM tool_metrics WHERE run_id=? AND tool='wait'").get(run.id).n, 0,
        'the original-chat host waits read-only locally and does not require upgrading or calling a busy daemon wait RPC');
      const again = await call('tools/call', { name: 'coact_wait', arguments: { run_id: run.id, wait_ms: 0 } });
      assert.equal(JSON.parse(again.result.content[0].text).actions[0].handoff_id, handoff.actions[0].handoff_id,
        'reading a notification or wait result never consumes the pending handoff');
      for (let i = 0; i < 250; i++) editor.event(run.id, 'claude-code', null, 'file.read', { task_id: run.tasks[0].id });
      const submittedSeq = editor.event(run.id, 'claude-code', 'codex', 'review.requested', { task_id: run.tasks[0].id });
      const events = await fetch(base + '/api/events?' + new URLSearchParams({ run: run.id, task: run.tasks[0].id }), { headers: { cookie } });
      assert.equal(events.status, 200);const eventPage = await events.json();
      assert.ok(eventPage.events.some(e => e.seq === submittedSeq), 'the actual browser endpoint reaches delivery after hundreds of noisy events');
      assert.ok(!eventPage.events.some(e => e.type === 'file.read'));
      assert.equal((await fetch(base + '/api/events?run=' + run.id)).status, 401);
      assert.equal((await fetch(base + '/api/events?run=' + run.id + '&task=missing', { headers: { cookie } })).status, 400);
      for (let i=0;i<24;i++) {
        const archived = structuredClone(run);archived.id='page-'+i;archived.status='cancelled';
        archived.created_at=new Date(Date.UTC(2020,0,1,0,i)).toISOString();
        editor.create(archived,archived.id);
      }
      const first = await (await fetch(base+'/api/runs?events=0',{headers:{cookie}})).json();
      assert.equal(first.runs_page.total,25);assert.equal(first.runs.length,20);
      assert.ok(first.runs.every(r=>r.events.length===0));
      const second = await (await fetch(base+'/api/runs?'+new URLSearchParams({events:'0',before:JSON.stringify(first.runs_page.next_cursor)}),{headers:{cookie}})).json();
      assert.equal(second.runs_page.total,25);assert.equal(second.runs.length,5);assert.equal(second.runs_page.next_cursor,null);
      assert.equal(new Set([...first.runs,...second.runs].map(r=>r.id)).size,25);
      assert.equal((await fetch(base+'/api/runs?before=invalid',{headers:{cookie}})).status,400);
      const listPath = base + '/api/run-list';
      assert.equal((await fetch(listPath)).status, 401);
      const overview = await fetch(listPath, { headers: { cookie } });
      const cards = await overview.json();
      assert.deepEqual(cards.runs.map(r => r.id), first.runs.map(r => r.id));
      assert.deepEqual(cards.runs_page, first.runs_page);
      assert.ok(cards.runs.every(r => !('usage' in r) && r.tasks.every(t => !('artifacts' in t) && !('reports' in t))));
      const next = await (await fetch(listPath + '?' + new URLSearchParams({
        before: JSON.stringify(cards.runs_page.next_cursor)
      }), { headers: { cookie } })).json();
      assert.deepEqual(next.runs.map(r => r.id), second.runs.map(r => r.id));
      const conditional = { headers: { cookie, 'if-none-match': overview.headers.get('etag') } };
      const unchanged = await fetch(listPath, conditional);
      assert.equal(unchanged.status, 304);
      assert.equal(await unchanged.text(), '');
      const changed = editor.read('page-23');
      changed.title = 'Updated overview title';
      changed.tasks[0].reports.push({ output: 'x'.repeat(100000) });
      editor.save(changed);
      const updated = await fetch(listPath, conditional);
      assert.equal(updated.status, 200);
      const compact = await updated.text();
      assert.ok(Buffer.byteLength(compact) < 20000);
      assert.equal(JSON.parse(compact).runs.find(r => r.id === changed.id).title, changed.title);
      assert.equal((await fetch(base + '/api/storage')).status, 401);
      const storage = await (await fetch(base + '/api/storage', { headers: { cookie } })).json();
      assert.equal(storage.status, 'idle');
      assert.ok(storage.csrf);
      assert.equal((await fetch(base + '/api/storage', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"action":"scan"}' })).status, 403);
      const scan = await fetch(base + '/api/storage', { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json', 'x-coact-csrf': storage.csrf }, body: '{"action":"scan"}' });
      assert.equal(scan.status, 200);
      const storageModule = await fetch(base + '/storage.js');
      assert.equal(storageModule.status, 200);
      const homeOpened = await call('tools/call',{name:'coact_control',arguments:{action:'open_detail'}});
      const homeLink = JSON.parse(homeOpened.result.content[0].text);
      assert.equal(homeLink.detail_url,base+'/','opening Coact without an ID always opens the overview, even with existing records');
      assert.equal(homeLink.selected_run_id,null);
      const detailOpened = await call('tools/call',{name:'coact_control',arguments:{action:'open_detail',run_id:run.id}});
      const detailLink = JSON.parse(detailOpened.result.content[0].text);
      assert.equal(new URL(detailLink.detail_url).searchParams.get('run'),run.id);
    } finally { editor.close(); }
  } finally { host.stdin.end(); await bounded(hostClosed); lines.close(); }
});

test('manual cleanup endpoints are session+CSRF browser-only, revalidate digests and expose no agent path', async t => {
  const data = mkdtempSync(join(tmpdir(), 'coact-cleanup-service-'));
  const child = spawn(process.execPath, [join(APP_ROOT, 'src/runtime/service.mjs')], { cwd: APP_ROOT, env: { ...process.env, COACT_DATA_DIR: data, COACT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => { child.kill('SIGTERM'); await bounded(closed); rmSync(data, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !existsSync(join(data, 'service.json')); i++) await new Promise(r => setTimeout(r, 30));
  assert.ok(existsSync(join(data, 'service.json')), stderr);
  const { port } = JSON.parse(readFileSync(join(data, 'service.json'), 'utf8')), base = `http://127.0.0.1:${port}`;
  const opened = await browserPage(base);
  const cookie = opened.headers['set-cookie'][0].split(';')[0];
  const csrf = (await (await fetch(base + '/api/runs', { headers: { cookie } })).json()).csrf;
  // Seed one finished collaboration with exactly the directories the preview
  // may offer, plus records and a foreign directory that must survive.
  const directory = join(data, 'runs', 'cleanup-fixture-run');
  const workspace = join(data, 'project');
  mkdirSync(workspace, { recursive: true }); writeFileSync(join(workspace, 'app.js'), 'v1\n');
  mkdirSync(join(directory, 'base'), { recursive: true }); writeFileSync(join(directory, 'base', 'app.js'), 'v1\n');
  mkdirSync(join(directory, 'staging'), { recursive: true }); writeFileSync(join(directory, 'staging', 'app.js'), 'v2\n');
  const taskWorkspace = join(directory, 'tasks', 'impl', 'workspace');
  mkdirSync(taskWorkspace, { recursive: true }); writeFileSync(join(taskWorkspace, 'app.js'), 'v2\n');
  mkdirSync(join(directory, 'foreign'), { recursive: true }); writeFileSync(join(directory, 'foreign', 'keep.txt'), 'keep\n');
  mkdirSync(join(data, 'runs', 'cleanup-fixture-active'), { recursive: true });
  const run = { id: 'cleanup-fixture-run', workspace, leader: 'codex', created_at: new Date().toISOString(), revision: 1,
    status: 'completed', title: 'cleanup fixture', objective: 'fixture', directory, staging: join(directory, 'staging'),
    base: { 'app.js': { hash: '0'.repeat(64), mode: 420 } },
    tasks: [{ id: 'impl', title: 'impl', objective: 'impl', executor: 'claude-code', execution_mode: 'coact_proxy',
      state: 'accepted', staging_applied: true, writable_paths: ['app.js'], criteria: ['ok'], verification_commands: [],
      dependencies: [], artifacts: [], reports: [], reviews: [], contract_revision: 1, worker: null, base: {},
      workspace: taskWorkspace }],
    final_criteria: ['ok'], final_commands: [], final_reports: [], final_evidence: [], delivery: 'apply',
    background_review: false, max_reworks: 2 };
  const active = { ...structuredClone(run), id: 'cleanup-fixture-active', status: 'active',
    directory: join(data, 'runs', 'cleanup-fixture-active'), staging: join(data, 'runs', 'cleanup-fixture-active', 'staging') };
  const { Ledger } = await import('../src/runtime/ledger.mjs');
  const seeder = new Ledger(data);
  seeder.create(run, 'cleanup-fixture-run'); seeder.create(active, 'cleanup-fixture-active');
  const workerToken = seeder.issue('cleanup-fixture-run', 'impl', 'attempt-1', 'executor', 'claude-code');
  seeder.close();
  // Raw clients and cross-origin writes are refused before anything else.
  assert.equal((await fetch(base + '/api/cleanup?run=' + run.id)).status, 401);
  const previewResponse = await fetch(base + '/api/cleanup?run=' + run.id, { headers: { cookie } });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.status, 'ready');
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.scopes.map(s => s.kind).sort(), ['staging', 'task-workspace']);
  assert.deepEqual(preview.counts, { removable: 2, absent: 0, blocked: 0 });
  assert.ok(!preview.scopes.some(s => s.path?.includes('foreign') || s.path === join(directory, 'base')));
  const activePreview = await (await fetch(base + '/api/cleanup?run=' + active.id, { headers: { cookie } })).json();
  assert.equal(activePreview.status, 'blocked');
  assert.match(activePreview.reason, /进行中/);
  assert.equal((await fetch(base + '/api/cleanup?run=unknown-run', { headers: { cookie } })).status, 400);
  const post = (body, headers = {}) => fetch(base + '/api/cleanup', { method: 'POST', headers: { cookie,
    'content-type': 'application/json', origin: base, 'x-coact-csrf': csrf, ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({ run_id: run.id, expected_digest: preview.digest, confirmed: true }, { 'x-coact-csrf': 'wrong' })).status, 403);
  assert.equal((await post({ run_id: run.id, expected_digest: preview.digest, confirmed: true }, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post({ run_id: run.id, expected_digest: preview.digest, confirmed: false })).status, 400);
  assert.equal((await post({ run_id: run.id, expected_digest: '0'.repeat(64), confirmed: true })).status, 409);
  assert.ok(existsSync(join(directory, 'staging')), 'refused POSTs never delete');
  // The confirmed POST with the fresh digest performs exactly the previewed removal.
  const done = await post({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.equal(done.status, 200);
  const result = await done.json();
  assert.deepEqual(result.summary, { removed: 2, already_cleaned: 0, blocked: 0, failed: 0 });
  assert.ok(!existsSync(join(directory, 'staging')) && !existsSync(taskWorkspace));
  assert.ok(existsSync(join(directory, 'base', 'app.js')) && existsSync(join(directory, 'foreign', 'keep.txt')));
  assert.ok(existsSync(join(directory, 'cleanup-receipts', 'run.json')));
  // The run revision moved: the original digest is now stale and answered with 409.
  assert.equal((await post({ run_id: run.id, expected_digest: preview.digest, confirmed: true })).status, 409);
  const after = await (await fetch(base + '/api/cleanup?run=' + run.id, { headers: { cookie } })).json();
  assert.equal(after.status, 'ready');
  assert.equal(after.counts.removable, 0);
  assert.ok(after.receipt?.completed_at);
  const repeat = await post({ run_id: run.id, expected_digest: after.digest, confirmed: true });
  const repeated = await repeat.json();
  // The cleaned task workspace no longer appears at all: its live reference was
  // cleared on the run record; the remaining tracked scope reports honestly.
  assert.equal(repeated.summary.already_cleaned, 1);
  assert.equal(repeated.summary.removed, 0);
  // No Agent capability can reach cleanup over the trusted Unix socket either.
  const { request } = await import('node:http');
  const rpc = body => new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST',
      headers: { authorization: 'Bearer ' + workerToken, 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', part => { text += part; }); res.on('end', () => resolve({ code: res.statusCode, text }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  const denied = await rpc({ method: 'cleanup', params: { run_id: run.id, expected_digest: after.digest, confirmed: true } });
  assert.equal(denied.code, 400);
  assert.match(denied.text, /Capability does not grant|Unknown operation/);
  const tools = await rpc({ method: 'tools/list' });
  assert.equal(tools.code, 400, 'the coordination RPC has no tool-listing surface for deletion');
  assert.ok(existsSync(join(directory, 'cleanup-receipts', 'run.json')), 'the denied RPC removed nothing');
});

test('slow Git cleanup keeps HTTP usable, serializes overlapping deletes and defers service updates', async t => {
  const { freezeArtifact, applyArtifact, readArtifact } = await import('../src/runtime/files.mjs');
  const root = mkdtempSync(join(tmpdir(), 'coact-clean-responsive-')), data = join(root, 'data');
  const project = join(root, 'project'), bin = join(root, 'bin'), marker = join(root, 'deleting'), release = join(root, 'release');
  let child, closed, pending;
  t.after(async () => {
    writeFileSync(release, 'release'); // release the fixture even if an assertion failed
    if (pending) await bounded(pending.catch(() => {}));
    if (child) { child.kill('SIGTERM'); await bounded(closed); }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(project); mkdirSync(bin);
  const realGit = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const git = args => {
    const result = spawnSync(realGit, ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: project, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  writeFileSync(join(project, 'app.js'), 'base');
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=Coact Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture']);
  // The Git child is deliberately slow. It must never occupy the HTTP service
  // thread; the marker lets us issue real browser requests DURING deletion.
  writeFileSync(join(bin, 'git'), '#!' + process.execPath + '\n' + `
const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2);
const run=()=>{try{process.stdout.write(execFileSync(${JSON.stringify(realGit)},args,{env:process.env}));}catch(e){process.stderr.write(String(e.stderr||e.message));process.exitCode=e.status||1;}};
if(args.includes('worktree')&&args.includes('remove')){
  const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'started');
  const wait=()=>fs.existsSync(${JSON.stringify(release)})?run():setTimeout(wait,10);wait();
}else run();
`, { mode: 0o755 });
  const seeder = new Engine({ dataRoot: data, adapters: { available: () => true } });
  seeder.tick = async () => {};
  const identity = { role: 'leader', agent: 'codex', session: 'responsive-test' };
  const input = { workspace: project, objective: 'responsive cleanup fixture', writable_paths: ['app.js'], acceptance_criteria: ['fixture'], delivery: 'patch' };
  const created = seeder.start({ ...input, request_key: 'clean' }, identity);
  const baseline = await seeder.ensureBaseline(created);
  const ws = await seeder.workspaceManager(created).createTaskWorkspace(baseline.baseline_id, { id: 'task-responsive' });
  const run = seeder.ledger.read(created.id), task = run.tasks[0];
  writeFileSync(join(ws.workspace, 'app.js'), 'changed');
  const artifact = freezeArtifact(ws.workspace, ws.base, join(run.directory, 'artifacts', task.id, 'fixture'), task.writable_paths);
  applyArtifact(artifact, run.staging);
  Object.assign(task, { workspace: ws.workspace, base: ws.base, workspace_reference: ws.id, artifacts: [artifact], state: 'accepted', staging_applied: true });
  run.status = 'completed'; seeder.ledger.save(run);
  const other = seeder.start({ ...input, request_key: 'other' }, identity);
  other.status = 'completed'; other.tasks[0].state = 'accepted'; seeder.ledger.save(other);
  seeder.ledger.close();
  child = spawn(process.execPath, [join(APP_ROOT, 'src/runtime/service.mjs')], { cwd: APP_ROOT,
    env: { ...process.env, PATH: bin + ':' + process.env.PATH, COACT_DATA_DIR: data, COACT_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  closed = once(child, 'close'); let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  for (let i = 0; i < 100 && !existsSync(join(data, 'service.json')); i++) await new Promise(r => setTimeout(r, 30));
  assert.ok(existsSync(join(data, 'service.json')), stderr);
  const { port } = JSON.parse(readFileSync(join(data, 'service.json'), 'utf8')), base = `http://127.0.0.1:${port}`;
  const opened = await browserPage(base), cookie = opened.headers['set-cookie'][0].split(';')[0];
  const csrf = (await (await fetch(base + '/api/runs', { headers: { cookie } })).json()).csrf;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { cookie, origin: base,
    'x-coact-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const preview = await (await fetch(base + '/api/cleanup?run=' + run.id, { headers: { cookie } })).json();
  pending = post('/api/cleanup', { run_id: run.id, expected_digest: preview.digest, confirmed: true });
  const startedBy = Date.now() + 10000;
  for (; Date.now() < startedBy && !existsSync(marker);) await new Promise(r => setTimeout(r, 10));
  assert.ok(existsSync(marker), 'Git removal was actually started');
  const during = await (await fetch(base + '/api/cleanup?run=' + run.id, { headers: { cookie } })).json();
  assert.equal(during.status, 'cleaning', 'HTTP responded before the slow removal completed');
  assert.equal((await fetch(base + '/api/runs?events=0', { headers: { cookie } })).status, 200);
  assert.equal((await post('/api/control', { run_id: other.id, action: 'rename', title: '仍可操作其他协作' })).status, 200);
  const overlap = await post('/api/cleanup', { run_id: run.id, task_id: task.id, expected_digest: preview.digest, confirmed: true });
  assert.equal(overlap.status, 400, 'run and subtask cleanup cannot overlap');
  const guarded = await post('/api/control', { run_id: run.id, task_id: task.id, action: 'rename', title: 'must wait' });
  assert.equal(guarded.status, 400);
  assert.match((await guarded.json()).error, /正在清理/);
  const key = readFileSync(join(data, 'host.key'), 'utf8').trim();
  const rpc = method => new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } }, res => {
      let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve(JSON.parse(body)));
    });
    req.on('error', reject); req.end(JSON.stringify({ method, params: {}, identity }));
  });
  assert.equal((await rpc('ping')).active_cleanups, 1);
  assert.equal((await rpc('update')).accepted, false, 'automatic updates must wait for cleanup');
  writeFileSync(release, 'release');
  const response = await pending; assert.equal(response.status, 200);
  const result = await response.json(); assert.equal(result.summary.failed, 0);
  assert.ok(result.summary.removed >= 2); assert.ok(!existsSync(ws.workspace));
  readArtifact(artifact); assert.equal(readFileSync(join(project, 'app.js'), 'utf8'), 'base');
  assert.equal((await rpc('ping')).active_cleanups, 0);
});

test('standalone web entry starts a daemon without Agent CLIs or MCP and admits only the local browser', async t => {
  const data = mkdtempSync(join(tmpdir(), 'coact-web-test-'));
  t.after(async () => {
    const file = join(data, 'service.json');
    if (existsSync(file)) {
      const receipt = JSON.parse(readFileSync(file, 'utf8'));
      if (processAlive(receipt)) process.kill(receipt.pid, 'SIGTERM');
      for (let i = 0; i < 100 && processAlive(receipt); i++) await new Promise(resolve => setTimeout(resolve, 20));
    }
    rmSync(data, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, [join(APP_ROOT, 'scripts/web.mjs')], {
    cwd: '/tmp', env: { ...process.env, COACT_DATA_DIR: data, COACT_HEADLESS: '1', PATH: '/no-agent-cli' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = ''; child.stdout.on('data', part => { stdout += part; }); child.stderr.on('data', part => { stderr += part; });
  const [code] = await once(child, 'close');
  if (code !== 0 && /listen[^\n]*(?:EPERM|EACCES)|(?:EPERM|EACCES)[^\n]*listen/i.test(stderr)) { t.skip(`Web daemon cannot use local IPC/HTTP in this sandbox (local services are disabled); requires host-level verification: ${stderr.slice(0, 200)}`); return; }
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout); assert.equal(result.independent_web, true); assert.equal(result.browser_open_requested, true);
  assert.equal(result.pairing_code, undefined, 'opening the web UI must never ask for a code');
  assert.match(result.detail_url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const page = await browserPage(result.detail_url);
  assert.match(page.body, /data-page="handoff"/);
  const cookie = page.headers['set-cookie'][0].split(';')[0];
  const list = await fetch(result.detail_url + 'api/runs', { headers: { cookie } }); assert.equal(list.status, 200);
  assert.equal((await list.json()).runs.length, 0);
  const secondPage = await browserPage(result.detail_url);
  const secondCookie = secondPage.headers['set-cookie'][0].split(';')[0];
  assert.notEqual(cookie, secondCookie);
  assert.equal((await fetch(result.detail_url + 'api/runs', { headers: { cookie: secondCookie } })).status, 200, 'a second browser opens the real page without manual pairing');
  assert.equal((await fetch(result.detail_url + 'api/runs')).status, 401, 'raw API requests still require a browser session');
  if (process.platform === 'darwin') {
    const workspace = join(data, 'command-sandbox'); mkdirSync(workspace);
    if (!sandboxAvailable(workspace)) console.log('# nested sandbox: the command probe needs host-level verification and is not counted as a pass');
    else {
    const probe = `const assert=require('node:assert/strict');for(const host of ['127.0.0.1','::1','::ffff:127.0.0.1']){const s=require('node:net').connect({host,port:${new URL(result.detail_url).port}});s.on('error',e=>{assert.equal(e.code,'EPERM');console.log(host+' blocked')});s.on('connect',()=>{process.exitCode=1;s.end()});}`;
    const program = `import {runCommand} from ${JSON.stringify(new URL('../src/runtime/commands.mjs', import.meta.url).href)};const result=await runCommand(${JSON.stringify(workspace)},[process.execPath,'-e',${JSON.stringify(probe)}],{network:true});console.log(JSON.stringify(result));process.exitCode=result.code;`;
    const sandbox = spawn(process.execPath, ['--input-type=module', '-e', program], { env: { ...process.env, COACT_DATA_DIR: data }, stdio: ['ignore','pipe','pipe'] });
    let output = '', errors = ''; sandbox.stdout.on('data', part => { output += part; }); sandbox.stderr.on('data', part => { errors += part; });
    assert.equal((await once(sandbox, 'close'))[0], 0, errors);
    const report = JSON.parse(output); assert.equal(report.stdout.match(/blocked/g)?.length, 3, 'approved task network cannot reach browser approval endpoints via IPv4 or IPv6');
    }
  }
  const ledger = new (await import('../src/runtime/ledger.mjs')).Ledger(data);
  assert.equal(ledger.list().length, 0, 'opening the page never starts a task');
  // A real stopped coordination record lets the capability check validate its
  // execution mode without relying on an orphan capability for a missing run.
  ledger.create({ id: 'fixture', workspace: data, leader: 'codex', created_at: new Date().toISOString(),
    status: 'cancelled', tasks: [{ id: 'task', execution_mode: 'coact_proxy' }] }, 'denied-open-browser-fixture');
  const taskKey = ledger.issue('fixture', 'task', 'attempt', 'executor', 'claude-code'); ledger.close();
  const { request } = await import('node:http');
  const blocked = await new Promise((resolve, reject) => {
    const req = request({ socketPath: join(data, 'service.sock'), path: '/rpc', method: 'POST', headers: { authorization: 'Bearer ' + taskKey, 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', part => { text += part; }); res.on('end', () => resolve({ code: res.statusCode, text }));
    });
    req.on('error', reject); req.end(JSON.stringify({ method: 'open_browser', params: {} }));
  });
  assert.equal(blocked.code, 400); assert.match(blocked.text, /Capability does not grant/);
});
