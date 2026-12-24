import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffStages, taskHandoff, HANDOFF_EVENT_TYPES } from '../web/handoff.js';

function event(seq, type, payload = {}) { return { seq, type, actor: 'codex', at: '2026-10-18T10:00:00Z', payload }; }

test('long rework conversations reduce to six milestones without losing or duplicating any underlying event', () => {
  const events = [event(1,'run.created'),event(2,'task.assigned'),event(3,'task.claimed')];
  for (let i=4;i<70;i++) events.push(event(i,'file.read',{path:'source.mjs'}));
  events.push(event(70,'review.requested',{task_id:'work'}),event(71,'review.started'),
    event(72,'review.changes_requested'),event(73,'task.claimed'),event(74,'file.written'),
    event(75,'review.requested',{task_id:'work'}),event(76,'review.started'),event(77,'review.accepted'),
    event(78,'review.requested',{task_id:'$run'}),event(79,'review.started'),event(80,'review.accepted'),
    event(81,'integration.started'),event(82,'run.completed'),event(83,'session.exited'));
  const snapshot = structuredClone(events);
  const stages = handoffStages({ events, status:'completed' });
  assert.equal(stages.length,6);
  assert.deepEqual(stages.map(stage=>stage.key),['assignment','execution','rework','submission','review','delivery']);
  assert.equal(stages.find(stage=>stage.key==='submission').event.seq,75);
  assert.equal(stages.find(stage=>stage.key==='review').event.seq,80);
  assert.deepEqual(stages.flatMap(stage=>stage.records).map(e=>e.seq),events.map(e=>e.seq));
  assert.ok(stages.find(stage=>stage.key==='execution').interactions.every(e=>e.type!=='file.read'));
  assert.deepEqual(events,snapshot);
});

test('pending human decisions stay visible while expired, denied and consumed approvals remain in drill-down records', () => {
  const events = [event(1,'task.assigned'),event(2,'task.claimed'),event(3,'approval.requested',{approval_id:'expired'}),
    event(4,'approval.requested',{approval_id:'live'}),event(5,'approval.requested',{approval_id:'denied'}),
    event(6,'approval.requested',{approval_id:'used'})];
  const approvals=[{id:'live',status:'pending',used:0,expires_at:'2026-10-18T11:00:00Z'},
    {id:'expired',status:'pending',used:0,expires_at:'2026-10-18T09:00:00Z'},
    {id:'denied',status:'denied',used:0,expires_at:'2026-10-18T11:00:00Z'},
    {id:'used',status:'pending',used:1,expires_at:'2026-10-18T11:00:00Z'}];
  const stages=handoffStages({events,approvals,status:'active'},Date.parse('2026-10-18T10:00:00Z'));
  assert.equal(stages.find(stage=>stage.key==='approval').event.payload.approval_id,'live');
  assert.deepEqual(stages.flatMap(stage=>stage.records).map(e=>e.seq),events.map(e=>e.seq));
});

test('incomplete or technical-only history never invents a submission, review, or successful delivery', () => {
  assert.deepEqual(handoffStages({events:[],status:'completed'}),[]);
  const events=[event(5,'adapter.connected'),event(6,'file.read')];
  const stages=handoffStages({events,status:'running'});
  assert.equal(stages.length,1);assert.equal(stages[0].key,'activity');
  assert.equal(stages[0].event.seq,6);assert.equal(stages[0].records.length,2);
  const failed=handoffStages({events:[...events,event(7,'adapter.error')],status:'attention'});
  assert.equal(failed.at(-1).key,'attention');
  assert.equal(failed.some(stage=>stage.key==='delivery'),false);
  const resumed = handoffStages({ events: [event(1,'task.assigned'),event(2,'run.paused'),event(3,'leader.resumed'),event(4,'task.claimed')], status:'active' });
  assert.equal(resumed.some(stage=>stage.key==='delivery'),false, 'a historical pause must not be shown as the current outcome after resume');
  assert.equal(resumed.flatMap(stage=>stage.records).length,4);
});

test('task drill-down isolates its handoffs, includes its approval receipts and never labels overall delivery as task acceptance', () => {
  const run = { status: 'completed', tasks: [{ id: 'a' }, { id: 'b' }], approvals: [{ id: 'approval-a', task_id: 'a' }], events: [
    event(1, 'task.assigned', { task_id: 'a' }), event(2, 'task.assigned', { task_id: 'b' }),
    event(3, 'approval.approved', { approval_id: 'approval-a' }), event(4, 'review.accepted', { task_id: 'b' }),
    event(5, 'run.completed', { task_id: '$run' })] };
  const before = structuredClone(run), selected = taskHandoff(run, 'a');
  assert.deepEqual(selected.events.map(e => e.seq), [1, 3]);assert.deepEqual(selected.tasks.map(t => t.id), ['a']);
  assert.equal(handoffStages(selected).some(stage => stage.key === 'delivery'), false);
  assert.deepEqual(run, before);assert.equal(taskHandoff(run, ''), run);
  assert.throws(() => taskHandoff(run, 'missing'), /Unknown task/);
  assert.ok(HANDOFF_EVENT_TYPES.includes('verification.completed'));assert.ok(!HANDOFF_EVENT_TYPES.includes('file.read'));
});

test('Antigravity follow-up and replies remain visible without inventing a review request', () => {
  const events = ['task.assigned','task.claimed','handoff.reply','handoff.followup','handoff.reply','adapter.error']
    .map((type, index) => event(index+1,type,{task_id:'review',message:'reply '+index}));
  const stages = handoffStages({status:'attention',events:events.filter(e=>HANDOFF_EVENT_TYPES.includes(e.type))});
  assert.deepEqual(stages.flatMap(stage=>stage.interactions),events);
  assert.ok(stages.some(stage=>stage.key==='followup'));
  assert.ok(stages.some(stage=>stage.key==='reply' && stage.event.seq===5));
  assert.ok(!stages.some(stage=>stage.key==='submission'));
});
