import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Store, ROOT, digest } from '../src/store.mjs';

const contract = { objective: 'Implement a module', filename: 'normalize-task-ids.mjs', criteria: ['Export a named function'] };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coact-test-'));
  const path = join(dir, 'state.sqlite');
  const store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, path };
}
test('submission durably queues one review; only version-matched review can accept it', t => {
  const { store, path } = fixture(t);
  const { task, token } = store.create(contract);
  assert.throws(() => store.claim(task.id, 'wrong-token'), /capability/);
  store.launch(task.id, token);
  assert.throws(() => store.launch(task.id, token), /already launched/);
  store.claim(task.id, token);
  const input = { content: 'export function normalizeTaskIds(v) { return v; }', summary: 'Please review this module.' };
  const request = store.submit(task.id, token, input);
  const duplicate = store.submit(task.id, token, input);
  assert.equal(request.request_id, duplicate.request_id);
  assert.equal(store.events(task.id).filter(e => e.type === 'review.requested').length, 1);
  const reopened = new Store(path);
  assert.equal(reopened.task(task.id).state, 'review_requested'); reopened.close();
  assert.throws(() => store.completeReview(task.id, {}), /requires/);
  store.beginReview(task.id);
  const review = { request_id: request.request_id, artifact_hash: 'stale', decision: 'accepted', notes: 'Checked.', evidence: ['Independent checks'] };
  assert.throws(() => store.completeReview(task.id, review), /Stale review/);
  store.completeReview(task.id, { ...review, artifact_hash: digest(input.content) });
  assert.equal(store.task(task.id).state, 'accepted');
  assert.throws(() => store.submit(task.id, token, { ...input, content: 'changed' }), /not accepting/);
  assert.equal(store.events(task.id).at(-1).actor, 'codex');
});
test('native exit without a real submission fails, exit success never accepts work', t => {
  const { store } = fixture(t);
  const a = store.create(contract); store.launch(a.task.id, a.token); store.runExit(a.task.id, 0);
  assert.equal(store.task(a.task.id).state, 'failed');
  const b = store.create(contract); store.launch(b.task.id, b.token); store.claim(b.task.id, b.token);
  store.submit(b.task.id, b.token, { content: 'export {}', summary: 'Review requested' });
  store.runExit(b.task.id, 0);
  assert.equal(store.task(b.task.id).state, 'review_requested');
});
test('real MCP stdio exposes only worker tools and rejects self review and scope overrides', async t => {
  const { store, path } = fixture(t);
  const a = store.create(contract); store.launch(a.task.id, a.token);
  const child = spawn(process.execPath, [join(ROOT, 'src', 'mcp.mjs'), 'worker'], {
    env: { ...process.env, COACT_DB: path, COACT_TASK: a.task.id, COACT_TOKEN: a.token }, stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stderr.resume();
  const pending = new Map(); let seq = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { const response = JSON.parse(line); pending.get(response.id)?.(response); pending.delete(response.id); });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP timeout')); }, 3000);
    pending.set(id, r => { clearTimeout(timer); resolve(r); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    const init = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coact-test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'coact');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await call('tools/list');
    assert.deepEqual(list.result.tools.map(x => x.name), ['get_task', 'submit_for_review']);
    const blocked = await call('tools/call', { name: 'complete_review', arguments: { task_id: a.task.id } });
    assert.equal(blocked.result.isError, true);
    const scope = await call('tools/call', { name: 'get_task', arguments: { task_id: 'another-task' } });
    assert.equal(scope.result.isError, true);
    const prototypeKey = await call('tools/call', { name: 'get_task', arguments: { constructor: 'unexpected' } });
    assert.equal(prototypeKey.result.isError, true);
    const claimed = await call('tools/call', { name: 'get_task', arguments: {} });
    assert.equal(JSON.parse(claimed.result.content[0].text).state, 'running');
    const submitted = await call('tools/call', { name: 'submit_for_review', arguments: { content: 'export {}', summary: 'Codex, please review.' } });
    assert.equal(JSON.parse(submitted.result.content[0].text).recipient, 'codex');
  } finally {
    await new Promise(resolve => { child.once('close', resolve); child.stdin.end(); });
    lines.close();
  }
});
