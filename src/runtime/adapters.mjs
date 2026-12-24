import { agyExecutable, probeAntigravity, antigravitySession } from './antigravity.mjs';
import { launchWithConfig } from '../private-config.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { APP_ROOT, projectPermissions } from './config.mjs';
import { NATIVE_EXECUTION, PROXY_EXECUTION, NATIVE_CLAUDE_TOOLS, COORDINATION_TOOLS, NATIVE_EXECUTOR_PROMPT } from './native-execution.mjs';
import { agentDefinition, isKnownAgent, AGENT_IDS } from './agents.mjs';
import { coordinationPolicy } from './coordination-policy.mjs';
import { codexEnvironment } from './native-env.mjs';
import { createStreamObserver, nativeFailure } from './native-events.mjs';
import { createUsageObserver } from './usage.mjs';

export function processStamp(pid) {
  if (!Number.isInteger(pid) || pid < 2) return null;
  const result = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}
const rootAlive = worker => !!worker?.pid && !!worker.stamp && processStamp(worker.pid) === worker.stamp;
export const NATIVE_OBSERVATION_ERROR = 'Native session process observation unavailable; submission is blocked';
function observationFailure(reason) {
  return Object.assign(new Error(`${NATIVE_OBSERVATION_ERROR} (${reason})`), { code: 'NATIVE_PROCESS_OBSERVATION_UNAVAILABLE' });
}
// Only process metadata is read, never arguments or environment/credentials.
// Track the detached session group and observed descendants so a shell that
// survives the CLI cannot disappear from cancellation or submission checks.
export function sessionProcesses(worker, probe = spawnSync) {
  if (worker?.execution_mode !== NATIVE_EXECUTION) return [];
  const scan = () => probe('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], { encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
  let result = scan();
  if (['EAGAIN', 'EINTR', 'ETIMEDOUT'].includes(result.error?.code)) result = scan();
  if (result.status !== 0 || result.error) {
    const code = result.error?.code;
    throw observationFailure(typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : `ps exit ${result.status ?? 'unknown'}`);
  }
  const rows = result.stdout.split('\n').filter(line => line.trim()).flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!m) throw observationFailure('unrecognized process table');
    return !m[4].includes('Z') ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], state: m[4].includes('T') ? 'paused' : 'alive', stamp: m[5] }] : [];
  });
  if (!rows.length) throw observationFailure('empty process table');
  const owned = new Set(rows.filter(p => p.pid === worker.pid && p.stamp === worker.stamp
    || worker.processes?.some(old => old.pid === p.pid && old.stamp === p.stamp)).map(p => p.pid));
  const anchored = rows.some(p => owned.has(p.pid) && p.pgid === worker.pid);
  let size;
  do { size = owned.size; for (const p of rows) if (owned.has(p.ppid) || anchored && p.pgid === worker.pid) owned.add(p.pid); } while (size !== owned.size);
  return rows.filter(p => owned.has(p.pid));
}
export function processAlive(worker) {
  if (rootAlive(worker)) return true;
  if (worker?.execution_mode !== NATIVE_EXECUTION) return false;
  try { return sessionProcesses(worker).length > 0; } catch { return true; } // uncertainty is never a stopped confirmation
}
export function signalSession(worker, signal) {
  if (worker?.execution_mode !== NATIVE_EXECUTION) return false;
  const members = sessionProcesses(worker);
  if (members.some(p => p.pgid === worker.pid)) try { process.kill(-worker.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  for (const member of [...members].reverse()) {
    if (processStamp(member.pid) === member.stamp) try { process.kill(member.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  return true;
}
export function processState(worker) {
  if (worker?.execution_mode === NATIVE_EXECUTION) {
    try { const members = sessionProcesses(worker); return !members.length ? 'exited' : members.every(p => p.state === 'paused') ? 'paused' : 'alive'; }
    catch { return 'unknown'; }
  }
  if (!processAlive(worker)) return 'exited';
  const result = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(worker.pid)], { encoding: 'utf8', timeout: 2000 });
  return result.stdout.includes('T') ? 'paused' : 'alive';
}
export function restrictedCodexFeatures() {
  const args = [];
  for (const name of ['shell_tool', 'plugins', 'apps', 'hooks', 'multi_agent', 'browser_use', 'computer_use', 'in_app_browser', 'image_generation', 'view_image', 'goals'])
    args.push('-c', `features.${name}=false`);
  // Current Codex models route MCP calls through this JS orchestrator. It has
  // no native file/network access; shell and every unrelated MCP stay disabled.
  args.push('-c', 'features.code_mode_host=true', '-c', 'web_search="disabled"', '-c', 'features.skip_host_skill_discovery=true');
  return args;
}
export class Adapters {
  constructor() { this.cache = new Map(); }
  // Agent facts come from the shared registry: only the adapter session
  // registered for this id decides its CLI and execution modes.
  supportsNative(agent) { return agentDefinition(agent).native; }
  defaultExecutionMode(agent) { return this.supportsNative(agent) ? NATIVE_EXECUTION : PROXY_EXECUTION; }
  executable(agent) {
    const definition = agentDefinition(agent);
    // A reserved or unknown Agent has no CLI of its own and must never fall
    // through to another Agent's executable (the previous Codex fallback).
    if (!definition.implemented) throw new Error(`${agent} has no implemented adapter; there is no CLI to launch`);
    if (definition.adapter === 'antigravity') return agyExecutable();
    return process.env[definition.env_path] || definition.cli;
  }
  probe(agent) {
    if (agent === 'antigravity') {
      const binary = this.executable(agent);
      const cached = this.cache.get(agent);
      if (cached && cached.binary === binary && Date.now() < cached.until) return cached.entry;
      const entry = probeAntigravity(binary);
      this.cache.set(agent,{binary,entry,until:Date.now() + 30000});
      return entry;
    }
    // Reserved names and unknown ids share the same honest 'not_adapted'
    // shape; neither is ever probed through another Agent's CLI.
    if (!isKnownAgent(agent) || !agentDefinition(agent).implemented)
      return { agent, automatic: false, status: 'not_adapted', capabilities: [] };
    if (this.cache.has(agent)) return this.cache.get(agent);
    const result = spawnSync(this.executable(agent), ['--version'], { encoding: 'utf8', timeout: 5000 });
    const entry = { agent, automatic: result.status === 0, status: result.status === 0 ? 'cli_available' : 'unavailable',
      version: result.status === 0 ? result.stdout.trim() : null, authentication: 'not_checked_until_real_execution',
      capabilities: ['restricted_mcp', 'submit', 'cancel', 'pause', 'managed_review'],
      execution_modes: this.supportsNative(agent) ? [NATIVE_EXECUTION, PROXY_EXECUTION] : [PROXY_EXECUTION],
      native_permissions: this.supportsNative(agent) ? 'requires_existing_project_full_access; native deny/ask rules remain effective' : null,
      native_background_tasks: false, native_attach: false, local_only: true };
    this.cache.set(agent, entry); return entry;
  }
  available(agent) { return this.probe(agent).automatic; }
  capabilities() { return AGENT_IDS.map(agent => this.probe(agent)); }
  launch({ agent, workspace, directory, token, dataRoot, role = 'executor', effort, project, assignment, onClaim, onSubmit, execution_mode = PROXY_EXECUTION, onEvent = () => {}, onExit = () => {} }) {
    const definition = agentDefinition(agent);
    if (!this.available(agent)) throw new Error(`${agent} is unavailable`);
    // The monitoring cadence of native tool-request progress is coordination
    // policy, read once per launch from this deployment's trusted config.
    const { native_progress_ms: nativeProgressMs } = coordinationPolicy(dataRoot);
    const native = role === 'executor' && execution_mode === NATIVE_EXECUTION;
    if (native && (!definition.native || !project || !projectPermissions(project, dataRoot).full_access))
      throw new Error('Native execution requires a supported adapter and the existing trusted project Full access grant');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const worker = { command: process.execPath, args: [join(APP_ROOT, 'src', 'runtime', 'worker.mjs')], cwd: APP_ROOT,
      env: { COACT_DATA_DIR: dataRoot, COACT_WORKER_TOKEN: token } };
    let args, config, agy;
    if (definition.adapter === 'antigravity') {
      if (!native) throw Error('Antigravity supports native execution only, without managed review');
      agy = antigravitySession({workspace,assignment,effort,onClaim,onSubmit,onEvent,cadence:nativeProgressMs});
      args = agy.args;
    } else if (definition.adapter === 'claude-code') {
      config = join(directory, 'mcp.json');
      const names = role === 'reviewer' ? ['get_assignment', 'read_context', 'inspect_artifact', 'verify', 'review'] : native ? COORDINATION_TOOLS : ['get_assignment', 'read_context', 'read_file', 'write_file', 'verify', 'submit'];
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', native ? NATIVE_CLAUDE_TOOLS.join(',') : '', '--strict-mcp-config', '--mcp-config', config,
        ...native ? ['--setting-sources', 'user'] : ['--disable-slash-commands', '--setting-sources', 'user', '--settings', JSON.stringify({ disableAllHooks: true })],
        '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--session-id', randomUUID(),
        '--allowedTools', ...names.map(name => 'mcp__coact_worker__' + name), ...native ? NATIVE_CLAUDE_TOOLS : []];
      if (effort) args.push('--effort', effort);
    } else {
      // Only the Codex CLI family is driven in this branch. Reachable probe
      // results already gate launches, so this is a backstop that keeps any
      // future registered-but-unadapted Agent from being executed via Codex.
      if (definition.adapter !== 'codex') throw new Error(`${agent} has no implemented adapter session; refusing to launch it through the Codex CLI`);
      // Keep existing model/account configuration, while removing built-in execution and every other MCP server.
      const inventory = spawnSync(this.executable(agent), ['-c', 'features.plugins=false', 'mcp', 'list', '--json'], { encoding: 'utf8', timeout: 10000 });
      if (inventory.status !== 0) throw new Error('Cannot enumerate native MCP configuration; refusing an unrestricted Codex session');
      args = ['--no-daemon', '-a', 'never', ...restrictedCodexFeatures()];
      for (const server of JSON.parse(inventory.stdout)) {
        if (!/^[a-zA-Z0-9_-]+$/.test(server.name)) throw new Error('Cannot safely isolate a native MCP name containing special characters');
        const prefix = `mcp_servers.${server.name}`;
        args.push('-c', `${prefix}.enabled=false`);
        // Built-in entries may otherwise lose their transport when their feature is disabled.
        if (server.transport?.type === 'stdio') args.push('-c', `${prefix}.command=${JSON.stringify(server.transport.command)}`);
      }
      args.push('-c', `mcp_servers.coact_worker.command=${JSON.stringify(worker.command)}`,
        '-c', `mcp_servers.coact_worker.args=${JSON.stringify(worker.args)}`,
        '-c', `mcp_servers.coact_worker.cwd=${JSON.stringify(worker.cwd)}`,
        '-c', 'mcp_servers.coact_worker.default_tools_approval_mode="approve"',
        '-c', `mcp_servers.coact_worker.enabled_tools=${JSON.stringify(role === 'reviewer' ? ['get_assignment', 'read_context', 'inspect_artifact', 'verify', 'review'] : ['get_assignment', 'read_context', 'read_file', 'write_file', 'verify', 'submit'])}`);
      for (const [key, value] of Object.entries(worker.env)) args.push('-c', `mcp_servers.coact_worker.env.${key}=${JSON.stringify(value)}`);
      if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
      const check = spawnSync(this.executable(agent), [...args, 'mcp', 'list', '--json'], { encoding: 'utf8', timeout: 10000 });
      if (check.status !== 0 || JSON.parse(check.stdout).some(server => server.enabled && server.name !== 'coact_worker'))
        throw new Error('Codex restricted MCP configuration could not be verified; no model call started');
      args.push('exec', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '-');
    }
    const out = createWriteStream(join(directory, 'native.jsonl'), { flags: 'a', mode: 0o600 });
    const err = createWriteStream(join(directory, 'stderr.log'), { flags: 'a', mode: 0o600 });
    const env = definition.adapter === 'codex' ? codexEnvironment() : { ...process.env }; delete env.CLAUDECODE; delete env.COACT_WORKER_TOKEN;
    if (native) {
      if (agy) {
        for (const key of Object.keys(env)) if (key.startsWith('COACT_')) delete env[key];
      } else env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
      env.TMPDIR = join(workspace, '.coact-tmp'); mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
    }
    const launch = () => spawn(this.executable(agent), args, { cwd: workspace, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const child = config
      ? launchWithConfig(config, { mcpServers: { coact_worker: { type: 'stdio', ...worker } } }, launch)
      : launch();
    let outBytes = 0, errBytes = 0;
    const log = (stream, value, kind) => {
      const bytes = Buffer.byteLength(value);
      if (kind === 'out' ? outBytes >= 8 * 1024 * 1024 : errBytes >= 8 * 1024 * 1024) return;
      if (kind === 'out') outBytes += bytes; else errBytes += bytes;
      stream.write(value);
    };
    child.stderr.on('data', chunk => log(err, chunk, 'err'));
    let buffer = '', lastError = '';
    const decoder = new StringDecoder('utf8');
    const observeStream = createStreamObserver(onEvent);
    const usage = createUsageObserver(agent, onEvent);
    const toolCounts = {}; let progressAt = 0;
    const parseLines = () => {
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const event = JSON.parse(line);
          usage.observe(event);
          if (agy) {
            if (lastError) continue;
            try {
              const action = agy.observe(event);
              if (action?.next) {
                if (!child.stdin.writable) throw Error('Antigravity closed before the follow-up');
                usage.nextTurn();
                child.stdin.write(action.next);
              } else if (action?.done) child.stdin.end();
            } catch (error) {
              lastError ||= error.message;
              child.stdin.end();
            }
            // The session emits only bounded final replies, never raw CLI streams.
            continue;
          }
          if (observeStream(event)) continue;
          if (!(event.type === 'system' && event.subtype === 'thinking_tokens')) {
            delete event.thinking_display;
            if (Array.isArray(event.message?.content)) event.message.content = event.message.content.filter(block => !['thinking', 'redacted_thinking'].includes(block?.type));
            log(out, JSON.stringify(event) + '\n', 'out');
          }
          if ((event.type === 'system' && event.subtype === 'init') || event.type === 'thread.started')
            onEvent({ type: 'adapter.connected', session_id: event.session_id || event.thread_id,
              tools: event.tools || [], mcp_servers: event.mcp_servers || [] });
          const tools = Array.isArray(event.message?.content)
            ? event.message.content.filter(block => block?.type === 'tool_use').map(block => block.name) : [];
          if (tools.length && native) {
            for (const tool of tools) toolCounts[tool] = (toolCounts[tool] || 0) + 1;
            if (Date.now() - progressAt >= nativeProgressMs) { progressAt = Date.now(); onEvent({ type: 'adapter.native_progress', tool_counts: { ...toolCounts }, source: 'native tool requests; not success evidence' }); }
          } else if (tools.length) onEvent({ type: 'adapter.tools_requested', tools });
          const failure = nativeFailure(event);
          if (failure) {
            lastError = failure;
            onEvent({ type: 'adapter.error', message: lastError });
          }
        } catch {
          if (agy && line.trim()) {
            lastError ||= 'Antigravity 返回了无法解析的事件';
            child.stdin.end();
          }
          log(out, JSON.stringify({ type: 'adapter.stream_warning', message: 'Unreadable native event omitted' }) + '\n', 'out');
        }
      }
    };
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk);
      parseLines();
      if (buffer.length > 2 * 1024 * 1024) {
        buffer = '';
        if (agy) { lastError ||= 'Antigravity 返回的单条事件过大'; child.stdin.end(); }
      }
    });
    child.stdout.once('end', () => {
      buffer += decoder.end();
      if (buffer.trim()) buffer += '\n';
      parseLines();
    });
    let settled = false;
    const finish = (code, reason) => { if (settled) return; settled = true; usage.finish({ code });
      if (agy) {
        lastError ||= agy.failure();
        if (code !== 0 && !lastError) lastError = reason || 'Antigravity 异常退出，退出码 ' + code;
        if (lastError) onEvent({type:'adapter.error',message:lastError});
      } else if (native) onEvent({ type: 'adapter.native_summary', tool_counts: toolCounts, source: 'native tool requests; not independent verification' });
      out.end(); err.end(); onExit({ code, reason: lastError || reason }); };
    child.once('error', error => finish(-1, error.message)); child.once('close', (code, signal) => finish(code, signal || ''));
    child.stdin.on('error', () => {
      if (agy && agy.failure()) lastError ||= 'Antigravity 输入通道已关闭，无法继续交接';
    });
    // Keep stdin open across results so a missing receipt can be corrected in-place.
    if (agy) child.stdin.write(agy.stdin);
    else child.stdin.end(native ? NATIVE_EXECUTOR_PROMPT : role === 'reviewer'
      ? 'You are the independent reviewer in a Coact managed session. Use only coact_worker MCP. Call get_assignment. Use read_context to fully read any truncated contract/review, fetch reports by ID and follow next_offset until null. Inspect the full actual changed files, independently verify the acceptance criteria, then call review with the exact request and artifact hash and independent evidence IDs. Use action changes if there is a concrete defect. Never approve your own implementation or infer success from worker claims. Finish after the review is recorded.'
      : 'You are a Coact executor. Use only coact_worker MCP tools. First call get_assignment. The latest previous_reviews notes are the primary instructions for rework; repair those concrete defects before repeating old tests. If contract_truncated or notes_truncated, read_context contract/reviews and follow next_offset until null BEFORE working. Use read_context files/reports for full indexes and logs. A sandbox_environment failure is not a code failure or success; record it once and use compatible checks without bypassing isolation. Read progressively: search with read_file query, read matching line ranges, batch related files with files, or request limit=30000 for necessary complete source. Keep digests and use if_digest for unchanged files. Before submitting, get_assignment again to check supplementary messages; read_context messages for full notes. Do not repeat unchanged successful checks or known blocked operations. Read relevant files, implement the task via write_file within writable_paths, verify via the sandboxed verify tool, and submit a concise summary. If verify returns running, keep querying verify with command_id only until completed; do not restart it or submit while it runs. There is no task execution time limit. If verify returns approval_required, do not claim it ran or try another route; either continue independent work or finish with the task awaiting user approval. No external tools, other agents, native edits, commands or network. Do not write native-agent memory or files outside the assigned writable paths. Submission explicitly requests the leader to review. Keep the submission summary below 3000 characters (the enforced maximum is 4000 characters); include the API names, test outcomes and blockers concisely. Finish only after submit confirms.');
    return { child, pid: child.pid, stamp: processStamp(child.pid), agent, role, execution_mode: native ? NATIVE_EXECUTION : PROXY_EXECUTION };
  }
}
