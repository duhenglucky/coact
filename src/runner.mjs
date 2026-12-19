import { DATA_ROOT } from './runtime/config.mjs';
import { launchWithConfig } from './private-config.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, DEFAULT_DB } from './store.mjs';

export async function runClaude(store, id, token, dbPath = DEFAULT_DB) {
  const runDir = join(DATA_ROOT, 'legacy', 'runs', id);
  const workDir = join(runDir, 'workspace');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const configPath = join(runDir, 'worker.mcp.json');
  const config = { mcpServers: { coact: { type: 'stdio',
    command: process.execPath, args: [join(ROOT, 'src', 'mcp.mjs'), 'worker'],
    env: { COACT_DB: dbPath, COACT_TASK: id, COACT_TOKEN: token } } } };
  store.launch(id, token);
  const tools = ['mcp__coact__get_task', 'mcp__coact__submit_for_review'];
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '',
    '--strict-mcp-config', '--mcp-config', configPath, '--disable-slash-commands',
    '--setting-sources', 'user', '--settings', JSON.stringify({ disableAllHooks: true }),
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--session-id', randomUUID(), '--allowedTools', ...tools];
  const output = createWriteStream(join(runDir, 'claude.events.jsonl'), { mode: 0o600 });
  const stderr = createWriteStream(join(runDir, 'claude.stderr.log'), { mode: 0o600 });
  const childEnv = { ...process.env };
  // A worker is a new Claude invocation, not a nested session of another host.
  delete childEnv.CLAUDECODE;
  const child = launchWithConfig(configPath, config, () => spawn(process.env.COACT_CLAUDE_PATH || 'claude', args, { cwd: workDir, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] }));
  let reason = '';
  let buffer = '';
  child.stdout.pipe(output);
  child.stderr.pipe(stderr);
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try {
        const e = JSON.parse(line);
        if (e.type === 'system' && e.subtype === 'init') store.event(id, 'coact', 'codex', 'adapter.connected', {
          session_id: e.session_id, tools: e.tools || [],
          mcp_servers: e.mcp_servers || [], mcp_server_errors: e.mcp_server_errors || [] });
      } catch { /* Full native output remains in the private run log. */ }
    }
  });
  child.stdin.end('Use only the Coact MCP tools. First call get_task to receive your assignment. Implement the requested JavaScript module entirely as source text. Then call submit_for_review with content and summary to deliver it and explicitly request Codex review. Do not claim tests ran: you have no execution tools. Do not attempt external tools, commands, files, plugins or network. Finish after the submission tool confirms review_requested.');
  const result = await new Promise(resolve => {
    child.on('error', error => resolve({ code: -1, reason: error.message }));
    child.on('close', code => resolve({ code, reason }));
  });
  await Promise.all([new Promise(r => output.end(r)), new Promise(r => stderr.end(r))]);
  store.runExit(id, result.code, result.reason);
  return { ...result, task: store.task(id), run_directory: runDir };
}
