import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installAntigravity } from '../scripts/install-antigravity.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { Adapters } from '../src/runtime/adapters.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { waitForAction } from '../src/runtime/wait.mjs';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-antigravity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function installation(t) {
  const home = temporary(t), dataRoot = join(home, 'data'), directory = join(dataRoot, 'runtime', 'fixture');
  const runtime = { directory, server: agent => ({ type: 'stdio', command: process.execPath,
    args: [join(directory, 'src/runtime/host.mjs')], cwd: directory, tool_timeout_sec: 1800,
    env: { COACT_DATA_DIR: dataRoot, COACT_HOST_AGENT: agent, COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' } }) };
  const config = join(home, '.gemini/config/mcp_config.json'); mkdirSync(join(home, '.gemini/config'), { recursive: true });
  return { home, dataRoot, runtime, config };
}
test('Antigravity installation merges public MCP config, backs it up and can upgrade itself', t => {
  const f = installation(t);
  const original = { mcpServers: { other: { command: 'fixture', env: { value: 'preserve' } } }, preference: 'preserve' };
  writeFileSync(f.config, JSON.stringify(original));
  const receipt = installAntigravity(f), merged = JSON.parse(readFileSync(f.config));
  assert.deepEqual(merged.mcpServers.other, original.mcpServers.other);
  assert.equal(merged.preference, original.preference);
  assert.deepEqual(JSON.parse(readFileSync(receipt.backup)), original);
  assert.equal(merged.mcpServers.coact.env.COACT_HOST_AGENT, 'antigravity');
  assert.equal(merged.mcpServers.coact.timeoutSeconds, 1800);
  assert.equal(merged.mcpServers.coact.tool_timeout_sec, undefined);
  assert.match(readFileSync(receipt.skill, 'utf8'), /Antigravity/);
  assert.equal(installAntigravity(f).installed, true);
});
test('Antigravity installation accepts empty config and preserves invalid or unrelated existing config', t => {
  for (const content of ['', '{invalid', 'null', '{"mcpServers":[]}', '{"mcpServers":{"coact":{"command":"other"}}}']) {
    const f = installation(t); writeFileSync(f.config, content);
    if (!content) { assert.equal(installAntigravity(f).installed, true); continue; }
    assert.throws(() => installAntigravity(f));
    assert.equal(readFileSync(f.config, 'utf8'), content);
  }
});
test('Antigravity is a leader and cannot be launched as an executor or a managed reviewer', () => {
  const adapters = new Adapters(), cap = adapters.probe('antigravity');
  assert.equal(cap.status, 'leader_only'); assert.equal(cap.automatic, false);
  assert.equal(adapters.available('antigravity'), false);
  assert.throws(() => adapters.executable('antigravity'), /no implemented adapter/);
});

test('Antigravity leads two executors, receives handoffs, independently verifies and delivers the combined result', async t => {
  const root = temporary(t), workspace = join(root, 'project'), dataRoot = join(root, 'data');
  mkdirSync(workspace); writeFileSync(join(workspace, 'seed.txt'), 'baseline');
  const engine = new Engine({ dataRoot, adapters: { available: agent => ['codex', 'claude-code'].includes(agent) } });
  engine.tick = async () => {}; t.after(() => engine.ledger.close());
  const leader = { role: 'leader', agent: 'antigravity', session: 'original-antigravity-chat' };
  setProjectPermissions(workspace, { full_access: true, expected_revision: 0 }, dataRoot);
  const input = { workspace, objective: 'Two isolated modules', request_key: 'antigravity-two', delivery: 'patch',
    tasks: ['codex', 'claude-code'].map((executor, index) => ({ key: 'module-' + index, executor,
      execution_mode: 'coact_proxy', objective: 'Write module ' + index, writable_paths: ['module-' + index + '.mjs'],
      acceptance_criteria: ['exports the correct value'] })) };
  assert.throws(() => engine.start({ ...input, background_review: true }, leader), /original chat/);
  const created = engine.start(input, leader);
  await assert.rejects(engine.control({ run_id: created.id, action: 'background', background_review: true }, leader), /original chat/);
  assert.equal(engine.start(input, leader).id, created.id, 'uncertain start retries never create more tasks');
  const attempts = [];
  for (const item of created.tasks) {
    const run = engine.ledger.read(created.id), task = engine.task(run, item.id);
    task.workspace = join(run.directory, task.id); task.base = copySnapshot(run.staging, task.workspace);
    task.attempt = task.id + '-attempt'; task.state = 'launching'; engine.ledger.save(run);
    const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
    engine.claim(cap); attempts.push(cap);
  }
  assert.equal(engine.ledger.read(created.id).tasks.filter(t => t.state === 'running').length, 2);
  for (const [index, cap] of attempts.entries()) {
    engine.write(cap, { path: 'module-' + index + '.mjs', content: 'export const value = ' + index + ';\n' });
    engine.submit(cap, { summary: 'Module ' + index + ' ready for independent review' });
  }
  const pending = await waitForAction(engine, { run_id: created.id, wait_ms: 0 }, leader);
  assert.equal(pending.actions.filter(action => action.action === 'begin_review').length, 2);
  for (const task of engine.ledger.read(created.id).tasks) {
    const ref = { run_id: created.id, task_id: task.id, request_id: task.request_id, artifact_hash: task.artifacts.at(-1).digest };
    const index = task.id.endsWith('0') ? 0 : 1;
    const file = engine.artifact({ ...ref, path: 'module-' + index + '.mjs' }, leader);
    assert.match(file.content, /export const value/);
    await engine.review({ ...ref, action: 'begin' }, leader);
    let report = await engine.execute(created.id, task.id, { command: [process.execPath, '--input-type=module', '-e',
      'import assert from "node:assert/strict"; import {value} from "./module-' + index + '.mjs"; assert.equal(value,' + index + ');'] }, leader);
    while (report.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 20));
      report = await engine.execute(created.id, task.id, { command_id: report.command_id }, leader);
    }
    assert.equal(report.code, 0); assert.equal(report.identity.agent, 'antigravity');
    await engine.review({ ...ref, action: 'accept', notes: 'Read source and independently ran its assertion', evidence: [report.id] }, leader);
  }
  await Engine.prototype.tick.call(engine);
  const run = engine.ledger.read(created.id);
  assert.equal(run.status, 'review_requested'); assert.equal(run.leader, 'antigravity');
  const ref = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await engine.review({ ...ref, action: 'begin' }, leader);
  let report = await engine.execute(run.id, undefined, { command: [process.execPath, '--input-type=module', '-e',
    'import assert from "node:assert/strict"; import {value as a} from "./module-0.mjs"; import {value as b} from "./module-1.mjs"; assert.equal(a+b,1);'] }, leader);
  while (report.status === 'running') {
    await new Promise(resolve => setTimeout(resolve, 20));
    report = await engine.execute(run.id, undefined, { command_id: report.command_id }, leader);
  }
  assert.equal(report.code, 0);
  await engine.review({ ...ref, action: 'accept', notes: 'Independently checked both combined modules', evidence: [report.id] }, leader);
  for (let i = 0; i < 100 && engine.ledger.read(run.id).status !== 'completed'; i++) {
    await Engine.prototype.tick.call(engine); await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(engine.ledger.read(run.id).status, 'completed');
});
