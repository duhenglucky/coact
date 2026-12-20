import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { prepareData } from '../src/runtime/config.mjs';

test('new host cannot start work on an older busy service that would ignore new verification settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cu-'));
  const runtime = join(root, 'runtime'), data = join(root, 'data');
  mkdirSync(join(runtime, 'src/runtime'), { recursive: true });
  for (const name of ['client.mjs', 'config.mjs'])
    copyFileSync(fileURLToPath(new URL('../src/runtime/' + name, import.meta.url)), join(runtime, 'src/runtime', name));
  writeFileSync(join(runtime, 'build.json'), JSON.stringify({ version: 'test', built_at: 200 }));
  const paths = prepareData(data), calls = []; let upgraded = false;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); calls.push(request.method);
    assert.equal(req.headers.authorization, 'Bearer ' + paths.key);
    let result;
    if (request.method === 'ping') result = { installation_directory: upgraded ? runtime + '/' : '/old/runtime/', built_at: upgraded ? 200 : 100 };
    else if (request.method === 'update') result = { accepted: false, reason: 'Active work is retained' };
    else if (request.method === 'observe') result = [];
    else if (request.method === 'start') result = { id: 'accepted-by-current-service' };
    else if (request.method === 'control') result = { recorded: true };
    else { res.writeHead(400); res.end(JSON.stringify({ error: 'Unexpected operation' })); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
  });
  const previous = process.env.COACT_DATA_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.COACT_DATA_DIR; else process.env.COACT_DATA_DIR = previous;
    await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(paths.socket, resolve); });
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code) || (error.code === 'EINVAL' && Buffer.byteLength(paths.socket) > 100)) {
      t.skip('This environment cannot bind the temporary Unix service socket; host verification remains required.'); return;
    }
    throw error;
  }
  process.env.COACT_DATA_DIR = data;
  const { invoke, compatibleService } = await import(pathToFileURL(join(runtime, 'src/runtime/client.mjs')));
  assert.equal(compatibleService({built_at:100,installation_directory:runtime}),false);
  assert.equal(compatibleService({built_at:200,installation_directory:'/other'}),false);
  assert.equal(compatibleService({built_at:200,installation_directory:runtime}),true);
  assert.equal(compatibleService({built_at:201,installation_directory:'/newer'}),true);
  const who = { role: 'leader', agent: 'codex', session: 'fixture' };
  await assert.rejects(invoke('start', { verification_plan: { gates: [] } }, who), /update is waiting for active work/);
  assert.equal(calls.includes('start'), false, 'No new contract reaches the old service');
  await assert.rejects(invoke('control', { action: 'revise', writable_paths: ['test/affected.test.mjs'] }, who), /update is waiting/);
  assert.equal(calls.includes('control'), false, 'The old service must never silently ignore the new integration paths');
  assert.equal((await invoke('control', { action: 'note', reason: 'Continue existing work' }, who)).recorded, true);
  assert.deepEqual(await invoke('observe', { run_id: 'existing' }, who), [], 'Existing work remains accessible');
  upgraded = true;
  assert.equal((await invoke('start', { verification_plan: { gates: [] } }, who)).id, 'accepted-by-current-service');
  assert.equal(calls.filter(method => method === 'start').length, 1);
  assert.equal((await invoke('control', { action: 'revise', writable_paths: ['test/affected.test.mjs'] }, who)).recorded, true, 'The current service can receive the new scope');
});
