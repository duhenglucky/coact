// Manual workspace cleanup for finished collaborations and accepted subtasks
// (design 15.4/16). The local browser user may preview and then remove exactly
// the Coact-owned disposable directories of one run or one task: task/review
// workspaces, managed WorkspaceManager workspaces, the combined staging copy,
// integration candidate/target/check copies and prepared verification copies.
//
// Never offered for deletion: the user's original project, immutable artifacts,
// the frozen input copy (base) and WorkspaceManager baselines (both needed to
// reconstruct a cleaned accepted task), session and command logs and evidence,
// the ledger, foreign directories, the run root itself and anything reached
// through a symlink. Every path is allowlisted by exact shape, canonicalized
// and lstat-checked; a preview is digest-bound to the current run revision and
// revalidated before execution. Each execution atomically persists a per-scope
// receipt plus one ledger event, so cleanup status stays traceable and a
// repeated operation is an honest already_cleaned instead of a second delete.
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { hash, now } from './config.mjs';
import { readWorkspaceReceipts } from './workspaces.mjs';
import { processState } from './adapters.mjs';
import { readArtifact } from './files.mjs';

export const CLEANUP_SCHEMA = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_SCOPE = /^[0-9a-f]{64}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const TASK_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const inside = (root, path) => path === root || path.startsWith(root + sep);
const present = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const safeReaddir = path => { try { return readdirSync(path).sort(); } catch { return []; } };
const DELETE = Symbol('delete-field');

function stalePreview() {
  const error = new Error('清理预览已过期：协作状态刚刚变化，请重新获取预览后再确认');
  error.code = 'stale_cleanup_preview';
  return error;
}

// The run directory is the deletion boundary. It must be exactly the engine's
// own canonical path under <real engine root>/runs/<run id>. The comparison
// resolves the RECORDED directory but never the expected path: a run directory
// that was renamed and replaced by a symlink (or a symlinked runs parent)
// resolves elsewhere and is refused, while an externally aliased data root
// (/var -> /private/var) still matches because the engine root itself is
// canonicalized. Every cleanup target is validated against this boundary.
function runDirectory(engine, run) {
  const directory = run.directory;
  if (typeof directory !== 'string' || !directory) throw new Error('协作记录缺少运行目录，无法清理');
  if (typeof run.id !== 'string' || !run.id || run.id !== basename(run.id) || run.id === '.' || run.id === '..')
    throw new Error('协作记录的运行标识无效，拒绝清理');
  let real, expected;
  try {
    real = realpathSync(directory);
    expected = join(realpathSync(engine.root), 'runs', run.id);
  }
  catch (error) { throw new Error(`协作运行目录不可用：${error.message}`); }
  if (real !== expected) throw new Error('协作运行目录与引擎数据目录不一致（可能被重命名或替换为符号链接），拒绝清理');
  // The receipt container is part of the same deletion boundary: a
  // cleanup-receipts replaced by a symlink (or a regular file) would carry the
  // receipt read and the atomic receipt write OUTSIDE the owned run — after
  // the deletions have already happened. Refuse here, before any preview read
  // and before any deletion; saveReceipt rechecks again right before writing.
  validatedReceiptsDirectory(expected);
  return expected;
}

// Validate the cleanup-receipts container in place. Only a missing container
// is acceptable (it is created on the first save); anything else must be a
// REAL directory whose canonical location is exactly this path inside the
// canonical run directory. The comparison is absolute, so an externally
// aliased engine root (/var -> /private/var) still validates: the expected
// path is built from the canonicalized engine root, never from the alias.
export function validatedReceiptsDirectory(directory) {
  const receipts = join(directory, 'cleanup-receipts');
  let stat;
  try { stat = lstatSync(receipts); }
  catch (error) {
    if (error.code === 'ENOENT') return receipts;
    throw new Error(`cleanup-receipts 目录无法检查（${error.message}），拒绝清理`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error('cleanup-receipts 已被替换为符号链接或非目录，拒绝清理且绝不写入');
  let real;
  try { real = realpathSync(receipts); }
  catch (error) { throw new Error(`cleanup-receipts 无法解析真实路径（${error.message}），拒绝清理`); }
  if (real !== receipts)
    throw new Error('cleanup-receipts 不是运行目录内的真实目录（可能被替换为符号链接），拒绝清理');
  return receipts;
}

// The user's original project, canonicalized; a cleanup target may never
// overlap it in either direction. A missing project simply cannot match.
function projectRoot(run) {
  try { return realpathSync(run.workspace); } catch { return null; }
}

// Roots that hold records or reconstruction input. These five have no
// cleanable descendants at all; the shape-rooted directories below
// (coact-workspaces, reviews, tasks, integration-check,
// verification-environments) expose only their exact allowlisted leaves.
const PROTECTED_CHILDREN = ['base', 'artifacts', 'commands', 'sessions', 'reviews', 'tasks',
  'coact-workspaces', 'cleanup-receipts', 'integration-check', 'verification-environments'];
const NO_LEAF_ROOTS = ['base', 'artifacts', 'commands', 'sessions', 'cleanup-receipts'];

// Validate one candidate path in place. Sets present/blocked/reason on the
// scope entry and never throws for an inspectable path. `canonicalize`
// re-expresses a recorded path under the canonical run directory, so a
// symlinked DATA_ROOT prefix stays usable while any symlink INSIDE the owned
// boundary is still refused.
function validateScopePath(entry, directory, project, canonicalize) {
  const path = entry.path;
  if (typeof path !== 'string' || !path) { entry.present = false; entry.blocked = true; entry.reason = '路径记录缺失，无法清理'; return entry; }
  let stat = null;
  try { stat = lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') { entry.present = false; return entry; } // already cleaned
    entry.present = false; entry.blocked = true; entry.reason = `无法检查路径：${error.message}`; return entry;
  }
  entry.present = true;
  if (stat.isSymbolicLink()) { entry.blocked = true; entry.reason = '路径已被替换为符号链接；绝不跟随链接删除'; return entry; }
  if (!stat.isDirectory()) { entry.blocked = true; entry.reason = '路径不是目录，拒绝按目录清理'; return entry; }
  let real;
  try { real = realpathSync(path); }
  catch (error) { entry.blocked = true; entry.reason = `无法解析真实路径：${error.message}`; return entry; }
  // The canonical truth must match the path's canonical form: a mismatch is
  // either a symlink swapped into an inside-boundary path or a pointer that
  // simply lives outside the run directory. Both are refused, with the honest
  // reason, and nothing is ever followed.
  const canonicalPath = canonicalize(path);
  if (real !== canonicalPath) {
    entry.blocked = true;
    entry.reason = inside(directory, canonicalPath) ? '路径包含符号链接组件，拒绝清理' : '路径越出本次协作的运行目录，拒绝清理';
    return entry;
  }
  if (real === directory || PROTECTED_CHILDREN.some(name => real === join(directory, name))) {
    entry.blocked = true; entry.reason = '该目录是运行根目录或记录／基线目录，不参与清理'; return entry;
  }
  // Defense in depth: even a digest-consistent forged pointer must never land
  // inside a record/baseline subtree, which has no cleanable descendants.
  if (NO_LEAF_ROOTS.some(name => inside(join(directory, name), real))) {
    entry.blocked = true; entry.reason = '该目录位于成果、基线或日志记录目录内，不参与清理'; return entry;
  }
  if (!inside(directory, real)) { entry.blocked = true; entry.reason = '路径越出本次协作的运行目录，拒绝清理'; return entry; }
  if (project && (inside(project, real) || inside(real, project))) {
    entry.blocked = true; entry.reason = '路径与原项目重叠，拒绝清理'; return entry;
  }
  return entry;
}

// -- Live process accounting: uncertainty counts as live ----------------------

function workerLive(worker) {
  if (!worker?.pid) return false;
  return processState(worker) !== 'exited'; // 'alive' | 'paused' | 'unknown' all block cleanup
}

function liveHandles(engine, runId, taskId = null) {
  const exact = taskId ? [`${runId}/${taskId}/executor`, `${runId}/${taskId}/reviewer`, `${runId}/${taskId}`] : null;
  const runLevel = taskId ? [] : [`${runId}/$run/reviewer`, `${runId}/$run`];
  const scoped = [];
  for (const [key, handle] of engine.children)
    if (key.startsWith(runId + '/') && (!exact || exact.includes(key) || runLevel.includes(key))) scoped.push(handle);
  for (const [key, command] of engine.commands)
    if (key.startsWith(runId + '/') && (!exact || exact.includes(key) || runLevel.includes(key))) scoped.push(command);
  return scoped;
}

function runLiveProcesses(run, engine, taskId = null) {
  const live = [];
  for (const task of run.tasks) {
    if (taskId && task.id !== taskId) continue;
    for (const worker of [task.worker, task.review_worker, task.command])
      if (workerLive(worker)) live.push({ task_id: task.id, role: worker.role || 'executor', state: processState(worker) });
  }
  if (!taskId) for (const worker of [run.review_worker, run.command])
    if (workerLive(worker)) live.push({ task_id: '$run', role: worker.role || 'reviewer', state: processState(worker) });
  for (const handle of liveHandles(engine, run.id, taskId))
    if (workerLive(handle)) live.push({ task_id: taskId || '$run', role: handle.role || 'worker', state: processState(handle) });
  return live;
}

// -- Eligibility --------------------------------------------------------------

const RUN_STATUS_LABELS = { active: '进行中', paused: '已暂停', attention: '需要处理', integrating: '正在集成验证',
  review_requested: '等待验收', reviewing: '正在验收', accepted: '等待集成', completed: '已完成', cancelled: '已取消', failed: '已失败' };
const TASK_STATE_LABELS = { queued: '等待执行', launching: '正在连接', running: '正在实现', review_requested: '等待验收',
  reviewing: '正在验收', failed: '执行失败', attention: '需要处理', waiting_user: '等待授权', changes_requested: '返工中',
  cancelled: '已取消', completed: '已完成', accepted: '已验收' };

function runEligibility(run, engine, taskId = null) {
  const live = runLiveProcesses(run, engine, taskId);
  if (live.length) return { eligible: false, reason: `仍有存活的协作进程（${live.map(p => `${p.task_id} · ${p.role} · ${p.state}`).join('；')}）；请先停止并确认全部退出后再清理` };
  if (taskId) {
    if (run.status === 'integrating') return { eligible: false, reason: '协作正在集成验证；集成期间不接受清理' };
    return { eligible: true };
  }
  if (['completed', 'cancelled', 'failed'].includes(run.status)) return { eligible: true };
  return { eligible: false, reason: `协作状态为「${RUN_STATUS_LABELS[run.status] || run.status}」；只有已完成、已取消或已失败的协作可以清理整段临时工作区，暂停或进行中的协作请先恢复后停止` };
}

// An accepted subtask is cleanable only when its result already lives in the
// durable immutable artifact and the combined staging copy, so nothing that
// exists only inside the workspace is lost and later retries/reviews can
// reconstruct from the preserved baseline + artifact.
function taskEligibility(run, task, engine) {
  const base = runEligibility(run, engine, task.id);
  if (!base.eligible) return base;
  // Overall review and integration rely on the shared copies and a live
  // run-level verification may still read recorded workspaces: while any of
  // that is active, even an accepted subtask waits.
  if (run.status === 'integrating' || ['review_requested', 'reviewing'].includes(run.status))
    return { eligible: false, reason: '整体验收或集成正在进行；结束后再清理子任务工作区' };
  if (workerLive(run.review_worker) || workerLive(run.command)
    || workerLive(engine.children.get(run.id + '/$run/reviewer')) || workerLive(engine.commands.get(run.id + '/$run')))
    return { eligible: false, reason: '整体验收或验证进程仍在运行；请等待其结束后再清理' };
  if (task.state !== 'accepted')
    return { eligible: false, reason: `子任务状态为「${TASK_STATE_LABELS[task.state] || task.state}」；只清理已验收（accepted）完成的子任务工作区` };
  if (task.staging_applied === false) return { eligible: false, reason: '该任务的成果尚未应用到组合暂存区；先等待应用完成再清理' };
  if (!task.artifacts?.length) return { eligible: false, reason: '该任务没有已保存的成果版本；没有可依赖的不可变成果，拒绝清理' };
  try { readArtifact(task.artifacts.at(-1)); }
  catch (error) { return { eligible: false, reason: `该任务的成果版本校验失败，不能只依赖工作区副本：${error.message}` }; }
  return { eligible: true };
}

// -- Scope discovery ----------------------------------------------------------

// Re-express a recorded path under the canonical run directory. Paths already
// outside the recorded root (a canonical form, or an escaped pointer) pass
// through unchanged; the inside-boundary check judges them afterwards.
function canonicalizer(rawDirectory, directory) {
  const root = resolve(rawDirectory);
  return path => {
    const resolved = resolve(String(path));
    return inside(root, resolved) ? join(directory, relative(root, resolved)) : resolved;
  };
}

function managedScopes(run, directory, project, canonicalize, taskId = null) {
  const scopes = [];
  const managerRoot = join(directory, 'coact-workspaces');
  for (const receipt of readWorkspaceReceipts(managerRoot)) {
    if (receipt.error) {
      scopes.push({ key: `managed:${receipt.id}`, kind: 'workspace', workspace_id: receipt.id, path: null,
        present: false, blocked: true, reason: `工作区回执校验失败，为防误删已跳过：${receipt.error}` });
      continue;
    }
    const task_ids = run.tasks.filter(t => t.workspace === receipt.workspace || t.workspace_reference === receipt.id).map(t => t.id);
    if (taskId && !task_ids.includes(taskId)) continue; // another task's managed workspace
    const entry = { key: `managed:${receipt.id}`, kind: 'workspace', workspace_id: receipt.id, role: receipt.role,
      git: receipt.kind === 'git', baseline_id: receipt.baseline, task_ids, path: receipt.workspace };
    validateScopePath(entry, directory, project, canonicalize);
    // Ownership shape: only the manager's own workspaces/<receipt id> directory
    // is disposable. A digest-consistent but forged receipt pointing into the
    // records, the baseline tree or anywhere else is refused, never followed.
    if (!entry.blocked && entry.path && canonicalize(receipt.workspace) !== join(managerRoot, 'workspaces', receipt.id)) {
      entry.blocked = true;
      entry.reason = '托管工作区回执路径不是 manager 的 workspaces/<id> 形状，拒绝清理';
    }
    scopes.push(entry);
  }
  return scopes;
}

function taskScopes(run, directory, project, canonicalize, taskId, managedPaths) {
  const task = run.tasks.find(t => t.id === taskId);
  if (!task) return [];
  const scopes = [];
  if (task.workspace && !managedPaths.has(resolve(task.workspace))) {
    const fallback = join(directory, 'tasks', task.id, 'workspace');
    const entry = { key: `task:${task.id}`, kind: 'task-workspace', task_id: task.id, path: task.workspace };
    validateScopePath(entry, directory, project, canonicalize);
    if (!entry.blocked && canonicalize(task.workspace) !== fallback) {
      entry.blocked = true;
      entry.reason = '任务工作区不在 Coact 的 tasks/<任务>/workspace 允许位置，拒绝清理';
    }
    scopes.push(entry);
  }
  if (task.review_workspace) {
    const expected = task.review_request_id ? join(directory, 'reviews', task.id, task.review_request_id, 'workspace') : null;
    const entry = { key: `review:${task.id}:${task.review_request_id || 'unknown'}`, kind: 'review-workspace', task_id: task.id, path: task.review_workspace };
    validateScopePath(entry, directory, project, canonicalize);
    if (!entry.blocked && (!expected || canonicalize(task.review_workspace) !== expected)) {
      entry.blocked = true;
      entry.reason = '验收副本路径与记录的验收请求不一致，拒绝清理';
    }
    scopes.push(entry);
  }
  return scopes;
}

function runDirectoryScopes(run, directory, project, canonicalize) {
  const scopes = [];
  // A recorded pointer is only trusted as a DIRECT child of the run directory
  // with its allowlisted basename: a forged run.staging or run.integration
  // entry pointing into the records or baseline tree is never offered.
  const directChild = path => {
    const canonical = canonicalize(path);
    return inside(directory, canonical) && canonical !== directory && dirname(canonical) === directory
      ? canonical : null;
  };
  const add = entry => scopes.push(validateScopePath(entry, directory, project, canonicalize));
  // Staging: the recorded combined copy plus stale staging-<uuid> copies from
  // earlier revise rounds. Only exact Coact-shaped names are allowlisted.
  const stagingName = run.staging ? basename(run.staging) : null;
  if (stagingName && directChild(run.staging)
    && (stagingName === 'staging' || /^staging-[0-9a-f-]{10,}$/.test(stagingName) && UUID.test(stagingName.slice(8))))
    add({ key: 'staging:current', kind: 'staging', path: run.staging });
  for (const name of safeReaddir(directory))
    if (/^staging-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name))
      add({ key: `staging:${name}`, kind: 'staging', path: join(directory, name) });
  // Integration candidate/target/check copies, recorded and leftover.
  for (const field of ['candidate', 'target', 'check']) {
    const path = run.integration?.[field];
    if (path && directChild(path) && /^(candidate|target|check)/.test(basename(path)) && /^[A-Za-z0-9_-]+$/.test(basename(path)))
      add({ key: `integration:${field}`, kind: 'integration-copy', path });
  }
  for (const name of safeReaddir(directory))
    if (/^(candidate|target)-[A-Za-z0-9_-]+$/.test(name))
      add({ key: `integration:${name}`, kind: 'integration-copy', path: join(directory, name) });
  for (const child of safeReaddir(join(directory, 'integration-check')))
    if (UUID.test(child)) add({ key: `integration-check:${child}`, kind: 'integration-copy', path: join(directory, 'integration-check', child) });
  // Prepared verification environments (isolated development copies).
  for (const child of safeReaddir(join(directory, 'verification-environments')))
    if (ENV_SCOPE.test(child)) add({ key: `verification:${child}`, kind: 'verification-copy', path: join(directory, 'verification-environments', child) });
  // Leftover review copies from earlier review requests: only the exact
  // reviews/<task>/<request>/workspace leaf of the owned layout is offered.
  for (const task of run.tasks)
    for (const request of safeReaddir(join(directory, 'reviews', task.id)))
      if (/^[A-Za-z0-9_-]+$/.test(request))
        add({ key: `review:${task.id}:${request}`, kind: 'review-workspace', task_id: task.id, path: join(directory, 'reviews', task.id, request, 'workspace') });
  return scopes;
}

function buildScopes(run, taskId, directory, project, canonicalize) {
  const managed = managedScopes(run, directory, project, canonicalize, taskId);
  const managedPaths = new Set(managed.filter(s => s.path).map(s => resolve(s.path)));
  const scopes = [...managed];
  if (taskId) scopes.push(...taskScopes(run, directory, project, canonicalize, taskId, managedPaths));
  else {
    // Recorded state is judged before directory discovery, so a recorded
    // reference that fails its allowlist check keeps its honest block instead
    // of being shadowed by a leftover copy at the same leaf.
    for (const task of run.tasks) scopes.push(...taskScopes(run, directory, project, canonicalize, task.id, managedPaths));
    scopes.push(...runDirectoryScopes(run, directory, project, canonicalize));
  }
  // Report every offered path in its canonical form so the preview shows the
  // exact directories the filesystem holds, then deduplicate by that path: a
  // managed workspace and the task record that points at it are one directory,
  // and the recorded entry (which also unregisters the Git worktree and
  // receipt, or carries the honest block) wins.
  for (const scope of scopes) if (scope.path) scope.path = canonicalize(scope.path);
  const seen = new Set(), unique = [];
  for (const scope of scopes) {
    const key = scope.path ? resolve(scope.path) : `blocked:${scope.key}`;
    if (seen.has(key)) continue;
    seen.add(key); unique.push(scope);
  }
  return unique.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

function scopeDigest(run, taskId, scopes) {
  return hash(JSON.stringify({ schema: CLEANUP_SCHEMA, run_id: run.id, task_id: taskId, revision: run.revision,
    scopes: scopes.map(({ key, path, present, blocked }) => ({ key, path: path || null, present: Boolean(present), blocked: Boolean(blocked) })) }));
}

// -- Receipts -------------------------------------------------------------------

const receiptPath = (directory, taskId) => join(directory, 'cleanup-receipts', `${taskId ? `task-${taskId}` : 'run'}.json`);

function loadReceipt(directory, taskId) {
  try {
    const receipt = JSON.parse(readFileSync(receiptPath(directory, taskId), 'utf8'));
    const { digest, ...rest } = receipt;
    if (receipt.schema !== CLEANUP_SCHEMA || typeof digest !== 'string' || digest !== hash(JSON.stringify(rest)))
      return { schema: CLEANUP_SCHEMA, load_error: '清理回执校验失败；将重写新回执，历史事件仍保留在时间线中' };
    return receipt;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { schema: CLEANUP_SCHEMA, load_error: String(error?.message || error) };
  }
}

function saveReceipt(directory, { run, taskId, digest, results, previous, completed_at }) {
  // Recheck immediately before the write: a container swapped in between the
  // boundary check and this point (the deletions already ran) must never be
  // written through — the mkdir/rename below would otherwise follow it.
  validatedReceiptsDirectory(directory);
  const merged = new Map((previous?.results || []).filter(item => item.key).map(item => [item.key, item]));
  for (const item of results)
    merged.set(item.key, { key: item.key, kind: item.kind, task_id: item.task_id || null, path: item.path || null,
      status: item.status, ...(item.error ? { error: item.error } : {}) });
  const body = { schema: CLEANUP_SCHEMA, run_id: run.id, task_id: taskId || null, preview_digest: digest,
    requested_at: previous?.requested_at || completed_at, completed_at, results: [...merged.values()] };
  const target = receiptPath(directory, taskId);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.tmp-${hash(String(process.pid) + completed_at).slice(0, 12)}`;
  writeFileSync(temp, JSON.stringify({ ...body, digest: hash(JSON.stringify(body)) }, null, 2), { flag: 'wx', mode: 0o600 });
  renameSync(temp, target);
  return { ...body, digest: hash(JSON.stringify(body)) };
}

// -- Preview and execution ------------------------------------------------------

export function previewCleanup({ engine, run, taskId = null }) {
  if (taskId !== null && !TASK_ID.test(taskId)) throw new Error('Unknown task');
  const directory = runDirectory(engine, run);
  const eligibility = taskId ? taskEligibility(run, engine.task(run, taskId), engine) : runEligibility(run, engine);
  const receipt = loadReceipt(directory, taskId);
  if (!eligibility.eligible)
    return { schema: CLEANUP_SCHEMA, run_id: run.id, task_id: taskId, status: 'blocked', reason: eligibility.reason,
      scopes: [], digest: null, counts: { removable: 0, absent: 0, blocked: 0 }, receipt };
  const project = projectRoot(run);
  const canonicalize = canonicalizer(run.directory, directory);
  const scopes = buildScopes(run, taskId, directory, project, canonicalize);
  const counts = { removable: scopes.filter(s => s.present && !s.blocked).length,
    absent: scopes.filter(s => !s.present && !s.blocked).length, blocked: scopes.filter(s => s.blocked).length };
  return { schema: CLEANUP_SCHEMA, run_id: run.id, task_id: taskId, status: 'ready', reason: null,
    scopes, digest: scopeDigest(run, taskId, scopes), counts, receipt };
}

// Remove one validated plain directory. Re-checks the exact preconditions
// immediately before the unlink so a path swapped in after the preview is
// still refused; a symlink or a path outside the boundary is never followed.
async function removePlainDirectory(scope, directory, project, canonicalize) {
  validateScopePath(scope, directory, project, canonicalize);
  if (!scope.present) return 'already_cleaned';
  if (scope.blocked) throw new Error(scope.reason);
  await rm(scope.path, { recursive: true, force: true });
  if (present(scope.path)) throw new Error('目录在删除后仍然存在；请检查文件系统后重试');
  return 'removed';
}

async function removeManagedWorkspace(engine, run, scope) {
  if (!present(scope.path)) {
    // Dangling receipt: still dispose so the stale receipt and any leftover Git
    // registration are cleaned through the manager's own guarded path.
    try { await engine.workspaceManager(run).dispose(scope.workspace_id); }
    catch (error) { if (/Unknown or foreign/.test(error.message)) return 'already_cleaned'; throw error; }
    return 'already_cleaned';
  }
  await engine.workspaceManager(run).dispose(scope.workspace_id);
  if (present(scope.path)) throw new Error('托管工作区在清理后仍然存在');
  return 'removed';
}

// Clear the cleared workspaces' live references so a later retry/revise/launch
// rebuilds from the preserved baseline + artifact instead of reusing a dead
// path. Fields are compared (canonically) before deletion and persisted with
// the ledger's optimistic lock, retried against fresh reads.
//
// A task whose ACCEPTED implementation lived in a cleared workspace also gets
// a persistent workspace_cleanup marker in the same ledger save. There is no
// code that reconstructs a continuable workspace from the preserved baseline +
// own artifact (design 15.4.1), so the engine refuses retry/revise/reassign on
// marked tasks instead of silently relaunching from the bare baseline and
// losing the accepted implementation.
async function clearClearedTaskFields(engine, run, results, canonicalize, { taskId, completed_at }) {
  const clears = [];
  for (const item of results) {
    if (!['removed', 'already_cleaned'].includes(item.status) || !item.path) continue;
    if (item.kind === 'task-workspace') clears.push({ task_id: item.task_id, fields: { workspace: item.path, base: DELETE, native_environment: DELETE, workspace_reference: DELETE } });
    if (item.kind === 'review-workspace') clears.push({ task_id: item.task_id, fields: { review_workspace: item.path } });
    if (item.kind === 'workspace' && Array.isArray(item.task_ids)) for (const id of item.task_ids)
      clears.push({ task_id: id, fields: { workspace: item.path, base: DELETE, native_environment: DELETE, workspace_reference: DELETE } });
  }
  if (!clears.length) return [];
  const samePath = (recorded, removed) => recorded === removed
    || (typeof recorded === 'string' && canonicalize(recorded) === canonicalize(removed));
  const cleared = new Set();
  for (let attempt = 0; attempt < 5; attempt++) {
    let pending = false;
    const fresh = engine.ledger.read(run.id);
    for (const clear of clears) {
      let task; try { task = engine.task(fresh, clear.task_id); } catch { continue; }
      for (const [field, value] of Object.entries(clear.fields)) {
        const match = value === DELETE ? task[field] !== undefined : samePath(task[field], value);
        if (!match) continue;
        delete task[field]; cleared.add(clear.task_id); pending = true;
        // The marker rides in the same save as the cleared reference, so a
        // half-applied cleanup can never leave an unmarked dead workspace.
        if (field === 'workspace' && task.state === 'accepted')
          task.workspace_cleanup ||= { at: completed_at, scope: taskId ? 'task' : 'run' };
      }
    }
    if (!pending) break;
    try { engine.ledger.save(fresh); break; }
    catch { if (attempt === 4) throw new Error('协作记录被并发更新，已删除目录但未能同步任务引用；请重新执行一次清理以完成状态同步'); }
  }
  return [...cleared];
}

export async function executeCleanup({ engine, run, taskId = null, expectedDigest }) {
  if (!DIGEST.test(expectedDigest || '')) throw new Error('缺少有效的 expected_digest；请先获取清理预览');
  if (taskId !== null && !TASK_ID.test(taskId)) throw new Error('Unknown task');
  const directory = runDirectory(engine, run);
  const preview = previewCleanup({ engine, run, taskId });
  if (preview.status === 'blocked') throw new Error(preview.reason);
  if (preview.digest !== expectedDigest) throw stalePreview();
  const project = projectRoot(run);
  const canonicalize = canonicalizer(run.directory, directory);
  const results = [];
  for (const scope of preview.scopes) {
    const item = { key: scope.key, kind: scope.kind, task_id: scope.task_id || null, path: scope.path || null };
    if (scope.task_ids?.length) item.task_ids = scope.task_ids;
    if (scope.workspace_id) item.workspace_id = scope.workspace_id;
    if (scope.blocked) { results.push({ ...item, status: 'blocked', error: scope.reason }); continue; }
    if (!scope.present) { results.push({ ...item, status: 'already_cleaned' }); continue; }
    try {
      item.status = scope.kind === 'workspace' && scope.workspace_id
        ? await removeManagedWorkspace(engine, run, scope)
        : await removePlainDirectory(scope, directory, project, canonicalize);
    } catch (error) { results.push({ ...item, status: 'failed', error: String(error?.message || error) }); continue; }
    results.push(item);
  }
  const summary = { removed: results.filter(r => r.status === 'removed').length,
    already_cleaned: results.filter(r => r.status === 'already_cleaned').length,
    blocked: results.filter(r => r.status === 'blocked').length,
    failed: results.filter(r => r.status === 'failed').length };
  const completed_at = now();
  const clearedTasks = await clearClearedTaskFields(engine, run, results, canonicalize, { taskId, completed_at });
  const receipt = saveReceipt(directory, { run, taskId, digest: expectedDigest, results, previous: preview.receipt, completed_at });
  engine.ledger.event(run.id, 'user', run.leader, 'workspace.cleanup', { task_id: taskId || null, digest: expectedDigest,
    ...summary, cleared_tasks: clearedTasks,
    ...(summary.failed ? { failures: results.filter(r => r.status === 'failed').map(r => `${r.path}: ${r.error}`).slice(0, 5) } : {}),
    paths: results.filter(r => r.status === 'removed').map(r => r.path).slice(0, 20) });
  return { schema: CLEANUP_SCHEMA, run_id: run.id, task_id: taskId, digest: expectedDigest, summary, results, receipt, cleared_tasks: clearedTasks };
}
