import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { textPage, compactVerification } from '../src/runtime/context.mjs';
import { artifactIndex } from '../src/runtime/progressive.mjs';
import { hostTools, workerTools, valid } from '../src/runtime/protocol.mjs';

const leader = { role: 'leader', agent: 'codex', session: 'progressive-test' };
function fixture(t, count = 1) {
  const root = mkdtempSync(join(tmpdir(), 'coact-progressive-')), workspace = join(root, 'project'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'source.txt'), 'start\n' + '中😀'.repeat(10000) + '\nneedle target\nlast\n');
  writeFileSync(join(workspace, 'other.txt'), 'small');
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const created = engine.start({ workspace, objective: 'Read only what is needed', request_key: 'one', tasks: Array.from({ length: count }, (_, i) => ({
    key: 'task-' + i, objective: 'Implement task ' + i, executor: 'claude-code', writable_paths: [i ? `out-${i}.txt` : 'source.txt'], acceptance_criteria: ['All checks pass'] })) }, leader);
  const run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'worker'); task.base = copySnapshot(run.staging, task.workspace); task.state = 'launching'; task.attempt = 'attempt'; engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, 'attempt', 'executor', 'claude-code')); engine.claim(cap);
  return { engine, run, cap, task, workspace };
}
function detail(engine, id, section, extra = {}) {
  let content = '', offset = 0, page;
  do { [page] = engine.observe({ run_id: id, section, ...extra, offset, limit: 30000 }, leader); content += page.content; offset = page.next_offset; } while (offset !== null);
  return JSON.parse(content);
}
test('default status stays below 8KB despite huge historical reports; details and task pages preserve every record', t => {
  const { engine, run } = fixture(t, 20), current = engine.ledger.read(run.id);
  for (const task of current.tasks) { task.reports = [{ id: `report-${task.id}`, code: 0, stdout: 'REPORT-BODY'.repeat(10000) }];
    task.reviews = [{ decision: 'changes_requested', notes: 'REPRO '.repeat(5000) }]; }
  engine.ledger.save(current);
  const [status] = engine.observe({ run_id: run.id }, leader), wire = JSON.stringify([status]);
  assert.ok(Buffer.byteLength(wire) < 8000); assert.ok(!wire.includes('REPORT-BODY')); assert.equal(status.tasks_page.total, 20);
  const ids = status.tasks.map(t => t.id); let offset = status.tasks_page.next_offset;
  while (offset !== null) { const [p] = engine.observe({ run_id: run.id, task_offset: offset }, leader); ids.push(...p.tasks.map(t => t.id)); offset = p.tasks_page.next_offset; }
  assert.equal(new Set(ids).size, 20);
  assert.equal(detail(engine, run.id, 'reports', { task_id: 'task-0', report_id: 'report-task-0' }).stdout, current.tasks[0].reports[0].stdout);
  assert.equal(detail(engine, run.id, 'reviews', { task_id: 'task-0' })[0].notes, current.tasks[0].reviews[0].notes);
  assert.throws(() => engine.observe({ run_id: run.id, section: 'reports', task_id: 'task-1', report_id: 'report-task-0' }, leader), /Unknown verification/);
  const [contract] = engine.observe({ run_id: run.id, section: 'contract', task_id: 'task-0' }, leader);
  const [unchanged] = engine.observe({ run_id: run.id, section: 'contract', task_id: 'task-0', if_digest: contract.digest }, leader);
  assert.equal(unchanged.unchanged, true); assert.equal(unchanged.content, undefined);
});
test('unchanged polling is tiny, event cursor survives noisy reads and incremental pages without missing a handoff', t => {
  const { engine, run } = fixture(t);
  for (let i = 0; i < 10; i++) engine.ledger.event(run.id, 'worker', 'codex', 'task.handoff', { task_id: 'task-0', notes: 'BIG'.repeat(10000) });
  const [first] = engine.observe({ run_id: run.id }, leader); assert.equal(first.history_omitted, true);
  for (let i = 0; i < 250; i++) engine.ledger.event(run.id, 'worker', null, 'file.read', { task_id: 'task-0' });
  const [quiet] = engine.observe({ run_id: run.id, cursor: first.next_cursor, if_revision: first.revision }, leader);
  assert.equal(quiet.unchanged, true); assert.equal(quiet.events.length, 0); assert.ok(quiet.next_cursor > first.next_cursor); assert.ok(Buffer.byteLength(JSON.stringify(quiet)) < 1000);
  const expected = Array.from({ length: 13 }, () => engine.ledger.event(run.id, 'worker', 'codex', 'task.submitted', { task_id: 'task-0' }));
  let cursor = quiet.next_cursor, seen = [], page;
  do { [page] = engine.observe({ run_id: run.id, cursor }, leader); seen.push(...page.events.map(e => e.seq)); cursor = page.next_cursor; } while (page.events_more);
  assert.deepEqual(seen, expected);
});
test('explicit larger pages reduce round trips, reconstruct Unicode exactly, and default remains bounded', () => {
  const text = '中😀'.repeat(12000);
  const read = limit => { let content = '', offset = 0, calls = 0; do { const p = textPage(text, { offset, ...(limit ? { limit } : {}) });
    assert.ok(Buffer.byteLength(p.content) <= (limit || 6000)); assert.ok(!/[\uD800-\uDBFF]$/.test(p.content)); content += p.content; offset = p.next_offset; calls++; } while (offset !== null); return { content, calls }; };
  const small = read(), large = read(30000); assert.equal(large.content, text); assert.equal(small.content, text); assert.ok(large.calls < small.calls / 3);
});
test('search, range, batch, digest and stale capabilities preserve file access boundaries', t => {
  const { engine, cap } = fixture(t);
  const found = engine.read(cap, { path: 'source.txt', query: 'needle' }); assert.equal(found.matches[0].line, 3);
  assert.match(engine.read(cap, { path: 'source.txt', start_line: 3, end_line: 3 }).content, /^needle target$/);
  const batch = engine.read(cap, { files: [{ path: 'other.txt' }, { path: 'source.txt', limit: 200 }], limit: 2000 });
  assert.equal(batch.files.length, 2); assert.equal(batch.files[0].content, 'small'); assert.notEqual(batch.files[1].next_offset, null);
  const same = engine.read(cap, { path: 'other.txt', if_digest: batch.files[0].digest }); assert.equal(same.unchanged, true); assert.equal(same.content, undefined);
  engine.write(cap, { path: 'source.txt', content: 'changed' }); assert.equal(engine.read(cap, { path: 'source.txt', if_digest: batch.files[1].digest }).content, 'changed');
  assert.throws(() => engine.read(cap, { path: '../outside' }), /Path|relative/);
  assert.throws(() => engine.read({ ...cap, attempt: 'stale' }, { files: [{ path: 'other.txt' }] }), /active/);
  assert.throws(() => engine.read(cap, { path: 'other.txt', files: [{ path: 'other.txt' }] }), /not both/);
});
test('lightweight notes preserve live attempt, contract, artifacts and token capability; wrong leader cannot communicate', async t => {
  const { engine, cap, run } = fixture(t), before = engine.ledger.read(run.id);
  const ack = await engine.control({ run_id: run.id, task_id: 'task-0', action: 'note', reason: 'Keep existing tests, submit the current result.' }, leader);
  assert.equal(ack.restarted, false); assert.match(ack.delivery, /next get_assignment/);
  const after = engine.ledger.read(run.id); assert.deepEqual(after, before);
  assert.equal(engine.claim(cap).messages.at(-1).message, 'Keep existing tests, submit the current result.');
  assert.match(detail(engine, run.id, 'messages')[0].message, /Keep existing tests/);
  await assert.rejects(engine.control({ run_id: run.id, action: 'note', reason: 'take over' }, { ...leader, session: 'other' }), /leader|session/i);
});
test('read metrics count overlapping bytes only in the same attempt, digest and role; telemetry does not change revision', t => {
  const { engine, run, cap } = fixture(t), revision = engine.ledger.read(run.id).revision;
  engine.read(cap, { path: 'other.txt' }); engine.read(cap, { path: 'other.txt', offset: 1, limit: 3 });
  engine.ledger.recordRead({ ...cap, role: 'reviewer' }, 'other.txt', engine.read(cap, { path: 'other.txt', if_digest: 'different' }).digest, 0, 'small');
  engine.ledger.recordRead({ ...cap, attempt: 'new' }, 'other.txt', 'changed-hash', 0, 'small');
  engine.ledger.measure(run.id, cap.task_id, 'executor', 'worker_read_file', 120);
  const metrics = detail(engine, run.id, 'metrics'), executor = metrics.reads.find(r => r.role === 'executor');
  assert.equal(executor.repeated_bytes, 8); assert.equal(metrics.reads.find(r => r.role === 'reviewer').repeated_bytes, 0);
  assert.equal(metrics.tools[0].response_bytes, 120); assert.equal(metrics.tools[0].phase, 'development'); assert.equal(engine.ledger.read(run.id).revision, revision);
});
test('completed verification removes successful logs, retains failure diagnostics and explicitly ends polling', () => {
  for (const duplicate of [false, true]) { const r = compactVerification({ id: 'r', code: 0, duplicate, status: 'completed', stdout: 'SUCCESS'.repeat(100000), stderr: 'WARN'.repeat(10000) });
    assert.equal(r.stop_polling, true); assert.equal(r.output_more, true); assert.equal(r.stdout, ''); assert.ok(Buffer.byteLength(JSON.stringify(r)) < 1000); }
  const failure = compactVerification({ id: 'f', code: 1, status: 'completed', stderr: 'x'.repeat(10000) + ' ERROR', failure_kind: 'sandbox_environment', guidance: 'Do not repeat' });
  assert.match(failure.stderr, /ERROR$/); assert.equal(failure.failure_kind, 'sandbox_environment');
});
test('artifact index is bounded and complete through pages; protocol accepts progressive fields without granting extra operations', () => {
  const delta = Array.from({ length: 50 }, (_, i) => ({ path: `src/file-${i}.ts`, before: null, after: { hash: 'a'.repeat(64) } }));
  let offset = 0, seen = []; do { const p = artifactIndex({ digest: 'd', delta, criteria: ['x'.repeat(10000)], reports: [], reviews: [] }, { run_id: 'run', index_offset: offset });
    assert.ok(Buffer.byteLength(JSON.stringify(p)) < 8000); assert.equal(p.criteria_truncated, true); seen.push(...p.delta); offset = p.next_index_offset; } while (offset !== null);
  assert.deepEqual(seen, delta);
  assert.equal(valid({ run_id: 'r', section: 'reports', report_id: 'e', task_id: 't', limit: 30000 }, hostTools.find(t => t.name === 'coact_observe').inputSchema), true);
  assert.equal(valid({ files: [{ path: 'one', if_digest: 'hash' }], limit: 30000 }, workerTools('executor').find(t => t.name === 'read_file').inputSchema), true);
  assert.equal(workerTools('reviewer').some(t => t.name === 'write_file'), false);
});

test('completed compact status distinguishes patch delivery from integration; full delivery evidence remains on demand', t => {
  const { engine, run } = fixture(t), current = engine.ledger.read(run.id);
  current.status = 'completed'; current.delivery = 'patch'; current.result = { integrated: false, artifact: { digest: 'frozen', directory: '/saved' } }; engine.ledger.save(current);
  const [status] = engine.observe({ run_id: run.id }, leader); assert.equal(status.result.integrated, false); assert.equal(status.delivery, 'patch');
  assert.equal(detail(engine, run.id, 'result').result.artifact.directory, '/saved');
});
