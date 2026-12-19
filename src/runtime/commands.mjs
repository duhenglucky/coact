import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, realpathSync, readFileSync, closeSync, writeSync } from 'node:fs';
import { join, isAbsolute, sep } from 'node:path';
import { hash } from './config.mjs';
import { relativePath } from './files.mjs';
import { controlTargets, normalizeExecutionPolicy } from './execution-policy.mjs';

export function validateCommand(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.length > 100 || argv.some(v => typeof v !== 'string' || v.includes('\0') || v.length > 8000))
    throw new Error('command must be a nonempty argv array; shell strings are not accepted');
  return argv;
}
export function executable(command) {
  if (isAbsolute(command)) return realpathSync(command);
  if (!/^[a-zA-Z0-9._+-]+$/.test(command)) throw new Error('Invalid executable');
  const found = spawnSync('/usr/bin/which', [command], { encoding: 'utf8', timeout: 2000 });
  if (found.status !== 0) throw new Error(`Executable not found: ${command}`);
  return realpathSync(found.stdout.trim());
}
const quote = value => JSON.stringify(value);
// Denies that keep the Coact control plane (web port on every address family and
// the service Unix socket) unreachable from network-enabled task commands: no
// outbound connection and no bind that could claim an endpoint for impersonation.
function controlDenies({ port, socket }) {
  const denies = [];
  // One family-free ip filter per negative rule, never a composed ip+ip6 rule:
  // the authorized host probe showed a composed rule is silently disabled (the
  // IPv4 control port connected), while the ip-only form denies v4, v6-native and
  // IPv4-mapped control connections alike. The legacy boolean and external grant
  // paths share these denies, so their control protection is repaired too.
  if (port) denies.push(`(deny network-outbound (remote ip "*:${port}"))`,
    `(deny network-bind (local ip "*:${port}"))`);
  if (socket) denies.push(`(deny network-outbound (remote unix-socket (literal ${quote(socket)})))`,
    `(deny network-bind (local unix-socket (literal ${quote(socket)})))`);
  return denies.join('');
}
// What loopback mode on this backend actually enforces, exposed for engine
// integration and approval pages. Outbound loopback-only is enforced; native
// TCP listeners are refused outright because macOS Seatbelt cannot enforce
// loopback-only binds; task-local unix listeners stay available. In-copy TCP
// test servers need a container backend (unsupported in this build and never
// installed silently) or explicitly selected trusted-native mode — never a
// silent localhost-bind grant that external interfaces can reach.
export function loopbackNetworkCapabilities() {
  return Object.freeze({
    backend: 'macOS Seatbelt',
    outbound: 'loopback-only (enforced)',
    tcp_listeners: false,
    unix_listeners: true,
    tcp_listeners_reason: 'Seatbelt rejects literal loopback hosts (compiler exit 65) and its name-based local bind selectors do not refuse wildcard binds: under (allow network-bind (local ip "localhost:*")) a 0.0.0.0/:: listener binds and serves clients from the machine\'s external interface. The only enforceable listener boundary on this backend is no TCP bind at all.',
    alternative: 'a local container backend for in-copy TCP listeners, or explicitly selected trusted-native mode',
  });
}
// Loopback mode (design §15.6) grants this machine's loopback only in the
// directions the platform can actually enforce — every decision below is backed
// by authorized host evidence, not by what a rule looks like it promises:
// - Outbound: the single positive form `(remote ip "localhost:*")`. Host
//   evidence: positive `ip6 "localhost:*"` selectors poison rule evaluation —
//   with them present, IPv4 loopback clients fail with EPERM while IPv6
//   succeeds; without them, the ip-only form allows BOTH families and external
//   destinations stay denied. This profile therefore never emits a localhost
//   ip6 selector, and the tests pin that absence.
// - Listeners: loopback-only binds are NOT enforceable (see
//   loopbackNetworkCapabilities), so the profile grants no TCP bind at all —
//   an explicit wildcard deny backs the default deny — and reports the
//   limitation instead of pretending the localhost macro provides it. No TCP
//   listener can exist, so inbound TCP needs no grant and gets none.
// - Task-local unix sockets stay usable for in-copy test servers; the control
//   denies come after the allows, and a platform that cannot compile or
//   enforce this profile blocks the command instead of broadening the grant.
// IPv4-mapped IPv6 loopback cannot be named positively (it stays denied — the
// ip-only '*' control-port deny matches it (authorized host probe)), and a compiled
// profile alone does not prove enforcement; the authorized host tests cover
// IPv4/IPv6/mapped/wildcard semantics.
function loopbackRules(targets, root) {
  const localSockets = root ? ` (local unix-socket (subpath ${quote(root)}))` : '';
  return `(allow network-outbound (remote ip "localhost:*"))`
    + (root ? `(allow network-outbound (remote unix-socket (subpath ${quote(root)})))` : '')
    + (root ? `(allow network-bind (local unix-socket (subpath ${quote(root)})))` : '')
    + (root ? `(allow network-inbound (local unix-socket (subpath ${quote(root)})))` : '')
    + `(allow mach-lookup (global-name "com.apple.mDNSResponder"))`
    // The wildcard TCP-bind deny stays ip-only: a composed ip+ip6 negative rule is
    // silently disabled by the platform, and with no TCP bind allow the default
    // deny still refuses every family (authorized host probe: all binds EPERM).
    + `(deny network-bind (local ip "*:*"))`
    + controlDenies(targets);
}
function networkRules(network, policy, root) {
  if (policy) {
    if (policy.network.mode === 'none') return '';
    if (policy.network.mode === 'loopback') return loopbackRules(policy.network, root);
    return '(allow network*)(deny network-outbound (remote ip "localhost:*"))' + controlDenies(policy.network);
  }
  if (!network) return '';
  return '(allow network*)(deny network-outbound (remote ip "localhost:*"))'
    + controlDenies({ port: controlTargets().port, socket: null });
}
// Writable scopes are validated here, at the backend boundary, before any
// profile is generated: each scope must be a nonempty RELATIVE workspace path
// without traversal or protected/secret components (the same rules task file
// access uses), and the workspace root itself ('.') is grantable only for a
// deliberate writable verification copy. Without this gate a scope like
// '../outside' would silently widen the sandbox beyond the task workspace and
// void the evidence-directory invariant below.
export function validateWriteScopes(root, scopes, { allowRoot = false } = {}) {
  const resolved = [];
  for (const scope of scopes) {
    if (scope === '.') {
      if (!allowRoot)
        throw new Error("Writable scope '.' would grant the whole task workspace; that requires an explicit writable verification copy policy (declare narrower scopes instead)");
      resolved.push(root);
      continue;
    }
    let path;
    try { path = relativePath(scope); }
    catch (error) { throw new Error(`Writable scope ${JSON.stringify(scope)} rejected at the execution boundary: ${error.message}`); }
    const target = join(root, path);
    if (target !== root && !target.startsWith(root + sep))
      throw new Error(`Writable scope ${JSON.stringify(scope)} escapes the task workspace`);
    resolved.push(target);
  }
  return resolved;
}
// Hostname resolution reads exactly two resolver files: granting the broad
// /private/etc subpath would expose every host configuration file to the
// sandboxed command, so the profile grants /private/etc/hosts and
// /private/etc/resolv.conf read-only. This narrower repair passed the actual
// host localhost roundtrip and hostname-bind denial where the broad subpath
// was rejected.
export function sandboxProfile(workspace, network = false, writablePaths = [], readOnlyPaths = [], policy = null) {
  const root = realpathSync(workspace);
  const scopes = validateWriteScopes(root, writablePaths, { allowRoot: policy?.writable_copy === true });
  const writes = [...new Set([join(root, '.coact-tmp'), ...scopes, ...(network ? [join(root, 'node_modules')] : []),
    ...(policy?.writable_copy ? [root] : [])])].map(path => `(subpath ${quote(path)})`).join(' ');
  return `(version 1)(deny default)
    (allow process*) (allow signal (target self) (target children)) (allow sysctl-read) (allow file-read-metadata)
    (allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin")
      (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt") (subpath "/opt/homebrew/lib")
      (subpath "/Library/Apple") (subpath "/Library/Frameworks") (subpath "/private/var/db/dyld")
      (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf")
      (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
      (subpath ${quote(realpathSync(workspace))}) ${readOnlyPaths.map(p => `(subpath ${quote(realpathSync(p))})`).join(' ')})
    (allow file-write* ${writes} (literal "/dev/null"))
    ${networkRules(network, policy, root)}`;
}
// Classify a real compile attempt of `profile` against the platform sandbox:
// 'applied' — the profile compiled and sandbox_apply succeeded;
// 'compiler-rejected' — the generated rules are invalid on this platform. This
//   is a defect in the profile itself and must fail loudly even inside a
//   nested sandbox; it must never be reported as an environmental skip;
// 'apply-blocked' — the profile compiled but sandbox_apply was refused: the
//   documented nested-sandbox limitation (a process already confined by
//   Seatbelt cannot sandbox_apply again), so enforcement stays unverified;
// 'unavailable' — sandbox-exec could not be found at all (no compiler verdict).
// Anything other than the documented sandbox_apply EPERM is classified as a
// rejection, so an unexplainable failure fails closed instead of skipping.
export function classifyProfileCompilation(profile) {
  const attempt = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/true'], { timeout: 5000, encoding: 'utf8' });
  if (attempt.error) {
    if (attempt.error.code === 'ENOENT') return { kind: 'unavailable', detail: `sandbox-exec not found (${attempt.error.code})` };
    return { kind: 'compiler-rejected', detail: `sandbox-exec could not be run: ${attempt.error.message}` };
  }
  const detail = (attempt.stderr ?? '').trim();
  if (attempt.status === 0) return { kind: 'applied', detail };
  if (attempt.status === 71 && /sandbox_apply: Operation not permitted/.test(detail)) return { kind: 'apply-blocked', detail };
  return { kind: 'compiler-rejected', detail: `exit ${attempt.status}${attempt.signal ? ` signal ${attempt.signal}` : ''}: ${detail}` };
}
export function sandboxAvailable(workspace) {
  if (process.platform !== 'darwin') return false;
  return classifyProfileCompilation(sandboxProfile(workspace)).kind === 'applied';
}
export function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
// Full output streams go to a trusted directory the sandboxed command cannot
// write: every writable scope is validated (validateWriteScopes) to stay inside
// the workspace, so an evidence directory outside the workspace root is outside
// every writable scope — the copy, the declared writable paths and the task
// temp directory alike. The report keeps bounded previews and flags any
// incomplete capture so integration can reject it; evidenceDir must always be
// passed outside the writable scopes.
export function evidenceDirectory(directory, workspaceRoot) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const resolved = realpathSync(directory);
  if (resolved === workspaceRoot || resolved.startsWith(workspaceRoot + sep))
    throw new Error('The evidence directory must stay outside every sandboxed write scope (the task workspace and its declared writable paths); a command able to rewrite its own logs cannot produce trusted evidence');
  return resolved;
}
// Evidence capture writes must account for the bytes writeSync actually
// accepted: a short write is retried from that offset, zero progress or a
// syscall error marks the capture incomplete (instead of looping or inflating
// the count), and a failed close can never leave the evidence "complete".
// The write/close implementations are injectable so the drain contract has a
// focused pure regression; the real streams still use node's writeSync.
export function evidenceWriter(fd, { write = writeSync, close = closeSync } = {}) {
  const writer = {
    fd, bytes: 0, failed: fd === null || fd === undefined,
    write(data) {
      if (writer.failed) return;
      let offset = 0;
      while (offset < data.length) {
        let accepted;
        try { accepted = write(fd, data, offset, data.length - offset); }
        catch { writer.failed = true; return; }
        if (!Number.isInteger(accepted) || accepted <= 0) { writer.failed = true; return; }
        writer.bytes += accepted;
        offset += accepted;
      }
    },
    close() {
      if (fd === null || fd === undefined) return;
      try { close(fd); } catch { writer.failed = true; }
    },
  };
  return writer;
}
function openEvidence(directory, workspaceRoot) {
  if (!directory) return null;
  const resolved = evidenceDirectory(directory, workspaceRoot);
  const evidence = { directory: resolved, stdout: null, stderr: null };
  for (const name of ['stdout', 'stderr']) {
    try { evidence[name] = evidenceWriter(openSync(join(resolved, name + '.log'), 'w', 0o600)); }
    catch { evidence[name] = evidenceWriter(null); }
  }
  return evidence;
}
function closeEvidence(evidence) {
  for (const name of ['stdout', 'stderr']) evidence[name]?.close();
  return Object.fromEntries(['stdout', 'stderr'].flatMap(name => {
    const stream = evidence[name];
    return [[name + '_log', name + '.log'], [name + '_bytes', stream.bytes], [name + '_evidence_failed', stream.failed]];
  }).concat([['complete', !evidence.stdout.failed && !evidence.stderr.failed]]));
}
// The trusted-native grant is validated at the backend boundary: full access is
// bound to the matching ORIGINAL project directory on this host (never a
// verification copy) and to the engine-issued permission revision. The explicit
// project identifies the permission and is therefore REQUIRED; the command's
// execution cwd is a separate supplied workspace, so an independent
// verification copy builds and runs there without inheriting stale or
// copy-bound authority. These are trusted ENGINE inputs — a worker, project
// file or caller option that merely names them cannot enable native execution;
// only the explicit trusted policy selects the backend, and every mismatch
// here is a hard failure.
export function validateHostPermissions(hostPermissions, project) {
  if (!hostPermissions || typeof hostPermissions !== 'object' || Array.isArray(hostPermissions))
    throw new Error('trusted-native execution requires the engine-issued hostPermissions {workspace, full_access, revision}; a project or worker declaration cannot enable it');
  const unknown = Object.keys(hostPermissions).filter(key => !['workspace', 'full_access', 'revision'].includes(key));
  if (unknown.length) throw new Error(`Unknown hostPermissions fields fail closed: ${unknown.join(', ')}`);
  if (hostPermissions.full_access !== true)
    throw new Error('trusted-native execution requires the explicit host Full access switch (full_access: true)');
  if (!Number.isInteger(hostPermissions.revision) || hostPermissions.revision < 0)
    throw new Error('hostPermissions.revision must be a nonnegative integer permission revision');
  if (project == null)
    throw new Error('trusted-native grant matching requires the explicit trusted project directory: a workspace or cwd alone cannot identify the permission, and a verification copy is never its own grant');
  let granted, original;
  try { granted = realpathSync(hostPermissions.workspace); }
  catch (error) { throw new Error(`hostPermissions.workspace must be an existing directory: ${error.message}`); }
  try { original = realpathSync(project); }
  catch (error) { throw new Error(`the trusted-native project path must exist: ${error.message}`); }
  if (granted !== original)
    throw new Error(`trusted-native full access is bound to the matching original project: hostPermissions.workspace ${granted} does not match project ${original}`);
  return { workspace: granted, revision: hostPermissions.revision };
}
// trusted-native Full access: an ordinary current-user spawn with NO sandbox,
// NO network restriction and NO control-plane protection. It reuses the shared
// subprocess lifecycle (evidence capture, bounded output, start hooks) but never
// sandbox-exec; the result states the real unrestricted privileges instead of
// borrowing controlled-native isolation claims.
function runTrustedNative(workspace, argv, { project, hostPermissions, evidenceDir, onStart, detached, policy, extraPath = [] }) {
  // The explicit project (validated against hostPermissions) identifies the
  // permission; the actual execution cwd is the supplied workspace — the
  // independent verification copy when one is prepared — so copies build and
  // run under the current grant while the original project stays untouched.
  const grant = validateHostPermissions(hostPermissions, project);
  const root = realpathSync(workspace);
  const binary = executable(argv[0]);
  const evidence = openEvidence(evidenceDir, root);
  return new Promise((resolve, reject) => {
    // Ordinary spawn at current-user permissions: real HOME and environment,
    // real network and host access — exactly what Full access means. The
    // prepared tool directories prefix the native PATH (the same extraPath the
    // controlled backend receives), so copied package-manager shebangs and the
    // child commands they spawn resolve the prepared tools; every other
    // current-user environment variable is preserved unchanged.
    const child = spawn(binary, argv.slice(1), { cwd: root, detached, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: [...extraPath, process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'].join(':') } });
    let stdout = '', stderr = '', bytes = 0;
    const add = (name, data) => {
      evidence?.[name]?.write(data);
      const available = Math.max(0, 1024 * 1024 - bytes); bytes += data.length;
      data = data.subarray(0, available);
      if (name === 'stdout') stdout += data; else stderr += data;
    };
    child.stdout.on('data', data => add('stdout', data)); child.stderr.on('data', data => add('stderr', data));
    child.once('spawn', () => onStart(child));
    child.once('error', error => { try { if (evidence) closeEvidence(evidence); } catch {} reject(error); });
    child.once('close', (code, signal) => {
      const logs = evidence ? closeEvidence(evidence) : null;
      resolve({ argv, code, signal, timed_out: false,
        output_truncated: bytes > 1024 * 1024, stdout, stderr,
        backend: 'trusted-native', sandbox: 'none (trusted-native: ordinary current-user execution, no Seatbelt profile)',
        sandbox_profile_hash: null, network: true, network_mode: 'unrestricted',
        policy_hash: policy.policy_hash, permission_revision: grant.revision, full_access: true,
        isolation_warning: 'trusted-native executes with the full unrestricted privileges of the current user on this host: no sandbox, no network restriction and no Coact control-plane protection apply, and it is not isolation against other code running as the same user',
        ...(logs ? { evidence: { directory: evidence.directory, ...logs } } : {}) });
    });
  });
}
export function runCommand(workspace, argv, { network = false, writablePaths = [], readOnlyPaths = [], extraPath = [], onStart = () => {}, detached = true, policy = null, dataRoot = null, evidenceDir = null, project = null, hostPermissions = null } = {}) {
  validateCommand(argv);
  // An explicit policy always wins over the legacy boolean. Raw intents and
  // serialized receipts both normalize through the same fail-closed gate; the
  // data root is a trusted host option (default: this host's DATA_ROOT), never
  // derived from worker input, so control targets cannot be chosen by the
  // command, the worker environment or project files.
  const active = policy ? normalizeExecutionPolicy(policy, { dataRoot: dataRoot ?? undefined }) : null;
  // trusted-native never enters the sandboxed lifecycle below. The explicit
  // trusted policy is the ONLY switch that selects it — hostPermissions or a
  // project/worker declaration alone cannot enable native execution — and any
  // missing or mismatched requirement is a hard failure, never a controlled
  // fallback that would silently downgrade the grant.
  if (active?.backend === 'trusted-native')
    return Promise.resolve().then(() => runTrustedNative(workspace, argv, { project, hostPermissions, evidenceDir, onStart, detached, policy: active, extraPath }));
  const networkEnabled = active ? active.network.mode !== 'none' : network === true;
  if (!sandboxAvailable(workspace)) throw new Error('A verified command sandbox is unavailable; command execution is disabled');
  const binary = executable(argv[0]);
  const root = realpathSync(workspace);
  const temp = join(workspace, '.coact-tmp'); mkdirSync(temp, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    // sandboxProfile validates every writable scope first, so a scope that
    // escapes the workspace rejects the command before any profile exists.
    const profile = sandboxProfile(workspace, networkEnabled, active?.writable_copy ? [...writablePaths, '.'] : writablePaths, readOnlyPaths, active);
    // Never launch on an unenforceable profile: a policy that cannot be verified
    // against the platform sandbox blocks this command instead of degrading.
    // A compiler rejection is named as the profile defect it is; a nested
    // sandbox's sandbox_apply refusal stays a distinct environmental failure.
    const verdict = classifyProfileCompilation(profile);
    if (verdict.kind !== 'applied')
      return reject(new Error(verdict.kind === 'compiler-rejected'
        ? `The generated sandbox profile was rejected by the platform compiler; refusing to run unverified rules: ${verdict.detail.slice(0, 300)}`
        : 'The execution policy could not be enforced by the platform sandbox; refusing to run without it'
          + (verdict.detail ? `: ${verdict.detail.slice(0, 300)}` : '')));
    const evidence = openEvidence(evidenceDir, root);
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, binary, ...argv.slice(1)], {
      cwd: workspace, detached, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: [...extraPath, '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), 
        HOME: temp, TMPDIR: temp, COREPACK_ENABLE_NETWORK: '0', PNPM_HOME: join(temp, 'pnpm'),
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }
    });
    let stdout = '', stderr = '', bytes = 0;
    const add = (name, data) => {
      evidence?.[name]?.write(data); // Full capture; failed/short writes mark the evidence incomplete.
      const available = Math.max(0, 1024 * 1024 - bytes); bytes += data.length;
      data = data.subarray(0, available); // Continue draining output; truncation never stops work.
      if (name === 'stdout') stdout += data; else stderr += data;
    };
    child.stdout.on('data', data => add('stdout', data)); child.stderr.on('data', data => add('stderr', data));
    child.once('spawn', () => onStart(child));
    child.once('error', error => { try { if (evidence) closeEvidence(evidence); } catch {} reject(error); });
    child.once('close', (code, signal) => {
      const logs = evidence ? closeEvidence(evidence) : null;
      resolve({ argv, code, signal, timed_out: false,
        output_truncated: bytes > 1024 * 1024, stdout, stderr, sandbox: 'macOS Seatbelt', sandbox_profile_hash: hash(profile),
        network: networkEnabled, ...(active ? { network_mode: active.network.mode, policy_hash: active.policy_hash } : {}),
        ...(active?.network.mode === 'loopback' ? { network_capabilities: loopbackNetworkCapabilities() } : {}),
        ...(logs ? { evidence: { directory: evidence.directory, ...logs } } : {}) });
    });
  });
}
