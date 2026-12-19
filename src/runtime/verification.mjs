// Verification plans (V0–V4) and pure evidence evaluation, design section 15.8.
// The evaluator never executes commands, reads or writes the filesystem, and
// never mutates its inputs: it only validates the bindings and provenance of
// evidence records it is handed. Workspace side effects belong to the engine.
// The evaluator trusts only reports handed to it from trusted evidence storage:
// reportDigest detects content alteration but never authenticates the origin of
// an arbitrary caller-created report.
import { validateCommand } from './commands.mjs';
import { hash } from './config.mjs';
import { isAbsolute } from 'node:path';

export const PLAN_VERSION = 1;
export const LAYERS = ['V0', 'V1', 'V2', 'V3', 'V4'];
export const LAYER_NAMES = { V0: 'baseline', V1: 'selftest', V2: 'independent_review', V3: 'combined_candidate', V4: 'applied_target' };
// The role labels each layer's evidence is expected to carry in Coact. Labels
// are recorded metadata and never grant access: the evaluator binds every
// layer's evidence to a trusted identity supplied in the evaluation context
// (V1: the actual executor session, V2: the trusted independent reviewer
// session, V0/V3/V4: the designated leader session). There is no fallback to
// self-declared labels; integration adapts legacy reports to these identities
// before recording evidence.
export const LAYER_ROLES = { V0: ['leader'], V1: ['executor'], V2: ['reviewer', 'leader'], V3: ['leader'], V4: ['leader'] };
export const WORKSPACE_KEYS = ['input', 'task', 'review', 'candidate', 'target'];
export const LAYER_WORKSPACES = { V0: 'input', V1: 'task', V2: 'review', V3: 'candidate', V4: 'target' };
// Result categories from section 15.8: 通过、代码失败、环境阻塞、未执行、不适用.
export const GATE_STATES = ['passed', 'code_failure', 'environment_blocked', 'not_run', 'not_applicable'];
// Report terminality. A report with an explicit status passes only when that
// status is terminal success; pending/running fail closed and other terminal
// failures classify as code failures. Legacy reports without a status stay
// valid when their other terminal fields (exit code, timeout, signal,
// cancelled flag) establish completion.
const TERMINAL_SUCCESS = new Set(['completed', 'complete', 'success', 'succeeded', 'passed', 'ok']);
const NON_TERMINAL_STATUS = new Set(['pending', 'running', 'queued', 'starting', 'started']);
const HEX64 = /^[0-9a-f]{64}$/;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

// Deterministic JSON so digests bind content, not key insertion order.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sameArgv = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

export function reportDigest(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('report must be an object');
  return hash(stableStringify(report));
}

function simpleId(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(`${label} must be a simple identifier (letters, digits, _ or -)`);
  return value;
}
function shortText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must be nonempty text (at most ${max} characters)`);
  return value;
}
function validateReportSpec(spec, label) {
  if (!spec || typeof spec !== 'object') throw new Error(`${label} must be { path, type }`);
  const path = shortText(spec.path, `${label}.path`, 500);
  if (path.startsWith('/') || path.split('/').some(segment => !segment || segment === '.' || segment === '..') || path.includes('\\') || path.includes('\0'))
    throw new Error(`${label}.path must be a relative path inside the command output directory`);
  const type = shortText(spec.type, `${label}.type`, 100);
  return { path, type };
}
function intAtLeast(value, label, min) {
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${label} must be an integer >= ${min}`);
  return value;
}
function trustedIdentity(value) {
  return Boolean(value && typeof value === 'object' && typeof value.agent === 'string' && value.agent
    && typeof value.session === 'string' && value.session);
}
const sameSession = (a, b) => a.agent === b.agent && a.session === b.session;
// Evidence identity must match the trusted context identity: agent and session
// always, plus the declared role when the trusted identity carries one.
const sameIdentity = (trusted, actual) => sameSession(trusted, actual)
  && (typeof trusted.role !== 'string' || trusted.role === actual.role);

// Plan inputs are versioned configuration bound by the plan digest. They are
// canonicalized into an owned deep copy with sorted keys, so equivalent key
// order yields the same digest and mutating the caller's object after
// createPlan can never silently change an existing plan. Mutating the plan's
// own copy is detected at evaluation like any other post-creation tampering.
function canonicalInputs(value) {
  if (value === undefined) return {};
  if (value === null || Array.isArray(value) || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error('plan inputs must be a plain object of JSON data');
  // The copy must be genuinely JSON-safe: every accepted value survives JSON
  // serialize/parse unchanged, so a persisted plan always digests and
  // evaluates identically to the in-memory one. Valid JSON null therefore
  // passes (ordinary no-Git input), while values JSON.stringify would
  // silently distort — non-finite numbers become null, array holes become
  // null, undefined is dropped — and unsupported types are rejected with
  // clear errors instead. Cyclic structures cannot be canonicalized at all;
  // shared (non-cyclic) references are ordinary JSON data and clone fine.
  const ancestors = new Set();
  const clone = item => {
    if (item === null) return null;
    if (typeof item !== 'object') {
      if (typeof item === 'string' || typeof item === 'boolean') return item;
      if (typeof item === 'number') {
        if (!Number.isFinite(item)) throw new Error(`plan inputs must be JSON data: ${String(item)} is not a finite number and would not survive a JSON round trip`);
        return item;
      }
      throw new Error(`plan inputs must be JSON data: unsupported ${typeof item} value`);
    }
    if (ancestors.has(item)) throw new Error('plan inputs must be JSON data: cyclic structures cannot be canonicalized');
    if (Array.isArray(item)) {
      if (item.length !== Object.keys(item).length) throw new Error('plan inputs must be JSON data: sparse arrays (holes) are not JSON data');
      ancestors.add(item);
      const cloned = item.map(clone);
      ancestors.delete(item);
      return cloned;
    }
    if (Object.getPrototypeOf(item) !== Object.prototype) throw new Error('plan inputs must be plain objects and arrays');
    ancestors.add(item);
    const cloned = Object.fromEntries(Object.keys(item).sort().map(key => [key, clone(item[key])]));
    ancestors.delete(item);
    return cloned;
  };
  return clone(value);
}

// A gate is one command under one layer with exact argv/cwd semantics.
export function createGate(input) {
  if (!input || typeof input !== 'object') throw new Error('gate must be an object');
  const id = simpleId(input.id, 'gate id');
  if (!LAYERS.includes(input.layer)) throw new Error(`gate ${id}: layer must be one of ${LAYERS.join('/')}`);
  const command = validateCommand(input.command);
  const cwd = input.cwd === undefined ? LAYER_WORKSPACES[input.layer] : input.cwd;
  if (typeof cwd !== 'string' || cwd.includes('\0') || (!WORKSPACE_KEYS.includes(cwd) && !isAbsolute(cwd)))
    throw new Error(`gate ${id}: cwd must be a workspace key (${WORKSPACE_KEYS.join('/')}) or an absolute path`);
  if (input.required !== undefined && typeof input.required !== 'boolean') throw new Error(`gate ${id}: required must be boolean`);
  const required = input.required === undefined ? true : input.required;
  if (input.baseline_only === true && input.layer !== 'V0') throw new Error(`gate ${id}: baseline_only applies only to V0`);
  // V0 records historical failures instead of blocking, unless explicitly hard-required.
  const baseline_only = input.layer === 'V0' ? input.baseline_only !== false : false;
  const expected_reports = (input.expected_reports || []).map((spec, i) => validateReportSpec(spec, `gate ${id} expected_reports[${i}]`));
  let coverage = null;
  if (input.coverage) {
    if (!input.coverage || typeof input.coverage !== 'object') throw new Error(`gate ${id}: coverage must be { collection_gate }`);
    coverage = { collection_gate: simpleId(input.coverage.collection_gate, `gate ${id} coverage.collection_gate`) };
  }
  const required_scenarios = input.required_scenarios === undefined ? [] : input.required_scenarios;
  if (!Array.isArray(required_scenarios) || required_scenarios.length > 50 || required_scenarios.some(s => typeof s !== 'string' || !s.trim() || s.length > 200))
    throw new Error(`gate ${id}: required_scenarios must be an array of scenario names`);
  const gate = { id, layer: input.layer, command, cwd, required, baseline_only, expected_reports, coverage,
    requires_diff_base: input.requires_diff_base === true, required_scenarios: [...required_scenarios] };
  if (input.description !== undefined) gate.description = shortText(input.description, `gate ${id} description`, 500);
  return gate;
}

function layerSource(context, field, layer) {
  const value = context[field];
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value[layer] !== 'string' || !value[layer]) throw new Error(`${field} must cover every layer with gates (missing ${layer})`);
    return value[layer];
  }
  throw new Error(`context.${field} must be a fingerprint string or a per-layer object`);
}

export function createPlan({ id, revision = 1, gates, inputs = {} }) {
  const planId = simpleId(id, 'plan id');
  intAtLeast(revision, 'plan revision', 1);
  if (!Array.isArray(gates) || !gates.length) throw new Error('plan requires at least one gate');
  const normalized = gates.map(gate => createGate(gate));
  const byId = new Map();
  for (const gate of normalized) {
    if (byId.has(gate.id)) throw new Error(`Duplicate gate id: ${gate.id}`);
    byId.set(gate.id, gate);
  }
  for (const gate of normalized) {
    if (!gate.coverage) continue;
    const collector = byId.get(gate.coverage.collection_gate);
    if (!collector || collector.id === gate.id) throw new Error(`gate ${gate.id}: coverage.collection_gate must reference another gate in the plan`);
    if (!collector.required) throw new Error(`gate ${gate.id}: coverage collection gate ${collector.id} must be required`);
    if (collector.coverage) throw new Error(`gate ${gate.id}: coverage collection gates cannot themselves verify coverage`);
  }
  const planInputs = canonicalInputs(inputs);
  const plan = { plan_version: PLAN_VERSION, id: planId, revision, gates: normalized, inputs: planInputs };
  // The digest binds the canonical versioned inputs together with the gates:
  // changing any policy/environment input (or gate configuration, required
  // flag included) after creation changes the digest and invalidates the plan
  // and every evidence bound to it.
  plan.digest = hash(stableStringify({ plan_version: plan.plan_version, id: planId, revision, gates: normalized, inputs: planInputs }));
  return plan;
}

// Source or gate-configuration changes must produce a new revision; old
// evidence binds the old revision and digest and can never be reused.
export function revise(plan, { gates, inputs } = {}) {
  if (!plan || plan.plan_version !== PLAN_VERSION) throw new Error('revise requires a versioned plan');
  return createPlan({ id: plan.id, revision: plan.revision + 1, gates: gates || plan.gates, inputs: inputs || plan.inputs });
}

// Legacy verification_commands (plain argv arrays) migrate to per-command
// required gates. Duplicates and order are preserved: two identical commands
// become two gates, each needing its own independent evidence.
export function planFromLegacy(verificationCommands, { id, layer = 'V3', cwd, inputs } = {}) {
  if (!Array.isArray(verificationCommands)) throw new Error('verification_commands must be an array of argv arrays');
  const gates = verificationCommands.map((argv, index) => createGate({ id: `cmd-${index + 1}`, layer, command: argv, cwd, required: true }));
  if (!gates.length) throw new Error('legacy verification_commands is empty; nothing to migrate');
  return createPlan({ id, gates, inputs });
}

export function requiredGateIds(plan) {
  return plan.gates.filter(gate => gate.required).map(gate => gate.id);
}

// Normalized evidence record. recordEvidence validates structure only; the
// evaluator decides whether the evidence satisfies its gate. report.code is an
// integer exit status, or null when the process died from a signal.
export function recordEvidence(input) {
  if (!input || typeof input !== 'object') throw new Error('evidence must be an object');
  const gate_id = simpleId(input.gate_id, 'evidence gate_id');
  const report = input.report;
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('evidence.report must be an object');
  if (typeof report.id !== 'string' || !report.id) throw new Error('evidence.report.id is required');
  if (report.code !== null && !Number.isInteger(report.code)) throw new Error('evidence.report.code must be an integer exit status or null when signalled');
  if (!Array.isArray(report.argv) || report.argv.some(v => typeof v !== 'string')) throw new Error('evidence.report.argv must be the exact argv array');
  if (!report.identity || typeof report.identity !== 'object') throw new Error('evidence.report.identity is required');
  for (const field of ['role', 'agent', 'session']) if (typeof report.identity[field] !== 'string' || !report.identity[field]) throw new Error(`evidence.report.identity.${field} is required`);
  const binding = input.binding;
  if (!binding || typeof binding !== 'object') throw new Error('evidence.binding is required');
  const record = {
    gate_id, report,
    report_digest: input.report_digest === undefined ? reportDigest(report) : input.report_digest,
    binding: {
      plan_revision: intAtLeast(binding.plan_revision, 'binding.plan_revision', 1),
      plan_digest: shortText(binding.plan_digest, 'binding.plan_digest', 128),
      contract_revision: intAtLeast(binding.contract_revision, 'binding.contract_revision', 1),
      source_hash: shortText(binding.source_hash, 'binding.source_hash', 128),
      result_hash: shortText(binding.result_hash, 'binding.result_hash', 128),
      environment_fingerprint: shortText(binding.environment_fingerprint, 'binding.environment_fingerprint', 128),
      // Attempt provenance is part of the binding: a truly absent attempt
      // stays representable as null so the evaluator can fail closed on it,
      // but an explicitly blank attempt is refused at record time.
      attempt: binding.attempt === undefined || binding.attempt === null ? null
        : shortText(String(binding.attempt), 'binding.attempt', 200),
      diff_base_commit: binding.diff_base_commit === undefined ? null : String(binding.diff_base_commit),
    },
    artifacts: (input.artifacts || []).map((item, i) => {
      if (!item || typeof item !== 'object') throw new Error(`evidence.artifacts[${i}] must be an object`);
      return { path: shortText(item.path, `artifacts[${i}].path`, 500), type: shortText(item.type, `artifacts[${i}].type`, 100),
        digest: shortText(item.digest, `artifacts[${i}].digest`, 128), report_id: shortText(item.report_id, `artifacts[${i}].report_id`, 128) };
    }),
    scenarios_skipped: (input.scenarios_skipped || []).map((name, i) => shortText(name, `scenarios_skipped[${i}]`, 200)),
  };
  if (input.coverage !== undefined) {
    if (!input.coverage || typeof input.coverage !== 'object') throw new Error('evidence.coverage must be { collection_gate_id }');
    record.coverage = { collection_gate_id: simpleId(input.coverage.collection_gate_id, 'coverage.collection_gate_id') };
  }
  if (input.pending === true) record.pending = true;
  if (input.evidence_id !== undefined) record.evidence_id = String(input.evidence_id);
  return record;
}

// The identity of the actual command execution behind a report. One execution
// is one report id plus, when present, one producing command_id; either key
// colliding across evidence records means the same execution is being reused.
function reportIdentityKeys(report) {
  if (!report || typeof report !== 'object') return [];
  const keys = [];
  if (typeof report.id === 'string' && report.id) keys.push(`id:${report.id}`);
  if (typeof report.command_id === 'string' && report.command_id) keys.push(`command_id:${report.command_id}`);
  return keys;
}

// Pure evaluation of one plan against its evidence. Options:
//   context: { contract_revision,
//              attempt — nonempty opaque provenance string binding this
//              evaluation to the actual run/task/attempt (integration composes
//              it from the real run/task/attempt or the candidate-generation
//              identity); every evidence record must carry an equal nonempty
//              binding.attempt, and absent/null/blank on either side fails
//              closed instead of comparing two empty defaults,
//              source_hash | source_hashes,
//              environment_fingerprint | environment_fingerprints,
//              git_base: { commit, trustworthy } | null,
//              executor_identity: { role?, agent, session } — the actual
//              session that executed the attempt's work. Required, complete
//              and trusted for V1 selftest evidence, and for V2/V3/V4 evidence
//              so their independence from the executor session is provable;
//              missing, null or malformed fails closed,
//              reviewer_identity: { role?, agent, session } — the trusted
//              independent reviewer session: the designated leader session or
//              a managed reviewer session, without relabeling its identity.
//              Required for V2 evidence; a reviewer session equal to the
//              executor session is never independent,
//              leader_identity: { role?, agent, session } — the designated
//              leader session. Required for V0/V3/V4 evidence: self-declared
//              role labels never authorize anything, so there is no label
//              fallback. Evidence identity must match the trusted identity's
//              agent and session, plus its declared role when present.
//              Integration adapts legacy reports to these identities before
//              recording evidence — the evaluator never guesses.
//   human_na: [{ gate_id, reason, reviewed_by, authorization }] — explicit
//      human-reviewed N/A. authorization must be a digest that the trusted
//      versioned contract/decision lists in options.na_authorizations and is
//      scoped to the exact gate, plan revision and decision — never a
//      reusable unrelated digest; a free-form reviewer observation is never
//      authorized automatically.
//      Only valid for gates with no evidence at all, never for failures.
// The plan is revalidated, renormalized and its digest recomputed here, so a
// plan mutated after createPlan (gate/config/required-flag/input changes)
// fails closed. Every evidence record must bind run/task/attempt provenance
// via the context and binding.attempt, and must match the recomputed plan
// digest and revision.
export function evaluate(plan, evidenceList, options = {}) {
  if (!plan || plan.plan_version !== PLAN_VERSION) throw new Error('evaluate requires a versioned plan');
  if (!Array.isArray(evidenceList)) throw new Error('evidence must be an array');
  const context = options.context;
  if (!context || typeof context !== 'object') throw new Error('evaluate requires a binding context');
  intAtLeast(context.contract_revision, 'context.contract_revision', 1);
  // Revalidate/normalize the plan and recompute its digest, including the
  // versioned inputs: gate, required-flag or input changes made after
  // creation cannot keep validating against the old digest.
  const normalizedPlan = createPlan({ id: plan.id, revision: plan.revision, gates: plan.gates, inputs: plan.inputs });
  const planDigest = normalizedPlan.digest;
  const planTampered = plan.digest !== planDigest;
  const byGate = new Map();
  // One actual command execution is one report identity: the same report id
  // (or the same producing command_id alias) can never satisfy two gate
  // occurrences, so every colliding record is rejected, fail closed.
  const seenIdentity = new Map();
  const duplicated = new Set();
  for (const entry of evidenceList) {
    if (!entry || typeof entry !== 'object' || typeof entry.gate_id !== 'string') throw new Error('each evidence entry needs a gate_id');
    if (!plan.gates.some(gate => gate.id === entry.gate_id)) throw new Error(`Evidence references unknown gate: ${entry.gate_id}`);
    for (const key of reportIdentityKeys(entry.report)) {
      const prior = seenIdentity.get(key);
      if (prior) { duplicated.add(prior); duplicated.add(entry); }
      else seenIdentity.set(key, entry);
    }
    const list = byGate.get(entry.gate_id) || [];
    list.push(entry); byGate.set(entry.gate_id, list);
  }
  const naAuthorizations = new Set((options.na_authorizations || []).map((digest, i) => {
    if (typeof digest !== 'string' || !HEX64.test(digest)) throw new Error(`na_authorizations[${i}] must be a 64-hex digest from the trusted contract`);
    return digest;
  }));
  const humanNA = new Map();
  for (const na of options.human_na || []) {
    if (!na || typeof na !== 'object' || !plan.gates.some(gate => gate.id === na.gate_id)) throw new Error('human N/A must reference a gate in the plan');
    shortText(na.reason, 'N/A reason', 2000); shortText(na.reviewed_by, 'N/A reviewed_by', 200);
    if (typeof na.authorization !== 'string' || !HEX64.test(na.authorization)) throw new Error('N/A requires an explicit authorization digest from the trusted versioned contract or decision');
    if (!naAuthorizations.has(na.authorization)) throw new Error('N/A authorization is not present in the trusted contract; reviewer observations are never authorized automatically');
    humanNA.set(na.gate_id, { reason: na.reason, reviewed_by: na.reviewed_by, authorization: na.authorization });
  }
  const states = new Map(); // gate_id -> { state, reason?, evidence_id? }
  const outcome = gate => states.get(gate.id);
  const sourceFor = layer => layerSource(context, context.source_hashes ? 'source_hashes' : 'source_hash', layer);
  const envFor = layer => layerSource(context, context.environment_fingerprints ? 'environment_fingerprints' : 'environment_fingerprint', layer);
  const gitBaseReady = gate => !gate.requires_diff_base || Boolean(context.git_base?.trustworthy && context.git_base.commit);

  const checkEntry = (gate, entry, collectorState) => {
    const report = entry.report, binding = entry.binding;
    if (duplicated.has(entry)) return { state: 'not_run', reason: 'duplicate_report_identity' };
    if (entry.pending) return { state: 'not_run', reason: 'evidence_pending' };
    if (reportDigest(report) !== entry.report_digest) return { state: 'not_run', reason: 'report_digest_mismatch' };
    if (binding.plan_revision !== plan.revision) return { state: 'not_run', reason: 'stale_plan_revision' };
    if (binding.plan_digest !== planDigest) return { state: 'not_run', reason: 'stale_plan_digest' };
    if (binding.contract_revision !== context.contract_revision) return { state: 'not_run', reason: 'stale_contract_revision' };
    if (binding.environment_fingerprint !== envFor(gate.layer)) return { state: 'not_run', reason: 'stale_environment' };
    if (binding.source_hash !== sourceFor(gate.layer)) return { state: 'not_run', reason: 'stale_input' };
    // Evidence must bind the actual attempt provenance: a nonempty trusted
    // context attempt (integration composes the run/task/attempt or the
    // candidate-generation identity into this opaque string) and an equal,
    // nonempty attempt on the evidence binding. Absent, null or blank on
    // either side fails closed instead of comparing two empty defaults.
    if (typeof context.attempt !== 'string' || !context.attempt.trim()) return { state: 'not_run', reason: 'missing_attempt_context' };
    if (typeof binding.attempt !== 'string' || !binding.attempt.trim()) return { state: 'not_run', reason: 'missing_attempt_binding' };
    if (binding.attempt !== context.attempt) return { state: 'not_run', reason: 'stale_attempt' };
    if (gate.requires_diff_base && binding.diff_base_commit !== context.git_base.commit) return { state: 'not_run', reason: 'stale_diff_base' };
    if (!sameArgv(report.argv, gate.command)) return { state: 'not_run', reason: 'wrong_command' };
    const cwdMatches = WORKSPACE_KEYS.includes(gate.cwd) ? report.workspace_key === gate.cwd : report.cwd === gate.cwd;
    if (!cwdMatches) return { state: 'not_run', reason: 'wrong_cwd' };
    const executorTrusted = trustedIdentity(context.executor_identity);
    const executorMatch = executorTrusted && sameSession(report.identity, context.executor_identity);
    if (gate.layer === 'V1') {
      // Selftest evidence must come from the actual trusted executor session;
      // a missing or malformed executor identity fails closed, so no
      // self-labeled or unrelated identity can ever produce V1 evidence.
      if (!executorTrusted) return { state: 'not_run', reason: 'executor_identity_unavailable' };
      if (!sameIdentity(context.executor_identity, report.identity)) return { state: 'not_run', reason: 'wrong_executor' };
    } else if (gate.layer === 'V2') {
      // V2 acceptance binds the actual session of the trusted independent
      // reviewer. The role label never grants access; the executor session is
      // never independent, and missing trusted identities fail closed.
      if (!trustedIdentity(context.reviewer_identity)) return { state: 'not_run', reason: 'reviewer_identity_unavailable' };
      // Independence must be provable, so the trusted executor identity is
      // required even here.
      if (!executorTrusted) return { state: 'not_run', reason: 'executor_identity_unavailable' };
      if (executorMatch) return { state: 'not_run', reason: 'role_not_independent' };
      if (!sameIdentity(context.reviewer_identity, report.identity)) return { state: 'not_run', reason: 'reviewer_identity_mismatch' };
    } else {
      // V0/V3/V4 bind the designated leader session; without a trusted leader
      // identity nothing self-labeled passes. The review layers (V3/V4) must
      // also prove independence from the executor session.
      if (!trustedIdentity(context.leader_identity)) return { state: 'not_run', reason: 'leader_identity_unavailable' };
      if (gate.layer !== 'V0') {
        if (!executorTrusted) return { state: 'not_run', reason: 'executor_identity_unavailable' };
        if (executorMatch) return { state: 'not_run', reason: 'role_not_independent' };
      }
      if (!sameIdentity(context.leader_identity, report.identity)) return { state: 'not_run', reason: 'leader_identity_mismatch' };
    }
    if (report.input_hash !== binding.source_hash) return { state: 'not_run', reason: 'report_input_mismatch' };
    if (report.result_hash !== binding.result_hash) return { state: 'not_run', reason: 'report_result_mismatch' };
    // Reviewer, candidate and target verification must leave the verified
    // workspace unchanged; executor selftest and baseline may write outputs.
    if (gate.layer !== 'V0' && gate.layer !== 'V1' && report.input_hash !== report.result_hash)
      return { state: 'not_run', reason: 'workspace_changed_during_run' };
    // Cancelled or non-terminal reports are never valid evidence, whatever
    // their exit fields claim. Legacy reports without a status keep passing
    // when their other terminal fields establish completion.
    if (report.cancelled === true) return { state: 'code_failure', reason: 'report_cancelled' };
    if (report.status !== undefined) {
      if (typeof report.status !== 'string') return { state: 'not_run', reason: 'report_status_invalid' };
      const status = report.status.toLowerCase();
      if (!TERMINAL_SUCCESS.has(status)) return NON_TERMINAL_STATUS.has(status)
        ? { state: 'not_run', reason: 'report_not_terminal' }
        : { state: 'code_failure', reason: `report_status_failed:${status}` };
    }
    if (report.timed_out === true) return { state: 'code_failure', reason: 'command_timed_out' };
    if (report.code !== 0) {
      if (report.failure_kind === 'environment' || report.failure_kind === 'sandbox_unavailable')
        return { state: 'environment_blocked', reason: 'command_failed_environment' };
      if (report.code === null) return { state: 'code_failure', reason: 'command_signalled' };
      return { state: 'code_failure', reason: 'command_failed' };
    }
    for (const spec of gate.expected_reports) {
      const artifact = entry.artifacts.find(item => item.path === spec.path);
      if (!artifact) return { state: 'not_run', reason: `missing_expected_report:${spec.path}` };
      if (artifact.type !== spec.type) return { state: 'not_run', reason: `wrong_report_type:${spec.path}` };
      if (!HEX64.test(artifact.digest)) return { state: 'not_run', reason: `invalid_report_digest:${spec.path}` };
      if (artifact.report_id !== report.id) return { state: 'not_run', reason: `report_not_provenance:${spec.path}` };
    }
    if (gate.coverage) {
      if (entry.coverage?.collection_gate_id !== gate.coverage.collection_gate) return { state: 'not_run', reason: 'coverage_binding_missing' };
      if (collectorState?.state === 'code_failure') return { state: 'code_failure', reason: 'coverage_collection_failed' };
      if (collectorState?.state === 'environment_blocked') return { state: 'environment_blocked', reason: 'coverage_collection_blocked' };
      if (collectorState?.state !== 'passed') return { state: 'not_run', reason: `coverage_collection_not_valid:${collectorState?.state || 'missing'}` };
    }
    const skipped = gate.required_scenarios.filter(name => entry.scenarios_skipped.includes(name));
    if (skipped.length) return { state: 'code_failure', reason: `required_scenario_skipped:${skipped[0]}` };
    for (const name of gate.required_scenarios) {
      const rows = Array.isArray(report.scenario_results) ? report.scenario_results.filter(row => row?.name === name) : [];
      if (rows.length !== 1) return { state: 'not_run', reason: `required_scenario_unreported:${name}` };
      const row = rows[0];
      const artifact = entry.artifacts.find(item => item.path === row.path && item.type === 'coact-scenarios-v1'
        && item.digest === row.digest && item.report_id === report.id && row.report_id === report.id);
      if (!artifact) return { state: 'not_run', reason: `required_scenario_provenance_missing:${name}` };
      if (row.status === 'skipped') return { state: 'code_failure', reason: `required_scenario_skipped:${name}` };
      if (row.status === 'failed') return { state: 'code_failure', reason: `required_scenario_failed:${name}` };
      if (row.status !== 'passed') return { state: 'not_run', reason: `required_scenario_unreported:${name}` };
    }
    return { state: 'passed' };
  };

  // Collectors are resolved before the gates that check their coverage so the
  // result never depends on gate order inside the plan.
  const ordered = [...plan.gates.filter(gate => !gate.coverage), ...plan.gates.filter(gate => gate.coverage)];
  for (const gate of ordered) {
    if (planTampered) {
      // The plan no longer matches the digest it was created with: no evidence
      // can be trusted against silently altered configuration.
      states.set(gate.id, { state: 'not_run', reason: 'plan_digest_mismatch' });
      continue;
    }
    let collectorState = null;
    if (gate.coverage) collectorState = outcome(plan.gates.find(g => g.id === gate.coverage.collection_gate));
    if (!gitBaseReady(gate)) { states.set(gate.id, { state: 'environment_blocked', reason: 'missing_trustworthy_diff_base' }); continue; }
    const entries = byGate.get(gate.id) || [];
    let result;
    if (!entries.length) result = { state: 'not_run', reason: 'missing_evidence' };
    else {
      // Every entry must be trustworthy; evidence lists carry exactly the
      // evidence being relied upon, so one stale/forged entry rejects the gate.
      const checked = entries.map(entry => ({ entry, result: checkEntry(gate, entry, collectorState) }));
      const invalid = checked.find(item => item.result.state !== 'passed');
      if (invalid) result = invalid.result;
      else result = { ...checked.at(-1).result, evidence_id: checked.at(-1).entry.evidence_id || checked.at(-1).entry.report.id };
    }
    states.set(gate.id, result);
  }
  // Human N/A is explicit, reviewed, authorized by the trusted contract, and
  // never erases a real result: it only applies to gates that have no evidence
  // at all, and never on a plan whose digest no longer matches its content.
  if (!planTampered) for (const [gate_id, na] of humanNA) {
    if ((byGate.get(gate_id) || []).length) throw new Error(`N/A cannot override evidence for gate ${gate_id}; resolve the evidence instead`);
    states.set(gate_id, { state: 'not_applicable', reason: `human_reviewed:${na.reason}`, reviewed_by: na.reviewed_by, authorization: na.authorization });
  }

  const gates = plan.gates.map(gate => {
    const result = outcome(gate);
    return { gate_id: gate.id, layer: gate.layer, required: gate.required, baseline_only: gate.baseline_only,
      state: result.state, reason: result.reason, evidence_id: result.evidence_id, reviewed_by: result.reviewed_by,
      authorization: result.authorization };
  });
  const baselineFailures = gates.filter(g => g.layer === 'V0' && g.baseline_only && g.state === 'code_failure');
  const satisfied = gate => gate.state === 'passed' || gate.state === 'not_applicable';
  // A recorded baseline failure is history, not a waiver: it never blocks and
  // never excuses any other gate. Everything else required must truly pass.
  const satisfiedForCompletion = gate => satisfied(gate) || (gate.baseline_only && gate.state === 'code_failure');
  // Plan invalidity is global: a digest mismatch prevents completion and a
  // passed status no matter which gates are optional, baseline-only or N/A —
  // a tampered plan can never leave a vacuously satisfied required set.
  const complete = !planTampered && gates.filter(g => g.required).every(satisfiedForCompletion);
  const dominant = order => { for (const state of order) if (gates.some(g => g.required && g.state === state)) return state; return null; };
  const status = complete ? 'passed' : dominant(['code_failure', 'environment_blocked']) || 'not_run';
  const layers = Object.fromEntries(LAYERS.map(layer => {
    const layerGates = gates.filter(g => g.layer === layer);
    const blocked = layerGates.filter(g => g.required && !satisfied(g));
    const layerStatus = !blocked.length ? 'passed'
      : ['code_failure', 'environment_blocked'].find(state => blocked.some(g => g.state === state)) || 'not_run';
    return [layer, { key: layer, name: LAYER_NAMES[layer], status: layerStatus,
      baseline_recorded: layerGates.some(g => g.baseline_only && g.state === 'code_failure'),
      gates: layerGates.map(g => g.gate_id) }];
  }));
  const requiredTotal = gates.filter(g => g.required).length;
  return {
    plan: { id: plan.id, revision: plan.revision, version: plan.plan_version, digest: planDigest },
    complete, status,
    layers, gates,
    required: { total: requiredTotal, passed: gates.filter(g => g.required && satisfiedForCompletion(g)).length },
    baseline: { failures: baselineFailures.map(g => g.gate_id),
      note: baselineFailures.length ? 'V0 recorded historical failures; they never waive required gates' : null },
    exceptions: [...humanNA.keys()].map(gate_id => ({ gate_id, ...humanNA.get(gate_id) })),
  };
}
