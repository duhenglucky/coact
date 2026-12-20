import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync, existsSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';

export const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const buildPath = join(APP_ROOT,'build.json');
const packagePath = join(APP_ROOT,'package.json');
export const BUILD = existsSync(buildPath) ? JSON.parse(readFileSync(buildPath,'utf8')) : {
  built_at: 0,
  // A legacy database-only checkout may contain no package metadata.
  version: existsSync(packagePath) ? JSON.parse(readFileSync(packagePath,'utf8')).version : 'dev'
};
export const VERSION = BUILD.version;
export const STANDARD_DATA_ROOT = resolve((platform() === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Coact') : join(homedir(), '.local', 'share', 'coact')));
export const DATA_ROOT = resolve(process.env.COACT_DATA_DIR || STANDARD_DATA_ROOT);
export const SCHEDULE_DEFAULTS = Object.freeze({ max_tasks: 0, max_parallel: 2 });
export function defaultConfigDirectory(root = DATA_ROOT) {
  // Explicit, isolated data roots (including tests) never inherit user preferences.
  return resolve(root) === STANDARD_DATA_ROOT ? join(homedir(), '.coact') : resolve(root);
}
export function configDirectory(root = DATA_ROOT) {
  try {
    const location = JSON.parse(readFileSync(join(root, 'config-location.json'), 'utf8'));
    if (typeof location.directory !== 'string' || !location.directory.startsWith('/')) throw Error('Invalid config directory');
    return location.directory;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return defaultConfigDirectory(root);
  }
}
export function configFile(root = DATA_ROOT) {
  const file = join(configDirectory(root), 'config.json');
  // Upgrades keep reading the old file until the migration finishes.
  const legacy = join(root, 'config.json');
  if (file !== legacy && !existsSync(file) && !existsSync(join(root,'config-location.json')) && existsSync(legacy)) return legacy;
  return file;
}
export const hash = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('hex');
export function schedulingLimit(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a nonnegative safe integer; 0 means unlimited`);
  return value;
}

// ---- Input snapshot engineering limits -------------------------------------
// The v1 snapshot bounds (2 MiB per file, 100 MiB total, 10000 files) are
// engineering limits, not security boundaries: a trusted host may raise them
// via config.json.snapshot_limits without touching source code. manifest() and
// prepareGitBaseline() resolve the SAME values from the SAME trusted config, so
// a frozen input and its later drift checks stay comparable. 0 disables a limit.
export const SNAPSHOT_LIMIT_DEFAULTS = Object.freeze({
  max_file_bytes: 2 * 1024 * 1024,
  max_total_bytes: 100 * 1024 * 1024,
  max_files: 10000,
});
export function snapshotLimits(config, overrides = {}) {
  if (config !== undefined && config !== null && (typeof config !== 'object' || Array.isArray(config)))
    throw new Error('Coact config.json must be an object to configure snapshot_limits');
  const declared = (config && typeof config === 'object' && config.snapshot_limits !== undefined)
    ? config.snapshot_limits : {};
  if (typeof declared !== 'object' || Array.isArray(declared) || declared === null)
    throw new Error('Coact config.json snapshot_limits must be an object with max_file_bytes, max_total_bytes and max_files');
  const unknown = Object.keys(declared).filter(key => !Object.hasOwn(SNAPSHOT_LIMIT_DEFAULTS, key));
  if (unknown.length) throw new Error(`Coact config.json snapshot_limits has unknown keys (expected ${Object.keys(SNAPSHOT_LIMIT_DEFAULTS).join(', ')}): ${unknown.join(', ')}`);
  return Object.fromEntries(Object.keys(SNAPSHOT_LIMIT_DEFAULTS).map(key => {
    const value = overrides[key] !== undefined ? overrides[key] : declared[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error(`Coact config.json snapshot_limits.${key} must be a nonnegative safe integer; 0 disables the limit`);
    return [key, value !== undefined ? value : SNAPSHOT_LIMIT_DEFAULTS[key]];
  }));
}
export function configSnapshotLimits(root = DATA_ROOT, overrides) {
  let config;
  try { config = JSON.parse(readFileSync(configFile(root), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return snapshotLimits({}, overrides);
    throw new Error(`Cannot read the trusted Coact config.json at ${configFile(root)}: ${error.message}`);
  }
  return snapshotLimits(config, overrides);
}
export function schedulingDefaults(root = DATA_ROOT) {
  let config;
  try { config = JSON.parse(readFileSync(configFile(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { ...SCHEDULE_DEFAULTS }; throw new Error(`Cannot read Coact config.json: ${error.message}`); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Coact config.json must be an object');
  return Object.fromEntries(Object.entries(SCHEDULE_DEFAULTS).map(([key, fallback]) =>
    [key, schedulingLimit(config[key] === undefined ? fallback : config[key], key)]));
}
export function prepareData(root = DATA_ROOT) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const keyPath = join(root, 'host.key');
  let key;
  try { key = readFileSync(keyPath, 'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    key = secret();
    try { writeFileSync(keyPath, key + '\n', { mode: 0o600, flag: 'wx' }); }
    catch (race) { if (race.code !== 'EEXIST') throw race; key = readFileSync(keyPath, 'utf8').trim(); }
  }
  return { root, key, socket: join(root, 'service.sock'), receipt: join(root, 'service.json') };
}
export const now = () => new Date().toISOString();

// ---- Project Full access switch (design section 15.6) ----------------------
// One persistent per-project switch, OFF by default, stored as canonical project
// identity + revision in the trusted Coact data root — never in source, never in
// developmentSettings, never derivable from worker input. The engine rereads it
// immediately before every command; a missing state file is simply "off".
const PERMISSIONS_FILE = 'project-permissions.json';
function readPermissionState(root) {
  try { return JSON.parse(readFileSync(join(root, PERMISSIONS_FILE), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function writePermissionState(root, state) {
  const target = join(root, PERMISSIONS_FILE), temp = target + '.tmp-' + secret();
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temp, target);
}
export function projectPermissions(project, root = DATA_ROOT) {
  const workspace = realpathSync(project);
  const state = readPermissionState(root);
  const entry = state?.projects?.[workspace];
  const revision = Number.isInteger(entry?.revision) && entry.revision >= 0 ? entry.revision : 0;
  return { workspace, full_access: entry?.full_access === true, revision };
}
// Stale updates reject with the actual revision; the caller re-reads and retries.
// Returns the recorded grant {workspace, full_access, revision}.
export function setProjectPermissions(project, { full_access, expected_revision }, root = DATA_ROOT) {
  if (typeof full_access !== 'boolean') throw new Error('full_access must be a boolean switch');
  if (!Number.isSafeInteger(expected_revision) || expected_revision < 0)
    throw new Error('expected_revision must be a nonnegative integer permission revision');
  const workspace = realpathSync(project);
  const state = readPermissionState(root) || { version: 1, projects: {} };
  if (state.version !== 1 || !state.projects || typeof state.projects !== 'object' || Array.isArray(state.projects))
    throw new Error(`Trusted permission state ${join(root, PERMISSIONS_FILE)} is malformed; fix or remove it before changing project permissions`);
  const current = state.projects[workspace];
  const revision = Number.isInteger(current?.revision) && current.revision >= 0 ? current.revision : 0;
  if (expected_revision !== revision)
    throw new Error(`Stale permission update: expected revision ${expected_revision} but the current switch is revision ${revision}`);
  const next = { ...state, projects: { ...state.projects, [workspace]: { full_access, revision: revision + 1 } } };
  writePermissionState(root, next);
  return { workspace, full_access, revision: revision + 1 };
}
// Raw (unnormalized) development recipe entry for a canonical project. The
// engine reads it ONLY to refuse a trusted-native recipe before normalization
// while the Full access switch is off; it grants nothing by itself and the
// normalized developmentSettings remains the trusted boundary.
export function rawDevelopmentEntry(project, root = DATA_ROOT) {
  let config;
  try { config = JSON.parse(readFileSync(configFile(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const canonical = realpathSync(project);
  const entry = Object.entries(config.development_environments || {}).find(([path]) =>
    path === canonical || (existsSync(path) && realpathSync(path) === canonical))?.[1];
  return entry ?? null;
}
export function requireText(value, label, max = 20000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must be nonempty text (at most ${max} characters)`);
  return value.trim();
}
