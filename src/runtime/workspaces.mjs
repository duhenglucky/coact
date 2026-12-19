// Section 15.4 workspace management: a frozen effective-input baseline per run,
// per-task Git worktrees (or controlled file copies when Git is unusable),
// independent reviewer/integration workspaces rebuilt from immutable artifacts,
// and disposable verifier repositories with their own Git metadata. Coact
// performs every Git metadata change itself and materializes workspaces from
// the frozen effective input with --no-checkout, so project smudge filters and
// hooks never run as a side effect of workspace preparation. Task commands only
// ever read the original repository's control paths, and the engine must pass
// the returned read_only_paths to the command sandbox to keep that guarantee.
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm } from 'node:fs/promises';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash, now, requireText, configSnapshotLimits } from './config.mjs';
import { manifest, manifestHash, copySnapshot, relativePath, applyArtifact } from './files.mjs';
import { executable } from './commands.mjs';

export const WORKSPACE_SCHEMA = 1;
const ROLES = new Set(['task', 'reviewer', 'integration', 'verifier']);
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const execFileAsync = promisify(execFile);

const inside = (root, path) => path === root || path.startsWith(root + sep);
const present = path => { try { lstatSync(path); return true; } catch { return false; } };
// files.mjs relativePath rejects exactly the protected/secret components that
// manifest() skips, so it doubles as the protection predicate for Git paths.
const protectedPath = path => { try { relativePath(path); return false; } catch { return true; } };

// Read-only enumeration of the registered workspaces under one manager root,
// used by cleanup previews so a historical run can be inspected without ever
// constructing a WorkspaceManager (which would create directories as a side
// effect). Each receipt is digest-checked; a changed or unreadable receipt is
// reported as an entry with an error instead of aborting the whole preview.
export function readWorkspaceReceipts(managerRoot) {
  let names; try { names = readdirSync(join(managerRoot, 'receipts')); } catch (error) {
    if (error.code === 'ENOENT') return []; throw error;
  }
  return names.filter(name => name.endsWith('.json')).sort().map(name => {
    const id = name.slice(0, -5);
    if (!IDENTIFIER.test(id)) return { id, error: 'receipt file name is not a valid workspace id' };
    try {
      const receipt = JSON.parse(readFileSync(join(managerRoot, 'receipts', name), 'utf8'));
      const digest = receipt.digest; delete receipt.digest;
      if (digest !== hash(JSON.stringify(receipt))) throw new Error(`Workspace receipt changed: ${id}`);
      receipt.digest = digest;
      return { id, role: receipt.role, kind: receipt.kind, workspace: receipt.workspace,
        baseline: receipt.baseline, created_at: receipt.created_at, applied: [...(receipt.applied || [])] };
    } catch (error) { return { id, error: String(error?.message || error) }; }
  });
}

export class WorkspaceManager {
  constructor({ directory, gitBinary = null, dataRoot } = {}) {
    if (!isAbsolute(directory || '')) throw new Error('Workspace directory must be an absolute path');
    if (/[\0\n]/.test(directory)) throw new Error('Workspace directory must not contain control characters');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.root = realpathSync(directory);
    if (this.root === '/') throw new Error('Refusing to use the filesystem root for Coact workspaces');
    this.tmp = join(this.root, 'tmp'); mkdirSync(this.tmp, { recursive: true, mode: 0o700 });
    this.gitBinary = gitBinary;
    this.dataRoot = dataRoot;
    this.baselines = new Map(); this.workspaces = new Map();
  }

  // -- Controlled Git access (argv only, no shell, no repo config changes) ----

  #git(cwd, args, { codes = [0] } = {}) {
    const binary = this.gitBinary || executable('git');
    const result = spawnSync(binary, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.tmp, TMPDIR: this.tmp,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        // Never let reads opportunistically rewrite the user's index.
        GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } });
    if (result.error) throw new Error(`git ${args[0]} could not run: ${result.error.message}`);
    if (!codes.includes(result.status))
      throw new Error(`git ${args[0]} failed (${result.status}): ${(result.stderr || '').trim().slice(0, 2000)}`);
    return { status: result.status, stdout: result.stdout };
  }

  async #removeWorktree(project, directory) {
    // Removing installed dependencies can take minutes. Do not run this Git
    // command on the service event loop; keep the same controlled environment.
    await execFileAsync(this.gitBinary || executable('git'), ['-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
      'worktree', 'remove', '--force', directory], { cwd: project, encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.tmp, TMPDIR: this.tmp,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } });
  }

  #status(cwd) {
    return this.#git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']).stdout
      .split('\0').filter(Boolean).map(entry => ({ x: entry[0], y: entry[1], path: entry.slice(3) }));
  }

  #headTree(cwd) {
    const files = {};
    for (const raw of this.#git(cwd, ['ls-tree', '-r', '-z', 'HEAD']).stdout.split('\0')) {
      if (!raw) continue;
      const tab = raw.indexOf('\t');
      const [mode, type] = raw.slice(0, tab).split(' ');
      files[raw.slice(tab + 1)] = { mode, type };
    }
    return files;
  }

  // -- Baseline: the frozen effective input of the user's project -------------

  async captureBaseline(project, { coverageBase = null, untracked = 'all', label } = {}) {
    const toplevel = realpathSync(project);
    const budget = { limits: configSnapshotLimits(this.dataRoot), bytes: 0, files: 0 };
    // Neither root may contain the other: manager metadata must never become
    // project source, and project files must never become manager metadata.
    if (toplevel === '/' || inside(this.root, toplevel))
      throw new Error('The project must live outside the Coact workspace directory');
    if (inside(toplevel, this.root))
      throw new Error('The Coact workspace directory must not live inside the project');
    const policy = untracked === 'all' || untracked === 'none' ? untracked
      : Array.isArray(untracked) ? [...new Set(untracked.map(relativePath))] : null;
    if (!policy) throw new Error("untracked must be 'all', 'none' or a list of workspace paths");
    const id = randomUUID(), directory = join(this.root, 'baselines', id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    let repo = null, head = null, branch = null, fallback = null, overlay = null, source = null, kind = 'copy';
    if (present(join(toplevel, '.git'))) {
      const common = realpathSync(this.#git(toplevel, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim());
      if (realpathSync(this.#git(toplevel, ['rev-parse', '--path-format=absolute', '--show-toplevel']).stdout.trim()) !== toplevel)
        throw new Error('Git reports a different top level than the baseline project');
      // Unborn HEAD reports exit 128, detached HEAD exits 1 for symbolic-ref.
      const headAttempt = this.#git(toplevel, ['rev-parse', '--verify', 'HEAD^{commit}'], { codes: [0, 1, 128] });
      const branchAttempt = this.#git(toplevel, ['symbolic-ref', '--short', 'HEAD'], { codes: [0, 1, 128] });
      head = headAttempt.status === 0 ? headAttempt.stdout.trim() : null;
      branch = branchAttempt.status === 0 ? branchAttempt.stdout.trim() : null;
      repo = { toplevel, common_dir: common };
      if (head) kind = 'git';
      else fallback = 'Git repository has no commits yet; using a controlled file copy baseline';
    } else fallback = 'Project has no Git repository; using a controlled file copy baseline';
    let input;
    if (kind === 'copy') {
      input = manifest(toplevel, { limits: budget.limits });
      copySnapshot(toplevel, join(directory, 'input'), input); // frozen effective input
    } else {
      // The effective input is the actual permitted bytes/modes on disk: every
      // tracked path is read directly, so status optimization flags such as
      // assume-unchanged or skip-worktree cannot hide dirty content. Status
      // only classifies paths (untracked, staged adds); it never supplies content.
      const carried = {}, deleted = [], excluded = [];
      const status = new Map(this.#status(toplevel).map(entry => [entry.path, entry]));
      for (const [path, entry] of Object.entries(this.#headTree(toplevel))) {
        if (entry.type !== 'blob') continue; // submodule gitlinks are prepared by the environment, not the source overlay
        if (protectedPath(path)) { excluded.push({ path, reason: 'protected-or-secret' }); continue; }
        let stat; try { stat = lstatSync(join(toplevel, path)); } catch (error) { if (error.code !== 'ENOENT') throw error; stat = null; }
        if (!stat) { deleted.push(path); continue; } // a working-tree deletion is valid effective input
        if (stat.isSymbolicLink()) { excluded.push({ path, reason: 'symlink' }); continue; }
        if (!stat.isFile()) throw new Error(`Tracked path ${path} is a directory in the working tree; that dirty state cannot be captured as file input`);
        carried[path] = this.#entry(toplevel, path, stat, budget); // actual working-tree bytes, dirty or not
      }
      for (const { x, path } of status.values()) {
        if (x !== '?' && x !== 'A') continue; // staged adds are explicit input; untracked follow the policy
        let stat; try { stat = lstatSync(join(toplevel, path)); } catch (error) { if (error.code !== 'ENOENT') throw error; stat = null; }
        // A staged add deleted from the working tree is valid absent input; the
        // staged-only content is not effective input and must not be restored.
        if (!stat) { excluded.push({ path, reason: 'staged-add-deleted' }); continue; }
        if (stat.isSymbolicLink()) { excluded.push({ path, reason: 'symlink' }); continue; }
        if (!stat.isFile()) throw new Error(`Added path ${path} is not a regular file; it cannot be captured as file input`);
        if (protectedPath(path)) { excluded.push({ path, reason: 'protected-or-secret' }); continue; }
        if (x === '?' && policy !== 'all' && !(Array.isArray(policy) && policy.includes(path)))
          { excluded.push({ path, reason: 'untracked-not-permitted' }); continue; }
        carried[path] = this.#entry(toplevel, path, stat, budget);
      }
      copySnapshot(toplevel, join(directory, 'input'), carried); // freeze the effective input bytes at capture time
      input = carried;
      overlay = { deleted, excluded, digest: hash(JSON.stringify([input, deleted, excluded])) };
      // Separate source observation: describes the working tree as seen, never
      // the permitted effective input above.
      try { const observed = manifest(toplevel, { limits: budget.limits }); source = { digest: manifestHash(observed), files: Object.keys(observed).length }; }
      catch (error) { source = { digest: null, note: String(error?.message || error).slice(0, 200) }; }
    }
    const gate = this.#coverageGate(toplevel, head, kind, coverageBase);
    const baseline = { schema: WORKSPACE_SCHEMA, id, label: label ? requireText(label, 'baseline label', 200) : null,
      kind, project: toplevel, captured_at: now(),
      untracked_policy: Array.isArray(policy) ? { mode: 'list', paths: policy } : { mode: policy },
      repo, head, branch, fallback_reason: fallback, ...gate,
      input, input_digest: manifestHash(input), overlay, source, directory };
    baseline.digest = hash(JSON.stringify(baseline)); // hashed without the digest field, then stored with it
    writeFileSync(join(directory, 'baseline.json'), JSON.stringify(baseline, null, 2), { flag: 'wx', mode: 0o600 });
    this.baselines.set(id, baseline);
    return baseline;
  }

  #entry(root, path, stat, budget) {
    const { limits } = budget;
    if (limits.max_file_bytes > 0 && stat.size > limits.max_file_bytes)
      throw new Error(`File ${path} (${stat.size} bytes) exceeds snapshot_limits.max_file_bytes (${limits.max_file_bytes}); raise snapshot_limits in the trusted Coact config.json`);
    budget.files++; budget.bytes += stat.size;
    if (limits.max_files > 0 && budget.files > limits.max_files)
      throw new Error(`Input snapshot exceeds snapshot_limits.max_files (${limits.max_files}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
    if (limits.max_total_bytes > 0 && budget.bytes > limits.max_total_bytes)
      throw new Error(`Input snapshot exceeds snapshot_limits.max_total_bytes (${limits.max_total_bytes}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
    return { hash: hash(readFileSync(join(root, path))), mode: stat.mode & 0o777 };
  }

  // The diff-coverage gate needs a trustworthy base commit recorded with the
  // baseline; without one the metadata blocks the gate instead of passing it.
  #coverageGate(cwd, head, kind, requested) {
    if (requested == null) return { coverage_base: null, coverage_base_blocked: true,
      coverage_base_reason: kind === 'git'
        ? 'No trustworthy diff-coverage base commit was recorded with the baseline; the diff-coverage gate is blocked.'
        : 'The project has no usable Git history, so no trustworthy diff-coverage base exists; the diff-coverage gate is blocked.' };
    if (!/^[0-9a-f]{40}$/.test(requested) && !/^[0-9a-f]{64}$/.test(requested))
      throw new Error('coverageBase must be a full hexadecimal commit SHA of the project repository');
    this.#git(cwd, ['rev-parse', '--verify', `${requested}^{commit}`]);
    if (!head) return { coverage_base: null, coverage_base_blocked: true,
      coverage_base_reason: 'The baseline repository has no recorded HEAD commit, so the coverage base cannot be anchored; the diff-coverage gate is blocked.' };
    if (this.#git(cwd, ['merge-base', '--is-ancestor', requested, head], { codes: [0, 1] }).status !== 0)
      return { coverage_base: null, coverage_base_blocked: true,
        coverage_base_reason: `Coverage base ${requested} is not part of the recorded HEAD history; the diff-coverage gate is blocked.` };
    return { coverage_base: requested, coverage_base_blocked: false, coverage_base_reason: null };
  }

  #baseline(value) {
    const id = typeof value === 'string' ? value : value?.id;
    if (!IDENTIFIER.test(id || '')) throw new Error('Baseline reference must carry a valid id');
    let baseline = this.baselines.get(id);
    if (!baseline) {
      let disk; try { disk = JSON.parse(readFileSync(join(this.root, 'baselines', id, 'baseline.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') throw new Error(`Unknown baseline: ${id}`); throw error; }
      const digest = disk.digest; delete disk.digest;
      if (digest !== hash(JSON.stringify(disk))) throw new Error(`Baseline metadata changed: ${id}`);
      disk.digest = digest; baseline = disk; this.baselines.set(id, baseline);
    }
    const { digest, ...rest } = baseline;
    if (digest !== hash(JSON.stringify(rest))) throw new Error(`Baseline metadata changed: ${id}`);
    if (baseline.schema !== WORKSPACE_SCHEMA) throw new Error(`Unsupported baseline schema: ${baseline.schema}`);
    return baseline;
  }

  // -- Workspace creation -----------------------------------------------------

  async createTaskWorkspace(baseline, { id = randomUUID() } = {}) {
    return this.#create(baseline, { id, role: 'task' });
  }

  async createReviewWorkspace(baseline, { id = randomUUID(), artifact = null } = {}) {
    return this.#create(baseline, { id, role: 'reviewer', artifact });
  }

  async createIntegrationWorkspace(baseline, { id = randomUUID(), artifacts = [] } = {}) {
    return this.#create(baseline, { id, role: 'integration', artifacts });
  }

  async createVerifierRepository(baseline, { id = randomUUID(), artifact = null } = {}) {
    const resolved = this.#baseline(baseline);
    if (resolved.kind !== 'git')
      throw new Error('A verifier Git repository needs a Git baseline; file-copy baselines cannot host writable Git verification');
    return this.#create(resolved, { id, role: 'verifier', artifact });
  }

  async #create(baselineOrId, { id, role, artifact = null, artifacts = [] }) {
    if (!IDENTIFIER.test(id)) throw new Error('Workspace id must be a short identifier without path separators');
    if (!ROLES.has(role)) throw new Error('Unknown workspace role');
    const baseline = this.#baseline(baselineOrId);
    const sequence = (artifact ? [artifact, ...artifacts] : artifacts).map(item => {
      if (!item || typeof item !== 'object' || typeof item.digest !== 'string')
        throw new Error('Artifact references must carry a digest');
      return item.digest;
    });
    const existing = this.#receipt(id);
    if (existing) {
      // Idempotence binds the id to role, baseline and the ordered artifact
      // digests; conflicting same-id requests reject instead of reusing or
      // repurposing an existing directory.
      if (existing.baseline !== baseline.id) throw new Error(`Workspace ${id} already belongs to a different baseline`);
      if (existing.role !== role)
        throw new Error(`Workspace ${id} already exists with role ${existing.role}; a different role requires a different workspace id`);
      if (JSON.stringify(existing.applied || []) !== JSON.stringify(sequence))
        throw new Error(`Workspace ${id} already exists with a different artifact sequence; identical ordered artifacts are required for reuse`);
      return existing;
    }
    const dir = join(this.root, 'workspaces', id);
    if (present(dir)) throw new Error(`Workspace directory ${id} already exists without a Coact receipt`);
    const kind = baseline.kind === 'git' && role === 'verifier' ? 'git-clone' : baseline.kind;
    try {
      if (kind === 'copy') copySnapshot(join(baseline.directory, 'input'), dir, baseline.input);
      else {
        if (role === 'verifier') this.#clone(baseline, dir); else this.#worktree(baseline, dir);
        // Materialize the frozen effective input over an empty no-checkout
        // workspace: project smudge filters never run, later commits' files
        // never appear, and HEAD-only deleted/protected paths are never written.
        copySnapshot(join(baseline.directory, 'input'), dir, baseline.input);
      }
      const real = realpathSync(dir);
      if (real !== dir || !inside(this.root, real)) throw new Error('Workspace path escaped the Coact workspace directory');
      const base = manifest(dir); // frozen before artifact application: patches stay relative to the effective input
      if (manifestHash(base) !== baseline.input_digest)
        throw new Error(`Materialized workspace ${id} does not match the frozen effective input digest`);
      const applied = [];
      for (const item of (artifact ? [artifact, ...artifacts] : artifacts)) { applyArtifact(item, dir); applied.push(item.digest); }
      mkdirSync(join(dir, '.coact-tmp'), { recursive: true, mode: 0o700 });
      let git = null;
      if (kind === 'git') {
        const admin = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'))?.[1];
        if (!admin || !inside(join(baseline.repo.common_dir, 'worktrees'), resolve(admin)))
          throw new Error('Created worktree admin directory is not inside the repository Git metadata');
        git = { head: baseline.head, branch: baseline.branch, common_dir: baseline.repo.common_dir, admin: resolve(admin),
          history_isolation: 'shared-source-history',
          history_note: 'This linked worktree shares the source repository object history through its common Git directory; read access there can reveal historically committed content, so a raw source .git read grant is not secret isolation.' };
      } else if (kind === 'git-clone') git = { head: baseline.head, common_dir: join(real, '.git'), cloned_from: baseline.project,
          history_isolation: 'full-history-copy',
          history_note: 'The verifier clone copies the source history, including historically committed content; removing checkout files does not sanitize that history.' };
      const reference = { schema: WORKSPACE_SCHEMA, id, role, kind, workspace: real, baseline: baseline.id,
        base, base_digest: manifestHash(base), read_only_paths: kind === 'git' ? [baseline.repo.common_dir] : [],
        git, applied, created_at: now() };
      this.#saveReceipt(reference);
      this.workspaces.set(id, reference);
      return reference;
    } catch (error) {
      this.#rollback(baseline, dir, kind); // no receipt exists yet: never strand a partial checkout/registration
      throw error;
    }
  }

  #worktree(baseline, dir) {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    // --no-checkout: HEAD and the index are set up without materializing any
    // file, so no project smudge filter or hook can run during preparation.
    this.#git(baseline.project, ['worktree', 'add', '--quiet', '--detach', '--no-checkout', dir, baseline.head]);
    const list = this.#git(baseline.project, ['worktree', 'list', '--porcelain']).stdout;
    if (!list.split('\n').includes(`worktree ${dir}`))
      throw new Error('Created worktree is not registered with the baseline repository');
    this.#git(dir, ['read-tree', baseline.head]); // index matches HEAD without checkout or filters
  }

  #clone(baseline, dir) {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    // Clone from the recorded commit only: verify it still exists in the source
    // history, then pin the clone's HEAD to it instead of the source's current
    // HEAD. No checkout, so no project filter runs and no later commit's files
    // can appear.
    this.#git(baseline.project, ['rev-parse', '--verify', `${baseline.head}^{commit}`]);
    this.#git(baseline.project, ['clone', '--quiet', '--no-checkout', '--no-local', '--no-hardlinks', baseline.project, dir]);
    if (this.#git(dir, ['cat-file', '-e', `${baseline.head}^{commit}`], { codes: [0, 1, 128] }).status !== 0)
      throw new Error(`Recorded baseline commit ${baseline.head} is missing from the cloned history; refusing to imply the source's current HEAD is the baseline`);
    this.#git(dir, ['update-ref', '--no-deref', 'HEAD', baseline.head]);
    for (const ref of this.#git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads']).stdout.split('\n').filter(Boolean))
      this.#git(dir, ['update-ref', '-d', ref]); // the detached recorded commit is the only branch state
    this.#git(dir, ['remote', 'remove', 'origin']); // no link back to the source repository
    this.#git(dir, ['read-tree', baseline.head]);
  }

  // Remove a partially created owned checkout/registration before any receipt
  // exists, so a failed creation never strands an untracked worktree. Only the
  // exact owned admin entry is touched; a global prune must never run.
  #rollback(baseline, dir, kind) {
    let admin = null;
    try { admin = resolve(/^gitdir: (.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'))?.[1] || ''); } catch { admin = null; }
    if (kind === 'git' && present(dir) && baseline.project)
      try { this.#git(baseline.project, ['worktree', 'remove', '--force', dir], { codes: [0, 1, 128] }); } catch { }
    rmSync(dir, { recursive: true, force: true });
    const common = baseline.repo?.common_dir;
    if (kind === 'git' && common && admin && inside(join(common, 'worktrees'), admin)
      && present(admin) && this.#adminPointsTo(admin, dir)) rmSync(admin, { recursive: true, force: true });
  }

  #adminPointsTo(admin, dir) {
    try { return readFileSync(join(admin, 'gitdir'), 'utf8').trim() === join(dir, '.git'); } catch { return false; }
  }

  // -- Metadata for the engine and gates --------------------------------------

  metadata(reference) {
    const known = this.#workspace(reference);
    const baseline = this.#baseline(known.baseline);
    return { id: known.id, role: known.role, kind: known.kind, workspace: known.workspace, baseline: baseline.id,
      input_digest: baseline.input_digest, input_files: Object.keys(baseline.input).length, base_digest: known.base_digest,
      overlay: baseline.overlay
        ? { carried: Object.keys(baseline.input).length, deleted: baseline.overlay.deleted.length, excluded: baseline.overlay.excluded.length }
        : { carried: 0, deleted: 0, excluded: 0 },
      git: known.git ? { ...known.git } : null, read_only_paths: [...known.read_only_paths], applied: [...known.applied],
      coverage_base: baseline.coverage_base, coverage_base_blocked: baseline.coverage_base_blocked,
      coverage_base_reason: baseline.coverage_base_reason, created_at: known.created_at };
  }

  // -- Safe cleanup of owned workspaces only -----------------------------------

  async dispose(reference) {
    const known = this.#workspace(reference);
    const dir = known.workspace;
    let stat = null; try { stat = lstatSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) throw new Error(`Refusing cleanup: ${dir} is no longer the owned workspace path`);
    if (stat) {
      const real = realpathSync(dir);
      if (real !== dir || !inside(this.root, real)) throw new Error(`Refusing cleanup: ${dir} is not the owned Coact workspace path`);
    }
    if (known.kind === 'git') {
      const baseline = this.#baseline(known.baseline);
      const admin = known.git?.admin && baseline.repo?.common_dir
        && inside(join(baseline.repo.common_dir, 'worktrees'), known.git.admin) ? known.git.admin : null;
      if (present(dir))
        try { await this.#removeWorktree(baseline.project, dir); } catch { }
      await rm(dir, { recursive: true, force: true });
      // Deregister exactly our own admin entry if git could not. A global prune
      // would also delete foreign stale registrations, so it must never run.
      if (admin && present(admin) && this.#adminPointsTo(admin, dir)) await rm(admin, { recursive: true, force: true });
    } else await rm(dir, { recursive: true, force: true });
    await rm(join(this.root, 'receipts', `${known.id}.json`), { force: true });
    this.workspaces.delete(known.id);
    return { removed: known.id };
  }

  async disposeAll() {
    const receipts = join(this.root, 'receipts');
    const ids = new Set([...this.workspaces.keys(),
      ...(present(receipts) ? readdirSync(receipts).map(name => name.replace(/\.json$/, '')) : [])]);
    const results = [];
    for (const id of ids) if (this.workspaces.has(id) || this.#receipt(id)) results.push(await this.dispose(id));
    return results;
  }

  // -- Receipts and reference validation ---------------------------------------

  #saveReceipt(reference) {
    mkdirSync(join(this.root, 'receipts'), { recursive: true, mode: 0o700 });
    const receipt = { ...reference }; // hashed without any digest field, then stored with it
    receipt.digest = hash(JSON.stringify(receipt));
    writeFileSync(join(this.root, 'receipts', `${reference.id}.json`), JSON.stringify(receipt, null, 2),
      { flag: 'wx', mode: 0o600 });
  }

  #receipt(id) {
    if (!IDENTIFIER.test(id || '')) return null;
    let receipt; try { receipt = JSON.parse(readFileSync(join(this.root, 'receipts', `${id}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const digest = receipt.digest; delete receipt.digest;
    if (digest !== hash(JSON.stringify(receipt))) throw new Error(`Workspace receipt changed: ${id}`);
    receipt.digest = digest;
    this.workspaces.set(id, receipt);
    return receipt;
  }

  #workspace(reference) {
    const id = typeof reference === 'string' ? reference : reference?.id;
    if (!IDENTIFIER.test(id || '')) throw new Error('Workspace reference must carry a valid id');
    const known = this.workspaces.get(id) || this.#receipt(id);
    if (!known || (typeof reference === 'object' && reference.workspace && known.workspace !== reference.workspace))
      throw new Error(`Unknown or foreign workspace reference: ${id}`);
    return known;
  }
}
