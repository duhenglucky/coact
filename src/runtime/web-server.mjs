import { preferences, savePreferences, initializePreferences } from './preferences.mjs';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { MessageChannel, parentPort, workerData } from 'node:worker_threads';
import { APP_ROOT, BUILD, DATA_ROOT, hash, secret, schedulingDefaults } from './config.mjs';
import { json, jsonBody, same } from './http.mjs';
import { RunList } from './run-list.mjs';

try { initializePreferences(); }
catch (error) { console.error('Cannot initialize Coact config:', error.code || error.name); }
const sessions = new Map();
const list = new RunList(DATA_ROOT);
let uiPort;
const web = createServer(async (req, res) => {
  try {
    const origin = `http://127.0.0.1:${uiPort}`;
    if (req.headers.host !== `127.0.0.1:${uiPort}`) { json(res, 403, { error: 'Invalid local host' }); return; }
    const url = new URL(req.url, origin);
    let sid = req.headers.cookie?.match(/(?:^|;\s*)coact_session=([a-f0-9]+)/)?.[1];
    if (req.method === 'GET' && url.pathname === '/') {
      if (!sid || !sessions.has(sid) || sessions.get(sid).expires < Date.now()) {
        const mode = req.headers['sec-fetch-mode'];
        const navigation = mode === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
        const legacyBrowser = !mode && /Mozilla\//.test(req.headers['user-agent'] || '') && !req.headers.origin;
        if (navigation || legacyBrowser) {
          sid = secret(); sessions.set(sid, { csrf: secret(), expires: Date.now() + 8 * 3600000 });
          res.setHeader('set-cookie', `coact_session=${sid}; HttpOnly; SameSite=Strict; Path=/`);
        }
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
      const assetVersion = BUILD.fingerprint || BUILD.built_at || 'dev';
      res.end(readFileSync(join(APP_ROOT, 'web', 'workbench.html'), 'utf8')
        // The source file is also a local-file launcher. Hosted pages retain
        // the strict CSP and load only the external application resources.
        .replace(/<!-- coact:local-file-only -->[\s\S]*?<!-- \/coact:local-file-only -->/g, '')
        .replace('/style.css', '/style.css?v=' + assetVersion).replace('/app.js', '/app.js?v=' + assetVersion)); return;
    }
    if (req.method === 'GET' && ['/app.js', '/design.js', '/preferences.js', '/titles.js', '/handoff.js', '/run-filter.js', '/verification.js', '/usage.js', '/attention.js', '/cleanup.js', '/storage.js', '/style.css'].includes(url.pathname)) {
      res.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      res.end(readFileSync(join(APP_ROOT, 'web', url.pathname.slice(1)))); return;
    }
    const session = sessions.get(sid);
    if (!session || session.expires < Date.now()) { json(res, 401, { error: '请在本机浏览器打开 Coact 页面' }); return; }
    if (req.method === 'GET' && url.pathname === '/api/design') {
      // Only expose the two limits, never config.json or its parser diagnostics.
      let defaults = null;
      try { defaults = schedulingDefaults(DATA_ROOT); } catch { /* Keep the guide readable. */ }
      const id = url.searchParams.get('run');
      const current = id ? list.limits(id) : null;
      const guide = readFileSync(join(APP_ROOT, 'design', 'README.md'), 'utf8');
      json(res, 200, { guide, defaults, current });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/run-list') {
      const before = url.searchParams.get('before');
      const page = list.page(before === null ? null : JSON.parse(before), url.searchParams.get('filter') || 'all');
      const etag = '"' + hash(JSON.stringify(page)) + '"';
      res.setHeader('etag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'cache-control': 'private, no-cache' });
        res.end();
      } else json(res, 200, page);
      return;
    }
    let input;
    if (req.method === 'POST' && req.headers.origin === origin && same(req.headers['x-coact-csrf'], session.csrf)) {
      input = await jsonBody(req);
    } else if (req.method !== 'GET') {
      json(res, 403, { error: 'Only trusted user actions from the local page are accepted' }); return;
    }
    if (url.pathname === '/api/preferences') {
      if (req.method === 'POST') list.checkConfigDirectory(input?.directory);
      const result = req.method === 'GET' ? preferences() : savePreferences(input);
      json(res, 200, { ...result, csrf:session.csrf });
      return;
    }
    const { port1, port2 } = new MessageChannel();
    try {
      const response = once(port1, 'message');
      parentPort.postMessage({ request: { method: req.method, path: req.url, csrf: session.csrf, validator:req.headers['if-none-match'], input }, port: port2 }, [port2]);
      const [{ status, body, etag }] = await response;
      if (etag) res.setHeader('etag',etag);
      if (status === 304) {
        res.writeHead(304, { 'cache-control':'private, no-cache' });
        res.end();
        return;
      }
      json(res, status, body);
    } finally { port1.close(); }
  } catch (error) { json(res, 400, { error: error.message }); }
});
const listenWeb = port => new Promise((resolve, reject) => {
  const error = reason => { web.removeListener('listening', listening); reject(reason); };
  const listening = () => { web.removeListener('error', error); resolve(); };
  web.once('error', error); web.once('listening', listening); web.listen(port, '127.0.0.1');
});
const preferredPort = workerData.port;
try { await listenWeb(preferredPort); } catch (error) { if (error.code !== 'EADDRINUSE' || !preferredPort) throw error; await listenWeb(0); }
uiPort = web.address().port;
parentPort.postMessage(uiPort);
