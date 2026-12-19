import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from '../src/store.mjs';

// Invocation-only configuration: does not modify global trust or MCP settings.
const child = spawn('codex', [
  '-c', `mcp_servers.coact.command=${JSON.stringify(process.execPath)}`,
  '-c', `mcp_servers.coact.args=${JSON.stringify([join(ROOT, 'src', 'mcp.mjs'), 'coordinator'])}`,
  ...process.argv.slice(2)
], { cwd: ROOT, stdio: 'inherit', env: process.env });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
