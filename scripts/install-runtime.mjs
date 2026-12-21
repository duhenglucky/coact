import { spawnSync } from 'node:child_process';
import { renameSync, mkdirSync, readFileSync, writeFileSync, readdirSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ROOT, migrateLegacyDatabase } from '../src/store.mjs';
import { DATA_ROOT, hash, VERSION } from '../src/runtime/config.mjs';
import { coordinationPolicy } from '../src/runtime/coordination-policy.mjs';

function command(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 60000, cwd: ROOT });
  if (result.error || result.status !== 0) throw new Error(`${binary} ${args[0]} failed: ${result.error?.message || result.stderr || result.stdout}`);
  return result.stdout.trim();
}
const writeJSON = (path, data, mode = 0o644) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode });
function files(root, prefix = '') {
  return readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? files(join(root, entry.name), prefix + entry.name + '/') : [prefix + entry.name]);
}
// The host server settings are derived from the coordination policy, never a
// fixed ceiling: tool_timeout_sec is the MCP client's transport window for one
// tool call — a transfer window only, never an execution deadline for any task
// or verification command — and the env tells the host process what was
// actually configured so it can validate bounded waits and declare its sources
// honestly. New installs default to event waiting; hosts installed before this
// setting existed simply never receive the env and keep bounded waiting.
export function hostServerSettings(policy) {
  const timeout = policy?.host_tool_timeout_ms;
  if (!Number.isSafeInteger(timeout) || timeout <= 0)
    throw new Error('coordination policy host_tool_timeout_ms must be a positive integer of milliseconds');
  return { tool_timeout_sec: timeout / 1000,
    env: { COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: String(timeout) } };
}
export function bundle() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer is required');
  const parts = ['src', 'scripts', 'examples', 'web'];
  // Package only the guide, never screenshots or other files in design/.
  const guidePath = 'design/README.md';
  const guide = readFileSync(join(ROOT, guidePath));
  const inputs = parts.flatMap(part => files(join(ROOT, part)).map(path => part + '/' + path + '\n' + readFileSync(join(ROOT, part, path))));
  const fingerprint = hash([...inputs, readFileSync(join(ROOT,'package.json'),'utf8'), guidePath + '\n' + guide].join('\n')).slice(0, 12);
  const directory = join(DATA_ROOT, 'runtime', VERSION + '-' + fingerprint);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const part of parts) cpSync(join(ROOT, part), join(directory, part), { recursive: true });
  mkdirSync(join(directory, 'design'), { recursive: true });
  writeFileSync(join(directory, guidePath), guide);
  cpSync(join(ROOT, 'package.json'), join(directory, 'package.json'));
  if (!existsSync(join(directory, 'build.json'))) writeJSON(join(directory, 'build.json'), { version: VERSION, built_at: Date.now(), fingerprint });
  const legacyDB = migrateLegacyDatabase();
  const locate = (env, name) => { if (process.env[env]) return process.env[env]; try { return command('/usr/bin/which', [name]); } catch { return name; } };
  const nativeCodex = process.env.CODEX_CLI_PATH && existsSync(process.env.CODEX_CLI_PATH) ? process.env.CODEX_CLI_PATH : null;
  const waiting = hostServerSettings(coordinationPolicy(DATA_ROOT));
  const env = { COACT_DATA_DIR: DATA_ROOT, COACT_CLAUDE_PATH: locate('COACT_CLAUDE_PATH', 'claude'),
    ...(process.env.COACT_ANTIGRAVITY_PATH ? {COACT_ANTIGRAVITY_PATH:process.env.COACT_ANTIGRAVITY_PATH} : {}),
    COACT_CODEX_PATH: process.env.COACT_CODEX_PATH || nativeCodex || locate('COACT_CODEX_PATH', 'codex'), ...waiting.env };
  const server = agent => ({ type: 'stdio', command: process.execPath, args: [join(directory, 'src', 'runtime', 'host.mjs')],
    cwd: directory, env: { ...env, COACT_HOST_AGENT: agent }, tool_timeout_sec: waiting.tool_timeout_sec });
  const receipt = join(DATA_ROOT, 'runtime.json');
  const temp = receipt + '.' + process.pid + '.tmp';
  writeJSON(temp, { directory, env, version: VERSION }, 0o600);
  renameSync(temp,receipt);
  return { directory, legacyDB, env, server, version: VERSION };
}
export function installCodex({legacy = false} = {}) {
  command('codex', ['--version']); const runtime = bundle();
  const plugin = join(ROOT, 'plugins', 'coact'), market = join(ROOT, '.agents', 'plugins');
  mkdirSync(join(plugin, '.codex-plugin'), { recursive: true }); mkdirSync(join(plugin, 'skills', 'coact'), { recursive: true }); mkdirSync(market, { recursive: true });
  writeJSON(join(plugin, '.codex-plugin', 'plugin.json'), { name: 'coact', version: VERSION,
    description: 'Local agent collaboration with scoped execution, independent review and human approvals.', skills: './skills/', mcpServers: './.mcp.json', requires_local_executor: true });
  writeJSON(join(plugin, '.mcp.json'), { mcpServers: { coact: runtime.server('codex'), ...(legacy ? { coact_legacy: {
    type: 'stdio', command: process.execPath, args: [join(runtime.directory, 'src', 'mcp.mjs'), 'coordinator'], cwd: runtime.directory,
    env: { ...runtime.env, COACT_DB: runtime.legacyDB }
  } } : {}) } });
  cpSync(join(ROOT, '.agents', 'skills', 'coact', 'SKILL.md'), join(plugin, 'skills', 'coact', 'SKILL.md'));
  const catalogPath = join(market, 'marketplace.json');
  let catalog = { name: 'coact-local', interface: { displayName: 'Coact 本机协同' }, plugins: [] };
  if (existsSync(catalogPath)) catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  if (catalog.name !== 'coact-local' || !Array.isArray(catalog.plugins)) throw new Error('Existing project marketplace differs; refusing to overwrite it');
  catalog.plugins = [...catalog.plugins.filter(p => p.name !== 'coact'), { name: 'coact', source: { source: 'local', path: './plugins/coact' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }]; writeJSON(catalogPath, catalog);
  const marketplace = JSON.parse(command('codex', ['plugin', 'marketplace', 'add', ROOT, '--json']));
  const installed = JSON.parse(command('codex', ['plugin', 'add', 'coact@coact-local', '--json']));
  writeJSON(join(DATA_ROOT, 'codex-install.json'), { marketplace, installed, runtime: runtime.directory }, 0o600);
  return { plugin: 'coact@coact-local', version: VERSION, marketplace, installed, runtime_directory: runtime.directory, data_directory: DATA_ROOT,
    next: 'Reload the host and start from the actual project. Say your goal; coact_start checks the connection automatically.' };
}
export function installClaude() {
  command('claude', ['--version']); const runtime = bundle();
  const existing = spawnSync('claude', ['mcp', 'get', 'coact'], { encoding: 'utf8', timeout: 10000 });
  if (existing.status === 0) {
    if (!existing.stdout.includes(DATA_ROOT)) throw new Error('An unrelated Claude MCP server named coact already exists; refusing to replace it');
    command('claude', ['mcp', 'remove', '--scope', 'user', 'coact']);
  }
  command('claude', ['mcp', 'add-json', '--scope', 'user', 'coact', JSON.stringify(runtime.server('claude-code'))]);
  const skill = join(homedir(), '.claude', 'skills', 'coact'); mkdirSync(skill, { recursive: true });
  cpSync(join(ROOT, '.agents', 'skills', 'coact', 'SKILL.md'), join(skill, 'SKILL.md'));
  writeJSON(join(DATA_ROOT, 'claude-install.json'), { runtime: runtime.directory, skill }, 0o600);
  return { host: 'claude-code', installed: true, runtime_directory: runtime.directory, data_directory: DATA_ROOT, next: 'Open a new Claude Code session in your project and use Coact.' };
}
