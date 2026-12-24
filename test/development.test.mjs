import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, lstatSync, symlinkSync, rmSync, statSync, realpathSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { developmentSettings, prepareDevelopment, prepareNativeDependencies, developmentDrift, developmentSourceHash, developmentChanges } from '../src/runtime/development.mjs';
import { runVerificationCommand } from '../src/runtime/verification-command.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { copySnapshot, manifest, manifestHash } from '../src/runtime/files.mjs';
import { runCommand, sandboxAvailable } from '../src/runtime/commands.mjs';
import { normalizeExecutionPolicy } from '../src/runtime/execution-policy.mjs';
import { Engine } from '../src/runtime/engine.mjs';

const commandWorker = fileURLToPath(new URL('../src/runtime/command-worker.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-development-')), project = join(root, 'project'), data = join(root, 'data');
  mkdirSync(join(project, 'node_modules/.store/lib'), { recursive: true }); mkdirSync(data);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'pnpm@10.33.0', scripts: {
    typecheck: 'node build.cjs', test: 'node check.cjs' } }));
  writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(project, 'node_modules/.store/lib/index.js'), 'module.exports = 42;');
  symlinkSync('.store/lib', join(project, 'node_modules/lib'));
  mkdirSync(join(project, 'packages/helper'), { recursive: true });
  writeFileSync(join(project, 'packages/helper/package.json'), '{"name":"helper","main":"index.cjs"}');
  writeFileSync(join(project, 'packages/helper/index.cjs'), 'module.exports=5;');
  symlinkSync('../packages/helper', join(project, 'node_modules/helper'));
  writeFileSync(join(project, 'source.cjs'), 'module.exports=1;');
  writeFileSync(join(project, 'build.cjs'), "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/value.json',JSON.stringify(require('lib')));console.log('build passed');");
  writeFileSync(join(project, 'check.cjs'), "require('node:assert/strict').equal(JSON.parse(require('node:fs').readFileSync('dist/value.json')),42);console.log('test passed');");
  const workspace = join(root, 'task'); copySnapshot(project, workspace);
  // Protocol fixture, not a global pnpm prerequisite. Actual pnpm is verified
  // against the real project separately from these deterministic tests.
  const tool = join(root, 'toolchain'); mkdirSync(join(tool, 'bin'), { recursive: true });
  writeFileSync(join(tool, 'package.json'), '{"name":"pnpm","version":"10.33.0"}');
  const pnpm = join(tool, 'bin/pnpm.cjs');
  writeFileSync(pnpm, `#!/usr/bin/env node
const fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);
const name=args[0]==='run'?args[1]:args[0],pkg=JSON.parse(fs.readFileSync('package.json'));
const result=cp.spawnSync('/bin/sh',['-c',pkg.scripts[name]],{stdio:'inherit',env:process.env});process.exitCode=result.status??1;`, { mode: 0o755 });
  const settings = { dependencies: 'copy', pnpm, outputs: ['dist', 'coverage'] };
  const configure = value => writeFileSync(join(data, 'config.json'), JSON.stringify({ development_environments: { [project]: value } }));
  configure(settings);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, workspace, data, settings, configure,
    // Mirrors the engine: settings are re-read from the trusted config on every prepare.
    prepare: () => prepareDevelopment({ project, workspace, directory: join(root, 'environments'), settings: developmentSettings(project, data) }) };
}

test('dependency and workspace links are copied locally; environment reuse preserves build results without touching input', async t => {
  const f = fixture(t);
  writeFileSync(join(f.workspace, 'packages/helper/index.cjs'), 'module.exports=9;');
  const before = manifestHash(manifest(f.workspace)), env = f.prepare();
  assert.equal(developmentSettings(f.project, f.data).pnpm, realpathSync(f.settings.pnpm));
  assert.notEqual(statSync(join(env.workspace, 'node_modules/.store/lib/index.js')).ino, statSync(join(f.project, 'node_modules/.store/lib/index.js')).ino);
  assert.equal(readFileSync(join(env.workspace, 'node_modules/lib/index.js'), 'utf8'), 'module.exports = 42;');
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const options = { writablePaths: env.outputs, readOnlyPaths: env.read_only_paths, extraPath: [join(env.read_only_paths[0], 'bin')] };
  const built = await runCommand(env.workspace, [env.pnpm, 'run', 'typecheck'], options); assert.equal(built.code, 0, built.stderr);
  assert.equal(f.prepare().workspace, env.workspace, 'same version reuses the generated outputs for subsequent gates');
  const checked = await runCommand(env.workspace, [env.pnpm, 'test'], options); assert.equal(checked.code, 0, checked.stderr);
  assert.equal(manifestHash(manifest(f.workspace)), before);
  const probe = `const fs=require('node:fs'),assert=require('node:assert/strict');
    assert.equal(require('helper'),9);
    fs.writeFileSync('node_modules/.vite-temp/config.mjs','cache is local');
    for(const path of ['source.cjs','node_modules/.store/lib/index.js',${JSON.stringify(join(f.project, 'source.cjs'))}])assert.throws(()=>fs.writeFileSync(path,'no'));
    assert.throws(()=>fs.readFileSync(${JSON.stringify(join(f.root, 'outside-secret'))}));
    console.log('source, dependencies and host protected');`;
  writeFileSync(join(f.root, 'outside-secret'), 'secret');
  const isolated = await runCommand(env.workspace, [process.execPath, '-e', probe], options);
  assert.equal(isolated.code, 0, isolated.stderr);
});

test('31 stale pnpm links are omitted from native and verification copies, never from the source', t => {
  const f = fixture(t);
  const scope = 'node_modules/.pnpm/node_modules/@example';
  const installed = join(f.project, scope);
  mkdirSync(installed, {recursive:true});
  for (let i = 0; i < 31; i++) symlinkSync('../../../../packages/old-' + i, join(installed,'old-' + i));
  symlinkSync('../../../../packages/helper',join(installed,'helper'));
  const nested = 'packages/helper/node_modules/.pnpm/pkg@1/node_modules';
  mkdirSync(join(f.project,nested), {recursive:true});
  symlinkSync('../../missing@1/node_modules/missing',join(f.project,nested,'stale'));
  const native = prepareNativeDependencies(f.project,f.workspace);
  const prepared = f.prepare();
  const trusted = prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'trusted'),
    hostPermissions:{workspace:realpathSync(f.project),full_access:true,revision:1}});
  for (const [work, receipt] of [[f.workspace,native],[prepared.workspace,prepared],[trusted.workspace,trusted]]) {
    assert.equal(receipt.skipped_pnpm_links.count,32);
    assert.equal(receipt.skipped_pnpm_links.examples.length,3);
    assert.equal(lstatSync(join(work,nested,'stale'),{throwIfNoEntry:false}),undefined);
    for (let i = 0; i < 31; i++) {
      assert.equal(lstatSync(join(work,scope,'old-' + i),{throwIfNoEntry:false}),undefined);
      assert.equal(readlinkSync(join(installed,'old-' + i)),'../../../../packages/old-' + i);
    }
    assert.equal(realpathSync(join(work,scope,'helper')),realpathSync(join(work,'packages/helper')));
    const check = spawnSync(process.execPath,['-e',`require('node:assert/strict').equal(require('./${scope}/helper'),5)`],{cwd:work});
    assert.equal(check.status,0,check.stderr.toString());
  }
  assert.deepEqual(f.prepare().skipped_pnpm_links,prepared.skipped_pnpm_links);
});

test('strict failures do not leave partial native modules behind for the next attempt', t => {
  const f = fixture(t), modules = join(f.project,'node_modules');
  const store = join(modules,'.pnpm/node_modules');
  mkdirSync(store,{recursive:true});
  for (const [path,target,error] of [
    [join(modules,'required'), './missing', /ENOENT/],
    [join(store,'loop'), 'loop', /ELOOP/],
    [join(store,'outside'), join(f.root,'missing'), /escapes/],
    [join(store,'secret'), '../../../.env.private', /protected/]
  ]) {
    symlinkSync(target,path);
    assert.throws(()=>prepareNativeDependencies(f.project,f.workspace),error);
    assert.equal(lstatSync(join(f.workspace,'node_modules'),{throwIfNoEntry:false}),undefined);
    assert.equal(readlinkSync(path),target);
    rmSync(path);
  }
  prepareNativeDependencies(f.project,f.workspace);
  assert.equal(readFileSync(join(f.workspace,'node_modules/lib/index.js'),'utf8'),'module.exports = 42;');
});

test('an existing dependency tree survives a failed nested copy and pnpm itself stays strict', t => {
  const f = fixture(t);
  const existing = join(f.workspace,'node_modules');
  mkdirSync(existing);
  writeFileSync(join(existing,'marker'),'keep');
  const pkg = 'packages/helper/node_modules';
  mkdirSync(join(f.project,pkg),{recursive:true});
  symlinkSync('missing',join(f.project,pkg,'required'));
  assert.throws(()=>prepareNativeDependencies(f.project,f.workspace),/ENOENT/);
  assert.equal(readFileSync(join(existing,'marker'),'utf8'),'keep');
  assert.equal(lstatSync(join(f.workspace,pkg),{throwIfNoEntry:false}),undefined);
  rmSync(join(f.project,pkg,'required'));
  const toolStore = join(f.root,'toolchain/node_modules/.pnpm');
  mkdirSync(toolStore,{recursive:true});
  symlinkSync('missing',join(toolStore,'stale'));
  assert.throws(f.prepare,/ENOENT/);
});

test('dependency drift, unsafe links and verification-source changes fail closed', t => {
  const f = fixture(t), env = f.prepare();
  writeFileSync(join(env.workspace, 'source.cjs'), 'modified'); assert.throws(f.prepare, /source changed/);
  writeFileSync(join(f.workspace, 'package.json'), '{"name":"fixture","dependencies":{"other":"1.0.0"}}');
  assert.throws(f.prepare, /contract differs/);
  copySnapshot(f.project, f.workspace);
  symlinkSync(join(f.root, 'outside-secret'), join(f.project, 'node_modules/escape'));
  writeFileSync(join(f.root, 'outside-secret'), 'secret');
  writeFileSync(join(f.workspace, 'source.cjs'), 'new version'); assert.throws(f.prepare, /symlink escapes/);
  f.configure({ ...f.settings, outputs: ['src'] }); assert.throws(() => developmentSettings(f.project, f.data), /explicit dist/);
});

test('Full access records unlisted build outputs and large bundles while controlled copies and old receipts remain strict', async t => {
  const f=fixture(t), grant={workspace:realpathSync(f.project),full_access:true,revision:1};
  const settings=developmentSettings(f.project,f.data);
  const prepare=hostPermissions=>prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'relaxed'),settings,hostPermissions});
  const env=prepare(grant), before=JSON.parse(readFileSync(join(dirname(env.workspace),'environment.json'),'utf8'));
  mkdirSync(join(env.workspace,'packages/new-package/dist'),{recursive:true});
  writeFileSync(join(env.workspace,'packages/new-package/dist/bundle.js'), 'x'.repeat(3*1024*1024));
  mkdirSync(join(env.workspace,'.coact-tmp/.vite/vitest'),{recursive:true});
  writeFileSync(join(env.workspace,'.coact-tmp/.vite/vitest/results.json'),'{}');
  assert.equal(developmentDrift(env,{allowNewFiles:true}),null);
  assert.equal(developmentSourceHash(env),env.source_hash);
  const inspection=developmentChanges(env,{allowNewFiles:true});
  assert.equal(inspection.new_files.length,1);assert.equal(inspection.new_files[0].bytes,3*1024*1024);
  assert.equal(prepare(grant).workspace,env.workspace,'later gates reuse their own generated files');
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(env.workspace),'environment.json'),'utf8')),before,'reuse does not rewrite frozen input');
  const strict=prepare(undefined);assert.notEqual(strict.workspace,env.workspace);assert.equal(strict.source_mode,'strict');
  mkdirSync(join(strict.workspace,'packages/new-package/dist'),{recursive:true});writeFileSync(join(strict.workspace,'packages/new-package/dist/a.js'),'build');
  assert.match(developmentDrift(strict),/changed/);assert.match(developmentDrift(strict,{allowNewFiles:true}),/changed/,'a grant cannot relabel an old strict receipt');
  assert.throws(()=>prepare({...grant,workspace:realpathSync(f.root)}),/does not match/);
});

test('Full access still rejects modifications, deletions and symlink replacement of frozen source, tests and configuration', async t => {
  for(const kind of ['source','test','config','delete','symlink']) await t.test(kind,async t=>{
    const f=fixture(t),grant={workspace:realpathSync(f.project),full_access:true,revision:1};
    writeFileSync(join(f.project,'source.test.cjs'),'// frozen test\n');writeFileSync(join(f.project,'build-config.json'),'{}');copySnapshot(f.project,f.workspace);
    const env=prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'relaxed'),settings:developmentSettings(f.project,f.data),hostPermissions:grant});
    const path=kind==='test'?'source.test.cjs':kind==='config'?'build-config.json':'source.cjs';
    const operation=kind==='delete'?`fs.unlinkSync(${JSON.stringify(path)})`
      :kind==='symlink'?`fs.unlinkSync(${JSON.stringify(path)});fs.symlinkSync('build.cjs',${JSON.stringify(path)})`:`fs.writeFileSync(${JSON.stringify(path)},'modified')`;
    const dir=join(f.root,'command');mkdirSync(dir);
    const result=await runVerificationCommand({cwd:env.workspace,argv:[process.execPath,'-e',`const fs=require('node:fs');${operation}`],environment:env,
      project:f.project,host_permissions:grant,policy:{version:1,backend:'trusted-native'},options:{}},dir,{fullAccessRunner:true});
    assert.equal(result.process_exit_code,0);assert.equal(result.code,-1);assert.equal(result.evidence_status,'rejected');
    assert.ok(result.source_validation.changes.some(c=>c.path===path));assert.match(result.error,new RegExp(path.replaceAll('.','\\.')));
    assert.equal(result.failure_kind,'verification_integrity');
    assert.notEqual(readFileSync(join(f.project,path),'utf8'),'modified');
  });
});

test('Full access records ordinary permission-bit changes as review metadata instead of invalidating evidence', async t => {
  const f=fixture(t),grant={workspace:realpathSync(f.project),full_access:true,revision:1};
  writeFileSync(join(f.project,'source.test.cjs'),'// frozen test\n');copySnapshot(f.project,f.workspace);
  const env=prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'relaxed'),settings:developmentSettings(f.project,f.data),hostPermissions:grant});
  const dir=join(f.root,'command');mkdirSync(dir);
  const result=await runVerificationCommand({cwd:env.workspace,argv:[process.execPath,'-e',
    "const fs=require('node:fs');fs.chmodSync('source.cjs',0o755);fs.chmodSync('source.test.cjs',0o600);console.log('chmod done');"],
    environment:env,project:f.project,host_permissions:grant,policy:{version:1,backend:'trusted-native'},options:{}},dir,{fullAccessRunner:true});
  assert.equal(result.code,0,result.stderr||result.error);assert.equal(result.evidence_status,'valid');
  assert.equal(result.source_validation.mode,'frozen-input');
  assert.deepEqual(result.source_validation.changes,[]);
  assert.ok(result.source_validation.metadata_changes.some(c=>c.path==='source.cjs'&&c.kind==='mode'&&c.before===0o644&&c.after===0o755));
  assert.ok(result.source_validation.metadata_changes.some(c=>c.path==='source.test.cjs'));
  assert.equal(result.source_validation.metadata_changes_count,result.source_validation.metadata_changes.length);
  // The tolerated receipt stays reusable, and the metadata hints persist.
  assert.equal(prepareDevelopment({project:f.project,workspace:f.workspace,directory:join(f.root,'relaxed'),
    settings:developmentSettings(f.project,f.data),hostPermissions:grant}).workspace,env.workspace);
  const inspection=developmentChanges(env,{allowNewFiles:true});
  assert.equal(inspection.reason,null);assert.equal(inspection.changes.length,0);
  assert.ok(inspection.metadata_changes.some(c=>c.path==='source.cjs'));
});

test('actual independent review accepts unlisted outputs without restarting development, keeps frozen inputs and evidence identity', async t => {
  const f=fixture(t),leader={role:'leader',agent:'codex',session:'relaxed-review'};
  setProjectPermissions(f.project,{full_access:true,expected_revision:0},f.data);
  const engine=new Engine({dataRoot:f.data,adapters:{available:()=>true}});engine.tick=async()=>{};t.after(()=>engine.ledger.close());
  const started=engine.start({workspace:f.project,request_key:'relaxed',objective:'Value becomes two',writable_paths:['source.cjs'],acceptance_criteria:['value is two'],delivery:'patch'},leader);
  const cap=executor(engine,started.id,'implementation');engine.write(cap,{path:'source.cjs',content:'module.exports=2;'});
  const submitted=engine.submit(cap,{summary:'Value is two'}),run=engine.ledger.read(started.id),task=run.tasks[0];
  const ref={run_id:run.id,task_id:task.id,request_id:task.request_id,artifact_hash:task.artifacts.at(-1).digest};
  await engine.review({...ref,action:'begin'},leader);
  const script=`const fs=require('node:fs');require('node:assert/strict').equal(require('./source.cjs'),2);fs.mkdirSync('packages/new-package/dist',{recursive:true});fs.writeFileSync('packages/new-package/dist/out.js','generated');fs.mkdirSync('.coact-tmp/.vite/vitest',{recursive:true});fs.writeFileSync('.coact-tmp/.vite/vitest/results.json','{}');`;
  const report=await verify(engine,run,task,leader,script);
  assert.equal(report.code,0,report.error||report.stderr);assert.equal(report.process_exit_code,0);assert.equal(report.evidence_status,'valid');
  assert.equal(report.source_validation.mode,'frozen-input');assert.ok(report.source_validation.new_files.some(f=>f.path==='packages/new-package/dist/out.js'));
  assert.ok(report.source_validation.new_files.every(f=>!f.path.startsWith('.coact-tmp/')));
  assert.equal(report.input_hash,report.result_hash);assert.equal(report.identity.role,'leader');
  const again=await verify(engine,run,task,leader,"require('node:assert/strict').equal(require('node:fs').readFileSync('packages/new-package/dist/out.js','utf8'),'generated')");
  assert.equal(again.code,0,again.error);assert.equal(again.source_validation.new_files_count,0,'unchanged prior outputs are not repeatedly reported');
  await engine.review({...ref,action:'accept',notes:'Independent source assertion and output-generation check passed',evidence:[report.id]},leader);
  assert.equal(engine.ledger.read(run.id).tasks[0].state,'accepted');
  assert.equal(readFileSync(join(f.project,'source.cjs'),'utf8'),'module.exports=1;');
  assert.throws(()=>statSync(join(task.workspace,'packages/new-package/dist/out.js')),/ENOENT/);
});

test('Full access without a recipe preserves the captured Git diff base in its separate verification copy', async t => {
  const f=fixture(t),leader={role:'leader',agent:'codex',session:'recipe-free-git-review'};
  rmSync(join(f.data,'config.json'));
  const git=(...args)=>{
    const result=spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:f.project,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout.trim();
  };
  git('init','--quiet');git('add','source.cjs');git('commit','--quiet','-m','source baseline');
  const base=git('rev-parse','HEAD');
  setProjectPermissions(f.project,{full_access:true,expected_revision:0},f.data);
  const engine=new Engine({dataRoot:f.data,adapters:{available:()=>true}});engine.tick=async()=>{};t.after(()=>engine.ledger.close());
  const started=engine.start({workspace:f.project,request_key:'recipe-free-git',objective:'Value becomes two',writable_paths:['source.cjs'],acceptance_criteria:['value is two'],delivery:'patch',coverage_base:base},leader);
  assert.ok(await engine.ensureBaseline(engine.ledger.read(started.id)));
  const cap=executor(engine,started.id,'implementation');engine.write(cap,{path:'source.cjs',content:'module.exports=2;'});
  engine.submit(cap,{summary:'Value is two'});const run=engine.ledger.read(started.id),task=run.tasks[0];
  await engine.review({run_id:run.id,task_id:task.id,request_id:task.request_id,artifact_hash:task.artifacts.at(-1).digest,action:'begin'},leader);
  const program=`const cp=require('node:child_process'),assert=require('node:assert/strict');assert.equal(cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),${JSON.stringify(base)});assert.match(cp.execFileSync('git',['diff',${JSON.stringify(base)},'--','source.cjs'],{encoding:'utf8'}),/module.exports=2/);require('node:fs').mkdirSync('packages/new-package/dist',{recursive:true});require('node:fs').writeFileSync('packages/new-package/dist/out.js','ok');`;
  const report=await verify(engine,run,task,leader,program);
  assert.equal(report.code,0,report.error||report.stderr);assert.equal(report.verification_environment.git_baseline.commit,base);
  assert.equal(report.source_validation.new_files_count,1);assert.equal(git('rev-parse','HEAD'),base);
});

test('adding pinned Git metadata preserves the frozen source inventory, including ignored files', t => {
  const f = fixture(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: f.project, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  writeFileSync(join(f.project, '.gitignore'), 'node_modules/\ndist/\n.idea/\nignored-cache/\n');
  git('init', '--quiet');git('add', '.');git('commit', '--quiet', '-m', 'verification baseline');
  const git_base = git('rev-parse', 'HEAD');
  copySnapshot(f.project, f.workspace);
  mkdirSync(join(f.workspace, '.idea'));mkdirSync(join(f.workspace, 'ignored-cache'));
  writeFileSync(join(f.workspace, '.idea/project.xml'), 'frozen IDE input');
  writeFileSync(join(f.workspace, 'ignored-cache/state.json'), '{"frozen":true}');
  f.configure({ ...f.settings, git_base });
  const before = manifestHash(manifest(f.workspace)), env = f.prepare();
  assert.equal(env.input_hash, before);
  assert.equal(manifest(env.workspace)['.idea/project.xml'], undefined, 'normal Git source selection still respects ignore rules');
  assert.equal(readFileSync(join(env.workspace, '.idea/project.xml'), 'utf8'), 'frozen IDE input');
  assert.equal(developmentDrift(env), null, 'adding Git metadata must not change the verification hash inventory');
  assert.equal(developmentSourceHash(env), env.source_hash);
  assert.deepEqual(f.prepare(), JSON.parse(JSON.stringify(env)), 'reuse validates the existing receipt without re-minting hashes');
  const legacy = { ...env };delete legacy.source_exact_hash;delete legacy.fixture_content_hash;
  assert.equal(developmentDrift(legacy), null, 'historical source hashes use the same frozen inventory');
  writeFileSync(join(env.workspace, '.idea/project.xml'), 'changed');
  assert.match(developmentDrift(env), /changed/, 'ignored frozen input remains content-bound');
  writeFileSync(join(env.workspace, '.idea/project.xml'), 'frozen IDE input');
  chmodSync(join(env.workspace, '.idea/project.xml'), 0o755);
  assert.match(developmentDrift(env), /changed/, 'ignored source modes remain bound');
  chmodSync(join(env.workspace, '.idea/project.xml'), 0o644);
  writeFileSync(join(env.workspace, 'ignored-cache/added.json'), '{}');
  assert.match(developmentDrift(env), /changed/, 'new ignored files cannot bypass the frozen inventory');
  rmSync(join(env.workspace, 'ignored-cache/added.json'));
  rmSync(join(env.workspace, '.idea/project.xml'));
  assert.match(developmentDrift(env), /changed/, 'removed ignored input is drift');
  writeFileSync(join(env.workspace, '.idea/project.xml'), 'frozen IDE input');
  assert.equal(developmentDrift(env), null);
  assert.equal(manifestHash(manifest(f.workspace)), before, 'the original frozen workspace is untouched');
});

test('fixture and policy declarations are validated at the trusted settings boundary', t => {
  const f = fixture(t);
  mkdirSync(join(f.project, 'fixtures')); writeFileSync(join(f.project, 'fixtures/run.sh'), 'echo fixture\n');
  f.configure({ ...f.settings, fixture_paths: ['fixtures'] });
  assert.throws(() => developmentSettings(f.project, f.data), /writable_copy/,
    'declared fixture modes are meaningless without a writable verification copy');
  f.configure({ ...f.settings, fixture_paths: ['../escape'], execution_policy: { version: 1, writable_copy: true } });
  assert.throws(() => developmentSettings(f.project, f.data), /task scope/);
  f.configure({ ...f.settings, fixture_paths: [join(f.root, 'elsewhere')], execution_policy: { version: 1, writable_copy: true } });
  assert.throws(() => developmentSettings(f.project, f.data), /relative workspace path/);
  f.configure({ ...f.settings, fixture_paths: ['dist'], execution_policy: { version: 1, writable_copy: true } });
  assert.throws(() => developmentSettings(f.project, f.data), /overlap/, 'outputs already allow every change');
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 2, writable_copy: true } });
  assert.throws(() => developmentSettings(f.project, f.data), /version/);
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, network: 'allowlist' } });
  assert.throws(() => developmentSettings(f.project, f.data), /allowlist/);
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, writable_copy: true, network: 'loopback' } });
  const settings = developmentSettings(f.project, f.data);
  assert.deepEqual(settings.fixture_paths, ['fixtures']);
  assert.equal(settings.execution_policy.network.mode, 'loopback');
  assert.equal(settings.execution_policy.writable_copy, true);
  assert.ok(settings.execution_policy.policy_hash);
  f.configure(f.settings);
  assert.deepEqual(developmentSettings(f.project, f.data), { dependencies: 'copy', pnpm: realpathSync(f.settings.pnpm),
    outputs: ['dist', 'coverage'], fixture_paths: [], execution_policy: null, diagnostics: [],
    snapshot_limits: { max_file_bytes: 2 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 },
    host_permissions: null }, 'legacy settings keep their exact shape and issue no native grant');
});

test('prepared environment policies travel to command execution as revalidated receipts', t => {
  const f = fixture(t);
  writeFileSync(join(f.data, 'service.json'), JSON.stringify({ port: 4555 }));
  f.configure({ ...f.settings, execution_policy: { version: 1, network: 'loopback' } });
  const env = f.prepare();
  assert.equal(env.policy.network.mode, 'loopback');
  assert.equal(env.policy.network.port, 4555, 'the control endpoints of the trusted data root travel with the environment');
  // Exactly what command-worker passes to runCommand, revalidated against the
  // same trusted data root the engine pins for its workers (COACT_DATA_DIR):
  // the prepared policy is a receipt, not a double-normalization failure.
  const active = normalizeExecutionPolicy(env.policy, { dataRoot: f.data });
  assert.deepEqual(active, { ...env.policy });
  assert.equal(active.policy_hash, env.policy.policy_hash);
  // The same receipt against a different trusted root fails closed instead of
  // silently protecting that root's endpoints or falling back to a default.
  const other = join(f.root, 'other-data'); mkdirSync(other);
  writeFileSync(join(other, 'service.json'), JSON.stringify({ port: 4556 }));
  assert.throws(() => normalizeExecutionPolicy(env.policy, { dataRoot: other }), /control plane/);
  // The raw intent at the settings boundary yields the same grant digest.
  assert.equal(normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: f.data }).policy_hash, env.policy.policy_hash);
});

test('declared fixture mode changes are tolerated; content and undeclared changes are not', t => {
  const f = fixture(t);
  mkdirSync(join(f.project, 'fixtures')); writeFileSync(join(f.project, 'fixtures/run.sh'), '#!/bin/sh\n');
  copySnapshot(f.project, f.workspace);
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, writable_copy: true } });
  const env = f.prepare();
  assert.equal(developmentDrift(env), null);
  chmodSync(join(env.workspace, 'fixtures/run.sh'), 0o755);
  assert.equal(developmentDrift(env), null, 'a declared fixture may change its mode');
  assert.match(developmentDrift({ ...env, fixture_paths: [] }) ?? '', /changed/, 'undeclared fixture modes are drift');
  writeFileSync(join(env.workspace, 'fixtures/run.sh'), 'content changed');
  assert.match(developmentDrift(env) ?? '', /changed/, 'fixture content stays bound even when modes are declared');
  writeFileSync(join(env.workspace, 'fixtures/run.sh'), '#!/bin/sh\n');
  chmodSync(join(env.workspace, 'source.cjs'), 0o755);
  assert.match(developmentDrift(env) ?? '', /changed/, 'undeclared source modes are drift');
  chmodSync(join(env.workspace, 'source.cjs'), 0o644);
  mkdirSync(join(env.workspace, 'dist'), { recursive: true }); writeFileSync(join(env.workspace, 'dist/out.txt'), 'build result');
  assert.equal(developmentDrift(env), null, 'declared outputs may change freely');
  assert.equal(f.prepare().workspace, env.workspace, 'declared fixture mode changes keep the environment reusable');
  chmodSync(join(env.workspace, 'fixtures/run.sh'), 0o644);
  const legacy = { ...env, source_exact_hash: undefined, fixture_content_hash: undefined };
  assert.equal(developmentDrift(legacy), null, 'pre-fixture environments bind source exactly');
  chmodSync(join(env.workspace, 'fixtures/run.sh'), 0o600);
  assert.match(developmentDrift(legacy) ?? '', /changed/, 'legacy environments reject every non-output change');
  chmodSync(join(env.workspace, 'fixtures/run.sh'), 0o644);
  const receipt = join(dirname(env.workspace), 'environment.json');
  const saved = JSON.parse(readFileSync(receipt, 'utf8'));
  writeFileSync(receipt, JSON.stringify({ ...saved, source_exact_hash: undefined, fixture_content_hash: undefined }));
  assert.equal(f.prepare().workspace, env.workspace, 'old receipts keep validating while the copy is unchanged');
  writeFileSync(join(env.workspace, 'source.cjs'), 'modified');
  assert.throws(f.prepare, /source changed/, 'old receipts still refuse unexpected changes');
});

test('real engine verification records dependency provenance and executes the original pnpm scripts in an isolated copy', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'environment-review' };
  const store = join(f.project, 'node_modules/.pnpm/node_modules');
  mkdirSync(store,{recursive:true});
  symlinkSync('../obsolete',join(store,'unused'));
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'fixture', objective: 'Verify original scripts', writable_paths: ['source.cjs'], acceptance_criteria: ['tests pass'] }, leader);
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  for (const command of [['pnpm', 'run', 'typecheck'], ['pnpm', 'test']]) {
    let report = await engine.execute(run.id, undefined, { command }, leader);
    while (report.status === 'running') { await new Promise(r => setTimeout(r, 25)); report = await engine.execute(run.id, undefined, { command_id: report.command_id }, leader); }
    assert.equal(report.code, 0, report.stderr || report.error); assert.deepEqual(report.argv, command);
    assert.equal(report.input_hash, report.result_hash); assert.equal(report.verification_environment.kind, 'isolated-development-copy');
    assert.deepEqual(report.verification_environment.skipped_pnpm_links,
      {count:1, examples:['node_modules/.pnpm/node_modules/unused']});
    assert.ok(report.verification_environment.dependency_hash);
  }
});

test('test runners can reap their own subprocesses without signaling the host coordinator', async t => {
  const f = fixture(t);
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const program = `const assert=require('node:assert/strict'),{spawn}=require('node:child_process');
    assert.throws(()=>process.kill(process.ppid,0),e=>e.code==='EPERM');
    process.kill(process.pid,0);
    const child=spawn(process.execPath,['-e','setTimeout(()=>{},500)'],{stdio:'ignore'});
    child.once('spawn',()=>{assert.equal(child.kill('SIGTERM'),true)});
    child.once('close',(code,signal)=>{assert.equal(signal,'SIGTERM');console.log('child reaped, host protected')});`;
  const report = await runCommand(f.workspace, [process.execPath, '-e', program]);
  assert.equal(report.code, 0, report.stderr); assert.match(report.stdout, /host protected/);
});

async function verify(engine, run, task, cap, program) {
  let report = await engine.execute(run.id, task.id, { command: [process.execPath, '-e', program] }, cap);
  while (report.status === 'running') {
    await new Promise(r => setTimeout(r, 25));
    report = await engine.execute(run.id, task.id, { command_id: report.command_id }, cap);
  }
  return report;
}
function executor(engine, id, taskId) {
  const run = engine.ledger.read(id), task = run.tasks.find(t => t.id === taskId);
  task.workspace = join(run.directory, 'fixture', task.id); task.base = copySnapshot(run.staging, task.workspace);
  task.state = 'running'; task.attempt = 'attempt-' + task.id; engine.ledger.save(run);
  return engine.ledger.authorize(engine.ledger.issue(id, task.id, task.attempt, 'executor', task.executor));
}
test('independent review starts with clean outputs rather than trusting executor-generated build artifacts', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'review-isolation' };
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'review', objective: 'Independent validation', writable_paths: ['source.cjs'], acceptance_criteria: ['independent'] }, leader);
  const cap = executor(engine, run.id, 'implementation'), task = { id: 'implementation' };
  engine.write(cap, { path: 'source.cjs', content: 'module.exports=2;' });
  const written = await verify(engine, run, task, cap, "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/marker','executor');");
  assert.equal(written.code, 0, written.stderr);
  const submission = engine.submit(cap, { summary: 'Review source independently' });
  await engine.review({ run_id: run.id, task_id: task.id, request_id: submission.request_id, artifact_hash: submission.artifact_hash, action: 'begin' }, leader);
  const independent = await verify(engine, run, task, leader, "const fs=require('node:fs');require('node:assert/strict').equal(fs.existsSync('dist/marker'),false);fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/reviewer','fresh');");
  assert.equal(independent.code, 0, independent.stderr);
  assert.notEqual(written.verification_environment.scope, independent.verification_environment.scope);
  const continued = await verify(engine, run, task, leader, "require('node:assert/strict').equal(require('node:fs').readFileSync('dist/reviewer','utf8'),'fresh');");
  assert.equal(continued.code, 0, continued.stderr);
  assert.equal(independent.verification_environment.scope, continued.verification_environment.scope);
});

test('parallel tasks with identical source cannot share verification outputs', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'task-isolation' };
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'parallel', objective: 'Isolated task validation', tasks: ['a', 'b'].map(key => ({ key,
    objective: key, executor: 'claude-code', writable_paths: [key + '.cjs'], acceptance_criteria: ['isolated'] })) }, leader);
  const a = executor(engine, run.id, 'a'), b = executor(engine, run.id, 'b');
  const first = await verify(engine, run, { id: 'a' }, a, "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/marker','task-a');");
  assert.equal(first.code, 0, first.stderr);
  const second = await verify(engine, run, { id: 'b' }, b, "require('node:assert/strict').equal(require('node:fs').existsSync('dist/marker'),false);");
  assert.equal(second.code, 0, second.stderr);
  assert.notEqual(first.verification_environment.scope, second.verification_environment.scope);
});

test('writable verification copies allow declared fixture modes while frozen submissions stay immutable', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'fixture-mode' };
  mkdirSync(join(f.project, 'fixtures')); writeFileSync(join(f.project, 'fixtures/run.sh'), 'echo fixture\n');
  const originalMode = statSync(join(f.project, 'fixtures/run.sh')).mode & 0o777;
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, writable_copy: true } });
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'fixture-mode', objective: 'Fixture chmod verification', writable_paths: ['source.cjs'], acceptance_criteria: ['fixture executes'] }, leader);
  const cap = executor(engine, run.id, 'implementation'), task = { id: 'implementation' };
  const prepared = await verify(engine, run, task, cap,
    "const fs=require('node:fs');fs.chmodSync('fixtures/run.sh',0o755);fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/ran','yes');console.log('fixture prepared');");
  assert.equal(prepared.code, 0, prepared.stderr || prepared.error);
  assert.equal(prepared.verification_environment.network_mode, 'none');
  assert.ok(prepared.verification_environment.policy_hash);
  assert.deepEqual(prepared.verification_environment.fixture_paths, ['fixtures']);
  assert.equal(statSync(join(f.project, 'fixtures/run.sh')).mode & 0o777, originalMode, 'the project original keeps its mode');
  const submission = join(run.directory, 'fixture', 'implementation');
  assert.equal(statSync(join(submission, 'fixtures/run.sh')).mode & 0o777, originalMode, 'the frozen submission keeps its mode');
  const evidence = join(run.directory, 'commands', prepared.command_id, 'evidence', 'stdout.log');
  assert.match(readFileSync(evidence, 'utf8'), /fixture prepared/, 'complete logs reach the trusted evidence directory');
  assert.equal(prepared.evidence.stdout_log, 'stdout.log');
  const again = await verify(engine, run, task, cap, "console.log('second gate')");
  assert.equal(again.code, 0, again.stderr, 'declared fixture mode changes keep the verification copy reusable');
  assert.equal(again.verification_environment.scope, prepared.verification_environment.scope);
});

test('undeclared source changes invalidate evidence and block stale reuse of the copy', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'drift-guard' };
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  f.configure({ ...f.settings, execution_policy: { version: 1, writable_copy: true } });
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'drift-guard', objective: 'Undeclared chmod', writable_paths: ['source.cjs'], acceptance_criteria: ['clean'] }, leader);
  const cap = executor(engine, run.id, 'implementation'), task = { id: 'implementation' };
  const rejected = await verify(engine, run, task, cap, "require('node:fs').chmodSync('source.cjs',0o755)");
  assert.equal(rejected.code, -1);
  assert.match(rejected.error, /evidence rejected/);
  const submission = join(run.directory, 'fixture', 'implementation');
  assert.equal(statSync(join(submission, 'source.cjs')).mode & 0o777, statSync(join(f.project, 'source.cjs')).mode & 0o777,
    'the command only changed its disposable copy');
  await assert.rejects(verify(engine, run, task, cap, "console.log('next gate')"), /source changed/,
    'the polluted copy refuses further evidence instead of silently continuing');
});

test('fixture content changes invalidate evidence even when modes are declared', async t => {
  const f = fixture(t), leader = { role: 'leader', agent: 'codex', session: 'fixture-content' };
  mkdirSync(join(f.project, 'fixtures')); writeFileSync(join(f.project, 'fixtures/run.sh'), 'echo fixture\n');
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, writable_copy: true } });
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const engine = new Engine({ dataRoot: f.data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => engine.ledger.close());
  const run = engine.start({ workspace: f.project, request_key: 'fixture-content', objective: 'Fixture content change', writable_paths: ['source.cjs'], acceptance_criteria: ['clean'] }, leader);
  const cap = executor(engine, run.id, 'implementation'), task = { id: 'implementation' };
  const rejected = await verify(engine, run, task, cap, "require('node:fs').writeFileSync('fixtures/run.sh','tampered')");
  assert.equal(rejected.code, -1);
  assert.match(rejected.error, /evidence rejected/);
});

test('the command worker executes a prepared-environment policy without re-normalization failures', async t => {
  const f = fixture(t);
  writeFileSync(join(f.data, 'service.json'), JSON.stringify({ port: 4555 }));
  f.configure({ ...f.settings, execution_policy: { version: 1, network: 'loopback' } });
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const env = f.prepare();
  // Host-side loopback echo: the sandboxed worker is the client. Outbound
  // loopback is the enforced direction of this backend, so the worker proves
  // the real grant with a live TCP round-trip. No in-copy unix listener here:
  // the prepared-environment path runs deep enough that a unix socket path
  // exceeds the OS sun_path limit (listen EINVAL), and unix-listener behavior
  // is already exercised against the real backend in execution-policy.test.mjs.
  const net = await import('node:net');
  const echo = net.createServer(socket => socket.on('data', data => socket.write(data)));
  const hostPort = await new Promise((done, fail) => { echo.once('error', fail); echo.listen(0, '127.0.0.1', () => done(echo.address().port)); });
  t.after(() => echo.close());
  const script = `const net=require('node:net'),assert=require('node:assert/strict');
    const exchange=(options,payload)=>new Promise((resolve,reject)=>{const c=net.connect(options);
      c.once('error',e=>{console.error('connect:'+e.code);reject(e);});
      c.once('connect',()=>c.write(payload));
      c.once('data',d=>{c.end();resolve(d.toString());});});
    exchange({host:'127.0.0.1',port:${hostPort}},'ping').then(reply=>{
      assert.equal(reply,'ping','host loopback echo');
      console.log('worker policy ok');process.exit(0);
    }).catch(e=>{console.error(e.message||'failed');process.exit(1);});
    setTimeout(()=>{console.error('hung');process.exit(1);},15000).unref();`;
  const directory = join(f.root, 'command'); mkdirSync(directory);
  writeFileSync(join(directory, 'input.json'), JSON.stringify({ cwd: env.workspace, argv: [process.execPath, '-e', script],
    original_argv: [process.execPath, '-e', script], environment: env,
    options: { writablePaths: env.outputs, readOnlyPaths: env.read_only_paths, extraPath: [join(env.read_only_paths[0], 'bin')] } }));
  // Mirrors the engine: the worker is spawned with the trusted data root pinned
  // via COACT_DATA_DIR; it never selects a policy or data root of its own.
  // Started and awaited asynchronously: this test hosts the echo server above,
  // and a blocking spawn here would freeze the very event loop that must serve
  // the sandboxed client; the worker then never receives its echo and the 15s
  // in-script guard reports the hang. The owned child is awaited to exit; no
  // execution deadline is added.
  const workerExit = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [commandWorker, directory],
      { env: { ...process.env, COACT_DATA_DIR: f.data }, stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('error', reject);
    child.once('close', resolve);
  });
  let result;
  try { result = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')); }
  catch { throw new Error('command worker exited ' + workerExit + ' without a parsable result.json'); }
  assert.equal(result.code, 0, result.stderr || result.error || 'command worker exited ' + workerExit);
  assert.match(result.stdout, /worker policy ok/);
  assert.equal(result.verification_environment.network_mode, 'loopback');
  assert.equal(result.verification_environment.policy_hash, env.policy.policy_hash);
});

test('trusted-native full access propagates from host-prepared settings and caller injections are stripped', async t => {
  const f = fixture(t);
  writeFileSync(join(f.data, 'service.json'), JSON.stringify({ port: 4555 }));
  f.configure({ ...f.settings, execution_policy: { version: 1, network: 'none' } });
  assert.equal(developmentSettings(f.project, f.data).host_permissions, null,
    'a controlled policy never issues a native permission grant');
  f.configure({ ...f.settings, execution_policy: { version: 1, backend: 'trusted-native' }, full_access_revision: 3 });
  const settings = developmentSettings(f.project, f.data);
  assert.equal(settings.execution_policy.backend, 'trusted-native');
  assert.deepEqual(settings.host_permissions, { workspace: realpathSync(f.project), full_access: true, revision: 3 });
  const env = f.prepare();
  assert.equal(env.project, realpathSync(f.project), 'the receipt binds the canonical ORIGINAL project');
  assert.deepEqual(env.host_permissions, settings.host_permissions);
  assert.equal(env.policy.backend, 'trusted-native');
  // The command really executes in the supplied independent env.workspace and
  // generates output there; the original project stays untouched.
  const script = `const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/trusted.txt','native');console.log('trusted worker ok');process.exit(0);`;
  const directory = join(f.root, 'command'); mkdirSync(directory);
  // Caller-option injections must never reach runCommand: authority is
  // host-created per command — the engine reads the CURRENT trusted setting
  // and writes the grant into the worker input; the receipt's recorded
  // permissions are metadata. If the injected project or revision were
  // forwarded, this trusted run would be denied or mis-scoped.
  writeFileSync(join(directory, 'input.json'), JSON.stringify({ cwd: env.workspace, argv: [process.execPath, '-e', script],
    host_permissions: settings.host_permissions,
    original_argv: [process.execPath, '-e', script], environment: env,
    options: { project: '/nonexistent/injection', hostPermissions: { workspace: '/nonexistent', full_access: true, revision: 99 },
      policy: { version: 1, network: 'none' }, dataRoot: '/nonexistent' } }));
  const workerExit = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [commandWorker, directory],
      { env: { ...process.env, COACT_DATA_DIR: f.data }, stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('error', reject);
    child.once('close', resolve);
  });
  const result = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));
  assert.equal(result.code, 0, result.stderr || result.error || 'command worker exited ' + workerExit);
  assert.match(result.stdout, /trusted worker ok/);
  assert.equal(result.backend, 'trusted-native');
  assert.equal(result.network_mode, 'unrestricted');
  assert.equal(result.permission_revision, 3);
  assert.equal(result.full_access, true);
  assert.match(result.isolation_warning, /unrestricted/);
  assert.equal(result.verification_environment.backend, 'trusted-native');
  assert.equal(result.verification_environment.network_mode, 'unrestricted');
  assert.equal(result.verification_environment.permission_revision, 3);
  assert.equal(result.verification_environment.full_access, true);
  assert.equal(result.verification_environment.policy_hash, env.policy.policy_hash);
  assert.equal(readFileSync(join(env.workspace, 'dist/trusted.txt'), 'utf8'), 'native',
    'the trusted command really executed in the supplied independent env.workspace');
  assert.throws(() => statSync(join(f.project, 'dist/trusted.txt')), /ENOENT/, 'the original project stays unchanged');
});

test('a stale prepared receipt is not live authority: trusted execution needs the current host context and runs in env.workspace', async t => {
  const f = fixture(t);
  f.configure({ ...f.settings, execution_policy: { version: 1, backend: 'trusted-native' }, full_access_revision: 3 });
  const env = f.prepare();
  assert.ok(env.host_permissions, 'the prepared receipt records permission metadata');
  const script = `const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/stale.txt','current');console.log('current context ok');process.exit(0);`;
  const runWorker = async directory => {
    const exit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [commandWorker, directory],
        { env: { ...process.env, COACT_DATA_DIR: f.data }, stdio: ['ignore', 'ignore', 'inherit'] });
      child.once('error', reject);
      child.once('close', resolve);
    });
    return JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));
  };
  // Without the top-level trusted context the stale receipt is denied outright:
  // its recorded permissions are metadata, and the policy alone never
  // synthesizes authorization.
  const denied = join(f.root, 'command-denied'); mkdirSync(denied);
  writeFileSync(join(denied, 'input.json'), JSON.stringify({ cwd: env.workspace, argv: [process.execPath, '-e', script],
    original_argv: [process.execPath, '-e', script], environment: env, options: {} }));
  const deniedResult = await runWorker(denied);
  assert.equal(deniedResult.code, -1);
  assert.match(deniedResult.error, /hostPermissions/, 'a stale receipt without current host context cannot execute');
  assert.throws(() => statSync(join(env.workspace, 'dist/stale.txt')), /ENOENT/, 'the denied command generated nothing');
  // With the current context the same command runs — in the supplied
  // independent env.workspace, not the original project.
  const current = join(f.root, 'command-current'); mkdirSync(current);
  writeFileSync(join(current, 'input.json'), JSON.stringify({ cwd: env.workspace, argv: [process.execPath, '-e', script],
    original_argv: [process.execPath, '-e', script], environment: env,
    host_permissions: { workspace: realpathSync(f.project), full_access: true, revision: 3 }, options: {} }));
  const currentResult = await runWorker(current);
  assert.equal(currentResult.code, 0, currentResult.stderr || currentResult.error);
  assert.match(currentResult.stdout, /current context ok/);
  assert.equal(currentResult.backend, 'trusted-native');
  assert.equal(readFileSync(join(env.workspace, 'dist/stale.txt'), 'utf8'), 'current',
    'the command really executed in the supplied env.workspace');
  assert.throws(() => statSync(join(f.project, 'dist/stale.txt')), /ENOENT/, 'the original project stays unchanged');
});

test('verification_environment records the current input grant, never the prepared receipt metadata', async t => {
  const f = fixture(t);
  f.configure({ ...f.settings, execution_policy: { version: 1, backend: 'trusted-native' }, full_access_revision: 3 });
  const env = f.prepare();
  assert.deepEqual(env.host_permissions, { workspace: realpathSync(f.project), full_access: true, revision: 3 },
    'the prepared receipt records revision 3 as metadata');
  const script = `const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/grant.txt','current');console.log('grant ok');process.exit(0);`;
  const runWorker = async (directory, input) => {
    mkdirSync(directory);
    writeFileSync(join(directory, 'input.json'), JSON.stringify({ cwd: env.workspace, argv: [process.execPath, '-e', script],
      original_argv: [process.execPath, '-e', script], environment: env, ...input }));
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [commandWorker, directory],
        { env: { ...process.env, COACT_DATA_DIR: f.data }, stdio: ['ignore', 'ignore', 'inherit'] });
      child.once('error', reject);
      child.once('close', resolve);
    });
    return JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));
  };
  // A CURRENT grant of revision 4 over the revision-3 receipt reports 4.
  const current = await runWorker(join(f.root, 'command-current4'),
    { host_permissions: { workspace: realpathSync(f.project), full_access: true, revision: 4 }, options: {} });
  assert.equal(current.code, 0, current.stderr || current.error);
  assert.equal(current.permission_revision, 4);
  assert.equal(current.verification_environment.permission_revision, 4, 'the current input grant, not the stale receipt revision');
  assert.equal(current.verification_environment.full_access, true);
  assert.equal(readFileSync(join(env.workspace, 'dist/grant.txt'), 'utf8'), 'current',
    'the trusted command really executed in the supplied independent env.workspace');
  // The switch turned off: the current disabled context is denied and the
  // report records full_access false even though the receipt still claims true.
  const disabled = await runWorker(join(f.root, 'command-disabled'),
    { host_permissions: { workspace: realpathSync(f.project), full_access: false, revision: 4 }, options: {} });
  assert.equal(disabled.code, -1);
  assert.match(disabled.error, /Full access switch/);
  assert.equal(disabled.verification_environment.full_access, false, 'the disabled current context is reported, not the receipt claim');
  assert.equal(disabled.verification_environment.permission_revision, 4);
  // No current context at all: denied, and the receipt's true claim is not reported.
  const absent = await runWorker(join(f.root, 'command-absent'), { options: {} });
  assert.equal(absent.code, -1);
  assert.match(absent.error, /hostPermissions/);
  assert.equal(absent.verification_environment.full_access, false, 'a receipt-only claim never reports full access');
  assert.equal(absent.verification_environment.permission_revision, undefined);
});

test('trusted pinned Git baseline is prepared, bound, and reused for formal diff gates', async t => {
  const f = fixture(t);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: f.project, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git('init', '--quiet', '--template='); git('add', 'source.cjs'); git('commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  f.configure({ ...f.settings, git_base: 'HEAD' });
  assert.throws(() => developmentSettings(f.project, f.data), /pinned full/);
  f.configure({ ...f.settings, git_base: base });
  writeFileSync(join(f.workspace, 'source.cjs'), 'module.exports=2;');
  const env = f.prepare();
  assert.equal(env.git_baseline.commit, base);
  assert.equal(developmentDrift(env), null);
  assert.equal(f.prepare().workspace, env.workspace);
  if (!sandboxAvailable(env.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const report = await runCommand(env.workspace, ['git', 'diff', '--unified=0', base], {
    writablePaths: env.outputs, readOnlyPaths: env.read_only_paths });
  assert.equal(report.code, 0, report.stderr); assert.match(report.stdout, /module.exports=2/);
  assert.equal(developmentDrift(env), null);
  writeFileSync(join(env.workspace, '.git/HEAD'), 'a'.repeat(40) + '\n');
  assert.throws(f.prepare, /Git baseline metadata changed/);
});

