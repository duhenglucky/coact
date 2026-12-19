import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {compactAssignment,compactVerification,textPage,commandDiagnostic} from '../src/runtime/context.mjs';
import {codexEnvironment} from '../src/runtime/native-env.mjs';
import {Engine} from '../src/runtime/engine.mjs';import {copySnapshot} from '../src/runtime/files.mjs';

const leader={role:'leader',agent:'codex',session:'repair-tests'};
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'coact-context-')),workspace=join(root,'project');mkdirSync(workspace);writeFileSync(join(workspace,'value.mjs'),'export const value=1;');
 const engine=new Engine({dataRoot:join(root,'data'),adapters:{available:()=>true}});engine.tick=async()=>{};
 t.after(()=>{engine.ledger.close();rmSync(root,{recursive:true,force:true});});
 const created=engine.start({workspace,objective:'Repair',request_key:'one',writable_paths:['value.mjs'],acceptance_criteria:['value is two']},leader);
 const run=engine.ledger.read(created.id),task=run.tasks[0];task.workspace=join(run.directory,'worker');task.base=copySnapshot(run.staging,task.workspace);task.state='launching';task.attempt='attempt';engine.ledger.save(run);
 const token=engine.ledger.issue(run.id,task.id,'attempt','executor','claude-code'),cap=engine.ledger.authorize(token);return{engine,run,task,cap,token};
}
function readAll(engine,cap,section,extra={}){let content='',offset=0,p;do{p=engine.context(cap,{section,...extra,offset,limit:30000});assert.ok(Buffer.byteLength(p.content)<=30000);content+=p.content;offset=p.next_offset;}while(offset!==null);return JSON.parse(content);}

test('oversized assignment preserves latest rework FIRST, bounds UTF-8 response, and omits historical output',()=>{
 const task={id:'t',objective:'目标'.repeat(10000),criteria:Array(20).fill('验收'.repeat(10000)),writable_paths:Array(100).fill('路径'.repeat(200)),
  verification_commands:Array(20).fill(['node','x'.repeat(10000)]),reviews:[{decision:'changes_requested',notes:'REPRO: unknown parent must need attention. '+'修复'.repeat(10000)}],
  reports:Array.from({length:30},(_,i)=>({id:String(i),argv:['node'],stdout:'PRIVATE-REPORT'.repeat(10000),code:1}))};
 const result=compactAssignment({task,run:{},role:'executor',files:Array(10000).fill('目录'.repeat(1000))}),json=JSON.stringify(result);
 assert.ok(Buffer.byteLength(json)<=12000);assert.ok(json.indexOf('REPRO')<json.indexOf('objective'));assert.match(result.previous_reviews[0].notes,/unknown parent/);
 assert.equal(result.previous_reviews[0].notes_truncated,true);assert.equal(result.contract_truncated,true);assert.ok(!json.includes('PRIVATE-REPORT'));
 const escaped={...task,objective:'\"'.repeat(10000),criteria:Array(20).fill('\"'.repeat(10000)),writable_paths:Array(20).fill('\"'.repeat(10000)),reviews:[{decision:'changes_requested',notes:'REPRO '+ '\"'.repeat(10000)}]};
 assert.ok(Buffer.byteLength(JSON.stringify(compactAssignment({task:escaped,run:{},role:'executor',files:Array(100).fill('\"'.repeat(10000))})))<=12000);
});
test('bounded pages reconstruct full Unicode source without losing offsets',()=>{
 const text=JSON.stringify({notes:'修复😀'.repeat(10000)});let all='',offset=0,p;do{p=textPage(text,{offset,limit:30000});assert.ok(Buffer.byteLength(p.content)<=30000);all+=p.content;offset=p.next_offset;}while(offset!==null);assert.equal(all,text);
});
test('worker can retrieve complete review and report pages, but not another report or stale assignment',t=>{
 const {engine,run,task,cap}=fixture(t);const r=engine.ledger.read(run.id);r.tasks[0].reviews=[{decision:'changes_requested',notes:'repair this '.repeat(4000)}];r.tasks[0].reports=[{id:'report-one',stdout:'output'.repeat(20000),code:1}];engine.ledger.save(r);
 const small=engine.claim(cap);assert.ok(Buffer.byteLength(JSON.stringify(small))<12000);assert.equal(small.verification_reports[0].stdout,undefined);
 assert.equal(readAll(engine,cap,'reviews')[0].notes,r.tasks[0].reviews[0].notes);assert.equal(readAll(engine,cap,'reports',{report_id:'report-one'}).stdout,r.tasks[0].reports[0].stdout);
 assert.throws(()=>engine.context(cap,{section:'reports',report_id:'other'}),/Unknown verification/);assert.throws(()=>engine.context({...cap,attempt:'old'},{section:'reviews'}),/not active/);
});
test('large verification output stays small on the worker wire and has an explicit full-report reference',()=>{
 const result=compactVerification({id:'r',code:1,status:'completed',stdout:'A'.repeat(1000000),stderr:'B'.repeat(1000000)});
 assert.ok(Buffer.byteLength(JSON.stringify(result))<6000);assert.equal(result.output_more,true);assert.equal(result.details.report_id,'r');
 assert.match(compactVerification({code:1,stderr:'prefix '+ 'x'.repeat(10000)+' FINAL_ERROR'}).stderr,/FINAL_ERROR$/);
 const pending=compactVerification({executed:false,approval_required:{id:'a',status:'pending',operation:{command:['x'.repeat(100000)]}}});assert.ok(Buffer.byteLength(JSON.stringify(pending))<1000);assert.equal(pending.approval_required.id,'a');
 assert.equal(compactVerification({already_executed:true,approval_id:'used'}).already_executed,true);assert.equal(compactVerification({code:-1,error:'missing binary'}).error,'missing binary');assert.equal(compactVerification({code:null,signal:'SIGTERM'}).signal,'SIGTERM');
 assert.equal(commandDiagnostic({code:1,stderr:"Error: EPERM: operation not permitted, mkdtemp '/tmp/x'"}).failure_kind,'sandbox_environment');
 assert.equal(commandDiagnostic({code:1,stderr:'Error: listen EPERM: operation not permitted'}).failure_kind,'sandbox_environment');
 assert.equal(commandDiagnostic({code:1,stderr:'AssertionError: wrong output'}).failure_kind,'command_failed');assert.deepEqual(commandDiagnostic({code:0,stdout:'EPERM'}),{});
});

test('generated-file metadata stays progressive and source rejection preserves the real process result',()=>{
 const source_validation={mode:'frozen-input',changes:[{path:'src/value.mjs',kind:'content'}],
  new_files:Array.from({length:1000},(_,i)=>({path:'generated/'+i+'.js',type:'file',bytes:100})),new_files_count:1000,
  metadata_changes:Array.from({length:1000},(_,i)=>({path:'fixtures/'+i+'.sh',kind:'mode',before:420,after:493})),metadata_changes_count:1000};
 const result=compactVerification({id:'generated-report',code:-1,process_exit_code:0,evidence_status:'rejected',source_validation});
 assert.equal(result.process_exit_code,0);assert.equal(result.source_validation.new_files.length,5);
 assert.equal(result.source_validation.new_files_count,1000);assert.ok(Buffer.byteLength(JSON.stringify(result))<6000);
 assert.equal(result.source_validation.metadata_changes.length,3);assert.equal(result.source_validation.metadata_changes_count,1000);
 assert.match(result.next_action,/Evidence rejected/);
 assert.equal(commandDiagnostic({code:-1,evidence_status:'rejected',source_validation}).failure_kind,'verification_integrity');
});
test('revising verification validates first, revokes old attempt and preserves the audit trail',async t=>{
 const {engine,run,task,cap,token}=fixture(t);engine.claim(cap);
 await assert.rejects(engine.control({run_id:run.id,task_id:task.id,action:'revise',verification_commands:[[]]},leader),/command/);
 assert.equal(engine.ledger.read(run.id).tasks[0].contract_revision,1);
 await engine.control({run_id:run.id,task_id:task.id,action:'revise',verification_commands:[['node','--check','value.mjs']],reason:'sandbox compatible check'},leader);
 const updated=engine.ledger.read(run.id);assert.equal(updated.tasks[0].contract_revision,2);assert.deepEqual(updated.tasks[0].verification_commands,[['node','--check','value.mjs']]);assert.throws(()=>engine.ledger.authorize(token),/revoked/);
 assert.ok(engine.ledger.events(run.id).some(e=>e.type==='task.contract_changed'));
});
test('final verification plan revision invalidates overall request and reviewer capability',async t=>{
 const {engine,run}=fixture(t);const r=engine.ledger.read(run.id);r.status='review_requested';r.request_id='request';r.artifact={digest:'old'};engine.ledger.save(r);
 const token=engine.ledger.issue(run.id,'$run','request','reviewer','codex');
 await engine.control({run_id:run.id,action:'revise',verification_commands:[['node','--check','value.mjs']],reason:'compatible final checks'},leader);
 const updated=engine.ledger.read(run.id);assert.equal(updated.contract_revision,2);assert.equal(updated.request_id,null);assert.equal(updated.artifact,null);assert.deepEqual(updated.final_commands,[['node','--check','value.mjs']]);assert.throws(()=>engine.ledger.authorize(token),/revoked/);
});
const proxy=`<dictionary> {\n HTTPEnable : 1\n HTTPPort : 7897\n HTTPProxy : 127.0.0.1\n HTTPSEnable : 1\n HTTPSPort : 7897\n HTTPSProxy : 127.0.0.1\n}`;
test('Codex child mirrors existing macOS proxy only when no explicit proxy override exists',()=>{
 const original={PATH:'/bin'},result=codexEnvironment(original,'darwin',()=>proxy);assert.equal(result.HTTPS_PROXY,'http://127.0.0.1:7897');assert.match(result.NO_PROXY,/localhost/);assert.equal(original.HTTPS_PROXY,undefined);
 const explicit={HTTPS_PROXY:'http://existing:8080',NO_PROXY:'private'};assert.deepEqual(codexEnvironment(explicit,'darwin',()=>{throw Error('must not inspect');}),explicit);
 assert.deepEqual(codexEnvironment({NO_PROXY:'*'},'darwin',()=>proxy),{NO_PROXY:'*'});assert.deepEqual(codexEnvironment(original,'linux',()=>proxy),original);
 assert.deepEqual(codexEnvironment(original,'darwin',()=>proxy.replace('HTTPSPort : 7897','HTTPSPort : 99999').replace('HTTPEnable : 1','HTTPEnable : 0')),original);
});

test('Codex keeps the MCP orchestrator enabled while native execution and unrelated features stay disabled',async()=>{
 const {restrictedCodexFeatures}=await import('../src/runtime/adapters.mjs');const flags=restrictedCodexFeatures();
 assert.ok(flags.includes('web_search="disabled"'));assert.ok(flags.includes('features.goals=false'));assert.ok(flags.includes('features.skip_host_skill_discovery=true'));assert.ok(flags.includes('features.code_mode_host=true'));assert.ok(!flags.includes('features.code_mode_host=false'));
 for(const name of ['shell_tool','plugins','apps','hooks','multi_agent','browser_use','computer_use','in_app_browser','image_generation','view_image'])assert.ok(flags.includes(`features.${name}=false`));
});

test('real worker verification reports sandbox incompatibility and retains complete evidence by ID',async t=>{
 const {engine,run,cap}=fixture(t);engine.claim(cap);
 const {sandboxAvailable}=await import('../src/runtime/commands.mjs');if(!sandboxAvailable(engine.ledger.read(run.id).tasks[0].workspace)){t.skip('Verified platform sandbox unavailable');return;}
 let result=await engine.workerVerify(cap,{command:[process.execPath,'-e',"require('node:net').createServer().listen(0,'127.0.0.1')"],request_key:'blocked-listener'});
 while(result.status==='running'){await new Promise(r=>setTimeout(r,20));result=await engine.workerVerify(cap,{command_id:result.command_id});}
 assert.equal(result.code,1);assert.equal(result.failure_kind,'sandbox_environment');assert.match(result.guidance,/Local listening services/);
 const full=readAll(engine,cap,'reports',{report_id:result.id});assert.match(full.stderr,/listen EPERM/);assert.equal(full.failure_kind,'sandbox_environment');
});
