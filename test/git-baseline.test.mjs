import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareGitBaseline, gitBaselineHash, validateGitBase } from '../src/runtime/git-baseline.mjs';
import { developmentDrift } from '../src/runtime/development.mjs';
import { manifest, manifestHash } from '../src/runtime/files.mjs';
import { runCommand, sandboxAvailable } from '../src/runtime/commands.mjs';

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' } });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-git-base-')), project = join(root, 'source'), workspace = join(root, 'verify');
  mkdirSync(project); mkdirSync(workspace);
  git(project, 'init', '--quiet', '--template=');
  writeFileSync(join(project, 'old-only'), 'old history');
  git(project, 'add', '.'); git(project, 'commit', '-qm', 'old');
  const parent = git(project, 'rev-parse', 'HEAD');
  const oldBlob = git(project, 'rev-parse', 'HEAD:old-only');
  rmSync(join(project, 'old-only')); writeFileSync(join(project, 'source.txt'), 'baseline\n');
  git(project, 'add', '-A'); git(project, 'commit', '-qm', 'base');
  const base = git(project, 'rev-parse', 'HEAD');
  writeFileSync(join(project, 'source.txt'), 'uncommitted original\n');
  writeFileSync(join(workspace, 'source.txt'), 'candidate\n');
  writeFileSync(join(workspace, 'new.txt'), 'new candidate\n');
  git(project, 'config', 'remote.origin.url', 'https://example.invalid/private');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, project, workspace, base, parent, oldBlob };
}

test('formal git diff uses the exact pinned commit without source metadata, history or mutations', t => {
  const f = fixture(t), before = gitBaselineHash(f.project), beforeSource = readFileSync(join(f.project, 'source.txt'));
  const result = prepareGitBaseline(f.project, f.workspace, f.base);
  assert.equal(result.commit, f.base);
  assert.equal(git(f.workspace, 'rev-parse', 'HEAD'), f.base);
  assert.equal(git(f.workspace, 'merge-base', f.base, 'HEAD'), f.base);
  assert.match(git(f.workspace, 'diff', '--unified=0', f.base), /\+candidate/);
  assert.match(git(f.workspace, 'ls-files', '--others', '--exclude-standard'), /new.txt/);
  assert.equal(git(f.workspace, 'diff', '--check'), '');
  assert.equal(git(f.workspace, 'remote'), '');
  assert.equal(git(f.workspace, 'log', '--format=%H'), f.base);
  assert.equal(existsSync(join(f.workspace, '.git/hooks')), false);
  for (const object of [f.parent, f.oldBlob]) {
    const p = spawnSync('git', ['cat-file', '-e', object], { cwd: f.workspace });
    assert.notEqual(p.status, 0, 'parent history must not be copied');
  }
  assert.equal(gitBaselineHash(f.workspace), result.metadata_hash, 'diff checks keep baseline metadata intact');
  assert.equal(gitBaselineHash(f.project), before, 'source index/config/refs/objects unchanged');
  assert.deepEqual(readFileSync(join(f.project, 'source.txt')), beforeSource);
});

test('pin survives later source commits and verifier source excludes later content', t => {
  const f = fixture(t);
  writeFileSync(join(f.project, 'future.txt'), 'future'); git(f.project, 'add', '.'); git(f.project, 'commit', '-qm', 'later');
  prepareGitBaseline(f.project, f.workspace, f.base);
  assert.equal(git(f.workspace, 'rev-parse', 'HEAD'), f.base);
  assert.equal(existsSync(join(f.workspace, 'future.txt')), false);
  assert.doesNotMatch(git(f.workspace, 'ls-tree', '-r', 'HEAD'), /future/);
});

test('unsupported and protected baselines fail without replacing verification metadata', t => {
  const f = fixture(t);
  for (const value of ['HEAD', f.base.slice(0, 7), '../repo', null]) assert.throws(() => validateGitBase(value), /pinned full/);
  assert.throws(() => prepareGitBaseline(f.project, f.workspace, 'a'.repeat(40)), /preparation failed/);
  assert.equal(existsSync(join(f.workspace, '.git')), false);
  writeFileSync(join(f.project, '.env'), 'SECRET=not copied');
  git(f.project, 'add', '.env'); git(f.project, 'commit', '-qm', 'protected');
  assert.throws(() => prepareGitBaseline(f.project, f.workspace, git(f.project, 'rev-parse', 'HEAD')), /protected/);
  assert.equal(existsSync(join(f.workspace, '.git')), false);
  prepareGitBaseline(f.project, f.workspace, f.base);
  const before = gitBaselineHash(f.workspace);
  assert.throws(() => prepareGitBaseline(f.project, f.workspace, f.base), /existing/);
  assert.equal(gitBaselineHash(f.workspace), before);
  const other = join(f.root, 'linked'); mkdirSync(other);
  symlinkSync(join(f.root, 'missing'), join(other, '.git'));
  assert.throws(() => prepareGitBaseline(f.project, other, f.base), /existing/);
  assert.equal(existsSync(join(f.root, 'missing')), false);
});

test('Git metadata tampering or links invalidate verification evidence', t => {
  const f = fixture(t), git_baseline = prepareGitBaseline(f.project, f.workspace, f.base);
  const environment = { workspace: f.workspace, git_baseline, outputs: [], source_hash: manifestHash(manifest(f.workspace)) };
  assert.equal(developmentDrift(environment), null);
  const config = join(f.workspace, '.git/config'), original = readFileSync(config);
  writeFileSync(config, '[core]\n bare=true\n');
  assert.match(developmentDrift(environment), /Git baseline metadata changed/);
  writeFileSync(config, original); assert.equal(developmentDrift(environment), null);
  symlinkSync(join(f.root, 'missing'), join(f.workspace, '.git/escape'));
  assert.throws(() => developmentDrift(environment), /symlink/);
});

test('real controlled command reads baseline and runs git gates while original repo remains inaccessible', async t => {
  const f = fixture(t), baseline = prepareGitBaseline(f.project, f.workspace, f.base);
  if (!sandboxAvailable(f.workspace)) { t.skip('Verified platform sandbox unavailable'); return; }
  const code = `const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');
    assert.throws(()=>fs.readFileSync(${JSON.stringify(join(f.project, 'source.txt'))}));
    for(const args of [['rev-parse','HEAD'],['merge-base','${f.base}','HEAD'],['diff','--check'],['diff','--unified=0','${f.base}']]) {
      const r=cp.spawnSync('git',args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);console.log(r.stdout);
    }`;
  const report = await runCommand(f.workspace, [process.execPath, '-e', code]);
  assert.equal(report.code, 0, report.stderr || report.error);
  assert.match(report.stdout, /\+candidate/);
  assert.equal(gitBaselineHash(f.workspace), baseline.metadata_hash);
});
