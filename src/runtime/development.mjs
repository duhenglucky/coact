// Host-owned project settings, never worker-supplied read grants. Dependencies
// are copied, not linked/hard-linked to the user's installation.
import { readFileSync, writeFileSync, readdirSync, lstatSync, readlinkSync, realpathSync, mkdirSync, existsSync,
  copyFileSync, symlinkSync, constants, rmSync } from 'node:fs';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { hash, configSnapshotLimits, rawDevelopmentEntry } from './config.mjs';
import { manifest, manifestHash, copySnapshot, relativePath } from './files.mjs';
import { normalizeExecutionPolicy } from './execution-policy.mjs';
import { validateGitBase, prepareGitBaseline, gitBaselineHash, gitBaselineIdentity } from './git-baseline.mjs';
import { validateHostPermissions, executable } from './commands.mjs';

export function developmentSettings(project, dataRoot, { fullAccess = false } = {}) {
  const settings = rawDevelopmentEntry(project, dataRoot);
  return validateRecipe(settings, project, dataRoot, fullAccess);
}
export function validateRecipe(settings, project, dataRoot, fullAccess = false) {
  if (!settings) return null;
  // Full access relaxes only AUXILIARY recipe declarations: invalid output or
  // fixture entries are ignored with a recorded diagnostic instead of blocking
  // the environment. Dropping an entry can only make MORE paths frozen, never
  // fewer — a source root can never be relabeled as a writable output. Tool
  // correctness, execution policies and every controlled-mode rule stay strict.
  const diagnostics = [];
  if (settings.dependencies !== 'copy')
    throw new Error('Development environment requires dependencies=copy, pnpm and explicit outputs');
  if (typeof settings.pnpm !== 'string')
    throw new Error('Development environment requires dependencies=copy, pnpm and explicit outputs');
  let declaredOutputs = settings.outputs;
  if (!Array.isArray(declaredOutputs)) {
    if (!fullAccess) throw new Error('Development environment requires dependencies=copy, pnpm and explicit outputs');
    diagnostics.push('ignored development recipe outputs: expected an array of relative dist, build or coverage paths; every file stays frozen');
    declaredOutputs = [];
  }
  const generated = p => ['dist', 'build', 'coverage'].includes(p.split('/').at(-1));
  const outputs = [];
  for (const value of declaredOutputs) {
    let path;
    try { path = relativePath(value); }
    catch (error) {
      if (!fullAccess) throw error;
      diagnostics.push(`ignored development recipe output ${JSON.stringify(value)}: ${error.message}; the path stays frozen`);
      continue;
    }
    if (!generated(path)) {
      if (!fullAccess) throw new Error('Development outputs must name explicit dist, build or coverage directories');
      diagnostics.push(`ignored development recipe output ${JSON.stringify(path)}: only generated dist, build or coverage directories may be writable; source roots stay frozen`);
      continue;
    }
    outputs.push(path);
  }
  let declaredFixtures = settings.fixture_paths ?? [];
  if (!Array.isArray(declaredFixtures)) {
    if (!fullAccess) throw new Error('fixture_paths must be an array of relative workspace paths');
    diagnostics.push('ignored development recipe fixture_paths: expected an array of relative paths; fixture modes stay frozen');
    declaredFixtures = [];
  }
  // Fixture declarations allow MODE changes only, and only inside a writable
  // verification copy; any content change there still invalidates evidence.
  let fixture_paths = [];
  for (const value of declaredFixtures) {
    let path;
    try { path = relativePath(value); }
    catch (error) {
      if (!fullAccess) throw error;
      diagnostics.push(`ignored development recipe fixture ${JSON.stringify(value)}: ${error.message}; the path stays frozen`);
      continue;
    }
    if (outputs.some(o => o === path || o.startsWith(path + '/') || path.startsWith(o + '/'))) {
      if (!fullAccess) throw new Error(`Fixture path ${path} must not overlap a declared output`);
      diagnostics.push(`ignored development recipe fixture ${JSON.stringify(path)}: it overlaps a declared output, which already allows every change there`);
      continue;
    }
    fixture_paths.push(path);
  }
  // Normalized here, at the trusted settings boundary, so a malformed or
  // unsupported policy blocks the environment instead of weakening execution.
  const execution_policy = settings.execution_policy ? normalizeExecutionPolicy(settings.execution_policy, { dataRoot }) : null;
  if (fixture_paths.length && !execution_policy?.writable_copy) {
    if (!fullAccess)
      throw new Error('Declared fixture mode changes require execution_policy.writable_copy: a read-only verification source cannot change modes');
    diagnostics.push(`ignored development recipe fixtures ${JSON.stringify(fixture_paths)}: fixture mode changes require execution_policy.writable_copy; fixture modes stay frozen`);
    fixture_paths = [];
  }
  // The Full access revision versions the trusted grant so a toggled switch
  // re-prepares environments instead of replaying stale native permissions.
  const full_access_revision = settings.full_access_revision ?? 0;
  if (!Number.isInteger(full_access_revision) || full_access_revision < 0)
    throw new Error('full_access_revision must be a nonnegative integer permission revision');
  // The same trusted config that declares the recipe also tunes the input
  // snapshot limits, so environments prepared for this project always bind the
  // values their own host resolved (preparation and drift checks share them).
  return { dependencies: 'copy', pnpm: realpathSync(settings.pnpm), outputs, fixture_paths, execution_policy, diagnostics,
    snapshot_limits: configSnapshotLimits(dataRoot),
    ...(settings.git_base === undefined ? {} : { git_base: validateGitBase(settings.git_base) }),
    host_permissions: execution_policy?.backend === 'trusted-native'
      ? { workspace: realpathSync(project), full_access: true, revision: full_access_revision } : null };
}
export function dependencyContract(root) {
  const files = manifest(root,{metadataOnlyNewFrom:{}}), packages = {};
  for (const path of Object.keys(files).filter(p => p === 'package.json' || p.endsWith('/package.json'))) {
    const p = JSON.parse(readFileSync(join(root, path), 'utf8'));
    packages[path] = Object.fromEntries(['name', 'packageManager', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      .filter(key => p[key] !== undefined).map(key => [key, p[key]]));
  }
  for (const path of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc']) if (existsSync(join(root, path))) packages[path] = hash(readFileSync(join(root, path)));
  return hash(JSON.stringify(packages));
}

// Input declarations, not the moving main checkout, identify a dependency
// version. The installer runs later in the tracked command process so this
// synchronous preparation never blocks the coordinator on package work.
function frozenDependencySetup(workspace, pnpm) {
  const lock = join(workspace,'pnpm-lock.yaml');
  if (!existsSync(lock)) throw new Error('Frozen dependency preparation requires pnpm-lock.yaml in the submitted source; no latest-project dependencies were substituted');
  return { status:'required', command:[pnpm,'install','--offline','--frozen-lockfile','--ignore-scripts'], lockfile_hash:hash(readFileSync(lock)) };
}

export function installedDependencyHash(workspace) {
  const entries=[];
  const walk=(path,prefix)=>{
    const stat=lstatSync(path);
    if(stat.isSymbolicLink()) {
      const target=realpathSync(path);
      if(!inside(workspace,target)) throw new Error('Prepared dependency link escapes its verification copy');
      entries.push([prefix,'link',relative(workspace,target)]);return;
    }
    if(stat.isDirectory()) {
      for(const name of readdirSync(path).sort()) if(!['.cache','.vite','.vite-temp','.DS_Store'].includes(name)) walk(join(path,name),prefix+'/'+name);
    } else if(stat.isFile()) entries.push([prefix,hash(readFileSync(path)),stat.mode & 0o777]);
    else throw new Error('Unsupported prepared dependency file type');
  };
  const input=manifest(workspace),modules=['node_modules',...Object.keys(input).filter(p=>p.endsWith('/package.json')).map(p=>join(dirname(p),'node_modules'))];
  for(const path of new Set(modules)) if(existsSync(join(workspace,path))) walk(join(workspace,path),path);
  return hash(JSON.stringify(entries));
}
function inside(root, path) { return path === root || path.startsWith(root + sep); }
const within = (paths, path) => paths.some(p => path === p || path.startsWith(p + '/'));
// Source binding: declared outputs may change freely; declared fixture paths may
// change their permission bits; everything else (content and mode) stays frozen.
function sourceSignature(data, outputs, fixtures) {
  const exact = {}, fixtureContent = {}, full = {};
  for (const [path, entry] of Object.entries(data)) {
    if (within(outputs, path)) continue;
    full[path] = entry;
    if (within(fixtures, path)) fixtureContent[path] = entry.hash; else exact[path] = entry;
  }
  return { full: manifestHash(full), exact: manifestHash(exact), fixture_content: manifestHash(fixtureContent) };
}
// Content-only identity of a frozen input: permission bits are ordinary
// engineering metadata, recorded separately under Full access instead of
// invalidating evidence. Symlinks bind their existence only, exactly as the
// per-file comparison does.
function metadataSignature(data, outputs) {
  const content = {};
  for (const [path, entry] of Object.entries(data)) {
    if (within(outputs, path)) continue;
    content[path] = entry.hash ?? null;
  }
  return manifestHash(content);
}
// Returns null while the verification copy only moved declared outputs (and, when
// declared, fixture permission bits); otherwise a bounded drift description.
// Environments prepared before fixture-aware evidence keep their exact binding.
// Under a current Full access grant, ordinary permission-bit changes on frozen
// files are returned as metadata_changes hints instead of drift — but only for
// receipts prepared in that format, so old receipts and controlled mode stay strict.
export function developmentChanges(environment, { allowNewFiles = false } = {}) {
  // Full access binds a frozen-input baseline by real commit identity (Git's
  // own churn is not evidence drift); strict receipts keep the metadata hash.
  // The identity check selects itself only for receipts that carry a VALID
  // new-format content marker (source_metadata_hash bound to their own frozen
  // inventory, exactly like the tolerant file comparison below), so a
  // pre-simplification frozen-input receipt keeps its original strict .git
  // metadata binding instead of being silently relabeled by a current grant.
  const identityCheck = allowNewFiles && environment.source_mode === 'frozen-input' && environment.source_files
    && typeof environment.git_baseline?.commit === 'string'
    && typeof environment.source_metadata_hash === 'string'
    && metadataSignature(environment.source_files, environment.outputs || []) === environment.source_metadata_hash;
  if (environment.git_baseline) {
    const drift = identityCheck
      ? gitBaselineIdentity(environment.workspace, environment.git_baseline.commit)
      : gitBaselineHash(environment.workspace) !== environment.git_baseline.metadata_hash
        ? 'metadata changed' : null;
    if (drift) return { reason:'pinned Git baseline ' + drift, changes:[{path:'.git',kind:'metadata'}], new_files:[], metadata_changes:[] };
  }
  // This copy already contains the frozen input selected at preparation time.
  // Adding pinned Git metadata must not reclassify copied ignored files out of
  // its evidence inventory. Physical bytes/modes still bind every copied file.
  const relaxed = allowNewFiles && environment.source_mode === 'frozen-input' && environment.source_files;
  const current = manifest(environment.workspace, { respectGit: false,
    ...(relaxed ? { metadataOnlyNewFrom:environment.source_files } : {}),
    ...(environment.snapshot_limits ? { limits:environment.snapshot_limits } : {}) }), outputs = environment.outputs;
  if (environment.source_files) {
    const baseline = environment.source_files, fixtures = environment.source_exact_hash === undefined ? [] : environment.fixture_paths || [];
    const signature = sourceSignature(baseline, outputs, fixtures);
    if (signature.full !== environment.source_hash || environment.source_exact_hash !== undefined &&
        (signature.exact !== environment.source_exact_hash || signature.fixture_content !== environment.fixture_content_hash))
      return { reason:'frozen source inventory changed or does not match its receipt', changes:[], new_files:[], metadata_changes:[] };
    const tolerant = relaxed && typeof environment.source_metadata_hash === 'string'
      && metadataSignature(baseline, outputs) === environment.source_metadata_hash;
    const changes = [], new_files = [], metadata_changes = [];
    for (const [path, before] of Object.entries(baseline)) {
      const after = current[path];
      if (!after) changes.push({path,kind:'deleted'});
      else if (after.hash !== before.hash) changes.push({path,kind:after.type === 'symlink' ? 'type' : 'content'});
      else if (after.mode !== before.mode && !within(fixtures,path)) {
        if (tolerant) metadata_changes.push({path,kind:'mode',before:before.mode,after:after.mode});
        else changes.push({path,kind:'mode'});
      }
    }
    for (const [path, entry] of Object.entries(current)) if (!Object.hasOwn(baseline,path)) {
      new_files.push({path,...entry});
      if (!relaxed && !within(outputs,path)) changes.push({path,kind:'added'});
    }
    return { reason:changes.length ? 'content or mode changed outside declared outputs and declared fixture modes' : null,
      changes, new_files, metadata_changes };
  }
  if (environment.source_exact_hash === undefined) {
    const legacy = Object.fromEntries(Object.entries(current).filter(([p]) => !within(outputs, p)));
    return { reason:manifestHash(legacy) === environment.source_hash ? null : 'content or mode changed outside declared outputs', changes:[],new_files:[],metadata_changes:[] };
  }
  const signature = sourceSignature(current, outputs, environment.fixture_paths || []);
  return { reason:signature.exact === environment.source_exact_hash && signature.fixture_content === environment.fixture_content_hash
    ? null : 'content or mode changed outside declared outputs and declared fixture modes', changes:[],new_files:[],metadata_changes:[] };
}
export function developmentDrift(environment, options) {
  return developmentChanges(environment, options).reason;
}
export function recordDevelopmentEvidence(result, environment, { allowNewFiles = false, before } = {}) {
  const after = developmentChanges(environment, {allowNewFiles});
  const previous = new Map((before?.new_files || []).map(file => [file.path,JSON.stringify(file)]));
  const new_files = after.new_files.filter(file => previous.get(file.path) !== JSON.stringify(file));
  return { ...result, process_exit_code:result.process_exit_code ?? result.code,
    evidence_status:after.reason ? 'rejected' : 'valid',
    source_validation:{ mode:allowNewFiles && environment.source_mode === 'frozen-input' ? 'frozen-input' : 'strict',
      changes:after.changes, new_files, new_files_count:new_files.length,
      metadata_changes:after.metadata_changes || [], metadata_changes_count:(after.metadata_changes || []).length },
    ...(after.reason ? {code:-1,error:'Verification source changed during execution; evidence rejected ('+after.reason+
      (after.changes.length ? '; '+after.changes.slice(0,5).map(change=>change.path).join(', ') : '')+')'} : {}) };
}
function dependencyLinkPath(root, destination) {
  const path = relative(root, destination);
  if (!inside(root, destination) || path.split(sep).some(p => p === '.git' || p === '.coact' || p.startsWith('.env') || ['.ssh', '.aws', '.gnupg'].includes(p)))
    throw new Error('Dependency symlink escapes the project or points to protected data');
  return path;
}

// pnpm upgrades can leave virtual-store links to removed workspace packages.
// Check the destination even when realpath cannot resolve its final component.
function staleStoreLink(source, root) {
  const target = resolve(dirname(source), readlinkSync(source));
  const path = dependencyLinkPath(root, target);
  let current = root;
  for (const part of path.split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry:false });
    if (!stat) return true;
    if (stat.isSymbolicLink()) dependencyLinkPath(root, realpathSync(current));
  }
  return false;
}

function skippedReceipt(skipped) {
  return skipped.count ? { skipped_pnpm_links: skipped } : {};
}

function cloneTree(source, target, sourceRoot, targetRoot, entries, prefix = '', skipped) {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    let linked;
    try { linked = realpathSync(source); }
    catch (error) {
      if (error.code !== 'ENOENT' || !skipped || !/(?:^|\/)node_modules\/\.pnpm\//.test(prefix)
          || !staleStoreLink(source, sourceRoot)) throw error;
      skipped.count++;
      if (skipped.examples.length < 3) skipped.examples.push(prefix);
      return;
    }
    const path = dependencyLinkPath(sourceRoot, linked);
    const to = resolve(targetRoot, path); symlinkSync(relative(dirname(target), to), target);
    entries.push([prefix, 'link', path]); return;
  }
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(source).sort()) {
      if (['.cache', '.vite', '.vite-temp', '.DS_Store'].includes(name)) continue;
      cloneTree(join(source, name), join(target, name), sourceRoot, targetRoot, entries, prefix + '/' + name, skipped);
    }
    return;
  }
  if (!stat.isFile()) throw new Error('Unsupported dependency file type');
  copyFileSync(source, target, constants.COPYFILE_FICLONE);
  // pnpm .bin wrappers embed the original absolute NODE_PATH. Keep them local.
  if (prefix.includes('/.bin/')) {
    const text = readFileSync(target, 'utf8');
    if (text.startsWith('#!')) writeFileSync(target, text.replaceAll(sourceRoot, targetRoot));
  }
  entries.push([prefix, hash(readFileSync(target)), stat.mode & 0o777]);
}

// Native development owns its dependency instance. Reuse the established
// cloning rules (including pnpm workspace links), never link the user's tree.
export function prepareNativeDependencies(project, workspace) {
  project = realpathSync(project); workspace = realpathSync(workspace);
  const contract = dependencyContract(project), input = manifest(workspace), entries = [];
  if (dependencyContract(workspace) !== contract) throw new Error('Native workspace dependency contract differs from the project');
  const modules = ['node_modules', ...Object.keys(input).filter(p => p.endsWith('/package.json')).map(p => join(dirname(p), 'node_modules'))];
  const skipped = {count:0, examples:[]}, created = [];
  try {
    for (const path of new Set(modules)) {
      const source = join(project,path), target = join(workspace,path);
      if (lstatSync(target, {throwIfNoEntry:false})) continue;
      const installed = lstatSync(source, {throwIfNoEntry:false});
      if (!installed) continue;
      if (installed.isDirectory()) {
        // Claim the root exclusively before tracking it for rollback.
        mkdirSync(target, {mode:0o700});
        created.push(target);
      }
      cloneTree(source, target, project, workspace, entries, path, skipped);
      if (!installed.isDirectory()) created.push(target);
    }
    if (dependencyContract(project) !== contract) throw new Error('Project dependencies changed during native workspace preparation');
    return { dependency_contract: contract, dependency_hash: hash(JSON.stringify(entries)), ...skippedReceipt(skipped) };
  } catch (error) {
    // A retry must not mistake a partially populated directory for a prepared copy.
    for (const target of created.reverse()) rmSync(target, {recursive:true,force:true});
    throw error;
  }
}

export function prepareDevelopment({ project, workspace, directory, settings, scope, hostPermissions, gitBase }) {
  if (!settings && hostPermissions?.full_access !== true) return null;
  project = realpathSync(project); workspace = realpathSync(workspace);
  const allowNewFiles = hostPermissions?.full_access === true;
  if (allowNewFiles) validateHostPermissions(hostPermissions, project);
  // One trusted snapshot-limits resolution per preparation: the frozen input,
  // the Git baseline and every later drift check of this environment share it.
  // A recipe-normalized settings object carries the limits its host resolved.
  const limits = settings?.snapshot_limits ?? configSnapshotLimits();
  if (!settings) {
    // Full access does not require a package-manager recipe. Keep even these
    // commands in a separate, frozen-input verification copy.
    const sources = manifest(workspace, { limits }), sourceHash = manifestHash(sources);
    const root = join(directory,hash(JSON.stringify({version:5,sourceHash,gitBase,permission_revision:hostPermissions.revision}))),
      work = join(root,'workspace'), receipt = join(root,'environment.json');
    if (existsSync(receipt)) {
      const saved = JSON.parse(readFileSync(receipt,'utf8')), drift = developmentDrift(saved,{allowNewFiles:true});
      if (drift) throw Error('Development verification source changed; refusing stale evidence ('+drift+')');
      return saved;
    }
    if (dependencyContract(project) !== dependencyContract(workspace) ||
        !existsSync(join(project,'node_modules')) && existsSync(join(workspace,'pnpm-lock.yaml'))) {
      const manager=JSON.parse(readFileSync(join(workspace,'package.json'),'utf8')).packageManager;
      if(!/^pnpm@\d+\.\d+\.\d+(?:\+.*)?$/.test(manager || ''))
        throw new Error('This submitted dependency version needs a configured matching package manager; the current project dependencies were not substituted');
      return prepareDevelopment({project,workspace,directory,scope,hostPermissions,gitBase,
        settings:{dependencies:'copy',pnpm:realpathSync(executable('pnpm')),outputs:[],fixture_paths:[]}});
    }
    mkdirSync(root,{recursive:true,mode:0o700});
    try {
      copySnapshot(workspace,work,sources);
      const dependencies = prepareNativeDependencies(project,work), signature = sourceSignature(sources,[],[]);
      const git_baseline = gitBase ? prepareGitBaseline(existsSync(join(workspace,'.git')) ? workspace : project,work,gitBase,limits) : null;
      const result = {kind:'frozen-source-copy',workspace:work,project,scope,input_hash:sourceHash,source_hash:signature.full,
        source_exact_hash:signature.exact,fixture_content_hash:signature.fixture_content,source_metadata_hash:metadataSignature(sources,[]),
        source_files:sources,source_mode:'frozen-input',snapshot_limits:limits,recipe_diagnostics:[],
        outputs:[],fixture_paths:[],read_only_paths:[],...dependencies,...(git_baseline ? {git_baseline} : {})};
      writeFileSync(receipt,JSON.stringify(result),{mode:0o600,flag:'wx'});return result;
    } catch(error) {rmSync(root,{recursive:true,force:true});throw error;}
  }
  const contract = dependencyContract(workspace);
  const outputs = settings.outputs, fixtures = settings.fixture_paths || [];
  const source_mode = allowNewFiles ? 'frozen-input' : 'strict';
  const input = manifest(workspace, { limits }), sourceHash = manifestHash(input), key = hash(JSON.stringify({ version: 5, sourceHash, contract, settings,
    source_mode, permission_revision:hostPermissions?.revision, ...(allowNewFiles && gitBase ? {gitBase} : {}) }));
  const output = path => within(outputs, path);
  const sources = Object.fromEntries(Object.entries(input).filter(([p]) => !output(p)));
  const root = join(directory, key), work = join(root, 'workspace'), receipt = join(root, 'environment.json');
  if (existsSync(receipt)) {
    const saved = JSON.parse(readFileSync(receipt, 'utf8'));
    // Builds may change only declared outputs (and, when declared, fixture modes);
    // the reviewed source stays bound.
    const drift = developmentDrift({ ...saved, workspace: work }, {allowNewFiles});
    if (drift) throw new Error(`Development verification source changed; refusing stale evidence (${drift})`);
    return saved;
  }
  const projectContractMatches=dependencyContract(project) === contract;
  const copyProjectDependencies=projectContractMatches && existsSync(join(project,'node_modules'));
  if(projectContractMatches && !copyProjectDependencies && !allowNewFiles)
    throw new Error('Project dependencies are not installed; no substitute validation was executed');
  if(!copyProjectDependencies && !allowNewFiles)
    throw new Error('Frozen dependency contract differs from the installed project dependencies. Controlled mode requires a matching dependency copy; project Full access permits offline frozen-lockfile preparation. No latest-project dependencies were substituted');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    copySnapshot(workspace, work, sources);
    const entries = [], skipped = {count:0, examples:[]};
    const modules = copyProjectDependencies ? ['node_modules', ...Object.keys(input).filter(p => p.endsWith('/package.json'))
      .map(p => join(dirname(p), 'node_modules'))].filter(p => existsSync(join(project, p))) : [];
    for (const path of [...new Set(modules)]) cloneTree(join(project, path), join(work, path), project, work, entries, path, skipped);
    if(!copyProjectDependencies) mkdirSync(join(work,'node_modules'),{recursive:true});
    // Cache writes stay in the command's temporary directory, never dependencies.
    mkdirSync(join(work, '.coact-tmp'), { recursive: true });
    for (const name of ['.vite', '.vite-temp', '.cache']) {
      mkdirSync(join(work, '.coact-tmp', name), { recursive: true });
      symlinkSync('../.coact-tmp/' + name, join(work, 'node_modules', name));
    }
    let toolRoot = dirname(settings.pnpm);
    while (!existsSync(join(toolRoot, 'package.json'))) {
      const parent = dirname(toolRoot); if (parent === toolRoot) throw new Error('Cannot locate the pnpm package'); toolRoot = parent;
    }
    const pkg = JSON.parse(readFileSync(join(toolRoot, 'package.json'), 'utf8'));
    if (pkg.name !== 'pnpm') throw new Error('Configured pnpm must point to its installed package');
    const expected = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')).packageManager;
    if (expected && expected.split('+')[0] !== `pnpm@${pkg.version}`) throw new Error('Configured pnpm version does not match the frozen packageManager; select that tool version without changing the submitted source');
    const tool = join(root, 'pnpm'); cloneTree(toolRoot, tool, toolRoot, tool, entries, 'toolchain/pnpm');
    symlinkSync(relative(dirname(join(tool, 'bin/pnpm')), join(tool, relative(toolRoot, settings.pnpm))), join(tool, 'bin/pnpm'));
    if (copyProjectDependencies && dependencyContract(project) !== contract) throw new Error('Project dependencies changed during environment preparation');
    const pinnedBase=allowNewFiles ? gitBase || settings.git_base : settings.git_base;
    const git_baseline = pinnedBase ? prepareGitBaseline(project, work, pinnedBase, limits) : null;
    const dependency_setup = copyProjectDependencies ? null : frozenDependencySetup(work,join(tool,relative(toolRoot,settings.pnpm)));
    const signature = sourceSignature(sources, outputs, fixtures);
    const result = { workspace: work, scope, input_hash: sourceHash, source_hash: signature.full,
      source_mode, source_files:sources,
      source_exact_hash: signature.exact, fixture_content_hash: signature.fixture_content,
      source_metadata_hash: metadataSignature(sources, outputs), fixture_paths: fixtures,
      snapshot_limits: limits, recipe_diagnostics: settings.diagnostics || [],
      dependency_contract: contract, dependency_hash: hash(JSON.stringify(entries)), pnpm_version: pkg.version,
      ...skippedReceipt(skipped),
      dependency_source:copyProjectDependencies ? 'matching-project-copy' : 'frozen-lockfile-offline',
      ...(dependency_setup ? {dependency_setup} : {}),
      pnpm: join(tool, relative(toolRoot, settings.pnpm)), read_only_paths: [tool], outputs,
      policy: settings.execution_policy || null, project, ...(git_baseline ? { git_baseline } : {}),
      ...(settings.host_permissions ? { host_permissions: settings.host_permissions } : {}) };
    writeFileSync(receipt, JSON.stringify(result), { mode: 0o600, flag: 'wx' }); return result;
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}

export function developmentSourceHash(environment) {
  const relaxed = environment.source_mode === 'frozen-input' && environment.source_files;
  return manifestHash(Object.fromEntries(Object.entries(manifest(environment.workspace, {respectGit:false,
    ...(relaxed ? {metadataOnlyNewFrom:environment.source_files} : {}),
    ...(environment.snapshot_limits ? {limits:environment.snapshot_limits} : {})})).filter(([path]) =>
    (!relaxed || Object.hasOwn(environment.source_files,path)) && !environment.outputs.some(p => path === p || path.startsWith(p + '/')))));
}
