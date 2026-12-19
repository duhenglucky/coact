// Versioned execution policies broaden command execution beyond legacy defaults.
// They only ever come from trusted host settings (or future recorded approvals) —
// never from the worker environment, command output or project self-declaration.
// Normalization fails closed: anything unsupported or malformed is an error, not
// a silent downgrade to broader access.
//
// CONTRACT: raw intent -> normalized policy -> serialized receipt.
// - Raw intent, accepted only from trusted host settings:
//     {version: 1, backend?: 'controlled-native', network: 'none'|'loopback'|'external'|true|false, writable_copy?: boolean}
// - normalizeExecutionPolicy(intent, {dataRoot}) returns a frozen normalized
//   policy {version, backend, network: {mode, data_root, socket, port},
//   writable_copy, policy_hash}. Control targets (data_root/socket/port) are
//   re-derived from the trusted data root (the dataRoot option, else this
//   host's DATA_ROOT) on EVERY normalization; policy_hash covers the intent
//   only, so it is stable across machines and JSON serialization. A PRESENT
//   service state that is unreadable, corrupt or malformed blocks
//   normalization (fail closed: a network grant that cannot tell which web
//   port to protect must never silently ship without that protection); a
//   MISSING service.json is the documented standalone/no-service setup and
//   keeps port null.
// - serializeExecutionPolicy(intent, {dataRoot}) renders the receipt that
//   trusted host code stores in prepared environments. A receipt re-enters
//   execution through the same normalizeExecutionPolicy: the digest is
//   recomputed and must match (any post-normalization change is rejected), and
//   the control targets are re-derived and must equal the recorded ones, so a
//   stale or modified receipt can neither broaden the grant, move protection to
//   attacker-chosen endpoints, nor silently fall back to a different root.
// - runCommand accepts either form through its policy option; its dataRoot
//   option is a trusted host parameter (the engine pins it for command workers
//   via COACT_DATA_DIR), never worker input or project self-declaration.
// 'loopback' names the enforced boundary, not a listener promise: on the
// controlled-native backend it is outbound loopback-only plus task-local unix
// listeners. Native TCP listeners are refused (the platform cannot enforce
// loopback-only binds) and that limitation is reported by the execution
// backend's loopbackNetworkCapabilities() instead of being hidden behind the
// mode name.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_ROOT, hash } from './config.mjs';

export const POLICY_VERSION = 1;
export const NETWORK_MODES = ['none', 'loopback', 'external'];
export const BACKENDS = ['controlled-native', 'trusted-native'];
export const TRUSTED_NETWORK_MODE = 'unrestricted';
// trusted-native (Full access) is unrestricted by definition: recording a
// narrower-sounding network claim would be a false isolation statement, so
// anything but the honest unrestricted grant is rejected, never downgraded.
export function normalizeTrustedNetwork(value) {
  if (value === undefined || value === null || value === true || value === 'external') return TRUSTED_NETWORK_MODE;
  throw new Error(`trusted-native network is unrestricted by definition; refusing to record the false isolation claim ${JSON.stringify(value)} (omit the network field, or use true/'external')`);
}

// The control plane a task command must never reach: Coact's data directory, the
// service Unix socket and the local web/approval port (all address families).
// Normalization reads the service state strictly; the tolerant default keeps the
// legacy boolean path's historical behavior of ignoring unreadable state.
export function controlTargets(dataRoot = DATA_ROOT, { strict = false } = {}) {
  let root;
  try { root = realpathSync(dataRoot); } catch { root = dataRoot; }
  const statePath = join(root, 'service.json');
  const readPort = () => {
    let raw;
    try { raw = readFileSync(statePath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`The Coact control state at ${statePath} cannot be read (${error.code ?? error.message}); refusing to normalize an execution policy that cannot verify the control web port it must protect`);
    }
    let service;
    try { service = JSON.parse(raw); }
    catch { throw new Error(`The Coact control state at ${statePath} is corrupt (invalid JSON); refusing to normalize an execution policy without a verifiable control web port (fix or remove the state file; a missing file is the documented standalone setup)`); }
    if (!service || typeof service !== 'object' || Array.isArray(service) || !Number.isInteger(service.port) || service.port <= 0 || service.port >= 65536)
      throw new Error(`The Coact control state at ${statePath} does not name a valid control web port (port: ${JSON.stringify(service?.port ?? null)}); refusing to normalize an execution policy that would silently leave that endpoint unprotected`);
    return service.port;
  };
  let port = null;
  if (strict) port = readPort();
  else { try { port = readPort(); } catch { port = null; } }
  return { data_root: root, socket: join(root, 'service.sock'), port };
}

// Legacy `network: true/false` keeps its historical meaning (external destinations
// with the Coact port denied / no network at all). Strings name explicit modes.
// 'allowlist' is only honest when a real proxy or network isolation enforces it;
// this backend has none, so it is rejected instead of silently degrading into a
// blanket allow.
export function normalizeNetwork(value) {
  if (value === undefined || value === null || value === false) return 'none';
  if (value === true) return 'external';
  if (value === 'allowlist')
    throw new Error("Network mode 'allowlist' is unsupported: no enforcing proxy exists in this backend, so the allowlist could not actually be enforced; use 'loopback' or the container backend instead");
  if (typeof value !== 'string' || !NETWORK_MODES.includes(value))
    throw new Error(`Unsupported network policy ${JSON.stringify(value)}; use 'none', 'loopback', 'external' or legacy true/false`);
  return value;
}

const INTENT_FIELDS = ['version', 'backend', 'network', 'writable_copy'];
const RECEIPT_FIELDS = [...INTENT_FIELDS, 'policy_hash'];
const digest = (backend, mode, writable_copy) =>
  hash(JSON.stringify({ version: POLICY_VERSION, backend, network: { mode }, writable_copy }));
const unsupportedBackend = value => new Error(`Execution backend ${JSON.stringify(value)} is not verified in this build; only 'controlled-native' and the explicitly granted 'trusted-native' full-access backend are supported, so the request is rejected instead of falling back to weaker isolation`);

export function normalizeExecutionPolicy(policy, { dataRoot } = {}) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('Execution policy must be a versioned object');
  if (policy.version !== POLICY_VERSION)
    throw new Error(`Execution policy version ${JSON.stringify(policy.version)} is unsupported; this build implements version ${POLICY_VERSION}`);
  // A serialized receipt (a normalized policy that traveled through host-owned
  // state, e.g. a prepared development environment) announces itself with a
  // policy_hash or an object-shaped network grant and must revalidate; raw
  // intents never carry either.
  if (policy.policy_hash !== undefined || (policy.network && typeof policy.network === 'object')) return revalidateReceipt(policy, { dataRoot });
  const unknown = Object.keys(policy).filter(key => !INTENT_FIELDS.includes(key));
  if (unknown.length) throw new Error(`Unknown execution policy fields fail closed: ${unknown.join(', ')}`);
  if (policy.backend === 'trusted-native') {
    const writable_copy = policy.writable_copy ?? false;
    if (typeof writable_copy !== 'boolean') throw new Error('Execution policy writable_copy must be a boolean');
    return seal({ version: POLICY_VERSION, backend: policy.backend, network: { mode: normalizeTrustedNetwork(policy.network) }, writable_copy });
  }
  if (policy.backend !== undefined && policy.backend !== 'controlled-native') throw unsupportedBackend(policy.backend);
  const mode = normalizeNetwork(policy.network);
  const writable_copy = policy.writable_copy ?? false;
  if (typeof writable_copy !== 'boolean') throw new Error('Execution policy writable_copy must be a boolean');
  return seal({ version: POLICY_VERSION, backend: 'controlled-native', network: { mode, ...controlTargets(dataRoot, { strict: true }) }, writable_copy });
}

// Receipt revalidation: the only path by which a normalized policy travels from
// trusted settings into a later command execution (prepared environment ->
// command worker -> runCommand). Tampering with any intent field breaks the
// digest; the host-derived control targets are never trusted from the receipt
// but re-derived from the trusted data root and compared, so neither the
// worker nor a stale record can drop or move protection.
function revalidateReceipt(policy, { dataRoot } = {}) {
  const unknown = Object.keys(policy).filter(key => !RECEIPT_FIELDS.includes(key));
  if (unknown.length) throw new Error(`Unknown execution policy fields fail closed: ${unknown.join(', ')}`);
  if (typeof policy.policy_hash !== 'string' || !/^[0-9a-f]{64}$/.test(policy.policy_hash))
    throw new Error('A serialized execution policy receipt must carry the policy_hash produced by normalization; refusing to reconstruct the grant');
  if (policy.backend !== undefined && !BACKENDS.includes(policy.backend)) throw unsupportedBackend(policy.backend);
  const network = policy.network;
  if (policy.backend === 'trusted-native') {
    const networkUnknown = Object.keys(network).filter(key => key !== 'mode');
    if (networkUnknown.length) throw new Error(`Unknown execution policy network fields fail closed: ${networkUnknown.join(', ')}`);
    if (network.mode !== TRUSTED_NETWORK_MODE)
      throw new Error(`A trusted-native receipt must record the honest unrestricted grant (recorded network mode ${JSON.stringify(network.mode)})`);
    const trusted_copy = policy.writable_copy ?? false;
    if (typeof trusted_copy !== 'boolean') throw new Error('Execution policy writable_copy must be a boolean');
    if (digest(policy.backend, TRUSTED_NETWORK_MODE, trusted_copy) !== policy.policy_hash)
      throw new Error('Execution policy receipt failed its integrity check: the grant changed after normalization, so it is rejected instead of trusted');
    return seal({ version: POLICY_VERSION, backend: 'trusted-native', network: { mode: TRUSTED_NETWORK_MODE }, writable_copy: trusted_copy });
  }
  if (!network || typeof network !== 'object' || Array.isArray(network))
    throw new Error('A serialized execution policy receipt must carry its normalized network grant');
  const networkUnknown = Object.keys(network).filter(key => !['mode', 'data_root', 'socket', 'port'].includes(key));
  if (networkUnknown.length) throw new Error(`Unknown execution policy network fields fail closed: ${networkUnknown.join(', ')}`);
  if (!NETWORK_MODES.includes(network.mode))
    throw new Error(`Unsupported network policy ${JSON.stringify(network.mode)}; use 'none', 'loopback', 'external'`);
  const writable_copy = policy.writable_copy ?? false;
  if (typeof writable_copy !== 'boolean') throw new Error('Execution policy writable_copy must be a boolean');
  if (digest('controlled-native', network.mode, writable_copy) !== policy.policy_hash)
    throw new Error('Execution policy receipt failed its integrity check: the grant changed after normalization, so it is rejected instead of trusted');
  const fresh = controlTargets(dataRoot, { strict: true });
  for (const key of ['data_root', 'socket', 'port'])
    if (network[key] !== fresh[key])
      throw new Error(`Execution policy receipt does not match this host's control plane (${key}: recorded ${JSON.stringify(network[key] ?? null)}, current ${JSON.stringify(fresh[key] ?? null)}); re-prepare the environment instead of trusting stale control targets`);
  return seal({ version: POLICY_VERSION, backend: policy.backend ?? 'controlled-native',
    network: { mode: network.mode, ...fresh }, writable_copy });
}

function seal(policy) {
  policy.policy_hash = digest(policy.backend, policy.network.mode, policy.writable_copy);
  return deepFreeze(policy);
}

function deepFreeze(value) {
  for (const key of Object.keys(value)) if (value[key] && typeof value[key] === 'object') deepFreeze(value[key]);
  return Object.freeze(value);
}

// Render a policy (raw intent or already-normalized) as the serialized receipt
// trusted host code stores in prepared environments. The parsing side is
// normalizeExecutionPolicy(JSON.parse(receipt), {dataRoot}), which revalidates.
export function serializeExecutionPolicy(policy, options = {}) {
  return JSON.stringify(normalizeExecutionPolicy(policy, options));
}

// Bounded, user-facing summary for approval pages and evidence records.
export function describePolicy(policy) {
  if (policy.backend === 'trusted-native')
    return `execution policy v${policy.version} (${policy.backend}): network unrestricted — Full access runs commands with the current user's complete privileges on this host; there is no sandbox, no network restriction and no Coact control-plane protection, so this is a trust grant, not isolation`;
  const protectedParts = [policy.network.port ? `control port ${policy.network.port}` : null, 'service socket'].filter(Boolean).join(' and ');
  return `execution policy v${policy.version} (${policy.backend}): network ${policy.network.mode}, ` +
    `writable verification copy ${policy.writable_copy ? 'enabled' : 'disabled'}; ${protectedParts} stay protected`;
}
