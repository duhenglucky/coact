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

// An optional text handoff is always a new document in a patch, never a
// replacement for an existing file or an implementation change.
export function responsePath(run, task) {
  const [path, ...rest] = task.writable_paths;
  return run.delivery === 'patch' && !rest.length && /\.(md|txt)$/i.test(path) &&
    !Object.hasOwn(task.base, path) ? path : undefined;
}

function message(content) {
  return JSON.stringify({ event: 'user', message: { content } }) + '\n';
}

// Some CLI builds serialize schema output in response. Accept only a complete
// object, never a fragment quoted in prose or a conflicting secondary response.
function decode(result) {
  const value = result.structured_output ?? result.response;
  if (typeof value !== 'string') return { fields: value };
  const text = value.trim();
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(text);
  try {
    const parsed = JSON.parse(fenced ? fenced[1] : text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { fields: parsed };
  } catch { /* Plain text can be a draft, never a decision. */ }
  return { draft: result.structured_output == null && !text.startsWith('{') && !text.startsWith('[') && !fenced ? text : '' };
}

export function antigravitySession({workspace, assignment, effort, onClaim, onSubmit, onEvent, cadence}) {
  if (!assignment || !onClaim || !onSubmit) throw Error('Antigravity requires a Coact execution contract');
  const path = assignment.response_path;
  const schema = { type: 'object', properties: {
    decision: {type:'string', enum:['request_review','blocked']},
    summary: {type:'string'},
    ...(path ? {document:{type:'string'}, use_previous_reply:{type:'boolean'}} : {})
  }, required:['decision','summary'] };
  const receipt = 'Return a JSON object {"decision":"request_review","summary":"changes, tests and limitations"} only when complete. ' +
    'If blocked, return {"decision":"blocked","summary":"specific blocker"}. Stop all commands before answering. No further edits.';
  const prompt = [
    'You are an Antigravity executor in a Coact task. The leader will independently review your changes.',
    'Use native tools only inside this isolated working directory. Respect AGENTS.md, preserve existing work and write only the listed paths.',
    'Do not call other agents, Coact MCP, global tools or external services. Never change permissions, publish, commit or edit the original checkout.',
    'Complete and verify the contract. Keep the summary under 3000 characters. Never include credentials.',
    JSON.stringify(assignment),
    path ? 'For this document task, put the complete document in the JSON field "document". Coact will save it as ' + path + '. Do not also write the file.'
      : 'Make the actual changes in your workspace. A description alone does not deliver a file.',
    receipt
  ].join('\n');
  const args = ['--no-server','--disable-slash-commands','--mode','accept-edits',
    '--input-format','stream-json','--output-format','stream-json','--json-schema',JSON.stringify(schema)];
  if (effort) args.push('--effort',effort);
  let session, ended = false, error, lastProgress = 0, turn = 1, previous = '', initialized = false;
  const counts = Object.create(null);
  function stop(reason) {
    ended = true;
    error = reason;
    return { done:true };
  }
  function clarify(problem, draft) {
    if (turn === 2) return stop('Antigravity 补交后仍未提交验收，' + problem + '。已停止自动追问，请检查回复和工作区。');
    previous = path && draft && draft.length <= 32000 ? draft : '';
    const instruction = problem + '。请沿用上一轮结果，不重复分析或验证。' +
      (path ? '无需调用工具。请在 document 字段返回完整正文，由 Coact 保存。' : '若尚未完成文件修改，请先完成。') +
      (previous ? '若上一轮回复就是完整正文，直接设置 use_previous_reply=true 并省略 document。' : '') +
      '\n' + receipt;
    onEvent({type:'handoff.followup', turn:2, message:instruction});
    turn++;
    initialized = false;
    return { next:message(instruction) };
  }
  return {
    args, stdin:message(prompt),
    observe(event) {
      if (ended) return stop(error || 'Unexpected event after Antigravity result');
      if (event.event === 'init') {
        if (initialized || typeof event.conversation_id !== 'string' || !event.conversation_id ||
            (session && session !== event.conversation_id) || !event.init?.cwd ||
            realpathSync(event.init.cwd) !== realpathSync(workspace))
          throw Error('Antigravity did not confirm the assigned workspace');
        initialized = true;
        if (!session) {
          onClaim();
          session = event.conversation_id;
          onEvent({type:'adapter.connected',session_id:session});
        }
      } else if (event.event === 'step_update' && session) {
        const step = event.step_update;
        if (step?.state !== 'DONE' || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.step_type || '')) return;
        const key = step.step_type === 'tool' && /^[a-zA-Z0-9_-]{1,64}$/.test(step.tool_name || '') ? step.tool_name : step.step_type;
        counts[key] = (counts[key] || 0) + 1;
        if (Date.now()-lastProgress >= cadence) {
          lastProgress = Date.now();
          onEvent({type:'adapter.native_progress',tool_counts:{...counts},source:'Antigravity completed steps'});
        }
      } else if (event.event === 'result') {
        const result = event.result;
        if (result?.status !== 'SUCCESS' || result.error) {
          return stop(/authentica|login|log in|sign in/i.test(result?.error || '') ?
            'Antigravity CLI 需要登录，请在终端运行 agy login' : 'Antigravity CLI 未成功完成，请检查权限和 CLI 状态');
        }
        if (!session || result.conversation_id !== session) throw Error('Antigravity result does not match this session');
        onEvent({type:'adapter.native_summary',turn,tool_counts:{...counts},source:'Antigravity completed steps'});
        const {fields, draft} = decode(result);
        const summary = typeof fields?.summary === 'string' ? fields.summary.trim() : '';
        const decision = fields?.decision;
        const body = typeof fields?.document === 'string' ? fields.document : '';
        const reply = draft || [summary,body].filter(Boolean).join('\n\n') ||
          (typeof result.response === 'string' ? result.response : '');
        // Record only the user-facing final reply. Never persist step text or raw streams.
        onEvent({type:'handoff.reply',turn,message:reply.slice(0,32000),truncated:reply.length>32000,
          decision:['request_review','blocked'].includes(decision) ? decision : 'missing'});
        if (decision === 'blocked') return stop('Antigravity 明确报告受阻，未提交验收' + (summary ? '：'+summary.slice(0,500) : ''));
        if (decision !== 'request_review' || !summary || summary.length > 4000)
          return clarify('缺少有效的 request_review 决定或提交摘要', draft);
        const document = path && (body.trim() ? body : fields.use_previous_reply === true ? previous : '');
        const resultOfSubmit = onSubmit(summary, document || undefined);
        if (resultOfSubmit?.status === 'missing_artifact') return clarify('未找到约定的文件变更');
        return stop();
      }
    },
    failure() { return error || (!ended ? 'Antigravity exited without a structured result (turn ' + turn + ')' : ''); }
  };
}
