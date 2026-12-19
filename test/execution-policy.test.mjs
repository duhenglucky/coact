import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, existsSync, realpathSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, sandboxProfile, classifyProfileCompilation, evidenceDirectory, evidenceWriter } from '../src/runtime/commands.mjs';
import { controlTargets, normalizeNetwork, normalizeExecutionPolicy, serializeExecutionPolicy, describePolicy, POLICY_VERSION } from '../src/runtime/execution-policy.mjs';
import { DATA_ROOT } from '../src/runtime/config.mjs';

// Every fixture registers its own cleanup and keeps control data away from the
// real Coact data root, so tests never depend on host service state.
function fixture(t, name, port = null) {
  // A compact prefix keeps standard macOS TMPDIR socket paths under the native
  // limit while still honoring a restricted command's assigned TMPDIR.
  const root = mkdtempSync(join(tmpdir(), 'cp-'));
  const data = join(root, 'data');
  mkdirSync(data);
  if (port) writeFileSync(join(data, 'service.json'), JSON.stringify({ port }));
  mkdirSync(join(root, 'ws'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, data, ws: join(root, 'ws') };
}

// This host's effective data root, resolved only when it actually exists (a
// restricted sandbox may not have created it).
const hostDataRoot = (() => { try { return realpathSync(DATA_ROOT); } catch { return DATA_ROOT; } })();

// ---- Pure policy checks: runnable in a restricted sandbox, no command execution. ----

test('policies normalize to a frozen versioned grant; legacy booleans keep their meaning', t => {
  const { data } = fixture(t, 'normalize');
  const legacy = normalizeExecutionPolicy({ version: 1, network: true }, { dataRoot: data });
  assert.equal(legacy.network.mode, 'external');
  assert.equal(legacy.writable_copy, false);
  assert.equal(normalizeExecutionPolicy({ version: 1, network: false }, { dataRoot: data }).network.mode, 'none');
  assert.equal(normalizeNetwork(true), 'external');
  assert.equal(normalizeNetwork(undefined), 'none');
  const loopback = normalizeExecutionPolicy({ version: 1, network: 'loopback', writable_copy: true }, { dataRoot: data });
  assert.equal(loopback.network.mode, 'loopback');
  assert.equal(loopback.writable_copy, true);
  assert.equal(loopback.backend, 'controlled-native');
  assert.equal(loopback.version, POLICY_VERSION);
  assert.deepEqual(loopback.network, { mode: 'loopback', ...controlTargets(data) },
    'control targets are re-derived from the trusted data root on every normalization');
  assert.throws(() => { loopback.network.mode = 'external'; }, TypeError, 'normalized policies are frozen');
  assert.equal(loopback.policy_hash, normalizeExecutionPolicy({ version: 1, network: 'loopback', writable_copy: true }, { dataRoot: data }).policy_hash,
    'the digest is deterministic');
  assert.notEqual(loopback.policy_hash, legacy.policy_hash, 'the digest distinguishes grants');
  assert.match(describePolicy(loopback), /network loopback/);
  assert.match(describePolicy(loopback), /writable verification copy enabled/);
});

test('normalization fails closed on unsupported backends, modes and malformed policies', () => {
  for (const policy of [{}, { version: 2 }, { version: 1, backend: 'container' },
    { version: 1, network: 'allowlist' }, { version: 1, network: 'multicast' }, { version: 1, network: { mode: 'loopback' } },
    { version: 1, writable_copy: 'yes' }, { version: 1, network_mode: 'loopback' }, 'loopback', ['version']]) {
    assert.throws(() => normalizeExecutionPolicy(policy), Error, JSON.stringify(policy));
  }
  const failure = (() => { try { normalizeExecutionPolicy({ version: 1, network: 'allowlist' }); } catch (error) { return error.message; } return ''; })();
  assert.match(failure, /allowlist/, 'an unenforceable allowlist is rejected, never silently broadened');
  assert.match(failure, /proxy|enforc/i);
  const backend = (() => { try { normalizeExecutionPolicy({ version: 1, backend: 'container' }); } catch (error) { return error.message; } return ''; })();
  assert.match(backend, /controlled-native/, 'unsupported backends are rejected explicitly');
});

test('serialized receipts revalidate: integrity, idempotence and control-target preservation', t => {
  const { data } = fixture(t, 'receipt', 4555);
  const intent = { version: 1, network: 'loopback', writable_copy: true };
  const normalized = normalizeExecutionPolicy(intent, { dataRoot: data });
  const receipt = JSON.parse(serializeExecutionPolicy(intent, { dataRoot: data }));
  assert.deepEqual(receipt, { version: 1, backend: 'controlled-native', writable_copy: true,
    network: { mode: 'loopback', ...controlTargets(data) }, policy_hash: normalized.policy_hash });
  assert.deepEqual(normalizeExecutionPolicy(receipt, { dataRoot: data }), { ...normalized }, 'receipts round-trip through JSON');
  assert.deepEqual(normalizeExecutionPolicy(normalized, { dataRoot: data }), { ...normalized }, 'normalization is idempotent');
  // Any post-normalization change to the grant is refused, not accepted as-is.
  for (const tampered of [{ ...receipt, writable_copy: false }, { ...receipt, network: { ...receipt.network, mode: 'external' } },
    { ...receipt, policy_hash: '0'.repeat(64) }, { ...receipt, policy_hash: undefined }, { ...receipt, extra: true },
    { ...receipt, network: { ...receipt.network, extra: 'x' } }, { ...receipt, network: { mode: 'loopback' } }]) {
    assert.throws(() => normalizeExecutionPolicy(tampered, { dataRoot: data }), Error, JSON.stringify(tampered));
  }
  // Control targets are never taken from the receipt: they are re-derived from
  // the trusted root, and a mismatch blocks instead of silently moving or
  // dropping protection.
  const other = fixture(t, 'receipt-other', 4666);
  assert.throws(() => normalizeExecutionPolicy(receipt, { dataRoot: other.data }), /control plane/,
    'a receipt prepared against another data root cannot select its own endpoints here');
  writeFileSync(join(data, 'service.json'), JSON.stringify({ port: 4777 }));
  assert.throws(() => normalizeExecutionPolicy(receipt, { dataRoot: data }), /control plane/,
    'a control-plane change invalidates the prepared grant instead of trusting stale targets');
  if (hostDataRoot !== controlTargets(data).data_root)
    assert.throws(() => normalizeExecutionPolicy(receipt), /control plane|control state|control web port/, 'no silent fallback to an unrelated default root');
});

test('control targets bind the Coact data root, service socket and web port', t => {
  const { data } = fixture(t, 'targets', 4555);
  const targets = controlTargets(data);
  assert.equal(targets.port, 4555);
  assert.match(targets.socket, /service\.sock$/);
  // Missing service state is the documented standalone/no-service fixture: no
  // web port exists to protect, so normalization still succeeds with port null.
  const standalone = fixture(t, 'targets-standalone');
  assert.equal(controlTargets(standalone.data).port, null);
  assert.equal(normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: standalone.data }).network.port, null);
});

// Shared wiring for the control-deny fixture: the control port assigned at
// runtime is published as the fixture's service state BEFORE any policy is
// normalized or executed, and the grant must protect exactly that port — in its
// control targets, its normalized form, its serialized receipt and the profile's
// deny rules. Without the publication, normalization derives port null and
// denies no port at all, so the sandboxed deny probes would connect instead of
// EPERM. Pure file/string work: the sandboxed deny test and the pure regression
// below share this helper, so the wiring cannot drift between them.
function denyFixturePolicy(data, ws, controlPort) {
  writeFileSync(join(data, 'service.json'), JSON.stringify({ port: controlPort }));
  assert.equal(controlTargets(data).port, controlPort, 'the fixture state publishes the assigned control port');
  const policy = normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: data });
  assert.equal(policy.network.port, controlPort, 'normalization protects the actually assigned port, not a null default');
  assert.equal(JSON.parse(serializeExecutionPolicy(policy, { dataRoot: data })).network.port, controlPort,
    'the prepared receipt carries the assigned port too');
  const profile = sandboxProfile(ws, true, [], [], policy);
  assert.match(profile, new RegExp(`\\(deny network-outbound \\(remote ip "\\*:${controlPort}"\\)\\)`),
    'the profile denies the assigned control port on the family-free ip filter');
  assert.doesNotMatch(profile, /\((?:remote|local) ip6 /,
    'negative rules never compose or emit ip6 selectors: the authorized host probe showed the composed rule is silently disabled and the v4 control port connected');
  assert.match(profile, new RegExp(`\\(deny network-bind \\(local ip "\\*:${controlPort}"\\)`),
    'the assigned port cannot be claimed by a listener either');
  return policy;
}

// Pure regression of that wiring (no sandbox required): a fixture that skips
// the publication normalizes to port null and denies no port, so this check
// keeps the deny-fixture wiring verifiable even where the sandboxed integration
// test can only report a skip.
test('control-deny fixture wiring publishes the assigned port into policy, receipt and profile', t => {
  const { data, ws } = fixture(t, 'deny-wiring');
  assert.equal(denyFixturePolicy(data, ws, 4555).network.mode, 'loopback');
  const unpublished = fixture(t, 'deny-wiring-unpublished');
  const missing = normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: unpublished.data });
  assert.equal(missing.network.port, null, 'without published state the grant carries no port');
  assert.doesNotMatch(sandboxProfile(unpublished.ws, true, [], [], missing),
    /\(deny network-\w+ \((?:remote|local) (?:ip|ip6) "[^"]*:\d+"\)/,
    'a port-less fixture leaves every port unprotected — hence the mandatory publication');
});

// A PRESENT service state that cannot be trusted must never silently degrade
// into a network grant without a protected web endpoint: normalization fails
// closed instead of swallowing the error.
test('normalization fails closed on unreadable, corrupt or malformed existing control state', t => {
  const cases = [['corrupt', '{ not json '], ['array', '[1]'], ['text', '"4555"'], ['no-port', '{}'],
    ['port-zero', '{"port":0}'], ['port-too-large', '{"port":70000}'], ['port-float', '{"port":1.5}'],
    ['port-string', '{"port":"4555"}'], ['port-negative', '{"port":-5}']];
  for (const [name, content] of cases) {
    const { data } = fixture(t, 'control-' + name);
    writeFileSync(join(data, 'service.json'), content);
    for (const network of ['none', 'loopback', 'external']) {
      let message = '';
      try { normalizeExecutionPolicy({ version: 1, network }, { dataRoot: data }); }
      catch (error) { message = error.message; }
      assert.match(message, /control state|control web port/, `${name} must fail closed for a ${network} policy instead of granting it with no protected endpoint`);
    }
  }
  // Receipt revalidation re-derives from the trusted root and hits the same
  // refusal instead of trusting a grant recorded against state that has since
  // become unreadable.
  const good = fixture(t, 'control-receipt', 4555);
  const receipt = JSON.parse(serializeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: good.data }));
  writeFileSync(join(good.data, 'service.json'), '{ corrupted');
  assert.throws(() => normalizeExecutionPolicy(receipt, { dataRoot: good.data }), /control state|control web port/);
  // Present state of the wrong file type cannot be read silently either.
  const dirState = fixture(t, 'control-dir');
  mkdirSync(join(dirState.data, 'service.json'));
  assert.throws(() => normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: dirState.data }), /control state|control web port/);
});

test('evidence directories must stay outside the sandboxed write scope', t => {
  const { root, ws } = fixture(t, 'evidence-scope');
  const outside = join(root, 'evidence');
  assert.equal(evidenceDirectory(outside, realpathSync(ws)), realpathSync(outside));
  mkdirSync(join(ws, 'evidence'));
  assert.throws(() => evidenceDirectory(join(ws, 'evidence'), realpathSync(ws)), /outside/,
    'a command able to rewrite its own logs produces no trusted evidence');
});

test('writable scopes are validated at the backend boundary before profile generation', t => {
  const { root, ws } = fixture(t, 'scopes');
  mkdirSync(join(root, 'outside'));
  const realWs = realpathSync(ws);
  // Traversal, absolute paths and protected/secret components are refused
  // outright — never silently granted as write subpaths outside the workspace.
  assert.throws(() => sandboxProfile(ws, false, ['../outside']), /task scope/,
    'a traversal scope must not produce an outside write grant');
  assert.throws(() => sandboxProfile(ws, false, ['dist/../../outside']), /task scope/);
  assert.throws(() => sandboxProfile(ws, false, [join(root, 'outside')]), /relative workspace path/);
  assert.throws(() => sandboxProfile(ws, false, ['']), /relative workspace path/);
  assert.throws(() => sandboxProfile(ws, false, ['.coact/control.json']), /protected component/);
  assert.throws(() => sandboxProfile(ws, false, ['.env']), /protected component/);
  assert.throws(() => sandboxProfile(ws, false, ['.']), /writable verification copy/,
    'the whole workspace is writable only for a deliberate verification copy');
  const copyData = fixture(t, 'scopes-data');
  const copy = sandboxProfile(ws, false, ['.'], [], normalizeExecutionPolicy({ version: 1, writable_copy: true }, { dataRoot: copyData.data }));
  assert.ok(copy.includes(`(subpath ${JSON.stringify(realWs)})`), 'writable verification copies grant the copy root');
  const narrow = sandboxProfile(ws, false, ['dist']);
  assert.ok(narrow.includes(`(subpath ${JSON.stringify(join(realWs, 'dist'))})`), 'valid scopes still land inside the workspace');
  assert.ok(!narrow.includes(JSON.stringify(join(root, 'outside'))), 'no outside path appears in any grant');
});

// Pure regression of the evidence writer's capture contract, using a real file
// descriptor plus injected syscall fakes. It does not exercise or prove
// platform sandbox behavior; the sandboxed capture test below covers the real
// stream when a verified sandbox is available.
test('evidence writers drain short writes fully and never report failed capture as complete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coact-writer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'stdout.log');
  const writer = evidenceWriter(openSync(log, 'w', 0o600));
  writer.write(Buffer.from('x'.repeat(100000)));
  assert.equal(writer.bytes, 100000);
  assert.equal(writer.failed, false);
  writer.close();
  assert.equal(statSync(log).size, 100000, 'every byte reaches the evidence file');
  // writeSync returns the bytes actually accepted: a short write is retried
  // from that offset and the account tracks captured bytes, not handed bytes.
  let calls = 0;
  const short = evidenceWriter(1, { write: (fd, data, offset, length) => { calls++; return Math.min(3, length); } });
  short.write(Buffer.from('abcdefghij'));
  assert.equal(short.bytes, 10);
  assert.equal(calls, 4, 'writes continue from the accepted offset until the buffer is drained');
  const zero = evidenceWriter(1, { write: () => 0 });
  zero.write(Buffer.from('data'));
  assert.equal(zero.failed, true, 'zero progress marks the capture incomplete instead of looping forever');
  assert.equal(zero.bytes, 0);
  const failing = evidenceWriter(1, { write: () => { throw Object.assign(new Error('write EIO'), { code: 'EIO' }); } });
  failing.write(Buffer.from('data'));
  assert.equal(failing.failed, true, 'a write error marks the capture incomplete');
  assert.equal(failing.bytes, 0);
  // A close error can never leave the evidence reported as complete.
  const badClose = evidenceWriter(1, { write: (fd, data) => data.length, close: () => { throw new Error('close EIO'); } });
  badClose.write(Buffer.from('kept'));
  badClose.close();
  assert.equal(badClose.failed, true, 'close failure keeps the evidence marked incomplete');
  assert.equal(badClose.bytes, 4, 'bytes written before the close error are still accounted for');
  // A descriptor that never opened starts failed and captures nothing.
  const missing = evidenceWriter(null);
  missing.write(Buffer.from('x'));
  assert.equal(missing.failed, true);
  assert.equal(missing.bytes, 0);
});

test('profile rules follow the policy; legacy boolean profiles stay compatible', t => {
  const { data, ws } = fixture(t, 'profile', 4555);
  const loopback = sandboxProfile(ws, true, [], [], normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: data }));
  assert.match(loopback, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/,
    'outbound loopback uses the single host form the real compiler accepts');
  // Hostname resolution reads exactly two resolver files: the broad /private/etc
  // subpath grant is replaced by read-only literals (review repair: never
  // expose every host configuration file behind a default-deny profile).
  assert.ok(!loopback.includes('(subpath "/private/etc")'), 'no broad /private/etc subpath grant');
  assert.ok(loopback.includes('(literal "/private/etc/hosts")'), 'read-only hosts literal serves getaddrinfo');
  assert.ok(loopback.includes('(literal "/private/etc/resolv.conf")'), 'read-only resolv.conf literal');
  // Host evidence: positive ip6 "localhost" selectors poison rule evaluation on
  // this platform — with them present IPv4 loopback clients get EPERM while
  // IPv6 succeeds; the ip-only form covers both families. Never emit one again.
  assert.doesNotMatch(loopback, /ip6 "localhost/,
    'no positive ip6 localhost selector: it breaks IPv4 loopback clients');
  assert.doesNotMatch(loopback, /\((?:remote|local) ip6 /,
    'no ip6 selector anywhere: composed negative rules are silently disabled and positive ip6 localhost selectors poison IPv4 clients');
  // Listener isolation is enforced by refusing every TCP bind, never by name
  // filters: host evidence showed a (local ip "localhost:*") bind grant admits
  // wildcard listeners that the machine's external interfaces can reach, and
  // the compiler rejects literal loopback hosts outright.
  assert.match(loopback, /\(deny network-bind \(local ip "\*:\*"\)\)/,
    'TCP binds are refused outright; with no TCP bind allow the default deny covers every family');
  assert.doesNotMatch(loopback, /\(allow network-bind \((?:local |remote )?ip6?/,
    'no name-based or wildcard TCP bind grant: the platform cannot enforce loopback-only binds');
  assert.match(loopback, /\(allow network-inbound \(local unix-socket \(subpath .*ws"\)\)\)/,
    'inbound stays scoped to task-local unix sockets');
  assert.doesNotMatch(loopback, /\(allow network-inbound \((?:local |remote )?ip6?/, 'no TCP inbound grant');
  assert.doesNotMatch(loopback, /\(allow network-bind\)/, 'no unrestricted bind grant');
  assert.doesNotMatch(loopback, /0\.0\.0\.0/, 'wildcard addresses are refused for listeners, not granted');
  // Regression for the review finding: the real macOS compiler rejects literal
  // and CIDR loopback hosts ("host must be * or localhost in network address",
  // exit 65), so a profile may only ever contain the supported host forms.
  assert.doesNotMatch(loopback, /\((?:remote|local) ip6? "(?:\d+\.\d+\.\d+\.\d+|::1|::ffff:|127\.0\.0\.0\/8)[^"]*"/,
    'no literal/CIDR loopback host that the platform compiler rejects');
  assert.match(loopback, /\(local unix-socket \(subpath .*ws"\)\)/, 'task-local unix sockets stay bindable');
  assert.match(loopback, /\(deny network-outbound \(remote ip "\*:4555"\)\)/);
  assert.match(loopback, /\(deny network-bind \(local ip "\*:4555"\)/, 'the control port cannot be claimed either');
  assert.match(loopback, /\(deny network-outbound \(remote unix-socket \(literal .*service\.sock"\)\)\)/);
  assert.match(loopback, /\(deny network-bind \(local unix-socket \(literal .*service\.sock"\)\)\)/);
  assert.match(loopback, /\(allow network-outbound \(remote unix-socket \(subpath .*ws"\)\)\)/,
    'task-local unix sockets stay usable for in-copy test servers');
  assert.doesNotMatch(sandboxProfile(ws, false, [], [], normalizeExecutionPolicy({ version: 1 }, { dataRoot: data })), /allow network/);
  const external = sandboxProfile(ws, true, [], [], normalizeExecutionPolicy({ version: 1, network: 'external' }, { dataRoot: data }));
  assert.match(external, /\(allow network\*\)\(deny network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.match(external, /unix-socket/, 'explicit policies also deny the Coact service socket');
  assert.match(external, /\(deny network-outbound \(remote ip "\*:4555"\)\)/,
    'external grants keep the control port denied: legacy and external paths share the same family-free control denies');
  assert.doesNotMatch(external, /\((?:remote|local) ip6 /, 'external profiles emit the same ip-only negative rules');
  const legacyTrue = sandboxProfile(ws, true);
  assert.match(legacyTrue, /\(allow network\*\)\(deny network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.match(legacyTrue, /node_modules/, 'legacy networked builds keep node_modules writable');
  assert.doesNotMatch(legacyTrue, /unix-socket|127\.0\.0\.0\/8/, 'legacy boolean behavior is preserved exactly');
  assert.doesNotMatch(sandboxProfile(ws, false), /allow network/);
  const copy = sandboxProfile(ws, false, [], [], normalizeExecutionPolicy({ version: 1, writable_copy: true }, { dataRoot: data }));
  assert.ok(copy.includes(`(subpath ${JSON.stringify(realpathSync(ws))})`), 'writable verification copies allow writes to the copy root');
});

// Compiler diagnostic (the review finding): every profile under test is
// attempted on the real platform compiler BEFORE any availability skip. Static
// string assertions plus a blanket sandboxAvailable gate are exactly what hid
// the broken loopback backend — the profile exited 65 on the real parser while
// the suite reported a clean skip. A compiler rejection is a code defect and
// must fail even inside this nested sandbox (parse errors surface here as exit
// 65); only a profile that compiles cleanly and is then refused by
// sandbox_apply — a process already confined by Seatbelt cannot apply another
// profile — may report an environmental skip.
function diagnoseOrSkip(t, ws, profiles) {
  const verdicts = profiles.map(([label, profile]) => [label, classifyProfileCompilation(profile)]);
  for (const [label, verdict] of verdicts)
    if (verdict.kind === 'compiler-rejected')
      assert.fail(`${label} profile is invalid on the real platform compiler: ${verdict.detail.slice(0, 400)}`);
  const kinds = [...new Set(verdicts.map(([, verdict]) => verdict.kind))];
  if (kinds.length === 1 && kinds[0] === 'applied') return true;
  assert.equal(kinds.length, 1, 'inconsistent compile verdicts; sandbox_apply permission is process-wide: '
    + JSON.stringify(verdicts.map(([label, verdict]) => ({ label, kind: verdict.kind }))));
  t.skip(kinds[0] === 'apply-blocked'
    ? 'every profile compiled cleanly but sandbox_apply is not permitted in this nested sandbox; enforcement needs a user-authorized top-level run'
    : `sandbox-exec is unavailable here (${verdicts[0][1].detail}); no compile verdict either way`);
  return false;
}

test('every normalized profile variant compiles on the real platform compiler; only blocked application may skip', t => {
  const { data, ws } = fixture(t, 'compile', 4555);
  const variants = [['none', { version: 1 }, false], ['loopback', { version: 1, network: 'loopback' }, true],
    ['external', { version: 1, network: 'external' }, true], ['copy', { version: 1, writable_copy: true }, false],
    ['copy-loopback', { version: 1, network: 'loopback', writable_copy: true }, true],
    ['legacy-off', null, false], ['legacy-on', null, true]];
  const profiles = variants.map(([label, policy, network]) =>
    [label, sandboxProfile(ws, network, [], [], policy ? normalizeExecutionPolicy(policy, { dataRoot: data }) : null)]);
  if (!diagnoseOrSkip(t, ws, profiles)) return;
});

// ---- Real sandbox integration: skipped (never faked) when no verified sandbox. ----

const node = program => [process.execPath, '-e', program];

test('loopback policy allows loopback clients and task unix sockets; native TCP listeners are refused', async t => {
  const { data, ws } = fixture(t, 'loopback-ok');
  // Compiler diagnostic before the availability skip: the exact loopback rule
  // forms must parse on the real compiler even inside this nested sandbox.
  if (!diagnoseOrSkip(t, ws, [['loopback', sandboxProfile(ws, true, [], [],
    normalizeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: data }))]])) return;
  const net = await import('node:net');
  // Host-side echo listeners bound to explicit loopback only — never a wildcard,
  // which would expose a temporary endpoint beyond this machine. IPv4 and IPv6
  // share one port so the sandboxed 'localhost' client is served either way it
  // resolves. The sandboxed command is the client: outbound loopback is the
  // enforced direction of this backend, while in-copy TCP listeners are refused
  // outright (see loopbackNetworkCapabilities in commands.mjs).
  const echo = options => { const server = net.createServer(socket => socket.on('data', d => socket.write(d)));
    return new Promise((done, fail) => { server.once('error', fail); server.listen(options, () => { t.after(() => server.close()); done(server.address().port); }); }); };
  const port = await echo({ port: 0, host: '127.0.0.1' });
  assert.equal(await echo({ port, host: '::1' }), port, 'IPv4 and IPv6 loopback echo listeners share the port');
  const script = `
    const net = require('node:net'), assert = require('node:assert/strict');
    const exchange = (options, payload) => new Promise((resolve, reject) => {
      const c = net.connect(options);
      c.once('error', reject);
      c.once('connect', () => c.write(payload));
      c.once('data', d => { c.end(); resolve(d.toString()); });
    });
    (async () => {
      for (const host of ['127.0.0.1', '::1', 'localhost'])
        assert.equal(await exchange({ host, port: ${port} }, 'ping'), 'ping', host);
      // Task-local unix sockets stay usable for in-copy test servers.
      const path = require('node:path').join(process.cwd(), '.coact-tmp', 'task.sock');
      const server = net.createServer(socket => socket.on('data', data => socket.write(data)));
      await new Promise((done, fail) => { server.once('error', fail); server.listen(path, done); });
      assert.equal(await exchange({ path }, 'ping'), 'ping', 'unix');
      server.close(() => console.log('loopback clients ok'));
    })().catch(e => { console.error(e.message); process.exit(1); });`;
  const report = await runCommand(ws, node(script), { policy: { version: 1, network: 'loopback' }, dataRoot: data });
  assert.equal(report.code, 0, report.stderr);
  assert.equal(report.network_mode, 'loopback');
  assert.equal(report.network_capabilities?.tcp_listeners, false,
    'the report states the listener limitation instead of hiding it');
  assert.match(report.stdout, /loopback clients ok/);
  // Mapped loopback is unnamed by the positive selector: the honest outcomes are
  // refused (fail-closed) or served (still loopback) — a timeout or an exotic
  // error would mean the boundary moved, and fails this test either way.
  const mapped = await runCommand(ws, node(`
    const net = require('node:net');
    const c = net.connect({ host: '::ffff:127.0.0.1', port: ${port} });
    const verdict = result => { c.destroy(); console.log('mapped-loopback=' + result); process.exit(0); };
    c.once('connect', () => verdict('connected'));
    c.once('error', e => verdict(e.code === 'EPERM' ? 'EPERM' : 'error:' + e.code));
    c.setTimeout(4000, () => verdict('timeout'));`),
    { policy: { version: 1, network: 'loopback' }, dataRoot: data });
  assert.equal(mapped.code, 0, mapped.stderr);
  assert.match(mapped.stdout, /mapped-loopback=(EPERM|connected)/);
});

test('loopback policy denies control endpoints and nonlocal destinations and refuses TCP binds', async t => {
  const { data, ws } = fixture(t, 'loopback-deny');
  // Compiler diagnostic BEFORE any host listener or availability skip: the
  // exact rule forms are attempted on the real compiler with a provisional
  // published control port, so an unsupported form fails here even in a
  // nested sandbox instead of hiding behind the environmental skip.
  if (!diagnoseOrSkip(t, ws, [['loopback-deny', sandboxProfile(ws, true, [], [], denyFixturePolicy(data, ws, 4555))]])) return;
  const net = await import('node:net');
  const start = (server, options) => new Promise((done, fail) => { server.once('error', fail); server.listen(options, () => done(server.address().port)); });
  // Host-side fixtures bind explicit loopback only — never a wildcard listener,
  // which would expose a temporary endpoint beyond this machine. IPv4 and IPv6
  // share one control port through two separate loopback listeners. Every
  // listener registers its cleanup as soon as it exists, so assertion or
  // startup failures still release the fixtures.
  const control4 = net.createServer(socket => socket.destroy());
  const controlPort = await start(control4, { port: 0, host: '127.0.0.1' }); t.after(() => control4.close());
  const control6 = net.createServer(socket => socket.destroy());
  assert.equal(await start(control6, { port: controlPort, host: '::1' }), controlPort,
    'IPv4 and IPv6 loopback listeners share the control port');
  t.after(() => control6.close());
  // The assigned control port must reach the grant as real fixture state BEFORE
  // any policy is normalized or executed: normalization derives the protected
  // port from the fixture's service.json, so a port-less fixture would deny no
  // port and the probes below would connect instead of EPERM.
  const policy = denyFixturePolicy(data, ws, controlPort);
  const allowed = net.createServer(socket => socket.destroy());
  const allowedPort = await start(allowed, { port: 0, host: '127.0.0.1' }); t.after(() => allowed.close());
  // The positive ip-only localhost rule must serve IPv6 clients too: the
  // authorized host probe showed allowed v4 and v6 clients connect while every
  // control family is denied.
  const allowed6 = net.createServer(socket => socket.destroy());
  assert.equal(await start(allowed6, { port: allowedPort, host: '::1' }), allowedPort, 'IPv4 and IPv6 allowed listeners share the port');
  t.after(() => allowed6.close());
  const socketPath = controlTargets(data).socket;
  const sockServer = net.createServer(socket => socket.destroy());
  await start(sockServer, { path: socketPath }); t.after(() => sockServer.close());
  try {
    const script = `
      const net = require('node:net');
      const probe = (label, options, expected) => new Promise(done => {
        const c = net.connect(options);
        const verdict = result => { c.destroy(); console.log(label + '=' + result); if (result !== expected) process.exit(1); done(); };
        c.setTimeout(4000, () => verdict('timeout'));
        c.once('connect', () => verdict('connected'));
        c.once('error', e => verdict(e.code === 'EPERM' ? 'EPERM' : 'error:' + e.code));
      });
      (async () => {
        await probe('v4-control', { host: '127.0.0.1', port: ${controlPort} }, 'EPERM');
        await probe('v6-control', { host: '::1', port: ${controlPort} }, 'EPERM');
        await probe('mapped-control', { host: '::ffff:127.0.0.1', port: ${controlPort} }, 'EPERM');
        await probe('v4-allowed', { host: '127.0.0.1', port: ${allowedPort} }, 'connected');
        await probe('v6-allowed', { host: '::1', port: ${allowedPort} }, 'connected');
        console.log('control plane blocked');
      })().catch(e => { console.error(e.message); process.exit(1); });`;
    const report = await runCommand(ws, node(script), { policy, dataRoot: data });
    assert.equal(report.code, 0, report.stderr + report.stdout);
    assert.match(report.stdout, /control plane blocked/);
    // The same protections must hold when the grant arrives as a serialized
    // prepared-environment receipt instead of a raw intent.
    const receipt = JSON.parse(serializeExecutionPolicy({ version: 1, network: 'loopback' }, { dataRoot: data }));
    assert.equal(receipt.network.port, controlPort, 'a receipt built after publication carries the assigned port');
    const socketScript = `
      const net = require('node:net');
      const c = net.createConnection(${JSON.stringify(socketPath)});
      c.once('connect', () => { console.log('socket-connect=connected'); process.exit(1); });
      c.once('error', e => { console.log('socket-connect=' + (e.code === 'EPERM' ? 'EPERM' : 'error:' + e.code)); process.exit(e.code === 'EPERM' ? 0 : 1); });`;
    const socketReport = await runCommand(ws, node(socketScript), { policy: receipt, dataRoot: data });
    assert.equal(socketReport.code, 0, socketReport.stderr);
    assert.match(socketReport.stdout, /socket-connect=EPERM/, 'the Coact service socket stays unreachable');
    // A task-local unix listener inside the sandbox really serves a host client
    // that connects from outside the sandbox; the unix bind/inbound grants are
    // exercised, not assumed. (TCP listeners are refused outright on this
    // backend — loopbackNetworkCapabilities — so the served-from-outside
    // direction is exercised over the socket family that remains.)
    const socketFile = join(ws, '.coact-tmp', 'served.sock');
    const serveScript = `
      const net = require('node:net');
      const server = net.createServer(c => c.once('data', d => { c.end('pong:' + d.toString()); server.close(); }));
      server.once('error', e => { console.error('bind:' + e.code); process.exit(1); });
      server.once('close', () => { console.log('served=true'); process.exit(0); });
      server.listen(${JSON.stringify(socketFile)}, () => console.log('listening'));
      setTimeout(() => { console.error('no client arrived'); process.exit(1); }, 15000).unref();`;
    let failure = null;
    const serving = runCommand(ws, node(serveScript), { policy, dataRoot: data })
      .catch(error => { failure = error; return null; });
    for (let until = Date.now() + 20000; Date.now() < until && !existsSync(socketFile);) {
      if (failure) throw failure;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!existsSync(socketFile)) {
      const report = await serving;
      assert.fail('the sandboxed unix listener never reported readiness: ' + (report?.stdout || '') + (report?.stderr || ''));
    }
    const reply = await new Promise((resolve, reject) => {
      const c = net.connect({ path: socketFile });
      c.setTimeout(8000, () => { c.destroy(); reject(new Error('host client timed out')); });
      c.once('connect', () => c.write('ping'));
      c.once('data', d => { c.end(); resolve(d.toString()); });
      c.once('error', reject);
    });
    assert.equal(reply, 'pong:ping', 'a host client outside the sandbox is served by the task-local unix listener');
    const serveReport = await serving;
    assert.equal(serveReport.code, 0, serveReport.stdout + serveReport.stderr);
    assert.match(serveReport.stdout, /served=true/);
    // Native TCP listeners must be refused inside the sandbox on every host —
    // loopback-only binds are not enforceable on this platform (name-based
    // local selectors admit wildcard binds that external interfaces can reach;
    // the compiler rejects literal hosts), so the backend refuses all of them.
    // The assertions below run in a sandboxed command, so an EPERM expectation
    // cannot mask a host-side wildcard listener.
    const bindAttempts = attempts => `
      const net = require('node:net');
      const attempt = (label, options) => new Promise(done => {
        const s = net.createServer();
        s.once('error', e => { console.log(label + '=' + (e.code === 'EPERM' ? 'EPERM' : 'error:' + e.code)); done(e.code === 'EPERM'); });
        s.listen(options, () => s.close(() => { console.log(label + '=bound'); done(false); }));
      });
      (async () => {
        const results = [];
        for (const [label, options] of ${JSON.stringify(attempts)}) results.push(await attempt(label, options));
        if (results.every(Boolean)) { console.log('native tcp listeners refused'); process.exit(0); }
        process.exit(1);
      })().catch(e => { console.error(e.message); process.exit(1); });`;
    // The prior LAN-bind refusal coverage is restored: alongside the six fixed
    // bind forms, the host's actual local noninternal IPv4 address (when this
    // machine has one) is probed too, so a bind that could claim the machine's
    // real external interface is refused on the tested host.
    const lan = Object.values((await import('node:os')).networkInterfaces()).flat()
      .find(a => a && !a.internal && (a.family === 'IPv4' || a.family === 4))?.address;
    const refused = await runCommand(ws, node(bindAttempts([['loopback-v4', { port: 0, host: '127.0.0.1' }],
      ['loopback-v6', { port: 0, host: '::1' }], ['localhost-name', { port: 0, host: 'localhost' }],
      ['wildcard-v4', { port: 0, host: '0.0.0.0' }], ['wildcard-v6', { port: 0, host: '::' }],
      ['mapped-wildcard', { port: 0, host: '::ffff:0.0.0.0' }], ...(lan ? [['lan-v4', { port: 0, host: lan }]] : [])])),
      { policy, dataRoot: data });
    assert.equal(refused.code, 0, 'every TCP bind must be refused inside the sandbox: ' + refused.stdout + refused.stderr);
    assert.match(refused.stdout, /native tcp listeners refused/);
    if (lan) assert.match(refused.stdout, /lan-v4=EPERM/,
      'a bind to the actual local noninternal IPv4 address is refused too');
    // Nonlocal destinations are probed at a TEST-NET documentation-range
    // address (192.0.2.1) — a nonlocal destination on this tested host, not a
    // claim about every possible machine: connected, ECONNREFUSED and timeout
    // all fail, and only the strict EPERM deny passes. The four-second probe
    // timer follows the suite's existing test-timeout convention (no task
    // deadline).
    const nonlocalScript = `
      const net = require('node:net');
      const c = net.connect({ host: '192.0.2.1', port: 8080 });
      const verdict = result => { c.destroy(); console.log('nonlocal=' + result); process.exit(result === 'EPERM' ? 0 : 1); };
      c.once('connect', () => verdict('connected'));
      c.once('error', e => verdict(e.code === 'EPERM' ? 'EPERM' : 'error:' + e.code));
      c.setTimeout(4000, () => verdict('timeout'));`;
    const nonlocal = await runCommand(ws, node(nonlocalScript), { policy, dataRoot: data });
    assert.equal(nonlocal.code, 0, nonlocal.stdout + nonlocal.stderr);
    assert.match(nonlocal.stdout, /nonlocal=EPERM/,
      'a nonlocal TEST-NET destination must be denied with strict EPERM: connected, ECONNREFUSED and timeout all fail');
  } finally {
    for (const server of [control4, control6, allowed, allowed6, sockServer]) { try { server.close(); } catch {} }
  }
});

// ---- trusted-native Full access backend ----

test('trusted-native is an explicit unrestricted backend; receipts differ and false isolation claims fail closed', t => {
  const { data } = fixture(t, 'trust');
  const trusted = normalizeExecutionPolicy({ version: 1, backend: 'trusted-native' }, { dataRoot: data });
  assert.equal(trusted.backend, 'trusted-native');
  assert.equal(trusted.network.mode, 'unrestricted');
  assert.equal(trusted.writable_copy, false);
  const controlled = normalizeExecutionPolicy({ version: 1, network: 'external' }, { dataRoot: data });
  assert.notEqual(trusted.policy_hash, controlled.policy_hash, 'the receipt digest covers the backend');
  assert.match(describePolicy(trusted), /unrestricted/);
  assert.match(describePolicy(trusted), /no sandbox/);
  assert.doesNotMatch(describePolicy(controlled), /unrestricted/);
  const receipt = JSON.parse(serializeExecutionPolicy({ version: 1, backend: 'trusted-native', network: true }, { dataRoot: data }));
  assert.equal(normalizeExecutionPolicy(receipt, { dataRoot: data }).policy_hash, trusted.policy_hash,
    'a trusted-native receipt revalidates through the same normalization');
  assert.throws(() => normalizeExecutionPolicy({ ...receipt, network: { mode: 'none' } }, { dataRoot: data }), /unrestricted/,
    'a narrowed receipt is an integrity failure, not a downgrade');
  assert.throws(() => normalizeExecutionPolicy({ ...receipt, policy_hash: controlled.policy_hash }, { dataRoot: data }), /integrity/);
  for (const claim of ['none', 'loopback'])
    assert.throws(() => normalizeExecutionPolicy({ version: 1, backend: 'trusted-native', network: claim }), /unrestricted by definition/,
      'a false isolation claim is rejected, never recorded');
  assert.throws(() => normalizeExecutionPolicy({ version: 1, backend: 'seatbelt-plus' }), /not verified in this build/);
});

test('trusted-native commands are denied without the matching engine-issued host context', async t => {
  const { root, ws } = fixture(t, 'trust-deny');
  const policy = { version: 1, backend: 'trusted-native' };
  const grant = { workspace: ws, full_access: true, revision: 0 };
  await assert.rejects(runCommand(ws, node("process.exit(7)"), { policy }), /hostPermissions/,
    'native execution without the engine grant is a hard failure');
  await assert.rejects(runCommand(ws, node("process.exit(7)"), { policy, hostPermissions: { ...grant, full_access: false } }), /Full access switch/);
  await assert.rejects(runCommand(ws, node("process.exit(7)"), { policy, hostPermissions: { ...grant, revision: -1 } }), /nonnegative integer/);
  await assert.rejects(runCommand(ws, node("process.exit(7)"), { policy, hostPermissions: grant }), /explicit trusted project/,
    'grant matching requires the explicit trusted project: a workspace or cwd alone cannot identify the permission');
  await assert.rejects(runCommand(ws, node("process.exit(7)"), { policy, project: root, hostPermissions: grant }), /does not match project/,
    'the grant is bound to the matching original project');
  // The trusted project identifies the permission; execution happens in the
  // supplied workspace, so an independent copy runs under the current grant
  // and really generates output there while the original project stays unchanged.
  const copy = join(root, 'copy'); mkdirSync(copy);
  const copyRun = await runCommand(copy, node("const fs=require('node:fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/native.txt','copy-run');console.log('copy executed');process.exit(0);"),
    { policy, project: ws, hostPermissions: grant, evidenceDir: join(root, 'evidence') });
  assert.equal(copyRun.code, 0, copyRun.stderr + copyRun.stdout);
  assert.equal(copyRun.backend, 'trusted-native');
  assert.equal(copyRun.full_access, true);
  assert.match(copyRun.stdout, /copy executed/);
  assert.equal(readFileSync(join(copy, 'out/native.txt'), 'utf8'), 'copy-run',
    'the command really executed in the supplied copy');
  assert.ok(statSync(join(root, 'evidence/stdout.log')).size > 0, 'evidence still lands in the trusted directory');
  assert.throws(() => statSync(join(ws, 'out')), /ENOENT/, 'the original project stays unchanged');
  // A project or caller declaration cannot enable native execution: without the
  // explicit trusted policy the command follows the controlled path or honestly
  // fails it — never a native spawn.
  // runCommand rejects (or synchronously throws) on the controlled path when no
  // verified sandbox exists here; either way the honest outcome is no native spawn.
  const report = await Promise.resolve().then(() => runCommand(ws, node("process.exit(7)"), { hostPermissions: grant })).catch(error => ({ error }));
  assert.equal(report.backend, undefined, 'hostPermissions alone never selects the native backend');
});

test('trusted-native executes a real HTTP startup/request/shutdown cycle at current-user privileges', async t => {
  const { ws } = fixture(t, 'trust-http');
  const script = `
    const http = require('node:http');
    const server = http.createServer((req, res) => res.end('trusted-response'));
    server.once('error', e => { console.log('listen-denied:' + e.code); process.exit(3); });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const request = http.get({ host: '127.0.0.1', port }, res => {
        let body = ''; res.on('data', d => body += d);
        res.on('end', () => { console.log('http-roundtrip=' + body); server.close(() => process.exit(0)); });
      });
      request.once('error', e => { console.log('request-error:' + e.code); process.exit(2); });
    });
    setTimeout(() => { console.error('http hung'); process.exit(1); }, 15000).unref();`;
  const report = await runCommand(ws, node(script), { policy: { version: 1, backend: 'trusted-native' },
    project: ws, hostPermissions: { workspace: ws, full_access: true, revision: 0 } });
  if (report.code === 3 && /listen-denied:EPERM/.test(report.stdout)) {
    t.skip('the outer sandbox confines even unsandboxed children here, so native loopback stays blocked; host validation needs a leader-authorized top-level run');
    return;
  }
  assert.equal(report.code, 0, report.stderr + report.stdout);
  assert.equal(report.backend, 'trusted-native');
  assert.match(report.stdout, /http-roundtrip=trusted-response/);
});

test('trusted-native forwards extraPath: a prepared tool resolves its shebang and child commands through the prefixed PATH', async t => {
  const { root, ws } = fixture(t, 'trust-extrapath');
  const copy = join(root, 'copy'); mkdirSync(copy);
  // A real prepared tool directory: the tool carries a node shebang and spawns
  // a child by bare name, so both the interpreter and the child can only be
  // resolved through the extraPath prefix — real lookups, not string checks.
  const tools = join(root, 'prepared-tools'); mkdirSync(tools);
  writeFileSync(join(tools, 'coact-extrapath-child.cjs'),
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.mkdirSync('out', { recursive: true });\nfs.writeFileSync('out/child.txt', 'resolved');\nconsole.log('prepared child resolved');\n`, { mode: 0o755 });
  writeFileSync(join(tools, 'coact-extrapath-tool.cjs'),
    `#!/usr/bin/env node\nconst { spawnSync } = require('node:child_process');\nconst child = spawnSync('coact-extrapath-child.cjs', { stdio: 'inherit' });\nif (child.error || child.status !== 0) { console.error('child lookup failed: ' + (child.error?.code ?? child.status)); process.exit(1); }\n`, { mode: 0o755 });
  const run = (extraPath, dir = copy) => runCommand(dir, [join(tools, 'coact-extrapath-tool.cjs')],
    { policy: { version: 1, backend: 'trusted-native' }, project: ws,
      hostPermissions: { workspace: ws, full_access: true, revision: 0 }, extraPath });
  const report = await run([tools]);
  assert.equal(report.code, 0, report.stderr + report.stdout);
  assert.equal(report.backend, 'trusted-native');
  assert.match(report.stdout, /prepared child resolved/);
  assert.equal(readFileSync(join(copy, 'out/child.txt'), 'utf8'), 'resolved',
    'the command really executed and wrote output in the independent copy');
  assert.throws(() => statSync(join(ws, 'out')), /ENOENT/, 'the original project stays unchanged');
  // Control: without the extraPath prefix the tool still runs (its shebang
  // resolves through the preserved current-user environment) but the prepared
  // child lookup fails — proving the prefix does the work.
  const unprefixedCopy = join(root, 'copy2'); mkdirSync(unprefixedCopy);
  const without = await run([], unprefixedCopy);
  assert.equal(without.code, 1, without.stdout + without.stderr);
  assert.match(without.stderr, /child lookup failed/);
  assert.throws(() => statSync(join(unprefixedCopy, 'out/child.txt')), /ENOENT/, 'the unprefixed run produced nothing');
});

test('complete logs land in the trusted evidence directory while reports stay bounded', async t => {
  const { root, ws } = fixture(t, 'evidence');
  if (!diagnoseOrSkip(t, ws, [['legacy', sandboxProfile(ws, false)]])) return;
  const script = `for (let i = 0; i < 150000; i++) process.stdout.write('output-' + i + ';');
    for (let i = 0; i < 20000; i++) process.stderr.write('error-' + i + ';')`;
  const report = await runCommand(ws, node(script), { evidenceDir: join(root, 'evidence') });
  assert.equal(report.code, 0, report.stderr);
  assert.equal(report.output_truncated, true);
  assert.ok(report.stdout.length <= 1024 * 1024, 'reports stay bounded');
  assert.equal(report.evidence.stdout_log, 'stdout.log');
  assert.equal(report.evidence.stderr_evidence_failed, false);
  assert.equal(report.evidence.complete, true, 'integration can require complete log capture');
  const stdoutLog = join(root, 'evidence', 'stdout.log'), stderrLog = join(root, 'evidence', 'stderr.log');
  assert.ok(report.evidence.stdout_bytes > 1024 * 1024, 'the full stream is captured, not the bounded preview');
  assert.equal(report.evidence.stdout_bytes, statSync(stdoutLog).size);
  assert.equal(report.evidence.stderr_bytes, statSync(stderrLog).size);
  assert.match(readFileSync(stdoutLog, 'utf8'), /output-149999;/, 'the log ends where the process finished; no tail lost');
  assert.equal(statSync(stdoutLog).mode & 0o777, 0o600);
  const quiet = await runCommand(ws, node("console.log('quiet')"));
  assert.equal(quiet.evidence, undefined, 'callers without an evidence directory keep the legacy result shape');
});
