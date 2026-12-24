import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installAntigravity } from '../scripts/install-antigravity.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { antigravitySession } from '../src/runtime/antigravity.mjs';
import { Adapters } from '../src/runtime/adapters.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { waitForAction } from '../src/runtime/wait.mjs';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-antigravity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function installation(t) {
  const home = temporary(t), dataRoot = join(home, 'data'), directory = join(dataRoot, 'runtime', 'fixture');
  const runtime = { directory, server: agent => ({ type: 'stdio', command: process.execPath,
    args: [join(directory, 'src/runtime/host.mjs')], cwd: directory, tool_timeout_sec: 1800,
    env: { COACT_DATA_DIR: dataRoot, COACT_HOST_AGENT: agent, COACT_HOST_WAIT_MODE: 'event', COACT_HOST_TOOL_TIMEOUT_MS: '1800000' } }) };
  const config = join(home, '.gemini/config/mcp_config.json'); mkdirSync(join(home, '.gemini/config'), { recursive: true });
  return { home, dataRoot, runtime, config };
}
test('Antigravity installation merges public MCP config, backs it up and can upgrade itself', t => {
  const f = installation(t);
  const original = { mcpServers: { other: { command: 'fixture', env: { value: 'preserve' } } }, preference: 'preserve' };
  writeFileSync(f.config, JSON.stringify(original));
  const receipt = installAntigravity(f), merged = JSON.parse(readFileSync(f.config));
  assert.deepEqual(merged.mcpServers.other, original.mcpServers.other);
  assert.equal(merged.preference, original.preference);
  assert.deepEqual(JSON.parse(readFileSync(receipt.backup)), original);
  assert.equal(merged.mcpServers.coact.env.COACT_HOST_AGENT, 'antigravity');
  assert.equal(merged.mcpServers.coact.timeoutSeconds, 1800);
  assert.equal(merged.mcpServers.coact.tool_timeout_sec, undefined);
  assert.match(readFileSync(receipt.skill, 'utf8'), /Antigravity/);
  assert.equal(installAntigravity(f).installed, true);
});
test('Antigravity installation accepts empty config and preserves invalid or unrelated existing config', t => {
  for (const content of ['', '{invalid', 'null', '{"mcpServers":[]}', '{"mcpServers":{"coact":{"command":"other"}}}']) {
    const f = installation(t); writeFileSync(f.config, content);
    if (!content) { assert.equal(installAntigravity(f).installed, true); continue; }
    assert.throws(() => installAntigravity(f));
    assert.equal(readFileSync(f.config, 'utf8'), content);
  }
});
function override(t, key, value) {
  const original = process.env[key];
  process.env[key] = value;
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
}

test('Missing agy preserves Antigravity leadership without dispatch or managed review', t => {
  override(t, 'COACT_ANTIGRAVITY_PATH', join(temporary(t), 'missing'));
  const adapters = new Adapters(), cap = adapters.probe('antigravity');
  assert.equal(cap.status, 'leader_only'); assert.equal(cap.automatic, false);
  assert.equal(adapters.available('antigravity'), false);
  assert.equal(cap.managed_review, false);
  assert.match(cap.reason, /agy/);
});

test('Antigravity leads two executors, receives handoffs, independently verifies and delivers the combined result', async t => {
  const root = temporary(t), workspace = join(root, 'project'), dataRoot = join(root, 'data');
  mkdirSync(workspace); writeFileSync(join(workspace, 'seed.txt'), 'baseline');
  const engine = new Engine({ dataRoot, adapters: { available: agent => ['codex', 'claude-code'].includes(agent) } });
  engine.tick = async () => {}; t.after(() => engine.ledger.close());
  const leader = { role: 'leader', agent: 'antigravity', session: 'original-antigravity-chat' };
  setProjectPermissions(workspace, { full_access: true, expected_revision: 0 }, dataRoot);
  const input = { workspace, objective: 'Two isolated modules', request_key: 'antigravity-two', delivery: 'patch',
    tasks: ['codex', 'claude-code'].map((executor, index) => ({ key: 'module-' + index, executor,
      execution_mode: 'coact_proxy', objective: 'Write module ' + index, writable_paths: ['module-' + index + '.mjs'],
      acceptance_criteria: ['exports the correct value'] })) };
  assert.throws(() => engine.start({ ...input, background_review: true }, leader), /original chat/);
  const created = engine.start(input, leader);
  await assert.rejects(engine.control({ run_id: created.id, action: 'background', background_review: true }, leader), /original chat/);
  assert.equal(engine.start(input, leader).id, created.id, 'uncertain start retries never create more tasks');
  const attempts = [];
  for (const item of created.tasks) {
    const run = engine.ledger.read(created.id), task = engine.task(run, item.id);
    task.workspace = join(run.directory, task.id); task.base = copySnapshot(run.staging, task.workspace);
    task.attempt = task.id + '-attempt'; task.state = 'launching'; engine.ledger.save(run);
    const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
    engine.claim(cap); attempts.push(cap);
  }
  assert.equal(engine.ledger.read(created.id).tasks.filter(t => t.state === 'running').length, 2);
  for (const [index, cap] of attempts.entries()) {
    engine.write(cap, { path: 'module-' + index + '.mjs', content: 'export const value = ' + index + ';\n' });
    engine.submit(cap, { summary: 'Module ' + index + ' ready for independent review' });
  }
  await reviewModules(engine, created, leader);
});

async function reviewModules(engine, created, leader) {
  const pending = await waitForAction(engine, { run_id: created.id, wait_ms: 0 }, leader);
  assert.equal(pending.actions.filter(action => action.action === 'begin_review').length, 2);
  for (const task of engine.ledger.read(created.id).tasks) {
    const ref = { run_id: created.id, task_id: task.id, request_id: task.request_id, artifact_hash: task.artifacts.at(-1).digest };
    const index = task.id.endsWith('0') ? 0 : 1;
    const file = engine.artifact({ ...ref, path: 'module-' + index + '.mjs' }, leader);
    assert.match(file.content, /export const value/);
    await engine.review({ ...ref, action: 'begin' }, leader);
    let report = await engine.execute(created.id, task.id, { command: [process.execPath, '--input-type=module', '-e',
      'import assert from "node:assert/strict"; import {value} from "./module-' + index + '.mjs"; assert.equal(value,' + index + ');'] }, leader);
    while (report.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 20));
      report = await engine.execute(created.id, task.id, { command_id: report.command_id }, leader);
    }
    assert.equal(report.code, 0); assert.equal(report.identity.agent, leader.agent);
    await engine.review({ ...ref, action: 'accept', notes: 'Read source and independently ran its assertion', evidence: [report.id] }, leader);
  }
  await Engine.prototype.tick.call(engine);
  const run = engine.ledger.read(created.id);
  assert.equal(run.status, 'review_requested'); assert.equal(run.leader, leader.agent);
  const ref = { run_id: run.id, request_id: run.request_id, artifact_hash: run.artifact.digest };
  await engine.review({ ...ref, action: 'begin' }, leader);
  let report = await engine.execute(run.id, undefined, { command: [process.execPath, '--input-type=module', '-e',
    'import assert from "node:assert/strict"; import {value as a} from "./module-0.mjs"; import {value as b} from "./module-1.mjs"; assert.equal(a+b,1);'] }, leader);
  while (report.status === 'running') {
    await new Promise(resolve => setTimeout(resolve, 20));
    report = await engine.execute(run.id, undefined, { command_id: report.command_id }, leader);
  }
  assert.equal(report.code, 0);
  await engine.review({ ...ref, action: 'accept', notes: 'Independently checked both combined modules', evidence: [report.id] }, leader);
  for (let i = 0; i < 100 && engine.ledger.read(run.id).status !== 'completed'; i++) {
    await Engine.prototype.tick.call(engine); await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(engine.ledger.read(run.id).status, 'completed');
}
for (const mode of ['native','coact_proxy']) test('Codex dispatches agy and Claude (' + mode + ') concurrently and independently reviews both', async t => {
  const root = mkdtempSync(join(tmpdir(),'coact-agy-')), workspace = join(root, 'project'), dataRoot = join(root, 'data');
  mkdirSync(workspace); writeFileSync(join(workspace,'seed.txt'),'baseline');
  const go = join(root,'go'), ready = join(root,'ready'), fixture = join(root,'agent');
  // Keep both real processes alive until the test confirms concurrent claims.
  writeFileSync(fixture, `#!/usr/bin/env node
const fs = require('node:fs'), assert = require('node:assert/strict'), args = process.argv.slice(2);
if (args.includes('--version')) { console.log('fixture'); process.exit(0); }
if (args.includes('--help')) { console.error('--json-schema --input-format --output-format --no-server --disable-slash-commands --mode'); process.exit(0); }
const emit = value => console.log(JSON.stringify(value));
const agy = args.includes('--json-schema');
require('node:readline').createInterface({input:process.stdin}).once('line',input=>{
if (agy) {
  assert.equal(args.includes('--dangerously-skip-permissions'),false);
  assert.equal(args[args.indexOf('--mode')+1],'accept-edits');
  assert.equal(args[args.indexOf('--input-format')+1],'stream-json');
  assert.equal(process.env.COACT_WORKER_TOKEN,undefined);
  const event = JSON.parse(input);
  assert.equal(event.event,'user');
  assert.ok(event.message.content.includes('module-0.mjs'));
  emit({event:'init',conversation_id:'agy1',init:{cwd:process.cwd()}});
  emit({event:'step_update',step_update:{state:'DONE',step_type:'READ_FILE'}});
} else {
  if (${mode === 'native'}) fs.writeFileSync('module-1.mjs','export const value = 1;');
  fs.writeFileSync(${JSON.stringify(ready)},'1');
}
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(go)})) return;
  clearInterval(timer);
  if (!agy) return;
  fs.writeFileSync('module-0.mjs','export const value = 0;');
  emit({event:'result',result:{conversation_id:'agy1',status:'SUCCESS',
    structured_output:{decision:'request_review',summary:'Module zero ready'},
    usage:{input_tokens:123,cache_read_tokens:95,output_tokens:40,thinking_tokens:20}}});
},20);
});
`, {mode:0o755});
  for (const key of ['COACT_ANTIGRAVITY_PATH','COACT_CLAUDE_PATH']) override(t,key,fixture);
  const adapters = new Adapters(), launch = adapters.launch.bind(adapters);
  let claudeToken;
  adapters.launch = options => {
    if (options.agent === 'claude-code') claudeToken = options.token;
    return launch(options);
  };
  const engine = new Engine({dataRoot, adapters});
  engine.tick = async () => {};
  t.after(async () => {
    writeFileSync(go,'1');
    for (let i=0; i<100 && engine.children.size; i++) await new Promise(resolve => setTimeout(resolve,20));
    engine.ledger.close();
    rmSync(root,{recursive:true,force:true});
  });
  const leader = { role:'leader', agent:'codex', session:'original-codex-chat' };
  const plan = { workspace, request_key:'codex-two', objective:'Two isolated modules', delivery:'patch', max_parallel:2,
    tasks:['antigravity','claude-code'].map((executor,index) => ({key:'module-'+index,executor,
      ...(index ? {execution_mode:mode} : {}),objective:'Write module '+index,
      writable_paths:['module-'+index+'.mjs'],acceptance_criteria:['exports the correct value']})) };
  assert.throws(() => engine.start({...plan,execution_mode:'coact_proxy'},leader), /requires execution_mode=native/);
  const created = engine.start(plan,leader);
  const tasks = () => engine.ledger.read(created.id).tasks;
  const until = async predicate => {
    for (let i=0;i<160;i++) {
      await Engine.prototype.tick.call(engine);
      if (predicate()) return;
      if (tasks().some(task => task.state === 'attention')) break;
      await new Promise(resolve => setTimeout(resolve,25));
    }
    assert.fail(JSON.stringify(tasks().map(({id,state,error,execution_blocker})=>({id,state,error,execution_blocker}))));
  };
  await until(() => tasks()[0].execution_blocker === 'native_requires_project_full_access');
  assert.equal(tasks()[0].worker,null);
  if (mode === 'native') assert.equal(engine.children.size,0);
  setProjectPermissions(workspace,{full_access:true,expected_revision:0},dataRoot);
  await until(() => tasks()[0].state === 'running' && existsSync(ready));
  const claude = engine.ledger.authorize(claudeToken);
  engine.claim(claude);
  assert.deepEqual(tasks().map(task=>task.state),['running','running']);
  assert.notEqual(tasks()[0].workspace,tasks()[1].workspace);
  if (mode === 'coact_proxy') engine.write(claude,{path:'module-1.mjs',content:'export const value = 1;'});
  engine.submit(claude,{summary:'Module one ready'});
  writeFileSync(go,'1');
  await until(() => tasks().every(task=>task.state === 'review_requested') && !engine.children.size);
  assert.equal(tasks()[0].artifacts.at(-1).summary,'Module zero ready');
  await reviewModules(engine,created,leader);
  assert.equal(existsSync(join(workspace,'module-0.mjs')),false);
});
test('Antigravity cannot hand off an unconfirmed, failed or mismatched result', t => {
  const workspace = temporary(t);
  let submissions = 0;
  const create = () => antigravitySession({workspace,assignment:{},onClaim(){},onEvent(){},onSubmit(){submissions++;}});
  const init = {event:'init',conversation_id:'a',init:{cwd:workspace}};
  const result = {status:'SUCCESS', conversation_id:'a', structured_output:{decision:'request_review', summary:'ready'}};
  const failed = create();
  failed.observe({event:'result',result:{status:'ERROR',error:'authentication failed'}});
  assert.match(failed.failure(),/agy login/);
  assert.match(create().failure(),/without a structured result/);
  assert.throws(()=>create().observe({...init,init:{cwd:tmpdir()}}), /workspace/);
  const mismatch = create();
  mismatch.observe(init);
  assert.throws(()=>mismatch.observe({event:'result',result:{...result,conversation_id:'b'}}),/match/);
  for (const structured_output of [undefined,{decision:'blocked',summary:'no access'}]) {
    const session = create();
    session.observe(init);
    const answer = {event:'result',result:{...result,structured_output}};
    const action = session.observe(answer);
    if (!structured_output) {
      assert.ok(action.next);
      assert.equal(session.observe(answer).done,true);
    } else assert.equal(action.done,true);
    assert.match(session.failure(),/未提交验收/);
  }
  assert.equal(submissions,0);
});

for (const scenario of ['confirm draft','empty twice','blocked','new document','preserve existing','exit nonzero']) {
  test('Antigravity stream handoff: '+scenario, async t => {
    const root = mkdtempSync(join(tmpdir(),'coact-stream-'));
    const workspace = join(root,'project'), dataRoot = join(root,'data'), bin = join(root,'agy');
    mkdirSync(workspace);
    writeFileSync(join(workspace,'seed.txt'),'baseline');
    if (scenario === 'preserve existing') writeFileSync(join(workspace,'review.md'),'original');
    writeFileSync(bin,`#!/usr/bin/env node
const assert = require('node:assert/strict');
if (process.argv.includes('--version')) {console.log('fixture'); process.exit(0);}
if (process.argv.includes('--help')) {console.log('--json-schema --input-format --output-format --no-server --disable-slash-commands --mode'); process.exit(0);}
const scenario = ${JSON.stringify(scenario)};
let round = 0;
const emit = event => console.log(JSON.stringify(event));
const conversation_id = 'one-session';
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const prompt = JSON.parse(line).message.content;
  assert.ok(++round <= 2);
  if (round === 1) {
    emit({event:'init',conversation_id,init:{cwd:process.cwd()}});
    emit({event:'step_update',step_update:{state:'DONE',step_type:'read_file',text_delta:'PRIVATE_STEP'}});
  } else assert.ok(prompt.includes('request_review'));
  const receipt = {decision:'request_review',summary:'Reviewed'};
  let result = {structured_output:receipt};
  if (scenario === 'confirm draft') result = round === 1 ? {response:'管道静默不能证明进程卡住。'}
    : {response:JSON.stringify({...receipt,use_previous_reply:true})};
  if (scenario === 'blocked') result = {structured_output:{decision:'blocked',summary:'permission denied'}};
  if (['new document','exit nonzero','preserve existing'].includes(scenario)) receipt.document = 'New text';
  if (scenario === 'exit nonzero') process.exitCode = 5;
  emit({event:'result',result:{conversation_id,status:'SUCCESS',usage:{input_tokens:round*10,output_tokens:round},...result}});
});`,{mode:0o755});
    override(t,'COACT_ANTIGRAVITY_PATH',bin);
    const engine = new Engine({dataRoot,adapters:new Adapters()});
    engine.tick = async () => {};
    t.after(async () => {
      for (const child of engine.children.values()) child.child?.kill();
      for (let i=0;i<100 && engine.children.size;i++) await new Promise(r=>setTimeout(r,20));
      engine.ledger.close();
      rmSync(root,{recursive:true,force:true});
    });
    const leader={role:'leader',agent:'codex',session:'test'};
    setProjectPermissions(workspace,{full_access:true,expected_revision:0},dataRoot);
    const {id}=engine.start({workspace,request_key:scenario,executor:'antigravity',delivery:'patch',
      objective:'review',writable_paths:['review.md'],acceptance_criteria:['provide review']},leader);
    for (let i=0;i<250;i++) {
      await Engine.prototype.tick.call(engine);
      if (!engine.children.size && ['failed','review_requested','attention'].includes(engine.ledger.read(id).tasks[0].state)) break;
      await new Promise(r=>setTimeout(r,20));
    }
    const run=engine.ledger.read(id), task=run.tasks[0];
    const events=engine.ledger.events(id);
    const ofType=type=>events.filter(e=>e.type===type);
    const turns=['confirm draft','empty twice','preserve existing'].includes(scenario)?2:1;
    assert.equal(ofType('session.started').length,1);
    assert.equal(ofType('handoff.reply').length,turns,run.last_error);
    assert.equal(ofType('handoff.followup').length,turns-1);
    assert.ok(!JSON.stringify(events).includes('PRIVATE_STEP'));
    assert.equal(ofType('adapter.usage').at(-1).payload.usage.totals.input_tokens,turns===2?30:10);
    if (scenario === 'confirm draft' || scenario === 'new document') {
      assert.equal(task.state,'review_requested',run.last_error);
      assert.equal(ofType('review.requested').length,1);
      const value=engine.artifact({run_id:id,task_id:task.id,request_id:task.request_id,
        artifact_hash:task.artifacts.at(-1).digest,path:'review.md'},leader);
      assert.equal(value.content,scenario==='confirm draft'?'管道静默不能证明进程卡住。':'New text');
      assert.equal(task.reviews.length,0);
    } else {
      assert.equal(task.state,'failed');
      assert.equal(task.artifacts.length,0);
      assert.equal(ofType('review.requested').length,0);
    }
    if (scenario==='preserve existing') assert.equal(readFileSync(join(task.workspace,'review.md'),'utf8'),'original');
    else assert.equal(existsSync(join(workspace,'review.md')),false);
  });
}
