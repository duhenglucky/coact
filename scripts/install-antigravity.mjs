import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, copyFileSync } from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { bundle } from './install-runtime.mjs';
import { DATA_ROOT, APP_ROOT } from '../src/runtime/config.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Public Antigravity configuration only. A supplied runtime/home is used by
// fixture tests so they never touch installed apps, accounts or model sessions.
export function installAntigravity({ home = homedir(), dataRoot = DATA_ROOT, runtime } = {}) {
  const configPath = join(home, '.gemini', 'config', 'mcp_config.json');
  const previous = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  const config = previous?.trim() ? JSON.parse(previous) : {};
  if (!isObject(config) || config.mcpServers !== undefined && !isObject(config.mcpServers))
    throw new Error('Antigravity MCP config must contain an mcpServers object');
  const existing = config.mcpServers?.coact;
  if (existing) {
    const script = existing.args?.[0];
    const path = typeof script === 'string' ? relative(join(dataRoot, 'runtime'), script) : '..';
    if (path.startsWith('..') || isAbsolute(path) || !path.endsWith('/src/runtime/host.mjs')
        || existing.env?.COACT_DATA_DIR !== dataRoot || existing.env?.COACT_HOST_AGENT !== 'antigravity')
      throw new Error('An unrelated MCP server named coact exists in Antigravity; rename it before installation');
  }
  const skillPath = join(home, '.gemini', 'config', 'skills', 'coact', 'SKILL.md');
  const skill = readFileSync(join(APP_ROOT, '.agents', 'skills', 'coact', 'SKILL.md'), 'utf8');
  if (existsSync(skillPath) && !readFileSync(skillPath, 'utf8').startsWith('---\nname: coact\n'))
    throw new Error('An unrelated Antigravity skill named coact already exists');
  runtime ??= bundle();
  const { type, tool_timeout_sec, ...server } = runtime.server('antigravity');
  config.mcpServers = { ...config.mcpServers, coact: { ...server, timeoutSeconds: Math.ceil(tool_timeout_sec) } };
  // Avoid losing settings changed by the app while preparing the runtime.
  const current = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  if (current !== previous) throw new Error('Antigravity MCP config changed during installation; run installation again');
  mkdirSync(dirname(configPath), { recursive: true });
  let backup = null;
  if (previous !== null) {
    backup = configPath + '.coact-backup-' + randomUUID();
    copyFileSync(configPath, backup);
  }
  const temporary = configPath + '.coact-' + randomUUID();
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temporary, configPath);
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, skill, { mode: 0o600 });
  return { host: 'antigravity', installed: true, config: configPath, skill: skillPath, backup,
    runtime_directory: runtime.directory, executors: ['codex', 'claude-code'],
    next: 'Reload the Coact MCP server in Antigravity and start a chat in your actual project. Antigravity leads and reviews.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(installAntigravity(), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
