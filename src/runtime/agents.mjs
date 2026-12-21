// Single registry of the Agents Coact coordinates. Every place that needs to
// know WHICH Agents exist, which CLI (and its path override) drives them,
// whether they are really implemented or only reserved protocol names, and
// whether native execution is supported, reads it from here instead of
// repeating literal id lists. A host announces itself with one of these ids;
// adapters drive only the CLIs registered with an adapter session, so a
// reserved or unknown Agent can never silently fall through to another
// Agent's CLI (previously the Codex fallback) or execution mode.

// id: coordination protocol identity.
// cli / env_path: the executable that drives this Agent and its trusted path
//   override; null for reserved names, where there is nothing to launch.
// adapter: the adapter session family that knows how to drive this Agent
//   ('codex' proxy, 'claude-code' native or proxy, 'antigravity' native), null
//   for reserved names.
// native: native execution support (requires the existing trusted project
//   Full access grant; native deny/ask rules stay effective).
// implemented: an adapter can actually launch this Agent today.
// default_executor: the executor a leader on this Agent coordinates with by
//   default. codex leaders default to claude-code tasks and vice versa;
//   reserved names keep coordinating with codex exactly as before.
const DEFINITIONS = Object.freeze({
  'codex': Object.freeze({
    id: 'codex', cli: 'codex', env_path: 'COACT_CODEX_PATH', adapter: 'codex',
    native: false, implemented: true, default_executor: 'claude-code',
  }),
  'claude-code': Object.freeze({
    id: 'claude-code', cli: 'claude', env_path: 'COACT_CLAUDE_PATH', adapter: 'claude-code',
    native: true, implemented: true, default_executor: 'codex',
  }),
  // Desktop leader and native CLI executor. Only the original chat reviews.
  'antigravity': Object.freeze({
    id: 'antigravity', cli: 'agy', env_path: 'COACT_ANTIGRAVITY_PATH', adapter: 'antigravity',
    native: true, implemented: true, default_executor: 'claude-code', native_only: true, managed_review: false,
  }),
  // Reserved protocol names: known to coordination so a host may introduce
  // itself, but never claimed executable and never auto-scheduled.
  'workbuddy': Object.freeze({
    id: 'workbuddy', cli: null, env_path: null, adapter: null,
    native: false, implemented: false, default_executor: 'codex',
  }),
  'officeagent': Object.freeze({
    id: 'officeagent', cli: null, env_path: null, adapter: null,
    native: false, implemented: false, default_executor: 'codex',
  }),
  'customagent': Object.freeze({
    id: 'customagent', cli: null, env_path: null, adapter: null,
    native: false, implemented: false, default_executor: 'codex',
  }),
});

export const AGENT_IDS = Object.freeze(Object.keys(DEFINITIONS));

export function isKnownAgent(id) {
  return typeof id === 'string' && Object.hasOwn(DEFINITIONS, id);
}

// The one definition for a known Agent id. An unknown id throws so a caller
// can never fall through to another Agent's CLI, mode or capability defaults.
export function agentDefinition(id) {
  if (!isKnownAgent(id)) throw new Error(`Unknown Agent: ${typeof id === 'string' ? id : String(id)}`);
  return DEFINITIONS[id];
}

// Executor a leader on this Agent coordinates with by default. Unknown host
// ids keep the previous behavior of coordinating with codex; only the engine
// default direction flows through here, never an account or permission switch.
export function defaultExecutorFor(id) {
  return isKnownAgent(id) ? DEFINITIONS[id].default_executor : 'codex';
}
