import { homedir } from 'node:os';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, realpathSync, lstatSync, linkSync } from 'node:fs';
import { DATA_ROOT, STANDARD_DATA_ROOT, SCHEDULE_DEFAULTS, SNAPSHOT_LIMIT_DEFAULTS, configFile,
  defaultConfigDirectory, schedulingLimit, snapshotLimits, hash, secret } from './config.mjs';
import { COORDINATION_DEFAULTS, validateCoordination } from './coordination-policy.mjs';
import { validateRecipe } from './development.mjs';

const defaults = { ...SCHEDULE_DEFAULTS, snapshot_limits: SNAPSHOT_LIMIT_DEFAULTS, coordination: COORDINATION_DEFAULTS };
const locationFile = root => join(root, 'config-location.json');
const json = value => JSON.stringify(value, null, 2) + '\n';
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function atomic(file, content, createOnly = false) {
  const tmp = file + '.' + secret() + '.tmp';
  try {
    writeFileSync(tmp, content, {flag:'wx',mode:0o600});
    if (createOnly) linkSync(tmp, file);
    else renameSync(tmp, file);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}

// Never import the settings of a developer's main installation into a test root.
export function initializePreferences(root = DATA_ROOT) {
  if (resolve(root) !== STANDARD_DATA_ROOT || existsSync(locationFile(root))) return;
  const directory = defaultConfigDirectory(root);
  const file = join(directory, 'config.json');
  if (!existsSync(file)) {
    const source = join(root, 'config.json');
    const content = existsSync(source) ? readFileSync(source, 'utf8') : json(SCHEDULE_DEFAULTS);
    mkdirSync(directory, {recursive:true, mode:0o700});
    atomic(file, content, true);
  }
  atomic(locationFile(root), json({directory}), true);
}

function read(root) {
  const file = configFile(root);
  let text = '';
  try { text = readFileSync(file, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  let config;
  try { config = existsSync(file) ? JSON.parse(text) : {}; }
  catch { throw Error('请先修复 JSON 格式错误，原文件已保留。' + file); }
  if (!object(config)) throw Error('config.json 顶层必须是对象');
  return {file, config, revision:hash(file + '\0' + text)};
}

const fields = ['dependencies','pnpm','outputs','git_base','fixture_paths','execution_policy'];
function projects(config) {
  const entries = config.development_environments ?? {};
  if (!object(entries)) throw Error('development_environments 必须按项目目录配置');
  return Object.fromEntries(Object.entries(entries).map(([path, value]) => [path,
    Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]))]));
}
function settings(config) {
  return { ...Object.fromEntries(Object.keys(SCHEDULE_DEFAULTS).map(key =>
      [key, schedulingLimit(config[key] === undefined ? defaults[key] : config[key], key)])),
    snapshot_limits: snapshotLimits(config), coordination: validateCoordination(config),
    development_environments: projects(config) };
}
export function preferences(root = DATA_ROOT) {
  const {file, config, revision} = read(root);
  return {directory:dirname(file), default_directory:defaultConfigDirectory(root),
    revision, defaults, values:settings(config)};
}

export function savePreferences(input, root = DATA_ROOT) {
  const {file, config, revision} = read(root);
  if (input?.revision !== revision) throw Error('配置已在别处变更，请重新读取后再保存');
  const {values, directory} = input;
  if (!object(values) || !object(values.coordination) || !object(values.snapshot_limits) ||
      !object(values.development_environments) || !Object.keys(SCHEDULE_DEFAULTS).every(k => Object.hasOwn(values,k)))
    throw Error('配置不完整');
  const normalized = settings(values);
  for (const [key,ms] of Object.entries(normalized.coordination))
    if (ms > 2147483647) throw Error(key + ' 超出系统计时器范围');
  const before = projects(config);
  const recipes = Object.fromEntries(Object.entries(normalized.development_environments).map(([path, recipe]) => {
    if (!isAbsolute(path) || !object(values.development_environments[path]) ||
        Object.keys(values.development_environments[path]).some(k => !fields.includes(k))) throw Error('请检查项目绝对路径及验证字段');
    if (JSON.stringify(before[path]) === JSON.stringify(recipe)) return [path,config.development_environments[path]];
    if (!isAbsolute(recipe.pnpm || '') || !lstatSync(realpathSync(path)).isDirectory()) throw Error('项目和 pnpm 需要填写本机绝对路径');
    validateRecipe(recipe, path, root);
    const other = Object.entries(config.development_environments?.[path] || {}).filter(([k]) => !fields.includes(k));
    return [path, {...Object.fromEntries(other), ...recipe}];
  }));
  const next = {...config, ...normalized, development_environments:recipes};
  if (typeof directory !== 'string' || !(isAbsolute(directory) || directory.startsWith('~/')))
    throw Error('请填写绝对目录或以 ~/ 开头的目录');
  const target = resolve(directory.startsWith('~/') ? join(homedir(),directory.slice(2)) : directory);
  if (target === '/' || target === homedir()) throw Error('请选择专用配置目录');
  const output = join(target,'config.json');
  if (read(root).revision !== revision) throw Error('配置已变更，请重新读取');
  const previous = existsSync(locationFile(root)) ? JSON.parse(readFileSync(locationFile(root),'utf8')) : {};
  const history = {...previous.history};
  if (output !== file) {
    mkdirSync(target, {recursive:true, mode:0o700});
    const dir = lstatSync(target);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022))
      throw Error('请使用本人拥有且其他用户不可写的专用目录');
    const targetFile = existsSync(output);
    // Only reuse our own previously selected file if nobody edited it after moving away.
    if (targetFile && (!history[output] || !lstatSync(output).isFile() ||
        history[output] !== hash(readFileSync(output)))) throw Error('目标已有 config.json 或已改动，请选择其他目录');
    delete history[output];
    if (existsSync(file)) history[file] = hash(readFileSync(file));
    atomic(output, json(next), !targetFile);
    atomic(locationFile(root), json({directory:target, history}));
  } else {
    if (existsSync(file) && !lstatSync(file).isFile()) throw Error('配置文件必须是普通文件');
    atomic(file, json(next));
  }
  return preferences(root);
}
