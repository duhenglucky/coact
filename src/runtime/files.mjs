import { readdirSync, lstatSync, realpathSync, readFileSync, writeFileSync, mkdirSync,
  copyFileSync, unlinkSync, renameSync, chmodSync, existsSync } from 'node:fs';
import { join, resolve, relative, dirname, sep, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hash, configSnapshotLimits } from './config.mjs';

const excluded = new Set(['.git', '.coact', 'node_modules', '.DS_Store', '.codex', '.claude', '.agents', '.ssh', '.aws', '.gnupg']);
const secretName = name => /^\.env(?:\.|$)/.test(name) || /^(?:credentials|auth)\.json$/.test(name) || /\.(?:pem|key|p12)$/.test(name);
export function relativePath(value) {
  if (typeof value !== 'string' || !value || isAbsolute(value) || value.includes('\\') || value.includes('\0')) throw new Error('Expected a relative workspace path');
  const parts = value.replace(/\/$/, '').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || excluded.has(p) || secretName(p))) throw new Error('Path is outside task scope or contains a protected component');
  return parts.join('/');
}
// A trailing /** is an alias for the existing recursive directory scope.
// Also recognize it when reading contracts saved before canonicalization.
export const scopeRoot = scope => scope.replace(/\/\*\*\/?$/, '');
export function writablePaths(values) {
  if (!Array.isArray(values) || !values.length) throw new Error('writable_paths must be a nonempty array of relative paths');
  return [...new Set(values.map(value => {
    const path = scopeRoot(relativePath(value));
    if (/[*?\[\]{}]/.test(path)) throw new Error('writable_paths supports literal paths and a trailing /** directory suffix only');
    return relativePath(path);
  }))];
}
export function scoped(path, scopes) {
  return scopes.some(scope => {
    const root = scopeRoot(scope);
    return path === root || path.startsWith(root + '/');
  });
}
export const OUTSIDE_WRITABLE_PATHS = 'Unexpected change outside writable paths: ';
export function safePath(root, path) {
  path = relativePath(path);
  const base = realpathSync(root), target = resolve(base, path);
  if (!target.startsWith(base + sep)) throw new Error('Path escapes workspace');
  let at = base;
  for (const part of relative(base, target).split(sep)) {
    at = join(at, part);
    if (existsSync(at) && lstatSync(at).isSymbolicLink()) throw new Error('Symlink paths are not supported');
    // existsSync is false for dangling symlinks.
    try { if (lstatSync(at).isSymbolicLink()) throw new Error('Symlink paths are not supported'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}
// Use Git's file classification, never status/stat optimizations, to select
// source. Hash actual bytes below so assume-unchanged cannot hide edits. HEAD
// also keeps tracked paths visible after an index removal or new ignore rule.
function gitSourcePaths(root) {
  if (!existsSync(join(root, '.git'))) return null;
  const git = (args, codes = [0]) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } });
    if (result.error || !codes.includes(result.status))
      throw new Error(`Cannot classify Git snapshot files: ${result.error?.message || result.stderr?.trim() || result.status}`);
    return result;
  };
  const head = git(['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1]);
  const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  if (head.status === 0) args.push('--with-tree=HEAD');
  return new Set(git(args).stdout.split('\0').filter(Boolean));
}
// Snapshot limits are trusted-host engineering bounds resolved from the Coact
// config.json (snapshot_limits); explicit `limits` overrides exist for focused
// tests and callers that already resolved the trusted values. 0 disables a
// limit; every rejection names the config key and the offending path.
export function manifest(root, { respectGit = true, metadataOnlyNewFrom, limits } = {}) {
  root = realpathSync(root);
  const { max_file_bytes, max_total_bytes, max_files } = configSnapshotLimits(undefined, limits);
  const sourcePaths = respectGit ? gitSourcePaths(root) : null;
  const sourceDirs = new Set();
  for (const path of sourcePaths || []) {
    let parent = dirname(path);
    while (parent !== '.') { sourceDirs.add(parent); parent = dirname(parent); }
  }
  const result = {}; let bytes = 0, files = 0;
  function walk(dir, prefix = '') {
    for (const name of readdirSync(dir).sort()) {
      if (excluded.has(name) || secretName(name) || name === '.coact-tmp') continue;
      const path = prefix + name;
      if (sourcePaths && !sourcePaths.has(path) && !sourceDirs.has(path)) continue;
      const file = join(dir, name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        if (metadataOnlyNewFrom) result[path] = { type:'symlink', mode:stat.mode & 0o777 };
        continue;
      }
      if (stat.isDirectory()) walk(file, path + '/');
      else if (stat.isFile()) {
        // Generated bundles can be large. Their metadata is for review, not
        // source identity; hash only files already bound by the frozen input.
        if (metadataOnlyNewFrom && !Object.hasOwn(metadataOnlyNewFrom, path)) {
          result[path] = { type:'file', bytes:stat.size, mode:stat.mode & 0o777, modified_at:stat.mtimeMs };continue;
        }
        if (max_file_bytes > 0 && metadataOnlyNewFrom && stat.size > max_file_bytes) {
          result[path] = { hash:null, mode:stat.mode & 0o777 };continue;
        }
        if (max_file_bytes > 0 && stat.size > max_file_bytes)
          throw new Error(`File ${path} (${stat.size} bytes) exceeds snapshot_limits.max_file_bytes (${max_file_bytes}); raise snapshot_limits in the trusted Coact config.json to admit larger inputs`);
        bytes += stat.size;
        if (max_files > 0 && files++ >= max_files)
          throw new Error(`Input snapshot exceeds snapshot_limits.max_files (${max_files}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
        if (max_total_bytes > 0 && bytes > max_total_bytes)
          throw new Error(`Input snapshot exceeds snapshot_limits.max_total_bytes (${max_total_bytes}) at ${path}; raise snapshot_limits in the trusted Coact config.json`);
        result[path] = { hash: hash(readFileSync(file)), mode: stat.mode & 0o777 };
      }
    }
  }
  walk(root); return result;
}
export const manifestHash = data => hash(JSON.stringify(Object.entries(data).sort(([a], [b]) => a.localeCompare(b))));
export function copySnapshot(source, target, data = manifest(source)) {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const [path, entry] of Object.entries(data)) {
    const to = safePath(target, path); mkdirSync(dirname(to), { recursive: true });
    copyFileSync(safePath(source, path), to); chmodSync(to, entry.mode);
    if (hash(readFileSync(to)) !== entry.hash) throw new Error(`Workspace changed during snapshot: ${path}`);
  }
  return data;
}
export function changes(base, current) {
  return [...new Set([...Object.keys(base), ...Object.keys(current)])].sort()
    .filter(path => base[path]?.hash !== current[path]?.hash || base[path]?.mode !== current[path]?.mode)
    .map(path => ({ path, before: base[path] || null, after: current[path] || null }));
}
export function writeWorkspace(root, path, content, scopes) {
  path = relativePath(path);
  if (!scoped(path, scopes)) throw new Error('File is outside writable_paths');
  const target = safePath(root, path);
  if (content === null) { if (existsSync(target)) unlinkSync(target); return; }
  if (typeof content !== 'string' || Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error('File content must be text within 2 MiB');
  mkdirSync(dirname(target), { recursive: true });
  const temp = target + '.coact-' + randomUUID();
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: existsSync(target) ? lstatSync(target).mode & 0o777 : 0o644 });
    safePath(root, path); renameSync(temp, target);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
export function editWorkspace(root, path, edits, expectedDigest, scopes) {
  path = relativePath(path);
  if (!scoped(path, scopes)) throw new Error('File is outside writable_paths');
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('Edits require the digest returned by read_file');
  if (!Array.isArray(edits) || !edits.length || edits.some(edit => !edit || typeof edit.old_text !== 'string' || !edit.old_text.length || typeof edit.new_text !== 'string'))
    throw new Error('Edits require non-empty old_text and string new_text');
  const content = readFileSync(safePath(root, path), 'utf8');
  if (hash(content) !== expectedDigest) throw new Error('File changed since read_file; read it again before editing');
  let updated = content;
  for (const edit of edits) {
    const at = updated.indexOf(edit.old_text);
    if (at < 0 || updated.indexOf(edit.old_text, at + 1) >= 0) throw new Error('Each old_text must match exactly once; include more context');
    updated = updated.slice(0, at) + edit.new_text + updated.slice(at + edit.old_text.length);
  }
  writeWorkspace(root, path, updated, scopes);
  return { before_digest: expectedDigest, digest: hash(updated), edits: edits.length };
}
export function deleteWorkspace(root, path, expectedDigest, scopes) {
  path = relativePath(path);
  if (!scoped(path, scopes)) throw new Error('File is outside writable_paths');
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('Deletion requires the digest returned by read_file');
  const target = safePath(root, path);
  if (!lstatSync(target).isFile()) throw new Error('Deletion requires one regular file');
  if (hash(readFileSync(target, 'utf8')) !== expectedDigest) throw new Error('File changed since read_file; read it again before deleting');
  unlinkSync(target);
  return { before_digest: expectedDigest, deleted: true };
}
export function freezeArtifact(workspace, base, artifactDir, scopes, expectedSourceHash) {
  const current = manifest(workspace), source_hash = manifestHash(current);
  if (expectedSourceHash !== undefined && source_hash !== expectedSourceHash)
    throw new Error('Native source changed after submission; no review was requested');
  const delta = changes(base, current);
  for (const item of delta) if (!scoped(item.path, scopes)) throw new Error(OUTSIDE_WRITABLE_PATHS + item.path);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const modified = Object.fromEntries(delta.filter(d => d.after).map(d => [d.path, current[d.path]]));
  copySnapshot(workspace, join(artifactDir, 'files'), modified);
  // Native tools can write without calling the service. Bind the artifact to
  // exactly the source that was observed, including deletions/unowned files.
  if (manifestHash(manifest(workspace)) !== source_hash) throw new Error('Workspace changed during artifact freeze; no review was requested');
  const digest = hash(JSON.stringify(delta));
  writeFileSync(join(artifactDir, 'manifest.json'), JSON.stringify({ digest, delta }, null, 2), { flag: 'wx', mode: 0o600 });
  return { digest, delta, directory: artifactDir, source_hash };
}
export function readArtifact(artifact) {
  const disk = JSON.parse(readFileSync(join(artifact.directory, 'manifest.json'), 'utf8'));
  if (disk.digest !== artifact.digest || hash(JSON.stringify(disk.delta)) !== artifact.digest) throw new Error('Artifact manifest changed');
  for (const item of disk.delta) if (item.after && hash(readFileSync(safePath(join(artifact.directory, 'files'), item.path))) !== item.after.hash)
    throw new Error('Artifact content changed');
  return disk;
}
export function applyArtifact(artifact, target, { resume = false } = {}) {
  const { delta } = readArtifact(artifact);
  // Preflight every changed path before writing any of them.
  for (const item of delta) {
    const path = safePath(target, item.path);
    const actual = existsSync(path) ? hash(readFileSync(path)) : null;
    if (actual !== (item.before?.hash || null) && !(resume && actual === (item.after?.hash || null))) throw new Error(`Integration conflict: ${item.path}; user changes preserved`);
  }
  const previous = [];
  try {
    for (const item of delta) {
      const targetPath = safePath(target, item.path);
      if (resume && (existsSync(targetPath) ? hash(readFileSync(targetPath)) : null) === (item.after?.hash || null)) continue;
      previous.push({ path: item.path, bytes: existsSync(targetPath) ? readFileSync(targetPath) : null,
        mode: existsSync(targetPath) ? lstatSync(targetPath).mode & 0o777 : 0o644 });
      if (!item.after) { if (existsSync(targetPath)) unlinkSync(targetPath); }
      else {
        mkdirSync(dirname(targetPath), { recursive: true });
        const temp = targetPath + '.coact-' + randomUUID();
        try {
          copyFileSync(safePath(join(artifact.directory, 'files'), item.path), temp);
          chmodSync(temp, item.after.mode);
          if ((existsSync(targetPath) ? hash(readFileSync(safePath(target, item.path))) : null) !== (item.before?.hash || null)) throw new Error(`Destination changed: ${item.path}`);
          renameSync(temp, targetPath);
        } finally { if (existsSync(temp)) unlinkSync(temp); }
      }
    }
  } catch (error) {
    for (const item of previous.reverse()) {
      const path = safePath(target, item.path);
      if (item.bytes) writeFileSync(path, item.bytes, { mode: item.mode });
      else if (existsSync(path)) unlinkSync(path);
    }
    throw error;
  }
  return delta.map(d => d.path);
}
