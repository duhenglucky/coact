// Manual workspace cleanup: real Engine state machines in a temp data root.
// Covers exact-scope previews for finished runs and accepted subtasks, dirty
// workspaces with frozen artifact protection, live/paused/active refusals,
// symlink/foreign/escape/stale/double-cleanup behavior, preservation of
// artifacts, baselines and logs, receipt-based idempotence and restart, and
// the confirmation contract. No historical or real workspace is ever touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/runtime/engine.mjs';
import { processStamp } from '../src/runtime/adapters.mjs';
import { applyArtifact, freezeArtifact, manifest, readArtifact } from '../src/runtime/files.mjs';

function fixture(t, { tasks = 1 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coact-cleanup-'));
  const workspace = join(root, 'project');
  mkdirSync(workspace, { recursive: true });
  for (let i = 1; i <= tasks; i++) writeFileSync(join(workspace, `file-${i}.js`), `export const version = 1; // file-${i}\n`);
  const engine = new Engine({ dataRoot: join(root, 'data'), adapters: { available: () => true } });
  engine.tick = async () => {};
  t.after(() => { try { engine.ledger.close(); } catch { } rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'cleanup-test' };
  const plan = Array.from({ length: tasks }, (_, i) => ({ key: `task-${i + 1}`, objective: `任务 ${i + 1}`,
    executor: 'claude-code', writable_paths: [`file-${i + 1}.js`], acceptance_criteria: ['works'],
    ...(i > 0 ? { dependencies: [`task-${i}`] } : {}) }));
  const run = engine.start({ workspace, objective: 'cleanup validation', request_key: 'cleanup-' + Math.random(), tasks: plan }, leader);
  return { root, engine, run, leader, workspace };
}

// Turn one run into the shape a finished collaboration really has: accepted
// tasks with durable frozen artifacts applied to staging, plus a live-looking
// task workspace that still carries an uncommitted draft.
function acceptTask(engine, run, { index = 0, draft = true } = {}) {
  const fresh = engine.ledger.read(run.id);
  const task = fresh.tasks[index];
  task.workspace = join(fresh.directory, 'tasks', task.id, 'workspace');
  mkdirSync(task.workspace, { recursive: true });
  writeFileSync(join(task.workspace, `file-${index + 1}.js`), `export const version = 1; // file-${index + 1}\n`);
  task.base = manifest(task.workspace);
  writeFileSync(join(task.workspace, `file-${index + 1}.js`), `export const version = 2; // file-${index + 1}\n`);
  const artifact = freezeArtifact(task.workspace, task.base, join(fresh.directory, 'artifacts', task.id, 'a1'), task.writable_paths);
  if (draft) writeFileSync(join(task.workspace, 'draft.md'), 'uncommitted executor draft\n');
  task.artifacts = [artifact];
  task.state = 'accepted';
  task.staging_applied = true;
  task.submitted_snapshot = artifact.source_hash;
  applyArtifact(artifact, fresh.staging);
  fresh.status = 'completed';
  fresh.result = { integrated: true, files: ['app.js'], artifact_hash: artifact.digest };
  engine.ledger.save(fresh);
  return { run: engine.ledger.read(run.id), task, artifact };
}

const pathsOf = preview => preview.scopes.map(s => s.path).filter(Boolean).sort();

test('removing a large ordinary workspace yields to the event loop', async t => {
  const f = fixture(t);
  const { run, task, artifact } = acceptTask(f.engine, f.run);
  const cache = join(task.workspace, 'node_modules', 'build-cache');
  mkdirSync(cache, { recursive: true });
  for (let i = 0; i < 2000; i++) writeFileSync(join(cache, String(i)), 'cache');
  const preview = f.engine.cleanupPreview(run.id);
  let finished = false;
  const pending = f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true })
    .then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false, 'timers and I/O must run before recursive deletion finishes');
  assert.equal(f.engine.cleanupPreview(run.id).status, 'cleaning');
  const result = await pending;
  assert.equal(result.summary.failed, 0); assert.equal(result.summary.removed, 2);
  assert.ok(!existsSync(cache)); readArtifact(artifact);
});

test('preview lists exactly the owned disposable directories and never records or foreign paths', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const directory = realpathSync(run.directory); // previews report canonical paths
  mkdirSync(join(directory, 'verification-environments', 'a'.repeat(64)), { recursive: true });
  mkdirSync(join(directory, 'candidate-2026-10-24T10-00-00-000Z'), { recursive: true });
  mkdirSync(join(directory, 'foreign'), { recursive: true });
  writeFileSync(join(directory, 'foreign', 'keep.txt'), 'foreign\n');
  const preview = f.engine.cleanupPreview(run.id);
  assert.equal(preview.status, 'ready');
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(pathsOf(preview), [
    join(directory, 'candidate-2026-10-24T10-00-00-000Z'),
    join(directory, 'staging'),
    join(directory, 'tasks/task-1/workspace'),
    join(directory, 'verification-environments/' + 'a'.repeat(64))]);
  assert.equal(preview.counts.removable, 4);
  // Preview is side-effect free: no manager directories appear for a run that
  // never used one, and the foreign directory is not offered.
  assert.ok(!existsSync(join(directory, 'coact-workspaces')));
  assert.ok(!preview.scopes.some(s => s.path?.includes('foreign') || s.path === directory
    || s.path === join(directory, 'base') || s.path?.startsWith(join(directory, 'artifacts'))));
});

test('execution removes listed directories, preserves artifacts/baselines/logs and is idempotent', async t => {
  const f = fixture(t);
  const { run, task, artifact } = acceptTask(f.engine, f.run);
  // A recorded review workspace from the acceptance round joins the scope.
  const recorded = f.engine.ledger.read(run.id);
  const reviewWorkspace = join(recorded.directory, 'reviews', 'task-1', 'request-1', 'workspace');
  mkdirSync(reviewWorkspace, { recursive: true });
  writeFileSync(join(reviewWorkspace, 'file-1.js'), 'reviewer copy\n');
  recorded.tasks[0].review_workspace = reviewWorkspace;
  recorded.tasks[0].review_request_id = 'request-1';
  f.engine.ledger.save(recorded);
  const preview = f.engine.cleanupPreview(run.id);
  assert.ok(preview.scopes.some(s => s.kind === 'review-workspace' && s.path === realpathSync(reviewWorkspace)));
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.equal(result.summary.removed, preview.counts.removable);
  assert.equal(result.summary.failed, 0);
  for (const item of result.results) if (item.status === 'removed') assert.ok(!existsSync(item.path), item.path);
  // Everything that reconstruction and auditing need survives.
  assert.ok(existsSync(join(run.directory, 'base')));
  assert.ok(existsSync(join(run.directory, 'artifacts', 'task-1', 'a1', 'manifest.json')));
  readArtifact(artifact); // the frozen artifact stays durable after cleanup
  assert.ok(f.engine.ledger.events(run.id).some(e => e.type === 'workspace.cleanup' && e.payload.removed >= 1));
  const after = f.engine.ledger.read(run.id);
  assert.equal(after.tasks[0].workspace, undefined);
  assert.equal(after.tasks[0].base, undefined);
  assert.ok(after.tasks[0].workspace_cleanup, 'the cleaned accepted task carries a persistent cleanup marker');
  assert.equal(after.tasks[0].workspace_cleanup.scope, 'run');
  assert.equal(after.tasks[0].review_workspace, undefined, 'the cleared review copy reference is released too');
  assert.equal(after.status, 'completed');
  const receipt = JSON.parse(readFileSync(join(run.directory, 'cleanup-receipts', 'run.json'), 'utf8'));
  assert.equal(receipt.task_id, null);
  assert.ok(receipt.results.every(item => ['removed', 'already_cleaned'].includes(item.status)));
  assert.equal(receipt.results.find(item => item.kind === 'staging')?.status, 'removed');
  // A repeat with the old digest is stale, not a second delete.
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true }),
    error => error.code === 'stale_cleanup_preview');
  // A fresh preview shows the already-cleaned state and the repeat is honest.
  const fresh = f.engine.cleanupPreview(run.id);
  assert.equal(fresh.status, 'ready');
  assert.equal(fresh.counts.removable, 0);
  assert.ok(fresh.receipt?.completed_at);
  const repeat = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: fresh.digest, confirmed: true });
  assert.equal(repeat.summary.removed, 0);
  assert.equal(repeat.summary.already_cleaned, fresh.counts.absent);
  assert.equal(f.engine.ledger.events(run.id).filter(e => e.type === 'workspace.cleanup').length, 2);
});

test('stale previews are rejected when the collaboration changed in between', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const preview = f.engine.cleanupPreview(run.id);
  const fresh = f.engine.ledger.read(run.id); // any saved change bumps the revision the digest binds to
  fresh.title = '重命名后的协作';
  f.engine.ledger.save(fresh);
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true }),
    error => error.code === 'stale_cleanup_preview');
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: 'nope', confirmed: true }), /expected_digest/);
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: false }), /confirmed/);
});

test('active and paused collaborations refuse run cleanup with explicit reasons', async t => {
  const active = fixture(t);
  const seeded = acceptTask(active.engine, active.run);
  const revived = active.engine.ledger.read(seeded.run.id);
  revived.status = 'active'; active.engine.ledger.save(revived);
  const blocked = active.engine.cleanupPreview(active.run.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /进行中/);
  assert.deepEqual(blocked.scopes, []);
  await assert.rejects(active.engine.cleanupWorkspaces({ run_id: active.run.id, expected_digest: blocked.digest || '0'.repeat(64), confirmed: true }), /进行中/);

  const paused = fixture(t);
  const done = acceptTask(paused.engine, paused.run);
  const resting = paused.engine.ledger.read(done.run.id);
  resting.status = 'paused'; paused.engine.ledger.save(resting);
  const preview = paused.engine.cleanupPreview(paused.run.id);
  assert.equal(preview.status, 'blocked');
  assert.match(preview.reason, /暂停/);

  const cancelled = fixture(t);
  const finished = acceptTask(cancelled.engine, cancelled.run);
  const stopped = cancelled.engine.ledger.read(finished.run.id);
  stopped.status = 'cancelled'; stopped.tasks[0].worker = null; cancelled.engine.ledger.save(stopped);
  const ready = cancelled.engine.cleanupPreview(cancelled.run.id);
  assert.equal(ready.status, 'ready', 'a cancelled run with demonstrably no processes is cleanable');
  const live = cancelled.engine.ledger.read(finished.run.id);
  live.tasks[0].worker = { pid: process.pid, stamp: processStamp(process.pid), role: 'executor' };
  cancelled.engine.ledger.save(live);
  const refused = cancelled.engine.cleanupPreview(cancelled.run.id);
  assert.equal(refused.status, 'blocked');
  assert.match(refused.reason, /存活/);
});

test('task-scoped cleanup touches only that task and refuses unsafe subtasks', async t => {
  const f = fixture(t, { tasks: 2 });
  acceptTask(f.engine, f.run, { index: 0 });
  acceptTask(f.engine, f.run, { index: 1 });
  const preview = f.engine.cleanupPreview(f.run.id, 'task-1');
  assert.equal(preview.status, 'ready');
  assert.deepEqual(pathsOf(preview), [join(realpathSync(f.engine.ledger.read(f.run.id).directory), 'tasks/task-1/workspace')]);
  const result = await f.engine.cleanupWorkspaces({ run_id: f.run.id, task_id: 'task-1', expected_digest: preview.digest, confirmed: true });
  assert.equal(result.summary.removed, 1);
  const after = f.engine.ledger.read(f.run.id);
  assert.equal(after.tasks[0].workspace, undefined);
  assert.ok(after.tasks[1].workspace, 'the sibling task workspace stays untouched');
  assert.ok(existsSync(after.tasks[1].workspace));
  assert.equal(after.tasks[0].state, 'accepted', 'accepted state and records survive');
  assert.ok(after.tasks[0].artifacts.length);

  const unsafe = fixture(t, { tasks: 1 });
  const seeded = acceptTask(unsafe.engine, unsafe.run);
  const fresh = unsafe.engine.ledger.read(seeded.run.id);
  fresh.status = 'active';
  fresh.tasks[0].state = 'running';
  unsafe.engine.ledger.save(fresh);
  const running = unsafe.engine.cleanupPreview(unsafe.run.id, 'task-1');
  assert.equal(running.status, 'blocked');
  assert.match(running.reason, /正在实现/);
  const noStaging = unsafe.engine.ledger.read(unsafe.run.id);
  noStaging.tasks[0].state = 'accepted'; noStaging.tasks[0].staging_applied = false;
  unsafe.engine.ledger.save(noStaging);
  assert.match(unsafe.engine.cleanupPreview(unsafe.run.id, 'task-1').reason, /暂存区/);
  const noArtifact = unsafe.engine.ledger.read(unsafe.run.id);
  noArtifact.tasks[0].staging_applied = true; noArtifact.tasks[0].artifacts = [];
  unsafe.engine.ledger.save(noArtifact);
  assert.match(unsafe.engine.cleanupPreview(unsafe.run.id, 'task-1').reason, /成果版本/);
  // A live reviewer process on this task blocks even an accepted subtask.
  const withReviewer = unsafe.engine.ledger.read(unsafe.run.id);
  withReviewer.tasks[0].artifacts = seeded.task.artifacts;
  withReviewer.tasks[0].review_worker = { pid: process.pid, stamp: processStamp(process.pid), role: 'reviewer' };
  unsafe.engine.ledger.save(withReviewer);
  assert.match(unsafe.engine.cleanupPreview(unsafe.run.id, 'task-1').reason, /存活/);
});

test('dirty workspaces are disposable while the frozen artifact and its files stay intact', async t => {
  const f = fixture(t);
  const { run, artifact } = acceptTask(f.engine, f.run); // draft.md written after the freeze on purpose
  assert.ok(existsSync(join(f.engine.ledger.read(run.id).tasks[0].workspace, 'draft.md')));
  const files = JSON.parse(readFileSync(join(artifact.directory, 'manifest.json'), 'utf8')).delta.map(d => d.path);
  assert.deepEqual(files, ['file-1.js'], 'the draft was never part of the frozen artifact');
  const preview = f.engine.cleanupPreview(run.id);
  await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  readArtifact(artifact);
  assert.equal(readFileSync(join(artifact.directory, 'files', 'file-1.js'), 'utf8'), 'export const version = 2; // file-1\n');
  assert.equal(f.engine.ledger.read(run.id).tasks[0].workspace, undefined);
});

test('symlink swaps, escaped paths and blocked scopes are refused without following or widening', async t => {
  const outside = mkdtempSync(join(tmpdir(), 'coact-cleanup-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const recorded = f.engine.ledger.read(run.id);
  // Swap staging for a symlink pointing at a victim directory outside Coact.
  rmSync(join(recorded.directory, 'staging'), { recursive: true, force: true });
  mkdirSync(join(outside, 'victim'), { recursive: true });
  writeFileSync(join(outside, 'victim', 'keep.txt'), 'keep\n');
  symlinkSync(join(outside, 'victim'), join(recorded.directory, 'staging'));
  // Point the task workspace outside the run boundary.
  const fresh = f.engine.ledger.read(run.id);
  fresh.tasks[0].workspace = join(outside, 'escaped-workspace');
  mkdirSync(fresh.tasks[0].workspace, { recursive: true });
  mkdirSync(join(fresh.directory, 'verification-environments', 'b'.repeat(64)), { recursive: true });
  f.engine.ledger.save(fresh);
  const preview = f.engine.cleanupPreview(run.id);
  assert.equal(preview.status, 'ready', 'blocked individual scopes do not block the whole preview');
  const staging = preview.scopes.find(s => s.key === 'staging:current');
  const workspace = preview.scopes.find(s => s.kind === 'task-workspace');
  assert.equal(staging.blocked, true);
  assert.match(staging.reason, /符号链接/);
  assert.equal(workspace.blocked, true);
  assert.match(workspace.reason, /越出|允许位置/);
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.ok(result.summary.removed >= 1, 'safe scopes still clean');
  assert.equal(result.summary.blocked, 2);
  assert.ok(existsSync(join(outside, 'victim', 'keep.txt')), 'the symlink is never followed');
  assert.ok(existsSync(join(outside, 'escaped-workspace')), 'the escaped path is never deleted');
  assert.equal(existsSync(join(recorded.directory, 'staging')), true, 'the symlink itself is left in place');
  const receipt = JSON.parse(readFileSync(join(recorded.directory, 'cleanup-receipts', 'run.json'), 'utf8'));
  assert.ok(receipt.results.some(item => item.status === 'blocked' && item.error));
});

test('foreign directories inside the run boundary are never offered or removed', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  for (const name of ['notes', 'downloads', 'integration-check-not-a-checkout', 'staging-backup', 'targetx'])
    { mkdirSync(join(run.directory, name), { recursive: true }); writeFileSync(join(run.directory, name, 'f.txt'), 'x'); }
  const preview = f.engine.cleanupPreview(run.id);
  const canonical = realpathSync(run.directory);
  assert.deepEqual(pathsOf(preview).filter(p => p.startsWith(canonical) && !p.startsWith(join(canonical, 'tasks'))),
    [join(canonical, 'staging')], 'only the exact Coact-shaped staging copy is offered');
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  for (const name of ['notes', 'downloads', 'integration-check-not-a-checkout', 'staging-backup', 'targetx'])
    assert.ok(existsSync(join(run.directory, name, 'f.txt')), `${name} survives`);
});

test('managed workspaces are cleaned through manager receipts, including after an engine restart', async t => {
  const f = fixture(t);
  const seeded = acceptTask(f.engine, f.run, { draft: false });
  const baseline = await f.engine.ensureBaseline(seeded.run);
  assert.ok(baseline, 'the copy baseline captures the temp project');
  const reference = await f.engine.workspaceManager(seeded.run).createTaskWorkspace(baseline.baseline_id, { id: 'task-task-1-feed0001' });
  const fresh = f.engine.ledger.read(f.run.id);
  fresh.tasks[0].workspace = reference.workspace;
  fresh.tasks[0].base = reference.base;
  fresh.tasks[0].workspace_reference = reference.id;
  f.engine.ledger.save(fresh);
  const preview = f.engine.cleanupPreview(f.run.id);
  const managed = preview.scopes.find(s => s.workspace_id === 'task-task-1-feed0001');
  assert.ok(managed, 'the managed workspace is offered through its receipt');
  assert.equal(managed.kind, 'workspace');
  assert.deepEqual(managed.task_ids, ['task-1']);
  assert.ok(!preview.scopes.some(s => s.kind === 'task-workspace'), 'the managed path is not double-listed');
  assert.ok(existsSync(join(f.root, 'data', 'runs', f.run.id, 'coact-workspaces', 'baselines')), 'the frozen baseline exists');
  // Restart: a fresh engine reconstructs the manager from receipts and cleans.
  f.engine.ledger.close();
  const restarted = new Engine({ dataRoot: join(f.root, 'data'), adapters: { available: () => true } });
  restarted.tick = async () => {};
  t.after(() => { try { restarted.ledger.close(); } catch { } });
  const result = await restarted.cleanupWorkspaces({ run_id: f.run.id, expected_digest: preview.digest, confirmed: true });
  assert.ok(result.summary.removed >= 1);
  const removedManaged = result.results.find(item => item.workspace_id === 'task-task-1-feed0001');
  assert.equal(removedManaged.status, 'removed');
  assert.ok(!existsSync(reference.workspace));
  assert.ok(!existsSync(join(f.root, 'data', 'runs', f.run.id, 'coact-workspaces', 'receipts', 'task-task-1-feed0001.json')));
  assert.ok(existsSync(join(f.root, 'data', 'runs', f.run.id, 'coact-workspaces', 'baselines')), 'the baseline survives cleanup');
  const after = restarted.ledger.read(f.run.id);
  assert.equal(after.tasks[0].workspace, undefined);
  assert.equal(after.tasks[0].workspace_reference, undefined);
  // A later preview on the restarted engine finds nothing left to remove.
  const empty = restarted.cleanupPreview(f.run.id);
  assert.equal(empty.counts.removable, 0);
});

test('the cleaned accepted task keeps its records browsable and no longer breaks later checks', async t => {
  const f = fixture(t);
  const { run, artifact } = acceptTask(f.engine, f.run);
  const preview = f.engine.cleanupPreview(run.id);
  await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  const after = f.engine.ledger.read(run.id);
  // Records stay browsable through the engine's public surface.
  const artifactView = f.engine.artifact({ run_id: run.id, task_id: 'task-1' }, { role: 'leader', agent: 'codex', session: 'cleanup-test' });
  assert.equal(artifactView.digest, artifact.digest);
  assert.deepEqual(f.engine.ledger.read(run.id).tasks[0].reviews, [], 'review history untouched where it exists');
  assert.ok(f.engine.ledger.events(run.id).some(e => e.type === 'workspace.cleanup'));
  // A repeated cleanup is idempotent and the ledger keeps one event per action.
  const again = f.engine.cleanupPreview(run.id);
  await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: again.digest, confirmed: true });
  assert.equal(f.engine.ledger.events(run.id).filter(e => e.type === 'workspace.cleanup').length, 2);
});

test('leftover review copies from earlier requests are offered in run scope and removed', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const directory = realpathSync(f.engine.ledger.read(run.id).directory);
  const leftover = join(directory, 'reviews', 'task-1', 'older-request', 'workspace');
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, 'note.txt'), 'earlier review copy\n');
  const preview = f.engine.cleanupPreview(run.id);
  const scope = preview.scopes.find(s => s.key === 'review:task-1:older-request');
  assert.ok(scope, 'the earlier request copy is discovered through the owned layout');
  assert.equal(scope.path, join(directory, 'reviews', 'task-1', 'older-request', 'workspace'));
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.ok(!existsSync(leftover));
  assert.equal(result.summary.removed, preview.counts.removable);
  // A foreign-named directory under reviews/ is never offered.
  mkdirSync(join(directory, 'reviews', 'task-1', 'not a request'), { recursive: true });
  const next = f.engine.cleanupPreview(run.id);
  assert.ok(!next.scopes.some(s => s.path?.includes('not a request')));
});

test('a review workspace that fails its allowlist check keeps its recorded reference', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const fresh = f.engine.ledger.read(run.id);
  const reviewWorkspace = join(fresh.directory, 'reviews', 'task-1', 'request-2', 'workspace');
  mkdirSync(reviewWorkspace, { recursive: true });
  fresh.tasks[0].review_workspace = reviewWorkspace;
  fresh.tasks[0].review_request_id = 'request-1'; // the recorded request no longer names the path
  f.engine.ledger.save(fresh);
  const preview = f.engine.cleanupPreview(run.id);
  const scope = preview.scopes.find(s => s.kind === 'review-workspace');
  assert.equal(scope.blocked, true);
  assert.match(scope.reason, /验收请求不一致/);
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.equal(result.results.find(item => item.kind === 'review-workspace').status, 'blocked');
  const after = f.engine.ledger.read(run.id);
  assert.equal(after.tasks[0].review_workspace, reviewWorkspace, 'a blocked scope never loses its reference');
  assert.ok(existsSync(reviewWorkspace));
});

test('forged but digest-consistent receipts and pointers never become cleanup targets', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const directory = realpathSync(f.engine.ledger.read(run.id).directory);
  // A managed receipt re-pointed (with a valid digest) into the artifacts tree.
  const forged = join(directory, 'artifacts', 'forged-workspace');
  mkdirSync(forged, { recursive: true });
  const managerRoot = join(directory, 'coact-workspaces');
  mkdirSync(join(managerRoot, 'workspaces', 'forged-1'), { recursive: true });
  mkdirSync(join(managerRoot, 'receipts'), { recursive: true });
  const reference = { schema: 1, id: 'forged-1', role: 'task', kind: 'copy', workspace: forged,
    baseline: 'x', base: {}, base_digest: '0', read_only_paths: [], applied: [], created_at: new Date().toISOString() };
  const { hash } = await import('../src/runtime/config.mjs');
  const receipt = { ...reference }; receipt.digest = hash(JSON.stringify(receipt));
  writeFileSync(join(managerRoot, 'receipts', 'forged-1.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 });
  // Forged run.staging and run.integration pointers under protected roots.
  const forgedStaging = join(directory, 'artifacts', 'staging');
  mkdirSync(forgedStaging, { recursive: true });
  const forgedTarget = join(directory, 'base', 'target-x');
  mkdirSync(forgedTarget, { recursive: true });
  const fresh = f.engine.ledger.read(run.id);
  fresh.staging = forgedStaging;
  fresh.integration = { target: forgedTarget };
  f.engine.ledger.save(fresh);
  const preview = f.engine.cleanupPreview(run.id);
  assert.ok(!preview.scopes.some(s => s.workspace_id === 'forged-1' && !s.blocked),
    'the forged receipt is not offered as cleanable');
  assert.ok(!preview.scopes.some(s => s.key === 'staging:current' || s.key === 'integration:target'),
    'forged recorded pointers outside the run-directory root are not offered');
  assert.ok(!preview.scopes.some(s => s.path === forgedStaging || s.path === forgedTarget));
  const result = await f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.ok(existsSync(join(directory, 'artifacts', 'forged-workspace')), 'the forged receipt target survives');
  assert.ok(existsSync(join(directory, 'base', 'target-x')), 'the forged integration pointer survives');
  assert.ok(existsSync(forgedStaging));
  assert.ok(!result.results.some(item => item.path === forgedStaging || item.path === forgedTarget
    || item.workspace_id === 'forged-1' && item.status === 'removed'));
});

test('relaunching a retried task rebuilds the cleaned staging from the frozen input and accepted artifacts', async t => {
  const f = fixture(t, { tasks: 2 });
  acceptTask(f.engine, f.run, { index: 0, draft: false });
  // Task 2 fails and the run ends failed, so both are cleanable and retryable.
  const stopped = f.engine.ledger.read(f.run.id);
  stopped.tasks[1].state = 'failed';
  stopped.tasks[1].workspace = join(stopped.directory, 'tasks', 'task-2', 'workspace');
  stopped.status = 'failed';
  f.engine.ledger.save(stopped);
  const preview = f.engine.cleanupPreview(f.run.id);
  const cleaned = await f.engine.cleanupWorkspaces({ run_id: f.run.id, expected_digest: preview.digest, confirmed: true });
  assert.ok(cleaned.summary.removed >= 2);
  const after = f.engine.ledger.read(f.run.id);
  assert.equal(existsSync(after.staging), false, 'the combined staging copy was cleaned');
  await f.engine.control({ run_id: f.run.id, task_id: 'task-2', action: 'retry' }, f.leader);
  const queued = f.engine.ledger.read(f.run.id);
  assert.equal(queued.status, 'active');
  assert.equal(queued.tasks[1].state, 'queued');
  await f.engine.launch(queued, queued.tasks[1]);
  const relaunched = f.engine.ledger.read(f.run.id);
  assert.ok(existsSync(relaunched.staging), 'staging was reconstructed');
  assert.equal(readFileSync(join(relaunched.staging, 'file-1.js'), 'utf8'), 'export const version = 2; // file-1\n',
    'the accepted upstream artifact is applied to the rebuilt staging');
  assert.ok(existsSync(relaunched.tasks[1].workspace), 'the retried task workspace was created from the rebuilt staging');
  assert.ok(f.engine.ledger.events(f.run.id).some(e => e.type === 'workspace.staging_rebuilt'));
});

test('a run directory renamed behind a symlink is refused, never resolved or deleted through', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const runsRoot = join(f.root, 'data', 'runs');
  const canonical = join(runsRoot, run.id);
  const moved = join(runsRoot, 'other-run');
  // Exactly the reproduced attack shape: the recorded directory is renamed and
  // its canonical path replaced by a symlink. Resolving the expectation would
  // follow the link and clean the moved collaboration; comparing the resolved
  // record against the UNRESOLVED canonical path refuses instead.
  renameSync(canonical, moved);
  symlinkSync(moved, canonical);
  assert.throws(() => f.engine.cleanupPreview(run.id), /不一致|拒绝清理/);
  assert.throws(() => f.engine.cleanupPreview(run.id, 'task-1'), /不一致|拒绝清理/);
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: 'a'.repeat(64), confirmed: true }),
    /不一致|拒绝清理/);
  // Nothing was deleted through the link: the moved collaboration stays intact.
  assert.ok(existsSync(join(moved, 'staging')));
  assert.ok(existsSync(join(moved, 'artifacts', 'task-1', 'a1', 'manifest.json')));
  assert.ok(existsSync(join(moved, 'tasks', 'task-1', 'workspace')));
});

test('a symlinked runs parent is refused even when the run directory itself resolves inside it', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const data = join(f.root, 'data');
  renameSync(join(data, 'runs'), join(data, 'runs-real'));
  symlinkSync('runs-real', join(data, 'runs'));
  assert.throws(() => f.engine.cleanupPreview(run.id), /不一致|拒绝清理/);
  assert.ok(existsSync(join(data, 'runs-real', run.id, 'staging')), 'the moved data is never touched');
});

test('a symlinked cleanup-receipts container refuses preview and execution before any deletion or receipt write', async t => {
  const outside = mkdtempSync(join(tmpdir(), 'coact-cleanup-receipts-victim-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const recorded = f.engine.ledger.read(run.id);
  // Exactly the reproduced attack shape: the receipt CONTAINER itself is a
  // symlink to an outside victim whose run.json sentinel the unguarded
  // receipt save would overwrite after the deletions already went through.
  const victim = join(outside, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, 'run.json'), 'sentinel');
  symlinkSync(victim, join(recorded.directory, 'cleanup-receipts'));
  // Preview refuses at the run-directory boundary, before reading anything
  // through the link, for both scopes alike.
  assert.throws(() => f.engine.cleanupPreview(run.id), /cleanup-receipts.*拒绝清理/);
  assert.throws(() => f.engine.cleanupPreview(run.id, 'task-1'), /cleanup-receipts.*拒绝清理/);
  // Execution refuses too — before the staging copy is deleted.
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: 'a'.repeat(64), confirmed: true }),
    /cleanup-receipts.*拒绝清理/);
  assert.ok(existsSync(recorded.staging), 'staging was never deleted');
  assert.ok(existsSync(join(recorded.directory, 'tasks', 'task-1', 'workspace')), 'the task workspace was never deleted');
  assert.equal(readFileSync(join(victim, 'run.json'), 'utf8'), 'sentinel', 'the receipt write never escapes through the link');
});

test('a cleanup-receipts container that is a regular file is refused and never truncated or replaced', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run);
  const recorded = f.engine.ledger.read(run.id);
  writeFileSync(join(recorded.directory, 'cleanup-receipts'), 'not a directory');
  assert.throws(() => f.engine.cleanupPreview(run.id), /cleanup-receipts.*拒绝清理/);
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: run.id, expected_digest: 'a'.repeat(64), confirmed: true }),
    /cleanup-receipts.*拒绝清理/);
  assert.equal(readFileSync(join(recorded.directory, 'cleanup-receipts'), 'utf8'), 'not a directory');
  assert.ok(existsSync(recorded.staging), 'nothing was deleted through the file');
});

test('the receipt container is revalidated right before the save, so a mid-cleanup swap writes nothing outside', async t => {
  const outside = mkdtempSync(join(tmpdir(), 'coact-cleanup-receipts-race-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const f = fixture(t);
  const seeded = acceptTask(f.engine, f.run, { draft: false });
  // A managed workspace provides the async dispose seam between the boundary
  // check at execute entry and the receipt save at the end.
  const baseline = await f.engine.ensureBaseline(seeded.run);
  const reference = await f.engine.workspaceManager(seeded.run).createTaskWorkspace(baseline.baseline_id, { id: 'task-task-1-feed0001' });
  const seededRun = f.engine.ledger.read(f.run.id);
  seededRun.tasks[0].workspace = reference.workspace;
  seededRun.tasks[0].base = reference.base;
  seededRun.tasks[0].workspace_reference = reference.id;
  f.engine.ledger.save(seededRun);
  const preview = f.engine.cleanupPreview(f.run.id);
  assert.equal(preview.status, 'ready');
  const recorded = f.engine.ledger.read(f.run.id);
  const receiptsPath = join(recorded.directory, 'cleanup-receipts');
  const victim = join(outside, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, 'run.json'), 'sentinel');
  // Swap the (so far absent) receipt container for an outside symlink exactly
  // while execution sits between the deletions and the receipt write.
  let swapped = false;
  const realManager = f.engine.workspaceManager.bind(f.engine);
  f.engine.workspaceManager = run => ({ dispose: async id => {
    await realManager(run).dispose(id);
    if (!swapped) { swapped = true; symlinkSync(victim, receiptsPath); }
  } });
  await assert.rejects(f.engine.cleanupWorkspaces({ run_id: f.run.id, expected_digest: preview.digest, confirmed: true }),
    /cleanup-receipts.*拒绝清理/, 'the swapped container must refuse the receipt save');
  assert.equal(readFileSync(join(victim, 'run.json'), 'utf8'), 'sentinel', 'nothing was written through the link');
  assert.equal(f.engine.ledger.events(f.run.id).filter(e => e.type === 'workspace.cleanup').length, 0,
    'the refused save records no cleanup event');
  // Recovery: remove the swapped-in link itself and retry — the honest
  // already-cleaned receipt is then written inside the owned run directory.
  delete f.engine.workspaceManager;
  rmSync(receiptsPath);
  const retry = f.engine.cleanupPreview(f.run.id);
  assert.equal(retry.status, 'ready');
  const redone = await f.engine.cleanupWorkspaces({ run_id: f.run.id, expected_digest: retry.digest, confirmed: true });
  assert.equal(redone.summary.removed, 0);
  assert.ok(redone.summary.already_cleaned >= 1);
  const receipt = JSON.parse(readFileSync(join(receiptsPath, 'run.json'), 'utf8'));
  assert.ok(receipt.results.every(item => item.status === 'already_cleaned'));
  assert.equal(readFileSync(join(victim, 'run.json'), 'utf8'), 'sentinel');
});

test('an externally aliased data root still previews and cleans its own canonical run directory', async t => {
  const f = fixture(t);
  const { run } = acceptTask(f.engine, f.run, { draft: false });
  // The engine root itself is reached through a symlink (like /var on macOS):
  // canonicalizing the ENGINE ROOT keeps such installations cleanable while
  // symlinks inside the boundary stay refused.
  symlinkSync(join(f.root, 'data'), join(f.root, 'data-alias'));
  f.engine.ledger.close();
  const aliased = new Engine({ dataRoot: join(f.root, 'data-alias'), adapters: { available: () => true } });
  aliased.tick = async () => {};
  t.after(() => { try { aliased.ledger.close(); } catch { } });
  const preview = aliased.cleanupPreview(run.id);
  assert.equal(preview.status, 'ready', 'an aliased data root is not mistaken for a swapped run directory');
  const canonicalData = realpathSync(join(f.root, 'data'));
  assert.ok(preview.scopes.every(s => !s.path || s.path.startsWith(canonicalData + '/')), 'reported paths are canonical');
  const result = await aliased.cleanupWorkspaces({ run_id: run.id, expected_digest: preview.digest, confirmed: true });
  assert.equal(result.summary.failed, 0);
  assert.ok(result.summary.removed >= 1);
});

test('a cleaned accepted task refuses retry/revise/reassign and relaunch with follow-up guidance', async t => {
  const f = fixture(t, { tasks: 2 });
  acceptTask(f.engine, f.run, { index: 0 });
  acceptTask(f.engine, f.run, { index: 1 });
  const active = f.engine.ledger.read(f.run.id);
  active.status = 'active'; // a non-terminal run keeps revise/reassign reachable
  f.engine.ledger.save(active);
  const preview = f.engine.cleanupPreview(f.run.id, 'task-1');
  assert.equal(preview.status, 'ready');
  await f.engine.cleanupWorkspaces({ run_id: f.run.id, task_id: 'task-1', expected_digest: preview.digest, confirmed: true });
  const after = f.engine.ledger.read(f.run.id);
  assert.equal(after.tasks[0].workspace, undefined);
  assert.equal(after.tasks[0].state, 'accepted', 'the accepted record stays browsable');
  assert.deepEqual(Object.keys(after.tasks[0].workspace_cleanup).sort(), ['at', 'scope']);
  assert.equal(after.tasks[0].workspace_cleanup.scope, 'task');
  assert.ok(after.tasks[0].workspace_cleanup.at);
  assert.equal(after.tasks[1].workspace_cleanup, undefined, 'only the cleaned task is marked');
  // Every control that would relaunch the task from the bare baseline is
  // refused with guidance instead of silently losing the accepted work.
  for (const action of ['retry', 'revise', 'reassign'])
    await assert.rejects(f.engine.control({ run_id: f.run.id, task_id: 'task-1', action, objective: '继续' }, f.leader),
      /手动清理/, `${action} must refuse a cleaned accepted task`);
  // Launch backstop: even a queued cleaned task is parked in attention, never
  // resurrected from baseline+artifact as if the accepted work never happened.
  const queued = f.engine.ledger.read(f.run.id);
  queued.tasks[0].state = 'queued';
  f.engine.ledger.save(queued);
  const fresh = f.engine.ledger.read(f.run.id);
  await f.engine.launch(fresh, fresh.tasks[0]);
  const parked = f.engine.ledger.read(f.run.id);
  assert.equal(parked.tasks[0].state, 'attention');
  assert.match(parked.last_error, /手动清理/);
  assert.equal(parked.tasks[0].workspace, undefined, 'no workspace is silently rebuilt');
  // The untouched sibling still revises normally.
  await f.engine.control({ run_id: f.run.id, task_id: 'task-2', action: 'revise', objective: '继续调整' }, f.leader);
  const revised = f.engine.ledger.read(f.run.id);
  assert.equal(revised.tasks[1].state, 'queued');
  assert.equal(revised.tasks[0].workspace, undefined, 'the parked task is never rebuilt by the sibling revision');
  assert.ok(revised.tasks[0].workspace_cleanup, 'the cleanup marker survives the sibling revision');
});
