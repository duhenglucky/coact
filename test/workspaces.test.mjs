// Real temp Git repositories exercise section 15.4 workspace behavior: dirty,
// deleted and untracked input is preserved as effective input, the original
// repository/index/config stays untouched, workspaces are independent and
// safely cleaned up, and no-Git or missing-coverage-base cases fail explicitly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { WorkspaceManager, readWorkspaceReceipts } from '../src/runtime/workspaces.mjs';
import { manifest, manifestHash, freezeArtifact, applyArtifact } from '../src/runtime/files.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = path => readFileSync(path, 'utf8');

const GIT = (() => {
  const found = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' });
  const first = found.status === 0 ? found.stdout.split('\n').map(line => line.trim()).find(Boolean) : null;
  return first && spawnSync(first, ['--version'], { encoding: 'utf8' }).status === 0 ? first : null;
})();

function git(cwd, args) {
  const result = spawnSync(GIT, ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' } });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr}`);
  return result.stdout;
}

function commit(project, message) {
  git(join(project, '..'), ['-C', project, 'add', '-A']);
  git(join(project, '..'), ['-C', project, '-c', 'user.name=Coact Test', '-c', 'user.email=coact@example.com', 'commit', '-qm', message]);
}

// A committed repository, then a dirty working tree: modified, deleted, staged
// and untracked files plus tracked and untracked secrets that must not spread.
function fixture(t, { dirty = true, secrets = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coact-workspaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(join(project, 'lib'), { recursive: true });
  git(root, ['-C', project, '-c', 'init.defaultBranch=main', 'init', '-q']);
  writeFileSync(join(project, 'app.js'), 'export const version = 1;\n');
  writeFileSync(join(project, 'lib/util.js'), 'export const id = value => value;\n');
  writeFileSync(join(project, 'gone.js'), 'export const gone = true;\n');
  if (secrets) { mkdirSync(join(project, 'secrets'), { recursive: true }); writeFileSync(join(project, 'secrets/key.pem'), 'PRIVATE KEY\n'); }
  commit(project, 'one');
  const head = git(root, ['-C', project, 'rev-parse', 'HEAD']).trim();
  if (dirty) {
    writeFileSync(join(project, 'app.js'), 'export const version = 2;\n');
    rmSync(join(project, 'gone.js'));
    mkdirSync(join(project, 'notes'), { recursive: true });
    writeFileSync(join(project, 'notes/scratch.md'), 'untracked note\n');
    writeFileSync(join(project, 'staged.txt'), 'staged input\n');
    git(root, ['-C', project, 'add', 'staged.txt']);
    if (secrets) writeFileSync(join(project, '.env.local'), 'TOKEN=dirty-secret\n');
  }
  return { root, project, head, manager: new WorkspaceManager({ directory: join(root, 'manager') }) };
}

function repoState(project) {
  const dotGit = join(project, '.git');
  return {
    head: git(project, ['-C', project, 'rev-parse', 'HEAD']).trim(),
    status: git(project, ['-C', project, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']),
    refs: git(project, ['-C', project, 'for-each-ref', '--format=%(refname) %(objectname)']),
    worktrees: git(project, ['-C', project, 'worktree', 'list', '--porcelain']),
    commits: git(project, ['-C', project, 'rev-list', '--count', 'HEAD']).trim(),
    config: sha(bytes(join(dotGit, 'config'))),
    index: sha(bytes(join(dotGit, 'index'))),
    hooks: readdirSync(join(dotGit, 'hooks')).sort().join(','),
  };
}

const withoutWorktrees = state => {
  const { worktrees, ...rest } = state;
  return rest;
};

test('trusted snapshot limits carry a large tracked input through the real Engine Git baseline', async t => {
  if (!GIT) { t.skip('git executable unavailable'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  writeFileSync(join(f.project, 'large-source.txt'), Buffer.alloc(3 * 1024 * 1024, 65));
  commit(f.project, 'large tracked input');
  const head = git(f.project, ['rev-parse', 'HEAD']).trim(), before = repoState(f.project);
  const data = join(f.root, 'data'); mkdirSync(data);
  const program = `
    import assert from 'node:assert/strict';
    import {writeFileSync,readFileSync} from 'node:fs';
    import {join} from 'node:path';
    import {Engine} from ${JSON.stringify(new URL('../src/runtime/engine.mjs', import.meta.url).href)};
    import {WorkspaceManager} from ${JSON.stringify(new URL('../src/runtime/workspaces.mjs', import.meta.url).href)};
    const [project,data,head]=process.argv.slice(1);
    const rejected=new WorkspaceManager({directory:join(data,'default-manager'),dataRoot:data});
    await assert.rejects(rejected.captureBaseline(project),/large-source.txt.*snapshot_limits.max_file_bytes/);
    writeFileSync(join(data,'config.json'),JSON.stringify({snapshot_limits:{max_file_bytes:4*1024*1024}}));
    const engine=new Engine({dataRoot:data,adapters:{available:()=>true}});engine.tick=async()=>{};
    try{
      const started=engine.start({workspace:project,title:'Large baseline',objective:'Fixture only',request_key:'large',
        writable_paths:['app.js'],acceptance_criteria:['exact input'],coverage_base:head,delivery:'patch'},
        {role:'leader',agent:'codex',session:'limits-fixture'});
      await engine.ensureBaseline(engine.ledger.read(started.id));
      const run=engine.ledger.read(started.id),baseline=run.workspace_baseline;
      assert.equal(baseline.kind,'git',baseline.reason);assert.equal(baseline.coverage_base_blocked,false);
      assert.equal(baseline.head,head);
      const ws=await engine.workspaceManager(run).createTaskWorkspace(baseline.baseline_id);
      assert.equal(readFileSync(join(ws.workspace,'large-source.txt')).length,3*1024*1024);
      await engine.workspaceManager(run).dispose(ws.id);
      console.log('large-input-git-baseline-ok');
    }finally{engine.ledger.close();}
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, f.project, data, head],
    { encoding: 'utf8', env: { ...process.env, COACT_DATA_DIR: data } });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /large-input-git-baseline-ok/);
  assert.deepEqual(repoState(f.project), before, 'capturing and disposing only its worktree preserves the source repository');
});

test('delivery excludes ignored build caches but still rejects out-of-scope source', async t => {
  if (!GIT) { t.skip('git executable unavailable'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  writeFileSync(join(f.project, '.gitignore'), 'apps/web/dist/\n*.cache\n!keep.cache\n');
  commit(f.project, 'ignore generated output');
  const baseline = await f.manager.captureBaseline(f.project);
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'ignored-output' });
  mkdirSync(join(ws.workspace, 'apps/web/dist'), { recursive: true });
  writeFileSync(join(ws.workspace, 'apps/web/dist/.tsbuildinfo'), Buffer.alloc(3 * 1024 * 1024));
  writeFileSync(join(ws.workspace, 'generated\nname.cache'), 'ignored cache');
  writeFileSync(join(ws.workspace, 'app.js'), 'export const version = 3;\n');
  const artifact = freezeArtifact(ws.workspace, ws.base, join(f.root, 'delivery'), ['app.js']);
  assert.deepEqual(artifact.delta.map(d => d.path), ['app.js']);
  assert.equal(artifact.source_hash, manifestHash(manifest(ws.workspace)));
  assert.ok(!existsSync(join(artifact.directory, 'files/apps/web/dist/.tsbuildinfo')));
  const review = await f.manager.createReviewWorkspace(baseline, { id: 'ignored-output-review', artifact });
  assert.equal(manifestHash(manifest(review.workspace)), artifact.source_hash);
  for (const path of ['lib/util.js', 'new-source.js', 'keep.cache']) {
    const original = existsSync(join(ws.workspace, path)) ? readFileSync(join(ws.workspace, path)) : null;
    writeFileSync(join(ws.workspace, path), 'outside writable paths');
    assert.throws(() => freezeArtifact(ws.workspace, ws.base, join(f.root, 'rejected'), ['app.js']),
      /Unexpected change outside writable paths/);
    if (original) writeFileSync(join(ws.workspace, path), original); else rmSync(join(ws.workspace, path));
  }
});

test('tracked ignored files remain in snapshots and scope checks, including index removal', async t => {
  if (!GIT) { t.skip('git executable unavailable'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  writeFileSync(join(f.project, '.gitignore'), 'lib/\n');
  commit(f.project, 'ignore directory with tracked source');
  const baseline = await f.manager.captureBaseline(f.project);
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'tracked-ignored' });
  assert.ok(ws.base['lib/util.js']);
  git(ws.workspace, ['update-index', '--assume-unchanged', 'lib/util.js']);
  writeFileSync(join(ws.workspace, 'lib/util.js'), 'changed tracked source');
  assert.throws(() => freezeArtifact(ws.workspace, ws.base, join(f.root, 'rejected'), ['app.js']), /outside writable paths: lib\/util.js/);
  git(ws.workspace, ['update-index', '--no-assume-unchanged', 'lib/util.js']);
  git(ws.workspace, ['rm', '--cached', '-f', 'lib/util.js']);
  assert.throws(() => freezeArtifact(ws.workspace, ws.base, join(f.root, 'rejected'), ['app.js']), /outside writable paths: lib\/util.js/);
  const artifact = freezeArtifact(ws.workspace, ws.base, join(f.root, 'tracked-delivery'), ['lib/util.js']);
  assert.deepEqual(artifact.delta.map(d => d.path), ['lib/util.js']);
  rmSync(join(ws.workspace, 'lib/util.js'));
  assert.throws(() => freezeArtifact(ws.workspace, ws.base, join(f.root, 'rejected'), ['app.js']), /outside writable paths: lib\/util.js/);
});

test('unborn Git snapshots honor ignores and file-copy snapshots stay conservative', t => {
  if (!GIT) { t.skip('git executable unavailable'); return; }
  const root = mkdtempSync(join(tmpdir(), 'coact-unborn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.gitignore'), '*.cache\n');
  writeFileSync(join(root, 'build.cache'), 'cache');
  writeFileSync(join(root, 'source.js'), 'source');
  assert.ok(manifest(root)['build.cache'], 'no Git metadata means no guessed ignore rules');
  git(root, ['init', '-q']);
  assert.deepEqual(Object.keys(manifest(root)).sort(), ['.gitignore', 'source.js']);
  git(root, ['add', '-f', 'build.cache']);
  assert.ok(manifest(root)['build.cache'], 'staged adds count as tracked before the first commit');
});

test('git worktree task workspace preserves dirty, deleted and untracked input while the repository stays untouched', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t);
  const before = repoState(f.project);
  const baseline = await f.manager.captureBaseline(f.project, { coverageBase: f.head, label: 'dirty input' });
  assert.equal(baseline.kind, 'git');
  assert.equal(baseline.head, f.head);
  assert.equal(baseline.coverage_base, f.head);
  assert.equal(baseline.coverage_base_blocked, false);
  assert.deepEqual(Object.keys(baseline.input).sort(), ['app.js', 'lib/util.js', 'notes/scratch.md', 'staged.txt']);
  assert.equal(baseline.input_digest, manifestHash(manifest(f.project)), 'input metadata describes the actual permitted source state');
  assert.deepEqual(baseline.overlay.deleted, ['gone.js']);
  assert.deepEqual(baseline.overlay.excluded.map(e => `${e.path} ${e.reason}`).sort(),
    ['.env.local protected-or-secret', 'secrets/key.pem protected-or-secret']);

  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'task-a' });
  assert.equal(ws.kind, 'git');
  assert.equal(bytes(join(ws.workspace, 'app.js')), 'export const version = 2;\n');
  assert.ok(!existsSync(join(ws.workspace, 'gone.js')), 'deleted tracked file must not reappear from HEAD');
  assert.equal(bytes(join(ws.workspace, 'notes/scratch.md')), 'untracked note\n');
  assert.equal(bytes(join(ws.workspace, 'staged.txt')), 'staged input\n');
  assert.ok(!existsSync(join(ws.workspace, 'secrets/key.pem')), 'tracked secret must not leak into the task workspace');
  assert.ok(!existsSync(join(ws.workspace, '.env.local')), 'untracked secret must not propagate');
  assert.equal(bytes(join(ws.workspace, 'lib/util.js')), 'export const id = value => value;\n');
  const basePaths = Object.keys(ws.base).sort();
  assert.ok(basePaths.includes('app.js') && basePaths.includes('notes/scratch.md') && basePaths.includes('staged.txt'));
  assert.ok(!basePaths.includes('secrets/key.pem') && !basePaths.includes('.env.local') && !basePaths.includes('gone.js'));
  assert.equal(manifestHash(manifest(ws.workspace)), baseline.input_digest, 'materialization must match the frozen effective input');
  assert.equal(ws.base_digest, baseline.input_digest);
  assert.equal(git(ws.workspace, ['-C', ws.workspace, 'rev-parse', 'HEAD']).trim(), f.head);
  const status = git(ws.workspace, ['-C', ws.workspace, 'status', '--porcelain=v1', '--untracked-files=all']);
  assert.ok(status.includes(' M app.js') && status.includes(' D gone.js') && status.includes('?? staged.txt'),
    'the controlled index must make the effective input visible to Git');
  assert.equal(ws.git.history_isolation, 'shared-source-history');
  const meta = f.manager.metadata(ws);
  assert.deepEqual(meta.read_only_paths, [realpathSync(join(f.project, '.git'))]);
  assert.equal(meta.coverage_base_blocked, false);
  assert.equal(meta.git.common_dir, realpathSync(join(f.project, '.git')));

  // Task patches are computed against the effective input, not the HEAD commit.
  writeFileSync(join(ws.workspace, 'app.js'), 'export const version = 3;\n');
  const artifact = freezeArtifact(ws.workspace, ws.base, join(f.root, 'artifacts', 'a'), ['app.js']);
  assert.deepEqual(artifact.delta.map(item => item.path), ['app.js']);
  assert.equal(artifact.delta[0].before.hash, manifest(f.project)['app.js'].hash);
  assert.equal(artifact.delta[0].after.hash, sha('export const version = 3;\n'));

  // The registered worktree is the one designed metadata change; index, config,
  // refs, hooks and history must stay byte-identical while the task runs.
  const during = repoState(f.project);
  assert.deepEqual(withoutWorktrees(during), withoutWorktrees(before), 'index, config, refs and history must not change');
  assert.deepEqual(during.worktrees.replace(`worktree ${ws.workspace}\nHEAD ${f.head}\ndetached\n\n`, ''),
    before.worktrees, 'only our own worktree may be registered');
  await f.manager.dispose(ws);
  assert.ok(!existsSync(ws.workspace));
  assert.ok(!git(f.project, ['-C', f.project, 'worktree', 'list', '--porcelain']).includes(ws.workspace));
  assert.deepEqual(repoState(f.project), before, 'cleanup must restore the exact repository state');
});

test('baseline freezes effective input: later user edits and unpermitted untracked files stay out', async t => {
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project, { untracked: 'none' });
  writeFileSync(join(f.project, 'app.js'), 'export const version = 99;\n'); // user keeps working
  writeFileSync(join(f.project, 'late.txt'), 'late untracked\n');
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'frozen' });
  assert.equal(bytes(join(ws.workspace, 'app.js')), 'export const version = 2;\n');
  assert.ok(!existsSync(join(ws.workspace, 'late.txt')));
  assert.ok(!existsSync(join(ws.workspace, 'notes/scratch.md')));
  assert.ok(!Object.hasOwn(baseline.input, 'notes/scratch.md'), 'excluded untracked files must not be in the input metadata');
  assert.equal(manifestHash(manifest(ws.workspace)), baseline.input_digest, 'the input digest describes only the materialized input');
  assert.ok(baseline.overlay.excluded.some(e => e.path === 'notes/scratch.md' && e.reason === 'untracked-not-permitted'));

  const allow = await f.manager.captureBaseline(f.project, { untracked: ['late.txt'] });
  const allowed = await f.manager.createTaskWorkspace(allow, { id: 'allowlist' });
  assert.equal(bytes(join(allowed.workspace, 'app.js')), 'export const version = 99;\n');
  assert.equal(bytes(join(allowed.workspace, 'late.txt')), 'late untracked\n');
  assert.ok(!existsSync(join(allowed.workspace, 'notes/scratch.md')));
  await assert.rejects(f.manager.captureBaseline(f.project, { untracked: '../escape' }), /untracked/);
});

test('effective input preserves dirty content hidden by assume-unchanged', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  git(f.project, ['update-index', '--assume-unchanged', 'app.js']);
  writeFileSync(join(f.project, 'app.js'), 'export const version = 42;\n');
  const baseline = await f.manager.captureBaseline(f.project);
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'assume' });
  assert.equal(bytes(join(ws.workspace, 'app.js')), 'export const version = 42;\n',
    'actual working-tree bytes are captured regardless of status optimization flags');
  assert.equal(baseline.input_digest, manifestHash(manifest(ws.workspace)));
  await f.manager.dispose(ws);
});

test('a staged add deleted from the working tree is valid absent input', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  writeFileSync(join(f.project, 'draft.txt'), 'draft\n');
  git(f.project, ['add', 'draft.txt']);
  rmSync(join(f.project, 'draft.txt'));
  const baseline = await f.manager.captureBaseline(f.project); // must not throw on the staged-add/deleted combination
  assert.ok(baseline.overlay.excluded.some(e => e.path === 'draft.txt' && e.reason === 'staged-add-deleted'));
  assert.ok(!Object.hasOwn(baseline.input, 'draft.txt'), 'the deleted draft is not effective input');
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'add-delete' });
  assert.ok(!existsSync(join(ws.workspace, 'draft.txt')), 'deleted content must not be restored');
  await f.manager.dispose(ws);
});

test('workspace preparation never executes project Git smudge filters', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  writeFileSync(join(f.project, 'filtered.txt'), 'data\n');
  writeFileSync(join(f.project, '.gitattributes'), 'filtered.txt filter=coact_probe\n');
  commit(f.project, 'filter probe');
  const helper = join(f.root, 'filter-probe.cjs'), marker = join(f.root, 'filter-executed');
  writeFileSync(helper, "require('node:fs').writeFileSync(process.argv[2], 'executed');process.stdin.pipe(process.stdout);");
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  git(f.project, ['config', 'filter.coact_probe.smudge', [process.execPath, helper, marker].map(quote).join(' ')]);
  const baseline = await f.manager.captureBaseline(f.project);
  rmSync(marker, { force: true });
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'filtered-task' });
  const repo = await f.manager.createVerifierRepository(baseline, { id: 'filtered-verify' });
  assert.ok(!existsSync(marker), 'no capture or materialization step may run project smudge filters');
  assert.equal(bytes(join(ws.workspace, 'filtered.txt')), 'data\n');
  assert.equal(bytes(join(repo.workspace, 'filtered.txt')), 'data\n');
  await f.manager.dispose(ws);
  await f.manager.dispose(repo);
});

test('reviewer and integration workspaces rebuild from immutable artifacts without overwriting accumulated changes', async t => {
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project);
  const a = await f.manager.createTaskWorkspace(baseline, { id: 't1' });
  writeFileSync(join(a.workspace, 'app.js'), 'export const version = 3;\n');
  const artifactA = freezeArtifact(a.workspace, a.base, join(f.root, 'artifacts', 't1'), ['app.js']);
  const b = await f.manager.createTaskWorkspace(baseline, { id: 't2' });
  writeFileSync(join(b.workspace, 'lib/util.js'), 'export const id = value => value || 0;\n');
  const artifactB = freezeArtifact(b.workspace, b.base, join(f.root, 'artifacts', 't2'), ['lib/util.js']);
  assert.notEqual(a.workspace, b.workspace);

  const review = await f.manager.createReviewWorkspace(baseline, { id: 'rev1', artifact: artifactA });
  assert.equal(review.role, 'reviewer');
  assert.equal(bytes(join(review.workspace, 'app.js')), 'export const version = 3;\n');
  assert.equal(bytes(join(review.workspace, 'lib/util.js')), 'export const id = value => value;\n');
  assert.deepEqual(review.applied, [artifactA.digest]);
  const review2 = await f.manager.createReviewWorkspace(baseline, { id: 'rev2', artifact: artifactA });
  assert.notEqual(review.workspace, review2.workspace, 'each review is an independent rebuild');
  const observed = freezeArtifact(review.workspace, review.base, join(f.root, 'artifacts', 'rev1'), ['app.js']);
  assert.deepEqual(observed.delta.map(item => item.path), ['app.js']);

  const integration = await f.manager.createIntegrationWorkspace(baseline, { id: 'int1', artifacts: [artifactA, artifactB] });
  assert.equal(bytes(join(integration.workspace, 'app.js')), 'export const version = 3;\n');
  assert.equal(bytes(join(integration.workspace, 'lib/util.js')), 'export const id = value => value || 0;\n');
  assert.deepEqual(integration.applied, [artifactA.digest, artifactB.digest]);

  // A stale artifact for the same file conflicts instead of overwriting the
  // accumulated result, and no whole-directory reset removes earlier work.
  const c = await f.manager.createTaskWorkspace(baseline, { id: 't3' });
  writeFileSync(join(c.workspace, 'app.js'), 'export const version = 4;\n');
  const artifactC = freezeArtifact(c.workspace, c.base, join(f.root, 'artifacts', 't3'), ['app.js']);
  assert.throws(() => applyArtifact(artifactC, integration.workspace), /Integration conflict/);
  assert.equal(bytes(join(integration.workspace, 'app.js')), 'export const version = 3;\n');
  assert.equal(bytes(join(integration.workspace, 'lib/util.js')), 'export const id = value => value || 0;\n');
});

test('same id binds role, baseline and ordered artifact digests; conflicts reject', async t => {
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project);
  const task = await f.manager.createTaskWorkspace(baseline, { id: 'same' });
  const again = await f.manager.createTaskWorkspace(baseline, { id: 'same' });
  assert.equal(again.workspace, task.workspace, 'identical role, baseline and artifacts stay idempotent');
  writeFileSync(join(task.workspace, 'app.js'), 'executor residue\n');
  await assert.rejects(f.manager.createReviewWorkspace(baseline, { id: 'same' }), /role task/,
    'a worker directory must never be reused as an independent review');
  assert.equal(bytes(join(task.workspace, 'app.js')), 'executor residue\n', 'a conflicting request must not touch the owned workspace');
  const other = await f.manager.captureBaseline(f.project);
  await assert.rejects(f.manager.createTaskWorkspace(other, { id: 'same' }), /different baseline/);

  const a = await f.manager.createTaskWorkspace(baseline, { id: 'seq-a' });
  writeFileSync(join(a.workspace, 'app.js'), 'export const version = 3;\n');
  const artifactA = freezeArtifact(a.workspace, a.base, join(f.root, 'artifacts', 'a'), ['app.js']);
  const review = await f.manager.createReviewWorkspace(baseline, { id: 'seq', artifact: artifactA });
  const repeat = await f.manager.createReviewWorkspace(baseline, { id: 'seq', artifact: artifactA });
  assert.equal(repeat.workspace, review.workspace, 'the same ordered artifact sequence stays idempotent');
  const b = await f.manager.createTaskWorkspace(baseline, { id: 'seq-b' });
  writeFileSync(join(b.workspace, 'app.js'), 'export const version = 4;\n');
  const artifactB = freezeArtifact(b.workspace, b.base, join(f.root, 'artifacts', 'b'), ['app.js']);
  assert.notEqual(artifactB.digest, artifactA.digest);
  await assert.rejects(f.manager.createReviewWorkspace(baseline, { id: 'seq', artifact: artifactB }), /artifact sequence/,
    'a changed artifact sequence for the same id must reject');
  assert.equal(bytes(join(review.workspace, 'app.js')), 'export const version = 3;\n');
});

test('workspace paths and identities resist traversal, planted symlinks and foreign references', async t => {
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project);
  await assert.rejects(f.manager.createTaskWorkspace(baseline, { id: '../escape' }), /identifier/);
  await assert.rejects(f.manager.createTaskWorkspace(baseline, { id: 'a/b' }), /identifier/);
  const outside = mkdtempSync(join(tmpdir(), 'coact-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(f.root, 'manager', 'workspaces'), { recursive: true });
  symlinkSync(join(outside, 'steal'), join(f.root, 'manager', 'workspaces', 'planted'));
  await assert.rejects(f.manager.createTaskWorkspace(baseline, { id: 'planted' }), /already exists/);
  assert.ok(!existsSync(join(outside, 'steal')), 'nothing may be created through a planted symlink');

  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'owned' });
  await assert.rejects(f.manager.dispose({ id: 'owned', workspace: f.project }), /foreign/);
  const other = new WorkspaceManager({ directory: join(f.root, 'other-manager') });
  await assert.rejects(other.dispose(ws), /Unknown or foreign/);
  assert.ok(existsSync(ws.workspace), 'a foreign manager must not remove the workspace');

  symlinkSync(f.project, join(f.root, 'project-link'));
  const linked = await f.manager.captureBaseline(join(f.root, 'project-link'));
  assert.equal(linked.project, realpathSync(f.project), 'baseline identity is canonicalized through symlinks');
  await assert.rejects(f.manager.captureBaseline(join(f.root, 'manager')), /outside the Coact workspace directory/);
  const nested = new WorkspaceManager({ directory: join(f.project, 'nested-manager') });
  await assert.rejects(nested.captureBaseline(f.project), /must not live inside the project/,
    'manager metadata must not become project source');
  assert.ok(existsSync(ws.workspace));
});

test('no-Git projects use controlled copies and missing coverage bases produce blocking metadata', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-workspaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plain = join(root, 'plain');
  mkdirSync(join(plain, 'lib'), { recursive: true });
  writeFileSync(join(plain, 'app.js'), 'hello\n');
  writeFileSync(join(plain, 'lib/util.js'), 'u\n');
  writeFileSync(join(plain, '.env'), 'SECRET\n');
  const manager = new WorkspaceManager({ directory: join(root, 'manager') });
  const baseline = await manager.captureBaseline(plain);
  assert.equal(baseline.kind, 'copy');
  assert.equal(baseline.repo, null);
  assert.equal(baseline.coverage_base_blocked, true);
  assert.match(baseline.coverage_base_reason, /no usable Git history/);
  writeFileSync(join(plain, 'app.js'), 'changed later\n');
  const ws = await manager.createTaskWorkspace(baseline, { id: 'copy-task' });
  assert.equal(ws.kind, 'copy');
  assert.equal(bytes(join(ws.workspace, 'app.js')), 'hello\n');
  assert.ok(!existsSync(join(ws.workspace, '.env')));
  assert.deepEqual(ws.read_only_paths, []);
  writeFileSync(join(ws.workspace, 'app.js'), 'hello worker\n');
  const artifact = freezeArtifact(ws.workspace, ws.base, join(root, 'artifacts', 'copy'), ['app.js']);
  assert.deepEqual(artifact.delta.map(item => item.path), ['app.js']);
  await assert.rejects(manager.createVerifierRepository(baseline, { id: 'nope' }), /Git baseline/);
  await manager.dispose(ws);
  assert.ok(!existsSync(ws.workspace));
  assert.equal(bytes(join(plain, 'app.js')), 'changed later\n', 'file-copy baseline must not touch the project');

  const f = fixture(t, { dirty: false });
  const gitBaseline = await f.manager.captureBaseline(f.project);
  assert.equal(gitBaseline.kind, 'git');
  assert.equal(gitBaseline.coverage_base_blocked, true);
  assert.match(gitBaseline.coverage_base_reason, /diff-coverage base commit/);
  await assert.rejects(f.manager.captureBaseline(f.project, { coverageBase: 'main' }), /hexadecimal/);
  await assert.rejects(f.manager.captureBaseline(f.project, { coverageBase: 'a'.repeat(40) }), /failed/);
  const unborn = join(f.root, 'unborn');
  mkdirSync(unborn);
  git(f.root, ['-C', unborn, 'init', '-q']);
  const emptyBaseline = await f.manager.captureBaseline(unborn);
  assert.equal(emptyBaseline.kind, 'copy');
  assert.equal(emptyBaseline.head, null);
  assert.match(emptyBaseline.fallback_reason, /no commits/);
});

test('a coverage base outside the recorded history blocks the diff-coverage gate', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  git(f.root, ['-C', f.project, 'checkout', '-q', '--orphan', 'stray']);
  writeFileSync(join(f.project, 'stray.txt'), 'stray\n');
  commit(f.project, 'stray checkpoint');
  const stray = git(f.root, ['-C', f.project, 'rev-parse', 'HEAD']).trim();
  git(f.root, ['-C', f.project, 'checkout', '-q', 'main']);
  const baseline = await f.manager.captureBaseline(f.project, { coverageBase: stray });
  assert.equal(baseline.coverage_base_blocked, true);
  assert.match(baseline.coverage_base_reason, /not part of the recorded HEAD history/);
});

test('verifier repositories are disposable writable clones with the needed history and no link back', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project, { coverageBase: f.head });
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'vtask' });
  writeFileSync(join(ws.workspace, 'app.js'), 'export const version = 5;\n');
  const artifact = freezeArtifact(ws.workspace, ws.base, join(f.root, 'artifacts', 'v'), ['app.js']);
  const repo = await f.manager.createVerifierRepository(baseline, { id: 'verify1', artifact });
  assert.equal(repo.role, 'verifier');
  assert.deepEqual(repo.read_only_paths, [], 'the verifier owns its Git metadata');
  assert.equal(bytes(join(repo.workspace, 'app.js')), 'export const version = 5;\n');
  assert.ok(!existsSync(join(repo.workspace, 'gone.js')));
  assert.ok(!existsSync(join(repo.workspace, 'secrets/key.pem')));
  assert.equal(git(repo.workspace, ['-C', repo.workspace, 'rev-parse', 'HEAD']).trim(), f.head);
  assert.equal(git(repo.workspace, ['-C', repo.workspace, 'cat-file', '-t', f.head]).trim(), 'commit');
  assert.equal(git(repo.workspace, ['-C', repo.workspace, 'remote']).trim(), '', 'no remote may point back at the project');
  assert.equal(repo.git.history_isolation, 'full-history-copy');
  const before = repoState(f.project);
  writeFileSync(join(repo.workspace, 'note.txt'), 'reviewer evidence\n');
  git(repo.workspace, ['-C', repo.workspace, 'add', '-A']);
  git(repo.workspace, ['-C', repo.workspace, '-c', 'user.name=Reviewer', '-c', 'user.email=r@example.com', 'commit', '-qm', 'evidence']);
  assert.deepEqual(repoState(f.project), before, 'verifier Git writes must stay inside the disposable clone');
  await f.manager.dispose(repo);
  assert.ok(!existsSync(repo.workspace));
});

test('verifier repositories stay pinned to the captured commit when the user commits later', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  const baseline = await f.manager.captureBaseline(f.project);
  writeFileSync(join(f.project, 'app.js'), 'export const version = 100;\n');
  writeFileSync(join(f.project, 'late.txt'), 'committed later\n');
  commit(f.project, 'user moved on');
  const repo = await f.manager.createVerifierRepository(baseline, { id: 'pinned' });
  assert.equal(git(repo.workspace, ['-C', repo.workspace, 'rev-parse', 'HEAD']).trim(), baseline.head,
    'the clone must be pinned to the recorded baseline commit, not the source current HEAD');
  assert.equal(bytes(join(repo.workspace, 'app.js')), 'export const version = 1;\n');
  assert.ok(!existsSync(join(repo.workspace, 'late.txt')), 'files committed after capture must not materialize');
  assert.equal(git(repo.workspace, ['-C', repo.workspace, 'for-each-ref', 'refs/heads']).trim(), '',
    'the recorded detached commit is the only branch state');
  await f.manager.dispose(repo);
  assert.ok(!existsSync(repo.workspace));
});

test('cleanup only removes owned workspaces and never the project', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t);
  const before = repoState(f.project);
  const baseline = await f.manager.captureBaseline(f.project);
  const a = await f.manager.createTaskWorkspace(baseline, { id: 'clean-a' });
  const again = await f.manager.createTaskWorkspace(baseline, { id: 'clean-a' });
  assert.equal(again.workspace, a.workspace, 'workspace creation is receipt-idempotent');
  const b = await f.manager.createTaskWorkspace(baseline, { id: 'clean-b' });
  writeFileSync(join(a.workspace, 'uncommitted.txt'), 'executor draft\n'); // dirty worktrees still clean up
  await f.manager.disposeAll();
  assert.ok(!existsSync(a.workspace) && !existsSync(b.workspace));
  assert.ok(!git(f.project, ['-C', f.project, 'worktree', 'list', '--porcelain']).includes(a.workspace));
  assert.deepEqual(repoState(f.project), before);
  assert.equal(bytes(join(f.project, 'app.js')), 'export const version = 2;\n');
  await assert.rejects(f.manager.dispose('clean-a'), /Unknown or foreign/);

  const c = await f.manager.createTaskWorkspace(baseline, { id: 'clean-c' });
  rmSync(c.workspace, { recursive: true });
  symlinkSync(f.project, c.workspace);
  await assert.rejects(f.manager.dispose(c), /Refusing cleanup/);
  assert.ok(existsSync(join(f.project, 'app.js')), 'a swapped path must never be deleted');
});

test('cleanup never prunes foreign or stale worktree registrations', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  const foreign = join(f.root, 'user-worktree');
  git(f.project, ['worktree', 'add', '--detach', foreign, 'HEAD']);
  renameSync(foreign, join(f.root, 'user-moved')); // foreign worktree temporarily unavailable
  const before = git(f.project, ['worktree', 'list', '--porcelain']);
  const baseline = await f.manager.captureBaseline(f.project);
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'owned' });
  await f.manager.dispose(ws);
  const after = git(f.project, ['worktree', 'list', '--porcelain']);
  assert.equal(after, before, 'disposal must deregister only the exact owned worktree');
  assert.ok(after.includes(foreign), 'even stale foreign registrations must be preserved');
});

test('failed creation rolls back the owned checkout and registration', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t, { dirty: false, secrets: false });
  const baseline = await f.manager.captureBaseline(f.project);
  writeFileSync(join(baseline.directory, 'input', 'lib', 'util.js'), 'corrupted\n'); // break the frozen input
  await assert.rejects(f.manager.createTaskWorkspace(baseline, { id: 'stranded' }), /changed during snapshot/);
  assert.ok(!existsSync(join(f.root, 'manager', 'workspaces', 'stranded')), 'a partial checkout must be removed');
  assert.ok(!git(f.project, ['worktree', 'list', '--porcelain']).includes('stranded'),
    'a partial worktree registration must be deregistered');
});

test('baseline metadata is digest-checked when loaded', async t => {
  const f = fixture(t);
  const baseline = await f.manager.captureBaseline(f.project);
  const file = join(baseline.directory, 'baseline.json');
  const disk = JSON.parse(bytes(file));
  disk.input_digest = '0'.repeat(64);
  writeFileSync(file, JSON.stringify(disk));
  const other = new WorkspaceManager({ directory: join(f.root, 'manager') });
  await assert.rejects(other.createTaskWorkspace(baseline.id, { id: 'tampered' }), /Baseline metadata changed/);
});

test('cleanup previews read receipts without a manager and a restarted manager disposes from receipts', async t => {
  if (!GIT) { t.skip('git executable unavailable in this environment'); return; }
  const f = fixture(t);
  const before = repoState(f.project);
  const baseline = await f.manager.captureBaseline(f.project);
  const a = await f.manager.createTaskWorkspace(baseline, { id: 'receipt-a' });
  const b = await f.manager.createReviewWorkspace(baseline, { id: 'receipt-b' });
  // The read-only enumeration behind cleanup previews: receipts only, digest
  // checked, no directory created or removed.
  const receipts = readWorkspaceReceipts(f.manager.root);
  assert.deepEqual(receipts.map(r => r.id).sort(), ['receipt-a', 'receipt-b']);
  assert.equal(receipts.find(r => r.id === 'receipt-a').role, 'task');
  assert.equal(receipts.find(r => r.id === 'receipt-b').role, 'reviewer');
  assert.deepEqual(readWorkspaceReceipts(join(f.root, 'nowhere')), []);

  const restarted = new WorkspaceManager({ directory: f.manager.root });
  await restarted.dispose('receipt-a'); // reconstructed from the receipt, worktree unregistered
  assert.ok(!existsSync(a.workspace));
  assert.ok(!git(f.project, ['-C', f.project, 'worktree', 'list', '--porcelain']).includes(a.workspace));
  assert.deepEqual(readWorkspaceReceipts(f.manager.root).map(r => r.id), ['receipt-b']);
  await assert.rejects(restarted.dispose('receipt-a'), /Unknown or foreign/);
  const foreign = new WorkspaceManager({ directory: join(f.root, 'foreign-manager') });
  await assert.rejects(foreign.dispose(b), /Unknown or foreign/);
  assert.ok(existsSync(b.workspace), 'a foreign manager must not remove the workspace');
  await restarted.dispose(b);
  assert.deepEqual(readWorkspaceReceipts(f.manager.root), []);
  const after = repoState(f.project);
  assert.deepEqual(withoutWorktrees(after), withoutWorktrees(before), 'index, config, refs and history must not change');
  assert.equal(after.worktrees, before.worktrees, 'only our own worktrees were ever registered and deregistered');
});

test('a tampered receipt is reported by previews and refused on dispose after restart', async t => {
  const f = fixture(t, { dirty: false, secrets: false });
  const baseline = await f.manager.captureBaseline(f.project);
  const ws = await f.manager.createTaskWorkspace(baseline, { id: 'tamper-me' });
  const file = join(f.manager.root, 'receipts', 'tamper-me.json');
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  disk.workspace = f.project; // someone re-points the receipt at the user's project
  writeFileSync(file, JSON.stringify(disk, null, 2));
  const receipts = readWorkspaceReceipts(f.manager.root);
  assert.equal(receipts.length, 1);
  assert.match(receipts[0].error, /receipt changed/, 'previews surface the tampering instead of listing the path');
  const restarted = new WorkspaceManager({ directory: f.manager.root });
  await assert.rejects(restarted.dispose('tamper-me'), /receipt changed/);
  assert.ok(existsSync(ws.workspace), 'the workspace itself is untouched');
  // The owning manager still holds its in-memory reference and can clean up.
  await f.manager.dispose('tamper-me');
  assert.ok(!existsSync(ws.workspace));
});
