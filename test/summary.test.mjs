import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRun } from '../src/runtime/summary.mjs';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const baseRun = (overrides = {}) => ({
  status: 'running', leader: 'leader-1', workspace: '/tmp/ws',
  tasks: [{ id: 't1', state: 'running', executor: 'exec-1', worker: { pid: 42 } }],
  ...overrides,
});

test('真实调度阶段：连接、排队、子任务通过与最终集成分别呈现', () => {
  for (const [state, phase] of [['launching', '正在连接执行端'], ['queued', '等待执行'], ['accepted', '子任务已验收，等待整体交付']]) {
    const out = summarizeRun(baseRun({ status: 'active', tasks: [{ state, executor: 'claude-code' }] }));
    assert.equal(out.phase, phase);
  }
  assert.equal(summarizeRun(baseRun({ status: 'integrating', tasks: [{ state: 'accepted' }] })).phase, '正在集成验证');
});

test('有效 pending 授权：等用户', () => {
  const run = baseRun();
  const out = summarizeRun(run,
    [{ status: 'pending', expires_at: '2026-10-18T13:00:00Z', used: 0 }],
    [{ pid: 42, role: 'executor', state: 'alive' }], NOW);
  assert.equal(out.phase, '等待用户授权');
  assert.equal(out.responsible, '用户');
  assert.equal(out.needs_user, true);
});

test('过期 / 拒绝 / 已消费授权均无效', () => {
  const procs = [{ pid: 42, role: 'executor', state: 'alive' }];
  for (const a of [
    { status: 'pending', expires_at: '2026-10-18T11:00:00Z', used: 0 },
    { status: 'denied', expires_at: '2026-10-18T13:00:00Z', used: 0 },
    { status: 'approved', expires_at: '2026-10-18T13:00:00Z', used: 1 },
  ]) {
    const out = summarizeRun(baseRun(), [a], procs, NOW);
    assert.equal(out.needs_user, false);
    assert.equal(out.phase, '正在工作');
  }
});

test('review_requested：等leader验收，不称正在review', () => {
  const run = baseRun({ tasks: [{ id: 't1', state: 'review_requested', executor: 'exec-1' }] });
  const out = summarizeRun(run, [], [], NOW);
  assert.equal(out.phase, '等待leader验收');
  assert.equal(out.responsible, 'leader-1');
  assert.equal(out.needs_user, false);
});

test('reviewing：leader验收中', () => {
  const run = baseRun({ tasks: [{ id: 't1', state: 'reviewing', executor: 'exec-1' }] });
  const out = summarizeRun(run, [], [], NOW);
  assert.equal(out.phase, 'leader验收中');
});

test('running 且匹配 pid 的 alive 进程：正在工作', () => {
  const out = summarizeRun(baseRun(), [],
    [{ pid: 99, role: 'x', state: 'alive' }, { pid: 42, role: 'executor', state: 'alive' }], NOW);
  assert.equal(out.phase, '正在工作');
  assert.equal(out.responsible, 'exec-1');
});

test('running 但无存活进程证据：执行状态待确认', () => {
  for (const procs of [[], [{ pid: 42, role: 'executor', state: 'exited' }]]) {
    const out = summarizeRun(baseRun(), [], procs, NOW);
    assert.equal(out.phase, '执行状态待确认');
  }
});

test('paused/cancelled 区分进程是否仍存活', () => {
  const mk = (state, procs) => summarizeRun(baseRun({ tasks: [{ id: 't1', state, executor: 'exec-1', worker: { pid: 42 } }] }), [], procs, NOW).phase;
  assert.equal(mk('paused', [{ pid: 42, role: 'executor', state: 'alive' }]), '暂停请求中，进程仍在运行');
  assert.equal(mk('paused', [{ pid: 42, role: 'executor', state: 'paused' }]), '进程暂停中');
  assert.equal(mk('paused', [{ pid: 42, role: 'executor', state: 'exited' }]), '已暂停');
  assert.equal(mk('paused', []), '已暂停');
  assert.equal(mk('cancelled', [{ pid: 42, role: 'executor', state: 'alive' }]), '取消请求中，进程仍在运行');
  assert.equal(mk('cancelled', []), '已取消');
});

test('attention / failed：需处理', () => {
  const att = summarizeRun(baseRun({ tasks: [{ id: 't1', state: 'attention', executor: 'exec-1' }] }), [], [], NOW);
  assert.equal(att.phase, '需要处理');
  assert.equal(att.responsible, 'leader-1');
  const fail = summarizeRun(baseRun({ tasks: [{ id: 't1', state: 'failed', executor: 'exec-1' }], last_error: 'boom' }), [], [], NOW);
  assert.equal(fail.phase, '执行失败：boom');
});

test('completed：区分已集成与仅补丁；accepted 不算集成', () => {
  const mk = result => summarizeRun(baseRun({ status: 'completed', tasks: [{ id: 't1', state: 'completed', executor: 'exec-1' }], result }), [], [], NOW).phase;
  assert.equal(mk({ integrated: true, files: ['a'], artifact_hash: 'h' }), '已完成并集成');
  assert.equal(mk({ integrated: false, files: ['a'], artifact_hash: 'h' }), '已完成（仅补丁，未集成）');
  assert.equal(mk(undefined), '已完成（仅补丁，未集成）');
});

test('delivery 优先 artifact.directory，否则 workspace', () => {
  const a = summarizeRun(baseRun({ artifact: { directory: '/art/dir' } }), [], [], NOW);
  assert.equal(a.delivery, '/art/dir');
  const b = summarizeRun(baseRun(), [], [], NOW);
  assert.equal(b.delivery, '/tmp/ws');
});

test('输入不被修改', () => {
  const run = baseRun({ tasks: [{ id: 't1', state: 'running', executor: 'exec-1', worker: { pid: 42 } }], last_error: 'x' });
  const approvals = [{ status: 'pending', expires_at: '2026-10-18T13:00:00Z', used: 0 }];
  const processes = [{ pid: 42, role: 'executor', state: 'alive' }];
  const snap = { run: structuredClone(run), approvals: structuredClone(approvals), processes: structuredClone(processes) };
  summarizeRun(run, approvals, processes, NOW);
  assert.deepEqual(run, snap.run);
  assert.deepEqual(approvals, snap.approvals);
  assert.deepEqual(processes, snap.processes);
});

// ---- 依据 review 反馈补充的真实结构回归测试 ----

test('run 终态 completed + 子任务 accepted + integrated：已完成并集成', () => {
  const run = baseRun({
    status: 'completed',
    tasks: [{ id: 't1', state: 'accepted', executor: 'exec-1' }],
    result: { integrated: true, files: ['a'], artifact_hash: 'h' },
  });
  const out = summarizeRun(run, [], [], NOW);
  assert.match(out.phase, /已完成并集成/);
});

test('run 终态 completed + 子任务 accepted + 未集成：仅补丁', () => {
  const run = baseRun({
    status: 'completed',
    tasks: [{ id: 't1', state: 'accepted', executor: 'exec-1' }],
    result: { integrated: false, files: ['a'], artifact_hash: 'h' },
  });
  assert.equal(summarizeRun(run, [], [], NOW).phase, '已完成（仅补丁，未集成）');
});

test('run.status=paused 且子任务 running：由 run.status 决定，不报待确认', () => {
  const run = baseRun({
    status: 'paused',
    tasks: [{ id: 't1', state: 'running', executor: 'exec-1', worker: { pid: 42 } }],
  });
  assert.doesNotMatch(summarizeRun(run, [], [{ pid: 42, role: 'executor', state: 'paused' }], NOW).phase, /待确认/);
  assert.equal(summarizeRun(run, [], [{ pid: 42, role: 'executor', state: 'paused' }], NOW).phase, '进程暂停中');
  assert.equal(summarizeRun(run, [], [{ pid: 42, role: 'executor', state: 'alive' }], NOW).phase, '暂停请求中，进程仍在运行');
  assert.equal(summarizeRun(run, [], [], NOW).phase, '已暂停');
});

test('run.status=cancelled 且子任务 running：看全部相关进程', () => {
  const run = baseRun({
    status: 'cancelled',
    tasks: [{ id: 't1', state: 'running', executor: 'exec-1', worker: { pid: 42 } }],
  });
  assert.equal(summarizeRun(run, [], [], NOW).phase, '已取消');
  assert.equal(summarizeRun(run, [], [{ pid: 42, role: 'executor', state: 'exited' }], NOW).phase, '已取消');
});

test('暂停/取消时任何 alive 的执行或验收进程都不得报已停止', () => {
  const run = baseRun({
    status: 'paused',
    tasks: [{ id: 't1', state: 'running', executor: 'exec-1', worker: { pid: 42 } }],
  });
  const out = summarizeRun(run, [],
    [{ pid: 42, role: 'executor', state: 'exited' }, { pid: 77, role: 'reviewer', state: 'alive' }], NOW);
  assert.equal(out.phase, '暂停请求中，进程仍在运行');
});

test('整体验收：run.status=review_requested 且子任务均为 accepted', () => {
  const run = baseRun({
    status: 'review_requested',
    tasks: [{ id: 't1', state: 'accepted', executor: 'exec-1' }],
  });
  const out = summarizeRun(run, [], [], NOW);
  assert.equal(out.phase, '等待leader验收');
  assert.equal(out.responsible, 'leader-1');
});

test('整体验收：run.status=reviewing 且子任务均为 accepted', () => {
  const run = baseRun({
    status: 'reviewing',
    tasks: [{ id: 't1', state: 'accepted', executor: 'exec-1' }],
  });
  assert.equal(summarizeRun(run, [], [], NOW).phase, 'leader验收中');
});

test('多任务并行不只看最后一个 task', () => {
  const run = baseRun({
    status: 'running',
    tasks: [
      { id: 't1', state: 'completed', executor: 'exec-1' },
      { id: 't2', state: 'review_requested', executor: 'exec-2' },
    ],
  });
  assert.equal(summarizeRun(run, [], [], NOW).phase, '等待leader验收');
});
