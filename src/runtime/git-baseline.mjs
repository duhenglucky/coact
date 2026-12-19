// A pinned, history-free Git baseline for formal diff gates in disposable copies.
// Never copy the source repository's config, hooks, refs, index or credentials.
import { spawnSync } from 'node:child_process';
import { readdirSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash, configSnapshotLimits, snapshotLimits } from './config.mjs';
import { relativePath } from './files.mjs';

function git(cwd, args, input, codes = [0]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' });
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], { cwd, env, input, maxBuffer: 128 * 1024 * 1024 });
  if (result.error || !codes.includes(result.status))
    throw new Error(`Git baseline preparation failed: ${result.error?.message || result.stderr?.toString().trim()}`);
  return result.stdout;
}

export function validateGitBase(base) {
  if (typeof base !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))
    throw new Error('git_base must be a pinned full commit hash');
  return base;
}

export function gitBaselineHash(workspace) {
  const entries = [];
  function walk(dir, prefix = '') {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), stat = lstatSync(path), key = prefix + name;
      if (stat.isSymbolicLink()) throw new Error('Git baseline metadata contains a symlink');
      if (stat.isDirectory()) walk(path, key + '/');
      else if (stat.isFile()) entries.push([key, hash(readFileSync(path)), stat.mode & 0o777]);
      else throw new Error('Git baseline metadata contains an unsupported entry');
    }
  }
  const root = join(workspace, '.git');
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('Git baseline must be a local metadata directory');
  walk(root);
  return hash(JSON.stringify(entries));
}

// Full access binds a pinned baseline by its real commit identity instead of
// hashing Git's working metadata: index refreshes, reflogs and auxiliary config
// edits are ordinary Git churn that must not reject evidence, while a moved
// HEAD or a replace ref still changes what a diff gate would actually compare.
// rev-parse runs with GIT_NO_REPLACE_OBJECTS so replacement objects can never
// masquerade as the pinned commit, and any refs/replace entry is rejected.
// Returns null while the baseline identity holds, otherwise a drift reason.
export function gitBaselineIdentity(workspace, commit) {
  const root = join(workspace, '.git');
  let stat;
  try { stat = lstatSync(root); }
  catch (error) { if (error.code === 'ENOENT') return 'Git baseline metadata is missing'; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'Git baseline must be a local metadata directory';
  let replace;
  try { replace = git(workspace, ['for-each-ref', '--format=%(refname)', 'refs/replace/']).toString(); }
  catch (error) { return `could not be inspected: ${error.message}`; }
  if (replace.trim()) return 'replace refs are forbidden';
  let head = '';
  try { head = git(workspace, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], undefined, [0, 1]).toString().trim(); }
  catch (error) { return `HEAD no longer resolves to the pinned commit: ${error.message}`; }
  if (head !== commit) return head ? `HEAD ${head} no longer matches the pinned commit ${commit}`
    : `HEAD no longer resolves to the pinned commit ${commit}`;
  return null;
}

export function prepareGitBaseline(project, workspace, base, limits = configSnapshotLimits()) {
  validateGitBase(base);
  try {
    lstatSync(join(workspace, '.git'));
    throw new Error('Refusing to replace existing verification Git metadata');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const resolved = git(project, ['rev-parse', '--verify', `${base}^{commit}`]).toString().trim();
  if (resolved !== base) throw new Error('Git baseline commit does not match the pinned hash');
  const tree = git(project, ['ls-tree', '-rlz', '--full-tree', base]).toString();
  // The same trusted snapshot limits the file manifest applies, so a baseline
  // is never rejected for a size its own frozen input admitted (and vice versa).
  const { max_file_bytes, max_total_bytes, max_files } = snapshotLimits({}, limits);
  let count = 0, bytes = 0;
  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t'), header = entry.slice(0, tab).trim().split(/\s+/), path = entry.slice(tab + 1);
    if (tab < 0 || header[1] !== 'blob') throw new Error('Git baseline contains an unsupported submodule or tree entry');
    relativePath(path); // Fail explicitly if the baseline would expose protected source.
    const size = Number(header[3]);
    if (!Number.isSafeInteger(size) || size < 0 || (max_file_bytes > 0 && size > max_file_bytes))
      throw new Error(`Git baseline entry ${path} (${size} bytes) exceeds snapshot_limits.max_file_bytes (${max_file_bytes}); raise snapshot_limits in the trusted Coact config.json`);
    if (max_files > 0 && ++count > max_files)
      throw new Error(`Git baseline exceeds snapshot_limits.max_files (${max_files}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
    if (max_total_bytes > 0 && (bytes += size) > max_total_bytes)
      throw new Error(`Git baseline exceeds snapshot_limits.max_total_bytes (${max_total_bytes}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
  }
  // Include exactly this commit and its tree. Parent objects and other refs are
  // absent; the shallow boundary preserves the ORIGINAL commit identity.
  const objects = git(project, ['rev-list', '--objects', '--no-object-names', `${base}^{tree}`]);
  const pack = git(project, ['pack-objects', '--stdout'], Buffer.concat([Buffer.from(base + '\n'), objects]));
  git(workspace, ['init', '--quiet', '--template=', `--object-format=${base.length === 64 ? 'sha256' : 'sha1'}`]);
  git(workspace, ['unpack-objects', '-q'], pack);
  writeFileSync(join(workspace, '.git/shallow'), base + '\n');
  git(workspace, ['update-ref', '--no-deref', 'HEAD', base]);
  git(workspace, ['config', 'core.hooksPath', '/dev/null']);
  git(workspace, ['read-tree', base]);
  return { commit: base, metadata_hash: gitBaselineHash(workspace), history: 'pinned-commit-only' };
}
