// Agent registry: one explicit source for known Agents, their CLI/env facts,
// implemented vs reserved status and native support. These tests verify the
// real coordination behavior — that reserved or unknown Agents are refused
// everywhere and never executed through another Agent's CLI (the previous
// Codex fallback) — not the registry's internal shape alone.
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { Adapters } from '../src/runtime/adapters.mjs';
import { NATIVE_EXECUTION, PROXY_EXECUTION } from '../src/runtime/native-execution.mjs';
import { AGENT_IDS, isKnownAgent, agentDefinition, defaultExecutorFor } from '../src/runtime/agents.mjs';

// Save/restore the trusted CLI path overrides around tests that set them.
function guardCliEnv(t) {
  const previous = { claude: process.env.COACT_CLAUDE_PATH, codex: process.env.COACT_CODEX_PATH };
  t.after(() => { for (const [key, value] of [['COACT_CLAUDE_PATH', previous.claude], ['COACT_CODEX_PATH', previous.codex]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('AGENT_IDS is the explicit, stable, frozen list of known Agents', () => {
  assert.deepEqual([...AGENT_IDS], ['codex', 'claude-code', 'antigravity', 'workbuddy', 'officeagent', 'customagent']);
  assert.throws(() => AGENT_IDS.push('nope'), TypeError, 'the registry list cannot be extended at runtime');
  for (const id of AGENT_IDS) {
    const definition = agentDefinition(id);
    assert.equal(definition.id, id);
    assert.equal(typeof definition.implemented, 'boolean');
    assert.equal(typeof definition.native, 'boolean');
  }
});

test('isKnownAgent accepts exactly the registered ids; agentDefinition throws for anything else', () => {
  for (const id of AGENT_IDS) { assert.equal(isKnownAgent(id), true); assert.equal(agentDefinition(id).id, id); }
  for (const unknown of ['not-an-agent', '', 'Codex', 'codex ', null, undefined, 42, {}]) {
    assert.equal(isKnownAgent(unknown), false);
    assert.throws(() => agentDefinition(unknown), /Unknown Agent/, String(typeof unknown));
  }
});

test('reserved Agent names never claim an executable CLI, an adapter session or native mode', () => {
  for (const id of ['workbuddy', 'officeagent', 'customagent']) {
    const definition = agentDefinition(id);
    assert.equal(definition.implemented, false, `${id} stays reserved until a real adapter exists`);
    assert.equal(definition.cli, null);
    assert.equal(definition.env_path, null);
    assert.equal(definition.adapter, null);
    assert.equal(definition.native, false);
    const adapters = new Adapters();
    assert.equal(adapters.supportsNative(id), false);
    assert.equal(adapters.defaultExecutionMode(id), PROXY_EXECUTION);
    assert.equal(adapters.available(id), false);
    assert.deepEqual(adapters.probe(id), { agent: id, automatic: false, status: 'not_adapted', capabilities: [] });
    assert.throws(() => adapters.executable(id), /no implemented adapter/, `${id} resolves no CLI at all`);
  }
});

test('an unknown Agent is refused on every adapter path and never executed through the Codex CLI', async t => {
  guardCliEnv(t);
  const base = mkdtempSync(join(tmpdir(), 'coact-agents-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sentinel = join(base, 'codex-was-called');
  writeFileSync(join(base, 'codex-fixture'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'called');`, { mode: 0o755 });
  process.env.COACT_CODEX_PATH = join(base, 'codex-fixture');
  const adapters = new Adapters();
  assert.deepEqual(adapters.probe('unknown-agent'), { agent: 'unknown-agent', automatic: false, status: 'not_adapted', capabilities: [] });
  assert.throws(() => adapters.executable('unknown-agent'), /Unknown Agent/);
  assert.throws(() => adapters.launch({ agent: 'unknown-agent', workspace: base, directory: join(base, 's1'), token: 'x', dataRoot: join(base, 'data') }), /Unknown Agent: unknown-agent/);
  assert.throws(() => adapters.launch({ agent: 'workbuddy', workspace: base, directory: join(base, 's2'), token: 'x', dataRoot: join(base, 'data') }), /workbuddy is unavailable/);
  assert.equal(existsSync(sentinel), false, 'neither probing, executable resolution nor launching invoked the Codex CLI for a non-Codex Agent');
});

test('implemented adapters keep their CLI, env override, capability shape and native support', async t => {
  guardCliEnv(t);
  const base = mkdtempSync(join(tmpdir(), 'coact-agents-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, 'claude-fixture'), '#!/usr/bin/env node\nif(process.argv.includes(\'--version\')){console.log(\'claude fixture 5\');process.exit(0)}', { mode: 0o755 });
  writeFileSync(join(base, 'codex-fixture'), '#!/usr/bin/env node\nif(process.argv.includes(\'--version\')){console.log(\'codex fixture 1\');process.exit(0)}', { mode: 0o755 });
  process.env.COACT_CLAUDE_PATH = join(base, 'claude-fixture');
  process.env.COACT_CODEX_PATH = join(base, 'codex-fixture');
  const adapters = new Adapters();
  assert.equal(adapters.supportsNative('claude-code'), true);
  assert.equal(adapters.supportsNative('codex'), false);
  assert.equal(adapters.defaultExecutionMode('claude-code'), NATIVE_EXECUTION);
  assert.equal(adapters.defaultExecutionMode('codex'), PROXY_EXECUTION);
  assert.equal(adapters.executable('claude-code'), join(base, 'claude-fixture'));
  assert.equal(adapters.executable('codex'), join(base, 'codex-fixture'));
  const claude = adapters.probe('claude-code');
  assert.equal(claude.automatic, true);
  assert.equal(claude.status, 'cli_available');
  assert.equal(claude.version, 'claude fixture 5');
  assert.deepEqual(claude.execution_modes, [NATIVE_EXECUTION, PROXY_EXECUTION]);
  assert.match(claude.native_permissions, /full_access/);
  const codex = adapters.probe('codex');
  assert.equal(codex.automatic, true);
  assert.deepEqual(codex.execution_modes, [PROXY_EXECUTION]);
  assert.equal(codex.native_permissions, null);
  // capabilities() reports every registered Agent exactly once, in registry
  // order, with reserved names keeping their honest unadapted card.
  const capabilities = adapters.capabilities();
  assert.deepEqual(capabilities.map(entry => entry.agent), [...AGENT_IDS]);
  assert.deepEqual(capabilities.find(entry => entry.agent === 'customagent'), { agent: 'customagent', automatic: false, status: 'not_adapted', capabilities: [] });
  // Without overrides the plain CLI names are used.
  delete process.env.COACT_CLAUDE_PATH; delete process.env.COACT_CODEX_PATH;
  assert.equal(new Adapters().executable('claude-code'), 'claude');
  assert.equal(new Adapters().executable('codex'), 'codex');
});

test('the default collaboration direction is preserved, including the unknown-host codex fallback', () => {
  assert.equal(defaultExecutorFor('codex'), 'claude-code');
  assert.equal(defaultExecutorFor('claude-code'), 'codex');
  assert.equal(defaultExecutorFor('antigravity'), 'claude-code');
  for (const id of ['workbuddy', 'officeagent', 'customagent']) assert.equal(defaultExecutorFor(id), 'codex');
  assert.equal(defaultExecutorFor('unknown-host'), 'codex');
});

test('engine.start keeps its default executor direction from the registry', t => {
  const base = mkdtempSync(join(tmpdir(), 'coact-agents-engine-')), workspace = join(base, 'project');
  mkdirSync(workspace); writeFileSync(join(workspace, 'a.txt'), 'x\n');
  const engine = new Engine({ dataRoot: join(base, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const start = (request_key, agent) => engine.start({ workspace, objective: 'Direction fixture ' + request_key, request_key,
    writable_paths: ['a.txt'], acceptance_criteria: ['a exists'] }, { role: 'leader', agent, session: request_key });
  assert.equal(start('from-codex', 'codex').tasks[0].executor, 'claude-code');
  assert.equal(start('from-claude', 'claude-code').tasks[0].executor, 'codex');
  // A reserved host name keeps coordinating with codex, exactly as before.
  assert.equal(start('from-reserved', 'workbuddy').tasks[0].executor, 'codex');
});
