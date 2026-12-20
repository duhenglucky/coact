import { VERSION } from '../src/runtime/config.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export async function openMcp(config) {
  if (!config.cwd || !isAbsolute(config.cwd) || !statSync(config.cwd).isDirectory()) throw new Error('MCP requires an existing absolute cwd; reinstall Coact');
  const child = spawn(config.command, config.args, { cwd: config.cwd, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume(); const lines = createInterface({ input: child.stdout }), pending = new Map(); let sequence = 0;
  const fail = error => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  lines.on('line', line => { try { const reply = JSON.parse(line); pending.get(reply.id)?.resolve(reply); } catch { fail(new Error('Invalid MCP response')); } });
  child.once('error', fail); child.once('close', () => fail(new Error('MCP process exited')));
  const request = (method, params = {}, timeout = 90000) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP timed out; inspect state before retrying')); }, timeout);
    pending.set(id, { resolve: reply => { clearTimeout(timer); pending.delete(id); if (reply.error) reject(new Error(reply.error.message)); else resolve(reply.result); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try { await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'coact-check', version: VERSION } }); }
  catch (error) { child.kill(); throw error; }
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { request, call: async (name, args = {}) => {
    const result = await request('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text); return JSON.parse(result.content[0].text);
  }, close: () => { child.stdin.end(); lines.close(); } };
}
