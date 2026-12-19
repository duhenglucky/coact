import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { editWorkspace, copySnapshot } from '../src/runtime/files.mjs';
import { hash } from '../src/runtime/config.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { workerTools } from '../src/runtime/protocol.mjs';

function fixture(t, content = 'before\nunique\nafter\n') {
  const root = mkdtempSync(join(tmpdir(), 'coact-edit-'));
  const workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'source.ts'), content);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, file: join(workspace, 'source.ts'), content };
}
test('small literal edits preserve a large Unicode file and its executable mode', t => {
  const original = '// 中文😀\r\n'.repeat(15000) + 'details?: Record<string, unknown])';
  const { workspace, file } = fixture(t, original); chmodSync(file, 0o755);
  const edits = [{ old_text: 'unknown])', new_text: 'unknown>)' }, { old_text: 'details?', new_text: '$&$`$\'?' }];
  const result = editWorkspace(workspace, 'source.ts', edits, hash(original), ['source.ts']);
  const expected = original.slice(0, original.indexOf('details?')) + "$&$`$'?: Record<string, unknown>)";
  assert.equal(readFileSync(file, 'utf8'), expected);
  assert.equal(result.digest, hash(expected)); assert.equal(result.before_digest, hash(original));
  assert.equal(result.edits, 2); assert.equal(statSync(file).mode & 0o777, 0o755);
  assert.ok(Buffer.byteLength(JSON.stringify(edits)) < 200);
});
test('stale digest and ambiguous, overlapping or absent matches preserve every byte', t => {
  const { workspace, file, content } = fixture(t, 'aaaa unique aaaa');
  for (const [old_text, digest] of [['unique', hash('old')], ['aaaa', hash(content)], ['aa', hash(content)], ['absent', hash(content)]]) {
    assert.throws(() => editWorkspace(workspace, 'source.ts', [{ old_text, new_text: 'changed' }], digest, ['source.ts']));
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});
test('multi-edit validation is atomic and matches against the preceding edit result', t => {
  const { workspace, file, content } = fixture(t);
  assert.throws(() => editWorkspace(workspace, 'source.ts', [{ old_text: 'unique', new_text: 'new' }, { old_text: 'missing', new_text: 'x' }], hash(content), ['source.ts']), /exactly once/);
  assert.equal(readFileSync(file, 'utf8'), content);
  editWorkspace(workspace, 'source.ts', [{ old_text: 'unique', new_text: 'new' }, { old_text: 'new', new_text: '' }], hash(content), ['source.ts']);
  assert.equal(readFileSync(file, 'utf8'), 'before\n\nafter\n');
});
test('invalid edit requests and oversized results cannot modify the file', t => {
  const { workspace, file, content } = fixture(t);
  for (const edits of [[], [{}], [null], [{ old_text: '', new_text: 'x' }], [{ old_text: 'unique', new_text: null }], [{ old_text: 'unique', new_text: 'x'.repeat(2 * 1024 * 1024) }]]) {
    assert.throws(() => editWorkspace(workspace, 'source.ts', edits, hash(content), ['source.ts']));
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  assert.throws(() => editWorkspace(workspace, 'source.ts', [{ old_text: 'unique', new_text: 'x' }], undefined, ['source.ts']), /digest/);
});
test('incremental writes keep ownership, protected-path and symlink checks', t => {
  const { root, workspace, file, content } = fixture(t);
  const outside = join(root, 'outside.ts'); writeFileSync(outside, content);
  symlinkSync(outside, join(workspace, 'link.ts'));
  for (const [path, scopes] of [['source.ts', ['different.ts']], ['../outside.ts', ['source.ts']], ['.env', ['.env']], ['link.ts', ['link.ts']]])
    assert.throws(() => editWorkspace(workspace, path, [{ old_text: 'unique', new_text: 'x' }], hash(content), scopes));
  assert.equal(readFileSync(file, 'utf8'), content); assert.equal(readFileSync(outside, 'utf8'), content);
});
test('worker writes enforce attempt and command guards and record content-free edit evidence', t => {
  const { root, workspace } = fixture(t);
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {}; t.after(() => engine.ledger.close());
  const run = engine.start({ workspace, objective: 'Repair', request_key: 'edit', writable_paths: ['source.ts'], acceptance_criteria: ['fixed'] }, { role: 'leader', agent: 'codex', session: 'test' });
  const task = run.tasks[0]; task.workspace = join(run.directory, 'worker'); task.base = copySnapshot(run.staging, task.workspace); task.state = 'running'; task.attempt = 'attempt'; engine.ledger.save(run);
  const cap = { run_id: run.id, task_id: task.id, role: 'executor', agent: 'claude-code', attempt: 'attempt' };
  const read = engine.read(cap, { path: 'source.ts' });
  const input = { path: 'source.ts', expected_digest: read.digest, edits: [{ old_text: 'unique', new_text: 'PRIVATE_REPLACEMENT' }] };
  assert.throws(() => engine.write({ ...cap, attempt: 'stale' }, input), /not active/);
  engine.commands.set(run.id + '/' + task.id, {});
  assert.throws(() => engine.write(cap, input), /active verification/); engine.commands.clear();
  assert.throws(() => engine.write(cap, { ...input, content: 'oops' }), /either/);
  const result = engine.write(cap, input); assert.equal(result.saved, true);
  assert.throws(() => engine.write(cap, input), /changed since/);
  const event = engine.ledger.events(run.id).find(event => event.type === 'file.written');
  assert.equal(event.payload.digest, result.digest); assert.equal(event.payload.edits, 1);
  assert.ok(!JSON.stringify(event).includes('PRIVATE_REPLACEMENT'));
  engine.write(cap, { path: 'source.ts', content: 'legacy full write' });
  assert.equal(engine.read(cap, { path: 'source.ts' }).content, 'legacy full write');
  assert.throws(() => engine.write(cap, { path: 'source.ts', expected_digest: result.digest, content: 'ambiguous' }), /requires edits/);
});
test('executor advertises incremental writes while reviewers remain read-only', () => {
  const tool = workerTools('executor').find(tool => tool.name === 'write_file');
  assert.deepEqual(tool.inputSchema.required, ['path']);
  assert.equal(tool.inputSchema.properties.edits.items.required.length, 2);
  assert.equal(tool.inputSchema.properties.expected_digest.type, 'string');
  assert.ok(!workerTools('reviewer').some(tool => tool.name === 'write_file'));
});
test('stdio MCP accepts incremental arguments and rejects malformed edit entries', () => {
  const program = "import {serveStdio,workerTools} from './src/runtime/protocol.mjs'; serveStdio({tools:workerTools('executor'),call:async(name,args)=>({name,args})});";
  const args = { path: 'source.ts', expected_digest: 'a'.repeat(64), edits: [{ old_text: 'old', new_text: 'new' }] };
  const request = (id, arguments_) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write_file', arguments: arguments_ } });
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    input: request(1, args) + '\n' + request(2, { ...args, edits: [{ old_text: 'old' }] }) + '\n',
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(JSON.parse(replies.find(reply => reply.id === 1).result.content[0].text).args, args);
  assert.equal(replies.find(reply => reply.id === 2).result.isError, true);
});
