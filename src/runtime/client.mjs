import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { openSync, closeSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, prepareData, BUILD } from './config.mjs';

function rpc(paths, token, method, params, identity, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method, params, identity });
    const req = request({ socketPath: paths.socket, path: '/rpc', method: 'POST', signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
      let content = '';
      response.on('data', data => { content += data; });
      response.on('end', () => { try { const result = JSON.parse(content); if (response.statusCode !== 200) reject(new Error(result.error || 'Coact request failed')); else resolve(result); } catch (error) { reject(error); } });
    });
    req.setTimeout(90000, () => req.destroy(new Error('Coact operation timed out; query state before retrying')));
    req.once('error', reject); req.end(body);
  });
}
// Reconnection can race a process that still has an older host loaded.
// A responding socket is insufficient proof that our requested upgrade won.
export function compatibleService(status) {
  if (!BUILD.built_at) return true;
  if (status.built_at === BUILD.built_at) {
    try { return typeof status.installation_directory === 'string' && realpathSync(status.installation_directory) === realpathSync(APP_ROOT); }
    catch { return false; }
  }
  return status.built_at > BUILD.built_at;
}
let starting;
export async function connect(root) {
  const paths = prepareData(root);
  try {
    const identity = { role: 'leader', agent: 'codex', session: 'probe' };
    const status = await rpc(paths, paths.key, 'ping', {}, identity);
    if (!compatibleService(status)) {
      const update = await rpc(paths, paths.key, 'update', {}, identity);
      if (!update.accepted) return { ...paths, upgrade_pending: true };
      await new Promise(r => setTimeout(r, 150));
    } else return paths;
  }
  catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
  if (!starting) starting = (async () => {
    const log = openSync(join(paths.root, 'service.stderr.log'), 'a', 0o600);
    try { const child = spawn(process.execPath, [join(APP_ROOT, 'src', 'runtime', 'service.mjs')],
      { cwd: APP_ROOT, env: { ...process.env, COACT_DATA_DIR: paths.root }, detached: true, stdio: ['ignore', 'ignore', log] }); child.unref(); }
    finally { closeSync(log); }
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise(r => setTimeout(r, 100));
      try {
        const status = await rpc(paths, paths.key, 'ping', {}, { role: 'leader', agent: 'codex', session: 'probe' });
        if (compatibleService(status)) return;
        if (attempt === 49) throw Error('An older Coact service reconnected. Reload older hosts and run npm run web again.');
      }
      catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
    }
    throw new Error('Coact local service did not start; inspect its private service log');
  })().finally(() => { starting = null; });
  await starting; return paths;
}
export async function invoke(method, params, identity, token, options) {
  const paths = await connect(process.env.COACT_DATA_DIR);
  if (paths.upgrade_pending && (method === 'start' || method === 'repair_legacy_submission' || method === 'control' && params?.writable_paths !== undefined))
    throw new Error('Coact update is waiting for active work to finish. Start new work or change writable scopes after the service upgrades.');
  return rpc(paths, token || paths.key, method, params, identity, options);
}
export function subscribeEvents(paths, onEvent, onError = () => {}) {
  let disposed = false, reported = false;
  const disconnected = error => { if (!disposed && !reported) { reported = true;onError(error || new Error('Event connection ended')); } };
  const req = request({ socketPath: paths.socket, path: '/events', headers: { authorization: 'Bearer ' + paths.key } }, response => {
    if (response.statusCode !== 200) { response.resume(); disconnected(new Error('Event subscription rejected')); return; }
    response.setEncoding('utf8'); let buffer = '';
    response.on('data', part => {
      buffer += part; let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (line.startsWith('data: ')) { try { onEvent(JSON.parse(line.slice(6))); } catch {} }
      }
    });
    response.on('error', disconnected);response.on('end', () => disconnected());response.on('close', () => disconnected());
  });
  req.on('error', disconnected); req.end(); return () => { disposed = true;req.destroy(); };
}
