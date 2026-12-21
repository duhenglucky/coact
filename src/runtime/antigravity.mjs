import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DATA_ROOT } from './config.mjs';

// Desktop MCP leadership is independent of the optional headless CLI.
export function agyExecutable() {
  if (process.env.COACT_ANTIGRAVITY_PATH) return process.env.COACT_ANTIGRAVITY_PATH;
  for (const path of [join(homedir(),'.local/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy', join(DATA_ROOT,'tools/agy')]) {
    if (existsSync(path)) return path;
  }
  return 'agy';
}

export function probeAntigravity(binary) {
  const opts = {encoding:'utf8',timeout:5000};
  const version = spawnSync(binary,['--version'],opts);
  const help = version.status === 0 ? spawnSync(binary,['--help'],opts) : null;
  const supported = help?.status === 0 && ['--json-schema','--input-format','--output-format','--no-server','--disable-slash-commands','--mode']
    .every(flag => (help.stdout + help.stderr).includes(flag));
  return {agent:'antigravity', automatic:supported, managed_review:false,
    version: version.status === 0 ? version.stdout.trim() : null, local_only:true,
    authentication:'not_checked_until_real_execution',
    status:supported ? 'cli_available' : 'leader_only',
    capabilities:['mcp_leader','dispatch','independent_review',...(supported ? ['submit','pause','cancel'] : [])],
    execution_modes:supported ? ['native'] : [],
    native_permissions:'requires_existing_project_full_access',
    ...(!supported ? {reason: help ? '请更新 Antigravity CLI，当前 agy 缺少结构化执行参数' : '请安装 Antigravity CLI（agy）并登录'} : {})};
}

const schema = {type:'object',properties:{
  decision:{type:'string',enum:['request_review','blocked']},
  summary:{type:'string'}
},required:['decision','summary']};

export function antigravitySession({workspace, assignment, effort, onClaim, onSubmit, onEvent, cadence}) {
  if (!assignment || !onClaim || !onSubmit) throw Error('Antigravity requires a Coact execution contract');
  const prompt = [
    'You are an Antigravity executor in a Coact task. The leader will independently review your changes.',
    'Use native tools only inside this isolated working directory. Respect AGENTS.md, preserve existing work and write only the listed paths.',
    'Do not call other agents, Coact MCP, global tools or external services. Never change permissions, publish, commit or edit the original checkout.',
    'Implement and self-test the contract. Stop all commands before answering. Report blocked if work is incomplete or permission is needed.',
    'To submit, return decision request_review with a nonempty summary under 3000 characters covering changes, tests and limitations. No further edits.',
    JSON.stringify(assignment)
  ].join('\n');
  const args = ['--no-server','--disable-slash-commands','--mode','accept-edits',
    '--input-format','stream-json','--output-format','stream-json','--json-schema',JSON.stringify(schema)];
  if (effort) args.push('--effort',effort);
  let started = false, ended = false, error, lastProgress = 0, session;
  const counts = Object.create(null);
  return {
    args, stdin: JSON.stringify({event:'user',message:{content:prompt}}) + '\n',
    observe(event) {
      if (error) return;
      if (ended) { error = 'Unexpected event after Antigravity result'; return; }
      if (event.event === 'init') {
        if (started || typeof event.conversation_id !== 'string' || !event.conversation_id || !event.init?.cwd || realpathSync(event.init.cwd) !== realpathSync(workspace))
          throw Error('Antigravity did not confirm the assigned workspace');
        onClaim();
        started = true;
        session = event.conversation_id;
        onEvent({type:'adapter.connected',session_id:session});
      } else if (event.event === 'step_update' && started) {
        const step = event.step_update;
        if (step?.state !== 'DONE' || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.step_type || '')) return;
        const key = step.step_type === 'tool' && /^[a-zA-Z0-9_-]{1,64}$/.test(step.tool_name || '') ? step.tool_name : step.step_type;
        counts[key] = (counts[key] || 0) + 1;
        if (Date.now()-lastProgress >= cadence) {
          lastProgress = Date.now();
          onEvent({type:'adapter.native_progress',tool_counts:{...counts},source:'Antigravity completed steps'});
        }
      } else if (event.event === 'result') {
        ended = true;
        const result = event.result;
        if (result?.status !== 'SUCCESS' || result.error) {
          error = /authentica|login|log in|sign in/i.test(result?.error || '') ?
            'Antigravity CLI 需要登录，请在终端运行 agy login' : 'Antigravity CLI 未成功完成，请检查权限和 CLI 状态';
          return;
        }
        if (!started || result.conversation_id !== session) throw Error('Antigravity result does not match this session');
        onEvent({type:'adapter.native_summary',tool_counts:{...counts},source:'Antigravity completed steps'});
        const response = result.structured_output;
        if (response?.decision !== 'request_review') {
          error = 'Antigravity 未提交验收' + (response?.decision === 'blocked' && typeof response.summary === 'string' ? '：'+response.summary.slice(0,500) : '');
          return;
        }
        if (typeof response.summary !== 'string' || !response.summary.trim() || response.summary.length > 4000)
          throw Error('Antigravity submission requires a nonempty summary of up to 4000 characters');
        onSubmit(response.summary);
      }
    },
    failure() { return error || (!ended ? 'Antigravity exited without a structured result' : ''); }
  };
}
