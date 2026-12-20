import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/store.mjs';
import { DATA_ROOT, VERSION } from '../src/runtime/config.mjs';
import { openMcp } from './mcp-client.mjs';

let client, legacy;
try {
  const list = spawnSync('codex', ['plugin', 'list', '--marketplace', 'coact-local', '--json'], { encoding: 'utf8', timeout: 30000 });
  if (list.error || list.status !== 0) throw new Error('Cannot list installed Codex plugins: ' + (list.error?.message || list.stderr));
  const installed = JSON.parse(list.stdout).installed?.find(p => p.name === 'coact' && p.marketplaceName === 'coact-local');
  if (!installed || installed.enabled === false) throw new Error('Coact is missing or disabled. Run npm run install:codex.');
  const receiptPath = existsSync(join(DATA_ROOT, 'codex-install.json')) ? join(DATA_ROOT, 'codex-install.json') : join(ROOT, '.coact', 'install-receipt.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const pluginPath = installed.installedPath || receipt.installed?.installedPath;
  const configs = JSON.parse(readFileSync(join(pluginPath, '.mcp.json'), 'utf8')).mcpServers;
  client = await openMcp(configs.coact);
  const tools = (await client.request('tools/list')).tools.map(t => t.name);
  if (!['coact_start', 'coact_observe', 'coact_wait', 'coact_control', 'coact_artifact', 'coact_review'].every(name => tools.includes(name))) throw new Error('The general workflow tools are missing. Reinstall Coact.');
  const capabilities = await client.call('coact_observe', { capabilities: true });
  const runs = await client.call('coact_observe', {});
  let legacyInfo = {legacy_enabled:false};
  if (configs.coact_legacy) {
    legacy = await openMcp(configs.coact_legacy);
    const health = await legacy.call('health_check');
    const tasks = await legacy.call('list_tasks');
    legacyInfo = {legacy_enabled:true,legacy_task_count:tasks.length,claude_cli:health.claude_cli};
  }
  console.log(JSON.stringify({ plugin: 'coact@coact-local', installed: true, enabled: true, coact: 'connected',
    version: VERSION, installed_path: pluginPath, runtime_directory: configs.coact.cwd,
    data_directory: capabilities.data_directory, tools, adapters: capabilities.adapters,
    recent_run_count: runs.length, ...legacyInfo,
    detail_url: capabilities.detail_url,
    desktop_chat: 'Native tool loading in the actual chat is separate from this terminal check.' }, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { client?.close(); legacy?.close(); }
