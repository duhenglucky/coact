import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRun, filterRuns, RUN_FILTERS, taskDisplayState, runDisplayState, taskActivityCounts } from '../web/run-filter.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const approval = (overrides = {}) => ({ id: 'a1', status: 'pending', used: 0, expires_at: '2026-10-18T13:00:00Z', ...overrides });
const makeRun = (overrides = {}) => ({ id: 'r1', status: 'active', tasks: [], approvals: [], ...overrides });

test('合法活动态归 active', () => {
  for (const status of ['active', 'queued', 'launching', 'running', 'accepted', 'changes_requested', 'integrating', 'pausing', 'cancelling'])
    assert.equal(classifyRun(makeRun({ status }), NOW), 'active', status);
});

test('completed/cancelled 优先归 done，终态子任务的历史 review 不改变分类', () => {
  assert.equal(classifyRun(makeRun({ status: 'completed' }), NOW), 'done');
  assert.equal(classifyRun(makeRun({ status: 'cancelled' }), NOW), 'done');
  // 终态优先：待验收子任务与有效授权都不能把已结束的 run 拉回其他分类
  assert.equal(classifyRun(makeRun({ status: 'completed', tasks: [{ id: 't1', state: 'review_requested' }] }), NOW), 'done');
  assert.equal(classifyRun(makeRun({ status: 'cancelled', approvals: [approval()] }), NOW), 'done');
  // 已到终态的子任务携带的 review 历史同样不影响
  const accepted = [{ id: 't1', state: 'accepted', reviews: [{ decision: 'accepted', notes: '历史验收记录' }] }];
  assert.equal(classifyRun(makeRun({ status: 'completed', tasks: accepted }), NOW), 'done');
  assert.equal(classifyRun(makeRun({ status: 'active', tasks: accepted }), NOW), 'active');
});

test('attention/failed/paused/waiting_user 归 attention', () => {
  for (const status of ['attention', 'failed', 'paused', 'waiting_user'])
    assert.equal(classifyRun(makeRun({ status }), NOW), 'attention', status);
});

test('有效未消费的 pending 授权归 attention；过期、已消费、已决定的不算', () => {
  assert.equal(classifyRun(makeRun({ approvals: [approval()] }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ summary: { needs_user: true } }), NOW), 'attention');
  for (const invalid of [
    approval({ expires_at: '2026-10-18T11:00:00Z' }),
    approval({ used: 1 }),
    approval({ status: 'denied' }),
    approval({ status: 'approved', used: 0 }),
  ]) assert.equal(classifyRun(makeRun({ approvals: [invalid] }), NOW), 'active', JSON.stringify(invalid));
});

test('run 整体或非终态子任务处于 review_requested/reviewing 归 review', () => {
  for (const status of ['review_requested', 'reviewing']) {
    assert.equal(classifyRun(makeRun({ status }), NOW), 'review', status);
    assert.equal(classifyRun(makeRun({ tasks: [{ id: 't1', state: status }] }), NOW), 'review', status);
  }
  assert.equal(classifyRun(makeRun({ tasks: [{ id: 't1', state: 'running' }, { id: 't2', state: 'reviewing' }] }), NOW), 'review');
});

test('分类优先级：done > attention > review > active', () => {
  assert.equal(classifyRun(makeRun({ status: 'attention', tasks: [{ id: 't1', state: 'review_requested' }] }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ status: 'active', tasks: [{ id: 't1', state: 'review_requested' }], approvals: [approval()] }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ status: 'completed', tasks: [{ id: 't1', state: 'reviewing' }], approvals: [approval()] }), NOW), 'done');
});

test('未知状态归 attention', () => {
  assert.equal(classifyRun(makeRun({ status: 'hibernated' }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ status: '' }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ status: undefined }), NOW), 'attention');
  assert.equal(classifyRun({ id: 'x' }, NOW), 'attention');
  assert.equal(classifyRun(null, NOW), 'attention');
});

test('未知整体状态即使带待验收子任务也归 attention（回归）', () => {
  // 回归：未知 status 先于子任务判断，review_requested/reviewing 子任务不能把它归成 review
  assert.equal(classifyRun(makeRun({ status: 'new-unknown-status', tasks: [{ id: 't1', state: 'review_requested' }] }), NOW), 'attention');
  assert.equal(classifyRun(makeRun({ status: 'future-state', tasks: [{ id: 't2', state: 'reviewing' }] }), NOW), 'attention');
});

test('filterRuns 接受四类与 all；未知筛选回退 all', () => {
  assert.deepEqual(RUN_FILTERS, ['all', 'active', 'review', 'stale', 'attention', 'done']);
  const runs = [makeRun({ id: 'a', status: 'active' }), makeRun({ id: 'b', status: 'review_requested' }),
    makeRun({ id: 'c', status: 'attention' }), makeRun({ id: 'd', status: 'completed' })];
  assert.deepEqual(filterRuns(runs, 'active', NOW).map(r => r.id), ['a', 'b']);
  assert.deepEqual(filterRuns(runs, 'review', NOW).map(r => r.id), ['b']);
  assert.deepEqual(filterRuns(runs, 'attention', NOW).map(r => r.id), ['c']);
  assert.deepEqual(filterRuns(runs, 'done', NOW).map(r => r.id), ['d']);
  assert.deepEqual(filterRuns(runs, 'all', NOW).map(r => r.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(filterRuns(runs).map(r => r.id), ['a', 'b', 'c', 'd']);
  for (const bogus of ['bogus', 'DONE', '', null])
    assert.deepEqual(filterRuns(runs, bogus, NOW).map(r => r.id), ['a', 'b', 'c', 'd'], String(bogus));
  assert.deepEqual(filterRuns(null, 'all', NOW), []);
  assert.deepEqual(filterRuns(null, 'attention', NOW), []);
});

test('保留原顺序与对象引用，不修改原数组、run、tasks 或 approvals', () => {
  const runs = [
    makeRun({ id: 'done-1', status: 'completed', tasks: [{ id: 't1', state: 'accepted', reviews: [{ decision: 'accepted' }] }] }),
    makeRun({ id: 'active-1', status: 'active', tasks: [{ id: 't2', state: 'running' }] }),
    makeRun({ id: 'attention-1', status: 'paused', approvals: [approval()] }),
    makeRun({ id: 'review-1', status: 'active', tasks: [{ id: 't3', state: 'review_requested' }] }),
    makeRun({ id: 'done-2', status: 'cancelled' }),
  ];
  const snapshot = structuredClone(runs);
  const done = filterRuns(runs, 'done', NOW);
  assert.deepEqual(done.map(r => r.id), ['done-1', 'done-2']);
  assert.equal(done[0], runs[0]);
  assert.equal(done[1], runs[4]);
  assert.notEqual(done, runs);
  const all = filterRuns(runs, 'all', NOW);
  assert.equal(all.length, runs.length);
  assert.deepEqual(all.map(r => r.id), runs.map(r => r.id));
  all.forEach((run, index) => assert.equal(run, runs[index]));
  assert.deepEqual(runs, snapshot);
});

test('分类与筛选使用同一 now：授权跨过过期时刻后离开 attention', () => {
  const expiring = makeRun({ approvals: [approval({ expires_at: '2026-10-18T12:30:00Z' })] });
  assert.equal(classifyRun(expiring, Date.parse('2026-10-18T12:29:00Z')), 'attention');
  assert.equal(classifyRun(expiring, Date.parse('2026-10-18T12:31:00Z')), 'active');
  assert.equal(filterRuns([expiring], 'attention', Date.parse('2026-10-18T12:29:00Z')).length, 1);
  assert.deepEqual(filterRuns([expiring], 'attention', Date.parse('2026-10-18T12:31:00Z')), []);
});

test('默认 now 生效：未过期的授权在默认时间下仍归 attention', () => {
  assert.equal(classifyRun(makeRun({ approvals: [approval({ expires_at: '2999-01-01T00:00:00Z' })] })), 'attention');
  assert.equal(classifyRun(makeRun({ status: 'active' })), 'active');
});

test('已结束协作中的未收口任务只显示历史状态，不改写验收账本', () => {
  for (const status of ['cancelled', 'completed']) {
    for (const state of ['reviewing', 'review_requested', 'running', 'queued', 'waiting_user']) {
      const run = makeRun({ status, tasks: [{ state }] }), before = structuredClone(run);
      assert.deepEqual(taskDisplayState(run, run.tasks[0]), { state: 'closed', previous_state: state });
      assert.equal(classifyRun(run, NOW), 'done');
      assert.deepEqual(run, before);
    }
    for (const state of ['accepted', 'completed', 'cancelled', 'failed'])
      assert.deepEqual(taskDisplayState({ status }, { state }), { state });
  }
  assert.deepEqual(taskDisplayState({ status: 'active' }, { state: 'reviewing' }), { state: 'reviewing' });
});

test('整项协作计数与状态标签一致：两个验收子任务计为一项待验收协作', () => {
  const run = makeRun({ tasks: [{ state: 'reviewing' }, { state: 'reviewing' }] });
  assert.equal(filterRuns([run], 'review', NOW).length, 1);
  assert.equal(filterRuns([run], 'active', NOW).length, 1);
  assert.equal(runDisplayState(run, NOW), 'reviewing');
  assert.equal(runDisplayState(makeRun({ tasks: [{ state: 'review_requested' }] }), NOW), 'review_requested');
  assert.equal(runDisplayState({ ...run, status: 'cancelled' }, NOW), 'cancelled');
  assert.equal(runDisplayState({ ...run, status: 'attention' }, NOW), 'attention');
});

test('mixed review/development runs match both filters without duplicating a run', () => {
  const runs = [makeRun({ id: 'dev', tasks: [{ state: 'running' }, { state: 'running' }] }),
    makeRun({ id: 'mixed', tasks: [{ state: 'running' }, { state: 'review_requested' }] }),
    makeRun({ id: 'old', status: 'cancelled', tasks: [{ state: 'reviewing' }, { state: 'running' }] })];
  const before = structuredClone(runs), counts = taskActivityCounts(runs, NOW);
  assert.equal(counts.total, 4);assert.equal(counts.developing, 3);assert.equal(counts.review, 1);
  assert.deepEqual(filterRuns(runs, 'active', NOW).map(r => r.id), ['dev', 'mixed']);
  assert.deepEqual(filterRuns(runs, 'review', NOW).map(r => r.id), ['mixed']);
  assert.deepEqual(runs, before);
});

test('paused tasks and tasks waiting for approval are not counted as developing', () => {
  const counts = taskActivityCounts([makeRun({ status: 'paused', tasks: [{ state: 'running' }, { state: 'accepted' }] }),
    makeRun({ tasks: [{ id: 't', state: 'running' }], approvals: [approval({ task_id: 't' })] })], NOW);
  assert.equal(counts.developing, 0);assert.equal(counts.paused, 1);assert.equal(counts.accepted, 1);assert.equal(counts.attention, 1);
});

test('进行中包含子任务与整体验收，保留准确标签，排除历史状态', () => {
  for (const state of ['review_requested', 'reviewing']) {
    const runs = [makeRun({status:state}), makeRun({tasks:[{state}]})];
    for (const run of runs) {
      assert.equal(runDisplayState(run, NOW), state);
      for (const filter of ['active','review']) assert.deepEqual(filterRuns([run], filter, NOW), [run]);
      for (const status of ['completed','cancelled','paused','failed','unknown'])
        assert.deepEqual(filterRuns([{...run, status}], 'active', NOW), []);
    }
  }
});

test('需处理协作仅在另有未阻塞的开发任务时也匹配进行中', () => {
  const worker = {id:'w',state:'running'};
  const blocked = {id:'b',state:'launching',execution_blocker:'native_requires_project_full_access'};
  const mixed = makeRun({status:'attention',tasks:[worker, blocked]});
  assert.equal(classifyRun(mixed, NOW), 'attention');
  assert.deepEqual(filterRuns([mixed], 'attention', NOW), [mixed]);
  const other = [
    makeRun({tasks:[blocked]}),
    makeRun({tasks:[worker],approvals:[approval({task_id:'w'})]}),
    ...['paused','completed','cancelled','failed','unknown'].map(status=>makeRun({status,tasks:[worker]}))
  ];
  assert.deepEqual(filterRuns([mixed,...other], 'active', NOW), [mixed]);
});
