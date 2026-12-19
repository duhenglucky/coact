// Manual cleanup UI: the pure state helpers behind web/cleanup.js. The DOM
// renderer is exercised in the browser by manual verification; these checks
// pin the exact preview/result/receipt wording contract without a browser.
// The delivery-wording assertions pin the user-steering contract: only an
// actually integrated result may claim 已合入.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describePreview, describeResults, receiptLine, scopeLabel } from '../web/cleanup.js';

test('scope labels name the exact kind of owned directory', () => {
  assert.equal(scopeLabel({ kind: 'workspace', role: 'task' }), '托管工作区 · 任务');
  assert.equal(scopeLabel({ kind: 'workspace', role: 'reviewer' }), '托管工作区 · 独立验收');
  assert.equal(scopeLabel({ kind: 'workspace' }), '托管工作区');
  assert.equal(scopeLabel({ kind: 'task-workspace' }), '任务工作区');
  assert.equal(scopeLabel({ kind: 'review-workspace' }), '独立验收副本');
  assert.equal(scopeLabel({ kind: 'staging' }), '组合成果暂存区');
  assert.equal(scopeLabel({ kind: 'integration-copy' }), '集成验证副本');
  assert.equal(scopeLabel({ kind: 'verification-copy' }), '验证环境副本');
  assert.equal(scopeLabel({ kind: 'unknown-kind' }), 'unknown-kind');
  assert.equal(scopeLabel(null), '目录');
});

test('previews distinguish blocked, ready, partially blocked and already-cleaned scopes', () => {
  assert.deepEqual(describePreview(null), { state: 'idle', text: '' });
  assert.equal(describePreview({ status: 'cleaning', reason: '正在清理，可继续切换页面' }).state, 'cleaning');
  const blocked = describePreview({ status: 'blocked', reason: '协作状态为「进行中」…' });
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.text, /进行中/);
  const ready = describePreview({ status: 'ready', counts: { removable: 3, absent: 1, blocked: 0 } });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.text, '3 个目录可清理 · 1 个已不存在（将记为已清理）。');
  assert.equal(ready.text.slice(-1), '。'.slice(-1) || ';');
  const mixed = describePreview({ status: 'ready', counts: { removable: 0, absent: 2, blocked: 1 } });
  assert.equal(mixed.state, 'partial');
  assert.match(mixed.text, /1 个路径存在风险/);
  const clean = describePreview({ status: 'ready', counts: { removable: 0, absent: 2, blocked: 0 } });
  assert.equal(clean.state, 'clean');
  assert.match(clean.text, /已不存在/);
  const empty = describePreview({ status: 'ready', counts: { removable: 0, absent: 0, blocked: 0 } });
  assert.equal(empty.state, 'clean');
  assert.match(empty.text, /没有记录在册/);
});

test('results report removed, already-cleaned, failed and blocked scopes truthfully', () => {
  const success = describeResults({ summary: { removed: 4, already_cleaned: 1, failed: 0, blocked: 0 } });
  assert.equal(success.state, 'success');
  assert.match(success.text, /已删除 4 个目录/);
  assert.match(success.text, /1 个本就不存在/);
  const failed = describeResults({ summary: { removed: 0, already_cleaned: 0, failed: 2, blocked: 0 } });
  assert.equal(failed.state, 'failed');
  assert.match(failed.text, /2 个失败/);
  assert.match(failed.text, /重试/);
  const partial = describeResults({ summary: { removed: 3, already_cleaned: 0, failed: 1, blocked: 1 } });
  assert.equal(partial.state, 'partial');
  assert.match(partial.text, /1 个被拒绝/);
  const repeat = describeResults({ summary: { removed: 0, already_cleaned: 3, failed: 0, blocked: 0 } });
  assert.equal(repeat.state, 'success');
  assert.match(repeat.text, /3 个本就不存在/);
  const nothing = describeResults({ summary: { removed: 0, already_cleaned: 0, failed: 0, blocked: 0 } });
  assert.equal(nothing.state, 'success');
});

test('receipt lines are rendered only for real timestamps', () => {
  assert.equal(receiptLine(null), null);
  assert.equal(receiptLine({}), null);
  assert.equal(receiptLine({ completed_at: 'not-a-time' }), null);
  const line = receiptLine({ completed_at: '2026-10-24T12:00:00.000Z' });
  assert.match(line, /上次清理：/);
  assert.match(line, /2026/);
});

test('delivery wording claims integration only when the result really integrated', async () => {
  const { summarizeRun } = await import('../src/runtime/summary.mjs');
  const leader = 'codex';
  const base = { leader, created_at: '2026-10-24T00:00:00.000Z', tasks: [{ id: 'impl', state: 'accepted', executor: 'claude-code' }] };
  // The API phase strings stay compatible; the accurate patch-vs-integration
  // explanation is additive in delivery_note, which the web app prefers.
  const accepted = summarizeRun({ ...base, status: 'active', result: null });
  assert.equal(accepted.phase, '子任务已验收，等待整体交付');
  assert.match(accepted.delivery_note, /补丁已交付/);
  assert.match(accepted.delivery_note, /未自动合入原项目/);
  assert.match(accepted.delivery_note, /外部手动合入状态未记录/);
  // Only an actually integrated result may claim 合入.
  const integrated = summarizeRun({ ...base, status: 'completed', result: { integrated: true } });
  assert.equal(integrated.phase, '已完成并集成');
  assert.match(integrated.delivery_note, /已集成到原项目/);
  const patch = summarizeRun({ ...base, status: 'completed', result: { integrated: false } });
  assert.equal(patch.phase, '已完成（仅补丁，未集成）');
  assert.match(patch.delivery_note, /仅补丁交付/);
  assert.match(patch.delivery_note, /未自动合入原项目/);
  assert.match(patch.delivery_note, /外部手动合入状态未记录/);
  assert.ok(!patch.delivery_note.includes('已集成到原项目'));
  // States without a delivery explanation carry no note; cancelled never claims a merge.
  assert.equal(summarizeRun({ ...base, status: 'cancelled' }).delivery_note, undefined);
  assert.equal(summarizeRun({ ...base, status: 'cancelled' }).phase, '已取消');
});

test('the web app prefers the additive delivery note for the visible status fields', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  // The top status line and the 运行与交付 panel both fall back from the note
  // to the compatible phase string, so the accurate wording is what shows.
  const wired = source.split('delivery_note||run.summary?.phase').length - 1;
  assert.ok(wired >= 2, `expected the delivery note in the status line and 运行与交付 panel, found ${wired}`);
});

test('the sidebar cleanup box targets the selected subtask scope, not always the whole run', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const renderSide = source.slice(source.indexOf('function renderSide'), source.indexOf('function renderTasks'));
  // On 任务详情 the sidebar follows the task picker: a selected subtask offers
  // THAT subtask's cleanup (compact), the whole-run selection offers the run.
  assert.match(renderSide, /const task=selectedTask\(run\);renderCleanup\(node,run,\{\.\.\.cleanupHooks,taskId:task\?\.id\|\|null,compact:!!task\}/);
});
