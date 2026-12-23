import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DATA_ROOT } from '../src/runtime/config.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { RunList } from '../src/runtime/run-list.mjs';
import { closeReview, reviewFollowup } from '../src/runtime/closure.mjs';
import { handoffStages } from '../web/handoff.js';

function fixture(t) {
  const root = join(DATA_ROOT, 'review-' + crypto.randomUUID());
  const engine = new Engine({dataRoot:root});
  const ledger = engine.ledger;
  t.after(() => ledger.close());
  const run = ledger.create({
    id:'old',workspace:root,leader:'codex',leader_session:'session',created_at:'2026-01-01T00:00:00Z',
    status:'reviewing',delivery:'patch',artifact:{digest:'combined'},request_id:'final',
    tasks:[{id:'unit',state:'accepted',request_id:'a',artifacts:[{digest:'original',request_id:'a'}],
      native_submission:{exited:true},reviews:[{decision:'accepted',notes:'immutable'}]}],
    final_reports:[{code:-1,id:'failed-check'}]
  },'old');
  const input = {run_id:'old',expected_revision:run.revision,confirmed:true,kind:'external',
    reason:'Verified outside the original worktree',evidence:'project/status.md and main commit'};
  return {engine,ledger,run,input,root};
}

test('external delivery is a distinct receipt, never an acceptance or deletion', async t=>{
  const {engine,ledger,run,input,root} = fixture(t);
  engine.disposeWorkspaces = () => assert.fail('must not delete workspaces');
  const receipt = closeReview(engine,input);
  const stored = ledger.read(run.id);
  assert.equal(receipt.closure.kind,'external');
  assert.equal(stored.status,'cancelled');
  assert.equal(stored.result,undefined);
  assert.equal(stored.closure.artifact_hash,'combined');
  assert.deepEqual(stored.tasks,run.tasks);
  assert.deepEqual(stored.final_reports,run.final_reports);
  assert.deepEqual(stored.artifact,run.artifact);
  const events = ledger.events(run.id);
  assert.equal(events.filter(e=>e.type==='run.closed').length,1);
  assert.equal(handoffStages({...stored,events}).at(-1).title,'已另行交付');
  assert.throws(()=>closeReview(engine,input), /变化/);
  const list = new RunList(root);t.after(()=>list.db.close());
  assert.equal(list.page(null,'review').runs.length,0);
  assert.equal(list.page(null,'done').runs[0].closure.kind,'external');
  await assert.rejects(engine.control({run_id:'old',action:'resume'}, {role:'leader',agent:'codex'}),/already closed/);
});

test('supersession needs a different completed delivery from this project', t=>{
  const {engine,ledger,run,input}=fixture(t);
  const close = successor => closeReview(engine,{...input,kind:'superseded',successor});
  assert.throws(()=>close('old'));
  assert.throws(()=>close('missing'));
  for (const [id,workspace,status] of [['other','another','completed'],['open',run.workspace,'active'],['new',run.workspace,'completed']])
    ledger.create({...run,id,workspace,status,result:{integrated:true}},id);
  assert.throws(()=>close('other'));
  assert.throws(()=>close('open'));
  assert.equal(close('new').closure.successor,'new');
});

test('stale, unconfirmed and busy closures fail without changing history', t=>{
  const {engine,ledger,run,input}=fixture(t);
  for (const bad of [{expected_revision:0},{confirmed:false},{evidence:' '},{kind:'accept'},{reason:''},{task_id:'unit'}])
    assert.throws(()=>closeReview(engine,{...input,...bad}));
  engine.children.set('old/unit/reviewer',{});
  assert.throws(()=>closeReview(engine,input));
  engine.children.clear();
  engine.integrations.add('old');
  assert.throws(()=>closeReview(engine,input));
  engine.integrations.clear();
  for(const change of [{command:{}},{review_worker:{}},{tasks:[{state:'running'}]},{tasks:[{state:'reviewing',native_submission:{}}]}]){
    const updated=ledger.save({...run,...change,revision:ledger.read('old').revision});
    assert.throws(()=>closeReview(engine,{...input,expected_revision:updated.revision}));
  }
  assert.equal(ledger.events('old').length,0);
  assert.equal(ledger.read('old').status,'reviewing');
});

test('follow-up prompts respect individual review progress, receipts and running reviewers',t=>{
  const {ledger,run}=fixture(t);
  const check = (r,now=Date.now())=>reviewFollowup(ledger.db,r,now,300000);
  assert.equal(check(run).task_id,'$run');
  assert.equal(check({...run,status:'active',tasks:[{state:'reviewing'}]}),undefined);
  assert.equal(check({...run,review_worker:{}}),undefined);
  assert.equal(check({...run,status:'cancelled'}),undefined);
  ledger.event(run.id,'codex',null,'verification.completed',{task_id:'$run'});
  assert.equal(check(run),undefined);
  const mixed={...run,status:'active',tasks:[{id:'a',state:'reviewing'},{id:'b',state:'review_requested'}]};
  ledger.event(run.id,'codex',null,'review.started',{task_id:'a'});
  ledger.event(run.id,'coact',null,'heartbeat',{task_id:'b'});
  assert.equal(check(mixed).task_id,'b');
  assert.equal(check(mixed).count,1);
  assert.equal(check(mixed,Date.now()+310000).count,2);
  assert.equal(ledger.read('old').status,'reviewing');
});

test('stale filter uses the full history before pagination and updates without a new revision', t=>{
  const {engine,ledger,run,root}=fixture(t);
  const list=new RunList(root);
  t.after(()=>list.db.close());
  for (let i=0;i<23;i++) {
    const id='newer-'+i;
    ledger.create({...run,id,created_at:new Date(Date.now()-i*1000).toISOString()},id);
  }
  assert.equal(list.page(null,'review').runs.length,20);
  assert.deepEqual(list.page(null,'stale').runs.map(r=>r.id),['old']);
  const who={role:'leader',agent:'codex',session:'session'};
  const [status]=engine.observe({run_id:'old',if_revision:run.revision},who);
  assert.equal(status.unchanged,true);
  assert.equal(status.review_followup.task_id,'$run');
  ledger.event('old','codex',null,'leader.resumed',{});
  assert.equal(list.page(null,'stale').runs.length,0);
  assert.equal(engine.observe({run_id:'old'},who)[0].review_followup,undefined);
  assert.equal(ledger.read('old').revision,run.revision);
});

test('failed receipt creation rolls back the disposition and preserves the open review',t=>{
  const {engine,ledger,input,run}=fixture(t);
  const emit=ledger.event.bind(ledger);
  ledger.event=()=>{throw Error('write failed');};
  assert.throws(()=>closeReview(engine,input),/write failed/);
  assert.deepEqual(ledger.read(run.id),run);
  ledger.event=emit;
  assert.equal(closeReview(engine,input).closure.previous_status,'reviewing');
});
