import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { copySnapshot, manifest, manifestHash } from '../src/runtime/files.mjs';
import { prepareDevelopment, dependencyContract } from '../src/runtime/development.mjs';
import { runVerificationCommand } from '../src/runtime/verification-command.mjs';
import { compactVerification } from '../src/runtime/context.mjs';
import { executable } from '../src/runtime/commands.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';

function fixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'coact-frozen-deps-'))),project=join(root,'project'),workspace=join(root,'submitted');
  mkdirSync(project);writeFileSync(join(project,'package.json'),'{"name":"frozen-fixture","packageManager":"pnpm@10.33.0"}');
  writeFileSync(join(project,'pnpm-lock.yaml'),'frozen version\n');writeFileSync(join(project,'source.cjs'),'module.exports=1;');
  copySnapshot(project,workspace);
  const tool=join(root,'tool');mkdirSync(join(tool,'bin'),{recursive:true});
  writeFileSync(join(tool,'package.json'),'{"name":"pnpm","version":"10.33.0"}');
  const pnpm=join(tool,'bin/pnpm.cjs');
  const setInstaller=code=>writeFileSync(pnpm,'#!/usr/bin/env node\n'+code,{mode:0o755});
  setInstaller("throw Error('No installer configured')");
  const hostPermissions={workspace:project,full_access:true,revision:1};
  const settings={dependencies:'copy',pnpm,outputs:['dist'],fixture_paths:[]};
  const prepare=()=>prepareDevelopment({project,workspace,directory:join(root,'environments'),settings,hostPermissions});
  const verify=async(environment,program)=>{
    const directory=join(root,'command-'+Math.random());mkdirSync(directory);
    return runVerificationCommand({environment,cwd:environment.workspace,argv:[process.execPath,'-e',program],
      project,host_permissions:hostPermissions,policy:{version:1,backend:'trusted-native',network:true},
      options:{extraPath:[dirname(environment.pnpm)]}},directory,{fullAccessRunner:true});
  };
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {root,project,workspace,settings,hostPermissions,prepare,verify,setInstaller,pnpm};
}

test('cached dependencies belong to the frozen source and remain usable after main changes or removes its installation',async t=>{
  const f=fixture(t);mkdirSync(join(f.project,'node_modules/lib'),{recursive:true});
  writeFileSync(join(f.project,'node_modules/lib/index.js'),'module.exports=41;');
  const environment=f.prepare(),contract=environment.dependency_contract;
  writeFileSync(join(f.project,'package.json'),'{"name":"new-main","dependencies":{"new-package":"9.0.0"}}');
  rmSync(join(f.project,'node_modules'),{recursive:true});
  const reused=f.prepare();assert.equal(reused.workspace,environment.workspace);assert.equal(reused.dependency_contract,contract);
  const report=await f.verify(reused,"require('node:assert/strict').equal(require('lib'),41)");
  assert.equal(report.code,0,report.error||report.stderr);assert.equal(report.evidence_status,'valid');
  assert.equal(report.dependency_preparation,undefined);
});

test('offline preparation failure preserves the submission, reports environment failure and never runs the requested check',async t=>{
  const f=fixture(t);writeFileSync(join(f.project,'pnpm-lock.yaml'),'new main version\n');
  f.setInstaller("console.error('Missing package in offline store');process.exitCode=23");
  const before=manifestHash(manifest(f.workspace)),environment=f.prepare();
  assert.equal(environment.dependency_contract,dependencyContract(f.workspace));
  const report=await f.verify(environment,"require('node:fs').writeFileSync('requested-check-ran','bad')");
  assert.equal(report.executed,false);assert.equal(report.code,-1);assert.equal(report.process_exit_code,null);
  assert.equal(report.evidence_status,'not_executed');assert.equal(report.failure_kind,'dependency_environment');
  assert.equal(report.dependency_preparation.process_exit_code,23);assert.match(report.dependency_preparation.stderr,/Missing package/);
  assert.equal(existsSync(join(environment.workspace,'requested-check-ran')),false);
  assert.equal(manifestHash(manifest(f.workspace)),before);
  assert.equal(f.prepare().dependency_setup.status,'required');
  assert.match(compactVerification(report).next_action,/Verification did not run/);
  assert.ok(report.evidence.directory.endsWith('/dependency-evidence'));
});

test('an installer that modifies frozen input is rejected before the verification command runs',async t=>{
  const f=fixture(t);writeFileSync(join(f.project,'pnpm-lock.yaml'),'new main version\n');
  f.setInstaller("require('node:fs').writeFileSync('source.cjs','modified by setup')");
  const environment=f.prepare(),report=await f.verify(environment,"throw Error('must not run')");
  assert.equal(report.executed,false);assert.equal(report.evidence_status,'rejected');assert.equal(report.process_exit_code,null);
  assert.equal(report.dependency_preparation.process_exit_code,0);assert.equal(report.dependency_preparation.status,'rejected');
  assert.ok(report.source_validation.changes.some(c=>c.path==='source.cjs'));
  assert.equal(JSON.parse(readFileSync(join(dirname(environment.workspace),'environment.json'))).dependency_setup.status,'required');
});

test('an explicit frozen install can repair missing offline packages without changing source or pretending to run tests',async t=>{
  const f=fixture(t);writeFileSync(join(f.project,'pnpm-lock.yaml'),'new main version\n');
  f.setInstaller("if(process.argv.includes('--offline')){console.error('offline package missing');process.exitCode=23}else{const fs=require('node:fs');fs.mkdirSync('node_modules/lib',{recursive:true});fs.writeFileSync('node_modules/lib/index.js','module.exports=41;')}");
  const environment=f.prepare();
  const blocked=await f.verify(environment,"throw Error('must not run')");
  assert.equal(blocked.executed,false);assert.equal(blocked.failure_kind,'dependency_environment');
  const directory=join(f.root,'explicit-install');mkdirSync(directory);
  const installed=await runVerificationCommand({environment:f.prepare(),cwd:environment.workspace,
    argv:[environment.pnpm,'install','--frozen-lockfile','--ignore-scripts'],project:f.project,host_permissions:f.hostPermissions,
    policy:{version:1,backend:'trusted-native',network:true},options:{}},directory,{fullAccessRunner:true});
  assert.equal(installed.code,0,installed.error||installed.stderr);assert.equal(installed.executed,true);assert.equal(installed.process_exit_code,0);
  assert.equal(installed.dependency_preparation.mode,'requested-install');assert.equal(installed.dependency_preparation.command.includes('--offline'),false);
  assert.equal(installed.verification_environment.dependency_source,'frozen-lockfile-explicit-install');
  assert.ok(installed.evidence.directory.endsWith('/dependency-evidence'));
  const verified=await f.verify(f.prepare(),"require('node:assert/strict').equal(require('lib'),41)");
  assert.equal(verified.code,0,verified.error||verified.stderr);assert.equal(verified.dependency_preparation,undefined);
  assert.equal(blocked.process_exit_code,null);assert.equal(readFileSync(join(f.workspace,'pnpm-lock.yaml'),'utf8'),'frozen version\n');
});

test('offline preparation cannot run without a current matching Full access grant',async t=>{
  const f=fixture(t);writeFileSync(join(f.project,'pnpm-lock.yaml'),'new main version\n');
  f.setInstaller("require('node:fs').writeFileSync('installer-ran','bad')");
  const environment=f.prepare(),directory=join(f.root,'no-grant');mkdirSync(directory);
  const report=await runVerificationCommand({environment,cwd:environment.workspace,argv:[process.execPath,'-e',''],project:f.project,
    policy:{version:1,backend:'trusted-native',network:true},options:{hostPermissions:f.hostPermissions}},directory,{fullAccessRunner:true});
  assert.equal(report.executed,false);assert.equal(existsSync(join(environment.workspace,'installer-ran')),false);
  assert.throws(()=>prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'controlled'),settings:f.settings}),/Controlled mode/);
});

test('the actual engine can formally accept a frozen submission after main moves to another dependency contract',async t=>{
  const f=fixture(t),data=join(f.root,'data');mkdirSync(data);
  writeFileSync(join(data,'config.json'),JSON.stringify({development_environments:{[f.project]:f.settings}}));
  setProjectPermissions(f.project,{full_access:true,expected_revision:0},data);
  f.setInstaller("const fs=require('node:fs');require('node:assert/strict').equal(fs.readFileSync('pnpm-lock.yaml','utf8'),'frozen version\\n');fs.mkdirSync('node_modules/lib',{recursive:true});fs.writeFileSync('node_modules/lib/index.js','module.exports=41;')");
  const leader={role:'leader',agent:'codex',session:'frozen-dependency-review'},engine=new Engine({dataRoot:data,adapters:{available:()=>true}});
  engine.tick=async()=>{};t.after(()=>engine.ledger.close());
  const started=engine.start({workspace:f.project,request_key:'fixed-version',objective:'Value becomes two',writable_paths:['source.cjs'],acceptance_criteria:['value two with submitted dependencies'],delivery:'patch'},leader);
  const run=engine.ledger.read(started.id),task=run.tasks[0];
  task.workspace=join(run.directory,'fixture-worker');task.base=copySnapshot(run.staging,task.workspace);
  task.state='running';task.attempt='fixture-attempt';engine.ledger.save(run);
  const cap=engine.ledger.authorize(engine.ledger.issue(run.id,task.id,task.attempt,'executor',task.executor));
  engine.write(cap,{path:'source.cjs',content:'module.exports=2;'});
  const submission=engine.submit(cap,{summary:'Value is two'});
  const ref={run_id:run.id,task_id:task.id,request_id:submission.request_id,artifact_hash:submission.artifact_hash};
  writeFileSync(join(f.project,'package.json'),'{"name":"latest-main","dependencies":{"new-cloud":"9.0.0"}}');
  writeFileSync(join(f.project,'pnpm-lock.yaml'),'new main version\n');
  await engine.review({...ref,action:'begin'},leader);
  assert.equal((await engine.artifact({...ref,path:'source.cjs'},leader)).content,'module.exports=2;');
  const command=[process.execPath,'-e',"const a=require('node:assert/strict');a.equal(require('./source.cjs'),2);a.equal(require('lib'),41)"];
  let report=await engine.execute(run.id,task.id,{command},leader);
  while(report.status === 'running'){
    await new Promise(r=>setTimeout(r,25));report=await engine.execute(run.id,task.id,{command_id:report.command_id},leader);
  }
  assert.equal(report.code,0,report.error||report.stderr);assert.equal(report.dependency_preparation.process_exit_code,0);
  assert.equal(report.input_hash,report.result_hash);assert.equal(report.identity.role,'leader');
  await engine.review({...ref,action:'accept',notes:'Independent source review and frozen dependency check passed',evidence:[report.id]},leader);
  const accepted=engine.ledger.read(run.id).tasks[0];assert.equal(accepted.state,'accepted');
  assert.equal(accepted.reviews.at(-1).artifact_hash,submission.artifact_hash);
  await Engine.prototype.tick.call(engine);
  const combined=engine.ledger.read(run.id);
  assert.equal(combined.status,'review_requested');
  const finalRef={run_id:run.id,request_id:combined.request_id,artifact_hash:combined.artifact.digest};
  await engine.review({...finalRef,action:'begin'},leader);
  assert.equal((await engine.artifact({...finalRef,path:'source.cjs'},leader)).content,'module.exports=2;');
  let finalReport=await engine.execute(run.id,undefined,{command},leader);
  while(finalReport.status === 'running'){
    await new Promise(r=>setTimeout(r,25));finalReport=await engine.execute(run.id,undefined,{command_id:finalReport.command_id},leader);
  }
  assert.equal(finalReport.code,0,finalReport.error||finalReport.stderr);
  await engine.review({...finalRef,action:'accept',notes:'Combined frozen-source verification passed',evidence:[finalReport.id]},leader);
  const finished=engine.ledger.read(run.id);assert.equal(finished.status,'completed');assert.equal(finished.result.delivery,'patch');
  assert.equal(finished.tasks[0].reports[0].id,report.id);
  assert.equal(readFileSync(join(f.project,'pnpm-lock.yaml'),'utf8'),'new main version\n');
});

test('actual pnpm prepares the submitted workspace version offline after main adds a package, then reuses it',async t=>{
  const f=fixture(t);let pnpm;
  try{pnpm=realpathSync(executable('pnpm'));}catch{t.skip('Actual local pnpm is unavailable');return;}
  let tool=dirname(pnpm);while(!existsSync(join(tool,'package.json'))) tool=dirname(tool);
  const version=JSON.parse(readFileSync(join(tool,'package.json'))).version;
  const pkg={name:'frozen-workspace',private:true,packageManager:'pnpm@'+version};
  writeFileSync(join(f.project,'package.json'),JSON.stringify(pkg));
  writeFileSync(join(f.project,'pnpm-workspace.yaml'),"packages:\n  - 'packages/*'\n");
  mkdirSync(join(f.project,'packages/shared'),{recursive:true});mkdirSync(join(f.project,'packages/app'),{recursive:true});
  writeFileSync(join(f.project,'packages/shared/package.json'),'{"name":"@coact/frozen-shared","version":"1.0.0","main":"index.cjs"}');
  writeFileSync(join(f.project,'packages/shared/index.cjs'),'module.exports="submitted-value";');
  writeFileSync(join(f.project,'packages/app/package.json'),'{"name":"@coact/frozen-app","version":"1.0.0","dependencies":{"@coact/frozen-shared":"workspace:*"}}');
  rmSync(join(f.project,'pnpm-lock.yaml'));
  const install=()=>{const r=spawnSync(process.execPath,[pnpm,'install','--offline','--ignore-scripts'],{cwd:f.project,encoding:'utf8'});assert.equal(r.status,0,r.stderr||r.stdout);};
  install();rmSync(f.workspace,{recursive:true});copySnapshot(f.project,f.workspace);
  const frozen=manifestHash(manifest(f.workspace)),contract=dependencyContract(f.workspace);
  mkdirSync(join(f.project,'packages/cloud'));writeFileSync(join(f.project,'packages/cloud/package.json'),'{"name":"@coact/new-main-cloud","version":"1.0.0"}');
  writeFileSync(join(f.project,'packages/shared/index.cjs'),'module.exports="latest-main-value";');install();
  assert.notEqual(dependencyContract(f.project),contract);
  const settings={...f.settings,pnpm},prepare=()=>prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'real-environments'),settings,hostPermissions:f.hostPermissions});
  const environment=prepare();assert.equal(environment.dependency_setup.status,'required');
  const check="require('node:assert/strict').equal(require('./packages/app/node_modules/@coact/frozen-shared'),'submitted-value')";
  const report=await f.verify(environment,check);
  assert.equal(report.code,0,report.error||report.stderr);assert.equal(report.evidence_status,'valid');
  assert.equal(report.dependency_preparation.process_exit_code,0);assert.equal(report.verification_environment.dependency_setup,'ready');
  assert.equal(report.verification_environment.dependency_source,'frozen-lockfile-offline');
  assert.equal(existsSync(join(environment.workspace,'packages/cloud')),false);
  const reused=prepare();assert.equal(reused.workspace,environment.workspace);assert.equal(reused.dependency_setup.status,'ready');
  const second=await f.verify(reused,check);assert.equal(second.code,0,second.error||second.stderr);assert.equal(second.dependency_preparation,undefined);
  const automatic=prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'no-recipe-environments'),hostPermissions:f.hostPermissions});
  assert.equal(automatic.dependency_source,'frozen-lockfile-offline');
  const noRecipe=await f.verify(automatic,check);assert.equal(noRecipe.code,0,noRecipe.error||noRecipe.stderr);
  assert.equal(manifestHash(manifest(f.workspace)),frozen);assert.equal(dependencyContract(f.project)===contract,false);
});
