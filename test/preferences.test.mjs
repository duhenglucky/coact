import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { DATA_ROOT, APP_ROOT, configSnapshotLimits, schedulingDefaults } from '../src/runtime/config.mjs';
import { preferences, savePreferences } from '../src/runtime/preferences.mjs';
import { coordinationPolicy } from '../src/runtime/coordination-policy.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { RunList } from '../src/runtime/run-list.mjs';

test('the standard home imports the legacy file once and preserves it byte for byte', () => {
  const home = join(DATA_ROOT,'home');
  mkdirSync(home);
  const env = {...process.env,HOME:home};
  delete env.COACT_DATA_DIR;
  const result = spawnSync(process.execPath,['--input-type=module','-e',`
    import { initializePreferences } from './src/runtime/preferences.mjs';
    import { STANDARD_DATA_ROOT } from './src/runtime/config.mjs';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    if (!STANDARD_DATA_ROOT.startsWith(process.env.HOME + '/')) process.exit(2);
    mkdirSync(STANDARD_DATA_ROOT,{recursive:true});
    const legacy = join(STANDARD_DATA_ROOT,'config.json');
    writeFileSync(legacy,'{"max_parallel":5}');
    initializePreferences();
    writeFileSync(legacy,'{"max_parallel":7}');
    initializePreferences();
  `],{cwd:APP_ROOT,env,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const file = join(home,'.coact/config.json');
  assert.equal(readFileSync(file,'utf8'),'{"max_parallel":5}');
  assert.equal(statSync(file).mode & 0o777,0o600);
});

test('directory moves are reversible and stale saves, collisions and invalid values preserve settings', () => {
  const root = join(DATA_ROOT,'data');
  mkdirSync(root);
  const file = join(root,'config.json');
  writeFileSync(file,JSON.stringify({max_parallel:3,extra:'kept-private'}));
  const initial = preferences(root);
  assert.ok(!JSON.stringify(initial).includes('kept-private'));
  const draft = structuredClone(initial);
  draft.directory = join(DATA_ROOT,'other');
  draft.values.max_parallel = 6;
  draft.values.snapshot_limits.max_files = 600;
  draft.values.coordination.progress_stale_ms = 123456;
  const moved = savePreferences(draft,root);
  assert.equal(schedulingDefaults(root).max_parallel,6);
  assert.equal(configSnapshotLimits(root).max_files,600);
  assert.equal(coordinationPolicy(root).progress_stale_ms,123456);
  assert.equal(JSON.parse(readFileSync(file)).max_parallel,3);
  assert.equal(JSON.parse(readFileSync(join(moved.directory,'config.json'))).extra,'kept-private');
  assert.throws(()=>savePreferences(initial,root),/变更/);
  const invalid = structuredClone(moved);
  invalid.values.coordination.host_tool_timeout_ms = 1;
  assert.throws(()=>savePreferences(invalid,root),/host_tool_timeout_ms/);
  assert.throws(()=>savePreferences({...moved,values:{...moved.values,max_tasks:-1}},root),/max_tasks/);
  const back = savePreferences({...moved,directory:root},root);
  assert.equal(back.directory,root);
  writeFileSync(join(moved.directory,'config.json'),'{}');
  assert.throws(()=>savePreferences({...back,directory:moved.directory},root),/已改动/);
  assert.equal(readFileSync(join(moved.directory,'config.json'),'utf8'),'{}');
});

test('only the faulty run is blocked and retry_freeze never relaunches a worker',async t=>{
  const engine = new Engine({dataRoot:join(DATA_ROOT,'freeze'),adapters:{available:()=>true}});
  t.after(()=>engine.ledger.close());
  const who={role:'leader',agent:'claude-code',session:'test'};
  engine.schedule=()=>{};
  const ids=[];
  for(const name of ['first','second']){
    const workspace=join(DATA_ROOT,name);mkdirSync(workspace);
    writeFileSync(join(workspace,'input.txt'),'baseline');
    const run=engine.start({workspace,request_key:name,objective:name,writable_paths:['output.txt'],
      acceptance_criteria:['inspect'],delivery:'patch'},who);
    run.tasks[0].state='accepted';run.tasks[0].staging_applied=true;
    writeFileSync(join(run.staging,'output.txt'),'ok');
    if(!ids.length)writeFileSync(join(run.staging,'input.txt'),'bad');
    engine.ledger.save(run);ids.push(run.id);
  }
  await engine.tick();
  const bad=engine.ledger.read(ids[0]);
  assert.equal(bad.status,'attention');
  assert.equal(bad.freeze_blocked,true);
  assert.match(bad.last_error,/outside writable/);
  assert.equal(engine.ledger.read(ids[1]).status,'review_requested');
  writeFileSync(join(bad.staging,'input.txt'),'baseline');
  await engine.control({action:'retry_freeze',run_id:bad.id},who);
  await engine.tick();
  assert.equal(engine.ledger.read(bad.id).status,'review_requested');
  assert.equal(engine.children.size,0);
  await assert.rejects(engine.control({action:'retry_freeze',run_id:bad.id},who),/blocked overall/);
});

test('paused history cannot starve new work, filtered pages find older tasks',t=>{
  const root=join(DATA_ROOT,'many');
  const engine=new Engine({dataRoot:root});
  t.after(()=>engine.ledger.close());
  const ledger=engine.ledger;
  const add=ledger.db.prepare('INSERT INTO runs(id,workspace,leader,created_at,revision,payload) VALUES(?,?,?,?,?,?)');
  ledger.transaction(()=>{
    for(let i=0;i<=1000;i++){
      const id='r'+i, created_at=new Date(i*1000).toISOString();
      const status = i===1000 ? 'active' : i===0 ? 'review_requested' : 'paused';
      add.run(id,DATA_ROOT,'codex',created_at,1,JSON.stringify({id,status,created_at,tasks:[]}));
    }
  });
  assert.equal(ledger.active().length,1001);
  const list=new RunList(root);t.after(()=>list.db.close());
  assert.equal(list.page().runs.length,20);
  assert.deepEqual(list.page(null,'review').runs.map(r=>r.id),['r0']);
  assert.deepEqual(list.page(null,'active').runs.map(r=>r.id),['r1000','r0']);
  const page=list.page(null,'attention');
  const next=list.page(page.runs_page.next_cursor,'attention');
  assert.equal(new Set([...page.runs,...next.runs].map(r=>r.id)).size,40);
  assert.throws(()=>list.checkConfigDirectory(join(DATA_ROOT,'first','config')),/重叠/);
});

test('ongoing list includes task reviews before pagination, preserves cursors and total', t => {
  const root = join(DATA_ROOT,'mixed-list');
  const engine = new Engine({dataRoot:root});
  t.after(() => engine.ledger.close());
  const insert = engine.ledger.db.prepare('INSERT INTO runs(id,workspace,leader,created_at,revision,payload) VALUES(?,?,?,?,?,?)');
  for (let i=0;i<50;i++) {
    const id = 'row'+i, created_at = new Date(i*1000).toISOString();
    const status = i >= 25 ? 'completed' : 'active';
    const tasks = [{state:i % 2 ? 'reviewing' : 'review_requested'}];
    insert.run(id, DATA_ROOT, 'codex', created_at, 1, JSON.stringify({id,created_at,status,tasks}));
  }
  const list = new RunList(root);
  t.after(() => list.db.close());
  const first = list.page(null,'active');
  const second = list.page(first.runs_page.next_cursor,'active');
  assert.equal(first.runs_page.total,50);
  assert.equal(first.runs.length,20);
  assert.equal(second.runs.length,5);
  assert.equal(second.runs_page.next_cursor,null);
  assert.deepEqual([...first.runs,...second.runs].map(r=>r.id),Array.from({length:25},(_,i)=>'row'+(24-i)));
});
