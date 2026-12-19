import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { deleteWorkspace, copySnapshot, freezeArtifact, applyArtifact } from '../src/runtime/files.mjs';
import { hash } from '../src/runtime/config.mjs';
import { Engine } from '../src/runtime/engine.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-delete-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'scratch.txt'), 'private scratch 中文');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, file: join(workspace, 'scratch.txt'), digest: hash('private scratch 中文') };
}
test('explicit deletion records a normal artifact delta and leaves the source project intact until apply', t => {
  const { root, workspace, file, digest } = fixture(t);
  const candidate = join(root, 'candidate'), base = copySnapshot(workspace, candidate);
  assert.deepEqual(deleteWorkspace(candidate, 'scratch.txt', digest, ['scratch.txt']), { before_digest: digest, deleted: true });
  assert.equal(existsSync(join(candidate, 'scratch.txt')), false);
  assert.equal(readFileSync(file, 'utf8'), 'private scratch 中文');
  const artifact = freezeArtifact(candidate, base, join(root, 'artifact'), ['scratch.txt']);
  assert.equal(artifact.delta.length, 1); assert.equal(artifact.delta[0].after, null);
  assert.deepEqual(applyArtifact(artifact, workspace), ['scratch.txt']); assert.equal(existsSync(file), false);
});
test('missing or stale digest, ownership, directories and protected paths cannot delete files', t => {
  const { workspace, file, digest } = fixture(t);
  mkdirSync(join(workspace, 'folder')); writeFileSync(join(workspace, '.env'), 'secret');
  for (const [path, value, scopes] of [
    ['scratch.txt', undefined, ['scratch.txt']], ['scratch.txt', hash('old'), ['scratch.txt']],
    ['scratch.txt', digest, ['other.txt']], ['folder', digest, ['folder']],
    ['.env', digest, ['.env']], ['../scratch.txt', digest, ['scratch.txt']],
  ]) assert.throws(() => deleteWorkspace(workspace, path, value, scopes));
  assert.equal(readFileSync(file, 'utf8'), 'private scratch 中文');
  assert.equal(readFileSync(join(workspace, '.env'), 'utf8'), 'secret');
});
test('deletion rejects links, including dangling links, without touching targets', t => {
  const { root, workspace, digest } = fixture(t);
  const outside = join(root, 'outside'); writeFileSync(outside, 'private scratch 中文');
  symlinkSync(outside, join(workspace, 'link')); symlinkSync(join(root, 'missing'), join(workspace, 'dangling'));
  for (const path of ['link', 'dangling']) assert.throws(() => deleteWorkspace(workspace, path, digest, [path]), /Symlink/);
  assert.equal(readFileSync(outside, 'utf8'), 'private scratch 中文');
});
test('deletion enforces active executor and verification guards and audits only the fingerprint', t => {
  const { root, workspace, file, digest } = fixture(t);
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {}; t.after(() => engine.ledger.close());
  const run = engine.start({ workspace, objective: 'Clean task scratch', request_key: 'delete', writable_paths: ['scratch.txt'], acceptance_criteria: ['clean'] }, { role: 'leader', agent: 'codex', session: 'test' });
  const task = run.tasks[0]; task.workspace = join(run.directory, 'worker'); task.base = copySnapshot(run.staging, task.workspace); task.state = 'running'; task.attempt = 'current'; engine.ledger.save(run);
  const cap = { run_id: run.id, task_id: task.id, role: 'executor', agent: 'claude-code', attempt: 'current' };
  const input = { action: 'delete', path: 'scratch.txt', expected_digest: digest };
  assert.throws(() => engine.write({ ...cap, role: 'reviewer' }, input));
  assert.throws(() => engine.write({ ...cap, attempt: 'stale' }, input));
  engine.commands.set(run.id + '/' + task.id, {});
  assert.throws(() => engine.write(cap, input), /active verification/); engine.commands.clear();
  for (const extra of [{ content: '' }, { edits: [] }, { action: 'other' }]) assert.throws(() => engine.write(cap, { ...input, ...extra }));
  assert.equal(engine.write(cap, input).deleted, true);
  assert.equal(existsSync(join(task.workspace, 'scratch.txt')), false); assert.equal(existsSync(file), true);
  const event = engine.ledger.events(run.id).find(e => e.type === 'file.deleted');
  assert.equal(event.payload.before_digest, digest); assert.ok(!JSON.stringify(event).includes('private scratch'));
});
test('stdio exposes explicit deletion only through the executor write tool', () => {
  const program = "import {serveStdio,workerTools} from './src/runtime/protocol.mjs'; serveStdio({tools:workerTools(process.argv[1]),call:async(name,args)=>({name,args})});";
  const args = { action: 'delete', path: 'scratch.txt', expected_digest: hash('scratch') };
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_file', arguments: args } }) + '\n';
  for (const role of ['executor', 'reviewer']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, role], { cwd: new URL('..', import.meta.url), input: request, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const response = JSON.parse(result.stdout.trim()).result;
    if (role === 'executor') assert.deepEqual(JSON.parse(response.content[0].text).args, args);
    else assert.equal(response.isError, true);
  }
});
