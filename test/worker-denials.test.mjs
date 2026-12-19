import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';

test('authenticated write and submit rejections record categories without source, paths or request bodies', t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-denials-')), workspace = join(root, 'project');
  mkdirSync(workspace); writeFileSync(join(workspace, 'value.txt'), 'original');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const run = engine.start({ workspace, objective: 'Denial visibility', request_key: 'fixture', executor: 'claude-code',
    writable_paths: ['value.txt'], acceptance_criteria: ['fixture'], delivery: 'patch' }, { role: 'leader', agent: 'codex', session: 'fixture' });
  const task = run.tasks[0]; task.workspace = join(run.directory, 'worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.state = 'running'; task.attempt = 'fixture-attempt'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  const body = 'DO_NOT_LOG_SOURCE';
  assert.throws(() => engine.write(cap, { path: '../PRIVATE_PATH', content: body }), /scope|relative/);
  const summary = body + 'x'.repeat(4000);
  assert.throws(() => engine.submit(cap, { summary }), new RegExp(`actual ${summary.length}, max 4000`));
  const events = engine.ledger.events(run.id).filter(event => event.type === 'worker.operation_rejected');
  assert.deepEqual(events.map(event => event.payload), [
    { task_id: task.id, attempt_id: task.attempt, operation: 'write', reason_category: 'write_scope' },
    { task_id: task.id, attempt_id: task.attempt, operation: 'submit', reason_category: 'summary_validation' }
  ]);
  assert.ok(events.every(event => event.actor === 'claude-code' && event.recipient === 'codex'));
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_LOG_SOURCE|PRIVATE_PATH/);
  assert.equal(readFileSync(join(task.workspace, 'value.txt'), 'utf8'), 'original');
  assert.equal(engine.ledger.read(run.id).tasks[0].artifacts.length, 0);
  assert.throws(() => engine.write({ ...cap, attempt: 'stale' }, { path: 'value.txt', content: body }));
  assert.equal(engine.ledger.events(run.id).filter(event => event.type === 'worker.operation_rejected').length, 2,
    'A stale assignment cannot attach a rejection to the current attempt');
});

test('MCP submit length rejection reaches the backend audit and returns actual and maximum lengths', () => {
  const program = `import {serveStdio,workerTools} from './src/runtime/protocol.mjs';
serveStdio({tools:workerTools('executor'),call:async(name,args)=>{throw new Error('backend audited '+name+': actual '+args.summary.length+', max 4000')}});`;
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'submit', arguments: { summary: 'x'.repeat(4001) } } };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', input: JSON.stringify(request) + '\n' });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim());
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /backend audited submit: actual 4001, max 4000/);
});
