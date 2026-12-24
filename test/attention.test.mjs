import test from 'node:test';
import assert from 'node:assert/strict';
import { attentionGuide } from '../web/attention.js';
const now = Date.parse('2026-10-23T08:00:00Z');
const run = values => ({ id:'actual-run', workspace:'/project', leader:'codex', status:'attention', tasks:[], ...values });
test('overall rejection shows actual notes and leader instructions, never a blind resume or retry', () => {
  const input = Object.freeze(run({tasks:[{id:'a',state:'accepted'}],reviews:[{decision:'changes_requested',notes:'11 个目标路径冲突；成果已另外交付'}]}));
  const g=attentionGuide(input,now); assert.match(g.title,/验收退回/);assert.match(g.notes,/11 个/);assert.equal(g.owner,'leader');
  assert.ok(g.actions.includes('copy'));assert.ok(g.actions.includes('cancel'));assert.ok(!g.actions.includes('resume'));assert.ok(!g.actions.includes('retry'));
  assert.match(g.prompt,/actual-run/);assert.match(g.steps.join(' '),/不会改成验收通过/);
});
test('valid pending approval belongs to user; expired requests do not invent an approval action', () => {
  const a={status:'pending',expires_at:'2026-10-23T09:00:00Z',used:0};
  assert.deepEqual(attentionGuide(run({approvals:[a]}),now).actions,['approvals']);
  const g=attentionGuide(run({status:'waiting_user',approvals:[{...a,expires_at:'2026-10-23T07:00:00Z'}]}),now);
  assert.equal(g.owner,'leader');assert.ok(!g.actions.includes('approvals'));
});
test('paused can resume; failed attempts only retry after every relevant process is confirmed exited', () => {
  assert.ok(attentionGuide(run({status:'paused'}),now).actions.includes('resume'));
  for(const state of ['alive','paused','unknown'])assert.ok(!attentionGuide(run({tasks:[{id:'a',state:'failed'}],processes:[{task_id:'a',state}]}),now).actions.includes('retry'));
  assert.ok(attentionGuide(run({tasks:[{id:'a',state:'failed'}],processes:[{task_id:'a',state:'exited'}]}),now).actions.includes('retry'));
});
test('conflict and rework limits explain what to change; active and terminal runs have no blocker card', () => {
  assert.match(attentionGuide(run({last_error:'Integration conflict: value.mjs'}),now).title,/冲突/);
  assert.match(attentionGuide(run({last_error:'Rework limit reached'}),now).steps.join(' '),/返工安排/);
  for(const status of ['completed','cancelled','active','review_requested'])assert.equal(attentionGuide(run({status}),now),null);
});

test('project access is a user decision with a settings link even without command approvals', () => {
  const task = {id:'a', state:'waiting_user', executor:'antigravity', execution_blocker:'native_requires_project_full_access'};
  const input = run({status:'active', permissions:{full_access:false}, approvals:[], tasks:[{id:'other',state:'failed'}, task, {...task,id:'b'}]});
  const guide = attentionGuide(input,now);
  assert.equal(guide.owner,'user');
  assert.equal(guide.task_id,'a');
  assert.deepEqual(guide.actions.filter(a=>a==='settings'),['settings']);
  assert.ok(!guide.actions.includes('retry'));
  assert.match(guide.reason,/Antigravity.*2 个子任务.*整个项目/);
  assert.match(guide.steps.join(' '),/自动重新排队/);
  for (const changed of [{status:'completed'},{status:'cancelled'},{permissions:{full_access:true}}])
    assert.ok(!attentionGuide({...input,...changed},now)?.actions.includes('settings'));
  assert.ok(!attentionGuide(run({tasks:[{state:'waiting_user'}]}),now)?.actions.includes('settings'));
});
