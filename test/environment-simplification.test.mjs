// Independent real-fixture tests for the Full access environment simplification:
// ordinary permission-bit changes and Git working-metadata churn stop rejecting
// evidence, auxiliary recipe entries stop blocking environments, and the input
// snapshot limits become trusted engineering configuration — while source
// content, deletions, link replacement, Git baseline identity, tool versions and
// every controlled-mode rule keep failing closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, chmodSync,
  realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { developmentSettings, prepareDevelopment, developmentDrift, developmentChanges } from '../src/runtime/development.mjs';
import { runVerificationCommand } from '../src/runtime/verification-command.mjs';
import { configSnapshotLimits, snapshotLimits, hash } from '../src/runtime/config.mjs';
import { copySnapshot, manifest, manifestHash } from '../src/runtime/files.mjs';
import { prepareGitBaseline } from '../src/runtime/git-baseline.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coact-env-simplify-'))), project = join(root, 'project'), data = join(root, 'data');
  mkdirSync(join(project, 'node_modules/.store/lib'), { recursive: true }); mkdirSync(data);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'pnpm@10.33.0' }));
  writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(project, 'node_modules/.store/lib/index.js'), 'module.exports = 42;');
  symlinkSync('.store/lib', join(project, 'node_modules/lib'));
  writeFileSync(join(project, 'source.cjs'), 'module.exports=1;');
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, 'src/app.cjs'), 'module.exports=2;');
  const workspace = join(root, 'task'); copySnapshot(project, workspace);
  const tool = join(root, 'toolchain'); mkdirSync(join(tool, 'bin'), { recursive: true });
  writeFileSync(join(tool, 'package.json'), '{"name":"pnpm","version":"10.33.0"}');
  const pnpm = join(tool, 'bin/pnpm.cjs');
  writeFileSync(pnpm, '#!/usr/bin/env node\nthrow new Error("protocol fixture must never execute");\n', { mode: 0o755 });
  const settings = { dependencies: 'copy', pnpm, outputs: ['dist', 'coverage'] };
  const configure = value => writeFileSync(join(data, 'config.json'), JSON.stringify({ development_environments: { [project]: value } }));
  configure(settings);
  const grant = { workspace: project, full_access: true, revision: 1 };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, workspace, data, settings, grant, configure,
    settingsFor: fullAccess => developmentSettings(project, data, { fullAccess }),
    prepare: (fullAccess = false) => prepareDevelopment({ project, workspace, directory: join(root, 'environments'),
      settings: developmentSettings(project, data, { fullAccess }), hostPermissions: fullAccess ? grant : undefined }),
    prepareWithoutRecipe: () => prepareDevelopment({ project, workspace, directory: join(root, 'no-recipe'), hostPermissions: grant }) };
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' } });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}

// A pinned baseline only ever contains source files: node_modules and other
// protected components are never committed, matching real submissions.
const commitBaseline = (f, message = 'baseline') => {
  git(f.project, 'init', '--quiet', '--template=');
  git(f.project, 'add', 'package.json', 'pnpm-lock.yaml', 'source.cjs', 'src/app.cjs');
  git(f.project, 'commit', '-qm', message);
  return git(f.project, 'rev-parse', 'HEAD');
};

test('Full access tolerates ordinary Git working-metadata churn but not baseline identity changes', t => {
  const f = fixture(t);
  const base = commitBaseline(f);
  f.configure({ ...f.settings, git_base: base });
  const env = f.prepare(true);
  assert.equal(env.git_baseline.commit, base);
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  const copy = env.workspace;
  // Ordinary Git churn: auxiliary config, reflog entries, a rewritten index and
  // a status refresh must all leave the evidence valid.
  git(copy, 'config', 'test.churn', '1');
  git(copy, 'update-ref', 'HEAD', base);
  git(copy, 'read-tree', base);
  git(copy, 'status', '--porcelain');
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null, 'normal index/log/config changes are not drift');
  // Controlled rules still apply to the same copy: without a current grant the
  // strict metadata hash rejects the churn.
  assert.match(developmentDrift(env), /Git baseline metadata changed/);
  // A moved HEAD changes what a diff gate compares: rejected, and recoverable.
  const moved = git(copy, 'commit-tree', git(copy, 'rev-parse', 'HEAD^{tree}'), '-m', 'moved');
  git(copy, 'update-ref', 'HEAD', moved);
  assert.match(developmentDrift(env, { allowNewFiles: true }), /HEAD .* no longer matches the pinned commit/);
  git(copy, 'update-ref', 'HEAD', base);
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  // Replace refs are forbidden outright, even though rev-parse runs without them.
  git(copy, 'update-ref', `refs/replace/${base}`, moved);
  assert.match(developmentDrift(env, { allowNewFiles: true }), /replace refs are forbidden/);
  git(copy, 'update-ref', '-d', `refs/replace/${base}`);
  // Missing baseline metadata fails closed.
  rmSync(join(copy, '.git'), { recursive: true, force: true });
  assert.match(developmentDrift(env, { allowNewFiles: true }), /Git baseline metadata is missing/);
  // The churned copy keeps its environment reusable for later gates.
  const fresh = fixture(t);
  const freshBase = commitBaseline(fresh);
  fresh.configure({ ...fresh.settings, git_base: freshBase });
  const freshEnv = fresh.prepare(true);
  git(freshEnv.workspace, 'config', 'test.churn', '1');
  assert.equal(fresh.prepare(true).workspace, freshEnv.workspace, 'churned copies stay reusable');
  assert.equal(developmentDrift(freshEnv, { allowNewFiles: true }), null);
});

test('controlled environments keep the strict Git metadata hash for the same churn', t => {
  const f = fixture(t);
  const base = commitBaseline(f);
  f.configure({ ...f.settings, git_base: base });
  const env = f.prepare();
  assert.equal(env.source_mode, 'strict');
  git(env.workspace, 'config', 'test.churn', '1');
  assert.match(developmentDrift(env), /Git baseline metadata changed/);
  assert.match(developmentDrift(env, { allowNewFiles: true }), /Git baseline metadata changed/,
    'a grant cannot relabel a strict receipt into identity checking');
});

test('pre-simplification frozen-input receipts keep the strict Git metadata binding under a current grant', t => {
  const f = fixture(t);
  // A version-4-semantics receipt assembled exactly as earlier revisions wrote
  // them: frozen-input with a Git baseline but no source_metadata_hash marker.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coact-legacy-git-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'), workspace = join(root, 'copy');
  mkdirSync(project);
  writeFileSync(join(project, 'source.mjs'), 'export const value=1;\n');
  git(project, 'init', '--quiet', '--template=');
  git(project, 'add', 'source.mjs');
  git(project, 'commit', '-qm', 'base');
  const base = git(project, 'rev-parse', 'HEAD');
  const files = copySnapshot(project, workspace);
  const legacy = { workspace, outputs: [], fixture_paths: [], source_mode: 'frozen-input',
    source_files: files, source_hash: manifestHash(files), source_exact_hash: manifestHash(files),
    fixture_content_hash: manifestHash({}), git_baseline: prepareGitBaseline(project, workspace, base) };
  assert.equal(developmentDrift(legacy, { allowNewFiles: true }), null, 'an unchanged legacy receipt still validates');
  git(workspace, 'config', 'fixture.auxiliary', 'changed');
  assert.match(developmentDrift(legacy, { allowNewFiles: true }), /metadata changed/,
    'a current grant must not silently relabel a pre-simplification receipt into identity checking');
  // A marker that does not match the receipt's own frozen inventory is not a
  // valid format marker either: the strict binding applies to it as well.
  const forged = { ...legacy, source_metadata_hash: 'f'.repeat(64) };
  assert.match(developmentDrift(forged, { allowNewFiles: true }), /metadata changed/);
  // The same churn on a receipt that carries the valid new-format marker stays
  // ordinary Git churn, while controlled validation of it remains strict.
  const modernBase = commitBaseline(f);
  f.configure({ ...f.settings, git_base: modernBase });
  const modern = f.prepare(true);
  assert.ok(typeof modern.source_metadata_hash === 'string', 'new receipts carry the format marker');
  git(modern.workspace, 'config', 'fixture.auxiliary', 'changed');
  assert.equal(developmentDrift(modern, { allowNewFiles: true }), null);
  assert.match(developmentDrift(modern), /Git baseline metadata changed/);
});

test('Full access records ordinary permission-bit changes as metadata while content, deletion and links still reject', t => {
  const f = fixture(t);
  const env = f.prepare(true);
  assert.ok(env.source_metadata_hash, 'new Full access receipts carry the metadata format marker');
  // A chmod is a review hint, not drift, and it repeats on every check.
  chmodSync(join(env.workspace, 'source.cjs'), 0o755);
  const inspection = developmentChanges(env, { allowNewFiles: true });
  assert.equal(inspection.reason, null);
  assert.deepEqual(inspection.changes, []);
  assert.deepEqual(inspection.metadata_changes, [{ path: 'source.cjs', kind: 'mode', before: 0o644, after: 0o755 }]);
  // Stacking a content change on top still rejects, and reports both facts.
  chmodSync(join(env.workspace, 'src/app.cjs'), 0o755);
  writeFileSync(join(env.workspace, 'source.cjs'), 'modified');
  const drifted = developmentChanges(env, { allowNewFiles: true });
  assert.match(drifted.reason, /changed/);
  assert.ok(drifted.changes.some(c => c.path === 'source.cjs' && c.kind === 'content'));
  assert.ok(drifted.metadata_changes.some(c => c.path === 'src/app.cjs' && c.kind === 'mode'),
    'recorded metadata survives alongside the rejection');
  writeFileSync(join(env.workspace, 'source.cjs'), 'module.exports=1;'); chmodSync(join(env.workspace, 'source.cjs'), 0o644);
  chmodSync(join(env.workspace, 'src/app.cjs'), 0o644);
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  // Deletion and symlink replacement stay rejected.
  rmSync(join(env.workspace, 'src/app.cjs'));
  assert.match(developmentDrift(env, { allowNewFiles: true }), /changed/);
  writeFileSync(join(env.workspace, 'src/app.cjs'), 'module.exports=2;');
  rmSync(join(env.workspace, 'src/app.cjs')); symlinkSync('../../pnpm-lock.yaml', join(env.workspace, 'src/app.cjs'));
  assert.match(developmentDrift(env, { allowNewFiles: true }), /changed/);
  rmSync(join(env.workspace, 'src/app.cjs')); writeFileSync(join(env.workspace, 'src/app.cjs'), 'module.exports=2;');
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  // Without a current grant the same tolerated metadata becomes drift again.
  chmodSync(join(env.workspace, 'source.cjs'), 0o755);
  assert.match(developmentDrift(env), /changed/, 'permission off: tolerated metadata is bound again');
});

test('old receipts keep their original constraints even under a current Full access grant', t => {
  const f = fixture(t);
  const env = f.prepare(true);
  const receiptPath = join(dirname(env.workspace), 'environment.json');
  const saved = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const legacy = { ...saved }; delete legacy.source_metadata_hash;
  writeFileSync(receiptPath, JSON.stringify(legacy));
  chmodSync(join(env.workspace, 'source.cjs'), 0o755);
  assert.throws(() => f.prepare(true), /source changed/, 'a pre-simplification receipt is not silently upgraded');
  // The receipt on disk was read, not rewritten.
  assert.deepEqual(JSON.parse(readFileSync(receiptPath, 'utf8')), legacy);
  chmodSync(join(env.workspace, 'source.cjs'), 0o644);
  const reused = f.prepare(true);
  assert.equal(reused.workspace, env.workspace, 'an unchanged old receipt keeps validating');
  chmodSync(join(reused.workspace, 'source.cjs'), 0o600);
  assert.match(developmentDrift(reused), /changed/, 'a grant-free validation of an old-format receipt stays strict');
});

test('pre-simplification Full access copies are re-prepared instead of replayed; old evidence is never rewritten', t => {
  const f = fixture(t);
  const env = f.prepareWithoutRecipe();
  assert.equal(env.kind, 'frozen-source-copy');
  assert.ok(env.source_metadata_hash);
  const environments = join(f.root, 'no-recipe');
  const v4 = hash(JSON.stringify({ version: 4, sourceHash: env.input_hash, permission_revision: 1 }));
  renameSync(dirname(env.workspace), join(environments, v4));
  const before = readFileSync(join(environments, v4, 'environment.json'), 'utf8');
  const fresh = f.prepareWithoutRecipe();
  assert.notEqual(dirname(fresh.workspace), join(environments, v4), 'the version-4 receipt is not replayed');
  assert.equal(readFileSync(join(environments, v4, 'environment.json'), 'utf8'), before, 'old evidence is left untouched');
  chmodSync(join(environments, v4, 'workspace', 'source.cjs'), 0o755);
  assert.equal(developmentDrift(fresh, { allowNewFiles: true }), null, 'the fresh copy is unaffected by the archived one');
});

test('Full access ignores auxiliary recipe entries with diagnostics; controlled mode still rejects them', t => {
  const f = fixture(t);
  // A source root must never become a writable output.
  f.configure({ ...f.settings, outputs: ['src'] });
  assert.throws(() => f.settingsFor(false), /explicit dist/);
  const relaxed = f.settingsFor(true);
  assert.deepEqual(relaxed.outputs, []);
  assert.ok(relaxed.diagnostics.some(d => d.includes('"src"') && /frozen/.test(d)));
  f.configure({ ...f.settings, outputs: ['src', 'dist'] });
  assert.throws(() => f.settingsFor(false), /explicit dist/);
  const mixed = f.settingsFor(true);
  assert.deepEqual(mixed.outputs, ['dist'], 'valid entries survive alongside ignored ones');
  // Malformed and escaping entries are dropped, never widened.
  f.configure({ ...f.settings, outputs: 'dist' });
  assert.throws(() => f.settingsFor(false), /explicit outputs/);
  assert.deepEqual(f.settingsFor(true).outputs, []);
  f.configure({ ...f.settings, outputs: ['dist', '../escape'] });
  assert.throws(() => f.settingsFor(false), /task scope/);
  assert.deepEqual(f.settingsFor(true).outputs, ['dist']);
  // Fixture declarations are auxiliary too.
  f.configure({ ...f.settings, fixture_paths: ['dist'] });
  assert.throws(() => f.settingsFor(false), /overlap/);
  assert.deepEqual(f.settingsFor(true).fixture_paths, []);
  f.configure({ ...f.settings, fixture_paths: ['fixtures'] });
  assert.throws(() => f.settingsFor(false), /writable_copy/);
  const unwritable = f.settingsFor(true);
  assert.deepEqual(unwritable.fixture_paths, []);
  assert.ok(unwritable.diagnostics.some(d => /writable_copy/.test(d)));
  f.configure({ ...f.settings, fixture_paths: '../escape' });
  assert.throws(() => f.settingsFor(false), /array/);
  assert.deepEqual(f.settingsFor(true).fixture_paths, []);
  // A valid fixture declaration with a writable copy survives unchanged.
  f.configure({ ...f.settings, fixture_paths: ['fixtures'], execution_policy: { version: 1, writable_copy: true } });
  const valid = f.settingsFor(true);
  assert.deepEqual(valid.fixture_paths, ['fixtures']);
  assert.deepEqual(valid.diagnostics, []);
  // Core declarations and policy correctness still block under Full access.
  f.configure({ ...f.settings, dependencies: 'link' });
  assert.throws(() => f.settingsFor(true), /dependencies=copy/);
  f.configure({ ...f.settings, pnpm: 42 });
  assert.throws(() => f.settingsFor(true), /dependencies=copy/);
  f.configure({ ...f.settings, execution_policy: { version: 2, writable_copy: true } });
  assert.throws(() => f.settingsFor(true), /version/);
  f.configure({ ...f.settings, execution_policy: { version: 1, network: 'allowlist' } });
  assert.throws(() => f.settingsFor(true), /allowlist/);
  f.configure(f.settings);
});

test('a dropped source-root output keeps the source frozen while declared outputs stay writable', t => {
  const f = fixture(t);
  const before = manifestHash(manifest(f.workspace));
  f.configure({ ...f.settings, outputs: ['src', 'dist'] });
  const env = f.prepare(true);
  assert.deepEqual(env.outputs, ['dist']);
  assert.ok(env.recipe_diagnostics.some(d => d.includes('"src"')));
  // Generated outputs are still free.
  mkdirSync(join(env.workspace, 'dist'), { recursive: true });
  writeFileSync(join(env.workspace, 'dist/out.js'), 'generated');
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  // But a change to an existing source file under the dropped root is drift.
  writeFileSync(join(env.workspace, 'src/app.cjs'), 'modified');
  assert.match(developmentDrift(env, { allowNewFiles: true }), /changed/);
  writeFileSync(join(env.workspace, 'src/app.cjs'), 'module.exports=2;');
  assert.equal(developmentDrift(env, { allowNewFiles: true }), null);
  assert.equal(manifestHash(manifest(f.workspace)), before, 'the original workspace is untouched');
});

test('tool and lockfile correctness still binds under Full access', t => {
  const f = fixture(t);
  writeFileSync(join(f.workspace, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.9.9' }));
  assert.throws(() => f.prepare(true), /does not match the frozen packageManager/,
    'a submitted packageManager pins the configured tool version even under Full access');
});

test('input snapshot limits are trusted configuration with clear errors, and 0 disables them', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'coact-snapshot-limits-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(dir, name), '0123456789');
  assert.throws(() => manifest(dir, { respectGit: false, limits: { max_files: 2 } }), /snapshot_limits\.max_files \(2\).*c\.txt/);
  assert.equal(Object.keys(manifest(dir, { respectGit: false })).length, 3);
  assert.throws(() => manifest(dir, { respectGit: false, limits: { max_total_bytes: 15 } }), /snapshot_limits\.max_total_bytes \(15\)/);
  const big = realpathSync(mkdtempSync(join(tmpdir(), 'coact-snapshot-big-')));
  t.after(() => rmSync(big, { recursive: true, force: true }));
  writeFileSync(join(big, 'bundle.js'), 'x'.repeat(3 * 1024 * 1024));
  assert.throws(() => manifest(big, { respectGit: false }), /bundle\.js.*snapshot_limits\.max_file_bytes \(2097152\)/);
  const unlimited = manifest(big, { respectGit: false, limits: { max_file_bytes: 0, max_total_bytes: 0, max_files: 0 } });
  assert.match(unlimited['bundle.js'].hash, /^[0-9a-f]{64}$/, '0 disables the limit and hashes the file');
  // Trusted config resolution: overrides, defaults, and explicit errors.
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'coact-snapshot-config-')));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  assert.deepEqual(configSnapshotLimits(data), { max_file_bytes: 2 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 });
  writeFileSync(join(data, 'config.json'), JSON.stringify({ snapshot_limits: { max_file_bytes: 4 * 1024 * 1024 } }));
  assert.deepEqual(configSnapshotLimits(data), { max_file_bytes: 4 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 });
  assert.deepEqual(configSnapshotLimits(data, { max_files: 5 }), { max_file_bytes: 4 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024, max_files: 5 });
  assert.deepEqual(snapshotLimits({ snapshot_limits: { max_file_bytes: 0 } }), { max_file_bytes: 0, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 });
  writeFileSync(join(data, 'config.json'), JSON.stringify({ snapshot_limits: { max_files: -1 } }));
  assert.throws(() => configSnapshotLimits(data), /snapshot_limits\.max_files/);
  writeFileSync(join(data, 'config.json'), JSON.stringify({ snapshot_limits: { max_files: 'many' } }));
  assert.throws(() => configSnapshotLimits(data), /snapshot_limits\.max_files/);
  writeFileSync(join(data, 'config.json'), JSON.stringify({ snapshot_limits: { bytes: 1 } }));
  assert.throws(() => configSnapshotLimits(data), /unknown keys/);
  writeFileSync(join(data, 'config.json'), JSON.stringify({ snapshot_limits: 'huge' }));
  assert.throws(() => configSnapshotLimits(data), /must be an object/);
  writeFileSync(join(data, 'config.json'), '{broken');
  assert.throws(() => configSnapshotLimits(data), /Cannot read the trusted Coact config\.json/);
  rmSync(join(data, 'config.json'));
  assert.deepEqual(configSnapshotLimits(data, { max_file_bytes: 1 }), { max_file_bytes: 1, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 });
});

test('prepareGitBaseline shares the same snapshot limits as the file manifest', t => {
  const f = fixture(t);
  const base = commitBaseline(f);
  const workspace = join(f.root, 'baseline-copy');
  mkdirSync(workspace);
  prepareGitBaseline(f.project, workspace, base);
  rmSync(join(workspace, '.git'), { recursive: true, force: true });
  assert.throws(() => prepareGitBaseline(f.project, workspace, base, { max_files: 3 }), /snapshot_limits\.max_files \(3\).*src\/app\.cjs/);
  assert.throws(() => prepareGitBaseline(f.project, workspace, base, { max_file_bytes: 5 }), /exceeds snapshot_limits\.max_file_bytes \(5\)/);
  assert.throws(() => prepareGitBaseline(f.project, workspace, base, { max_total_bytes: 1 }), /exceeds snapshot_limits\.max_total_bytes \(1\)/);
  prepareGitBaseline(f.project, workspace, base);
  assert.equal(git(workspace, 'rev-parse', 'HEAD'), base);
});

test('prepared receipts pin their snapshot limits and drift checks honor them', t => {
  const f = fixture(t);
  const env = f.prepare(true);
  assert.deepEqual(env.snapshot_limits, { max_file_bytes: 2 * 1024 * 1024, max_total_bytes: 100 * 1024 * 1024, max_files: 10000 });
  // A receipt re-checked under smaller limits detects the bounded mismatch
  // instead of crashing on the oversized frozen file.
  const shrunk = { ...env, snapshot_limits: { ...env.snapshot_limits, max_file_bytes: 5 } };
  assert.match(developmentDrift(shrunk, { allowNewFiles: true }), /changed/);
  const unlimited = { ...env, snapshot_limits: { max_file_bytes: 0, max_total_bytes: 0, max_files: 0 } };
  assert.equal(developmentDrift(unlimited, { allowNewFiles: true }), null);
  // A recipe host raising the limits lifts them for its own environments, and
  // a previously impossible 3 MiB frozen input now prepares, binds and drifts
  // consistently through the same developmentSettings boundary the engine uses.
  writeFileSync(join(f.data, 'config.json'), JSON.stringify({
    snapshot_limits: { max_file_bytes: 4 * 1024 * 1024 },
    development_environments: { [f.project]: { ...f.settings, outputs: ['dist'] } } }));
  const settings = f.settingsFor(true);
  assert.equal(settings.snapshot_limits.max_file_bytes, 4 * 1024 * 1024);
  writeFileSync(join(f.workspace, 'bundle.js'), 'x'.repeat(3 * 1024 * 1024));
  const raisedEnv = prepareDevelopment({ project: f.project, workspace: f.workspace,
    directory: join(f.root, 'raised'), settings, hostPermissions: f.grant });
  assert.equal(raisedEnv.snapshot_limits.max_file_bytes, 4 * 1024 * 1024);
  assert.equal(developmentDrift(raisedEnv, { allowNewFiles: true }), null);
  // The raised receipt pins its values: re-checks under the old defaults would
  // flag the oversized file instead of silently mis-comparing.
  const mismatched = developmentChanges({ ...raisedEnv, snapshot_limits: undefined }, { allowNewFiles: true });
  assert.match(mismatched.reason, /changed/);
  assert.ok(mismatched.changes.some(c => c.path === 'bundle.js'));
});

test('trusted Coact config.json adjusts the snapshot limits end to end', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coact-limits-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = [
    "import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, realpathSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { tmpdir } from 'node:os';",
    "import { pathToFileURL } from 'node:url';",
    `const dev = await import(pathToFileURL(process.argv[2]).href);`,
    `const files = await import(pathToFileURL(process.argv[3]).href);`,
    'const root = realpathSync(mkdtempSync(join(tmpdir(), "coact-limits-child-")));',
    'const project = join(root, "project");',
    'mkdirSync(join(project, "node_modules/.store/lib"), { recursive: true });',
    'writeFileSync(join(project, "package.json"), JSON.stringify({ name: "limits", packageManager: "pnpm@10.33.0" }));',
    'writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: 9.0\\n");',
    'writeFileSync(join(project, "node_modules/.store/lib/index.js"), "module.exports = 42;");',
    'symlinkSync(".store/lib", join(project, "node_modules/lib"));',
    'writeFileSync(join(project, "big-source.cjs"), "x".repeat(3 * 1024 * 1024));',
    'writeFileSync(join(project, "source.cjs"), "module.exports=1;");',
    'const grant = { workspace: project, full_access: true, revision: 1 };',
    'const out = {};',
    'try {',
    '  const workspace = join(root, "task"); files.copySnapshot(project, workspace);',
    '  const env = dev.prepareDevelopment({ project, workspace, directory: join(root, "environments"), hostPermissions: grant });',
    '  out.prepared = true;',
    '  out.max_file_bytes = env.snapshot_limits.max_file_bytes;',
    '  chmodSync(join(env.workspace, "source.cjs"), 0o755);',
    '  const changes = dev.developmentChanges(env, { allowNewFiles: true });',
    '  out.chmod_tolerated = changes.reason === null;',
    '  out.metadata_changes = (changes.metadata_changes || []).map(c => c.path);',
    '} catch (error) { out.prepared = false; out.error = error.message; }',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const script = join(root, 'limits-child.mjs');
  writeFileSync(script, child);
  const run = data => {
    const spawned = spawnSync(process.execPath, [script,
      fileURLToPath(new URL('../src/runtime/development.mjs', import.meta.url)),
      fileURLToPath(new URL('../src/runtime/files.mjs', import.meta.url))],
      { encoding: 'utf8', env: { ...process.env, COACT_DATA_DIR: data, TMPDIR: tmpdir() } });
    assert.equal(spawned.status, 0, 'limits child failed: ' + (spawned.stderr || spawned.error));
    return JSON.parse(spawned.stdout);
  };
  // With snapshot_limits raised in the trusted config the 3 MiB frozen input
  // prepares, binds and tolerates a chmod exactly like a small input.
  const raised = join(root, 'raised-data'); mkdirSync(raised);
  writeFileSync(join(raised, 'config.json'), JSON.stringify({ snapshot_limits: { max_file_bytes: 4 * 1024 * 1024 } }));
  const ok = run(raised);
  assert.equal(ok.prepared, true, ok.error);
  assert.equal(ok.max_file_bytes, 4 * 1024 * 1024);
  assert.equal(ok.chmod_tolerated, true);
  assert.deepEqual(ok.metadata_changes, ['source.cjs']);
  // Without the raise the same input is rejected with the path and config key.
  const defaults = join(root, 'default-data'); mkdirSync(defaults);
  const denied = run(defaults);
  assert.equal(denied.prepared, false);
  assert.match(denied.error, /big-source\.cjs/);
  assert.match(denied.error, /snapshot_limits\.max_file_bytes \(2097152\)/);
});

test('Full access verification keeps evidence valid across Git churn, chmod and recipe diagnostics', async t => {
  const f = fixture(t);
  const base = commitBaseline(f);
  f.configure({ ...f.settings, git_base: base, outputs: ['src', 'dist'] });
  const env = f.prepare(true);
  assert.equal(env.git_baseline.commit, base);
  git(env.workspace, 'config', 'test.churn', '1');
  git(env.workspace, 'update-ref', 'HEAD', base);
  const directory = join(f.root, 'command'); mkdirSync(directory);
  const program = `const fs=require('node:fs'),cp=require('node:child_process');
    cp.execFileSync('git',['status','--porcelain'],{stdio:'ignore'});
    cp.execFileSync('git',['rev-parse','HEAD'],{stdio:['ignore','pipe','ignore']}).toString().trim()==${JSON.stringify(base)}||process.exit(3);
    fs.chmodSync('source.cjs',0o755);
    fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/out.js','ok');
    console.log('verification ok');`;
  const result = await runVerificationCommand({ cwd: env.workspace, argv: [process.execPath, '-e', program],
    environment: env, project: f.project, host_permissions: f.grant, policy: { version: 1, backend: 'trusted-native' }, options: {} },
    directory, { fullAccessRunner: true });
  assert.equal(result.code, 0, result.stderr || result.error);
  assert.equal(result.evidence_status, 'valid');
  assert.equal(result.verification_environment.git_baseline.commit, base);
  assert.ok(result.verification_environment.recipe_diagnostics.some(d => d.includes('"src"')), 'recipe diagnostics travel with the report');
  assert.equal(result.verification_environment.snapshot_limits.max_file_bytes, 2 * 1024 * 1024);
  assert.ok(result.source_validation.metadata_changes.some(c => c.path === 'source.cjs' && c.kind === 'mode'));
  assert.ok(result.source_validation.new_files.some(x => x.path === 'dist/out.js'));
  assert.deepEqual(result.source_validation.changes, []);
});

test('a stale or absent current grant cannot enable the relaxed validation', async t => {
  const f = fixture(t);
  const env = f.prepare(true);
  chmodSync(join(env.workspace, 'source.cjs'), 0o755);
  const run = async (directory, input) => {
    mkdirSync(directory);
    return runVerificationCommand({ cwd: env.workspace, argv: [process.execPath, '-e', 'console.log("ran")'],
      environment: env, project: f.project, ...input, options: {} }, directory, { fullAccessRunner: true });
  };
  const denied = await run(join(f.root, 'denied'), { policy: { version: 1, backend: 'trusted-native' } });
  assert.equal(denied.code, -1); assert.equal(denied.executed, false); assert.equal(denied.evidence_status, 'not_executed');
  assert.match(denied.error, /hostPermissions/);
  // A controlled policy keeps strict validation: the already-chmodded copy is
  // rejected without executing, and no sandbox is needed to prove it.
  const strict = await run(join(f.root, 'strict'), { policy: { version: 1, network: 'none' } });
  assert.equal(strict.code, -1); assert.equal(strict.executed, false);
  assert.equal(strict.evidence_status, 'rejected');
  assert.ok(strict.source_validation.changes.some(c => c.path === 'source.cjs' && c.kind === 'mode'));
  assert.match(strict.error, /changed/);
});
