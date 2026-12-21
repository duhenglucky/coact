import { agentDefinition, isKnownAgent } from './agents.mjs';
// Execution model is independent of the command sandbox/backend. Existing
// records without a model retain the proxy protocol, including after recovery.
export const PROXY_EXECUTION = 'coact_proxy';
export const NATIVE_EXECUTION = 'native';
export const NATIVE_CLAUDE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'TodoWrite'];
export const COORDINATION_TOOLS = ['get_assignment', 'read_context', 'submit'];
export function executionMode(task) { return task?.execution_mode ?? PROXY_EXECUTION; }
export function selectExecutionMode(agent, requested, adapters) {
  const mode = requested ?? adapters.defaultExecutionMode?.(agent) ?? PROXY_EXECUTION;
  if (![PROXY_EXECUTION, NATIVE_EXECUTION].includes(mode)) throw new Error('Unknown execution_mode');
  if (mode === PROXY_EXECUTION && isKnownAgent(agent) && agentDefinition(agent).native_only)
    throw Error(agent + ' requires execution_mode=native and project Full access');
  if (mode === NATIVE_EXECUTION && !adapters.supportsNative?.(agent))
    throw new Error(`${agent} has no verified native execution adapter`);
  return mode;
}
export const NATIVE_EXECUTOR_PROMPT = `You are a Coact executor using your own native development tools.
First call coact_worker.get_assignment. Read the complete contract and latest review notes via read_context when truncated. Follow the project's AGENTS.md and relevant instructions. The workspace can include pre-existing uncommitted changes captured as this assignment's baseline. Preserve that baseline and focus on your writable_paths; Coact records your incremental changes against the captured input. Use your native search, file editing, shell and context-management workflow to implement and self-test the task in this independent workspace. Coact only coordinates the assignment and handoff; do not use Coact read_file, write_file or verify.
Respect writable_paths as the deliverable ownership boundary. Restore unrelated generated files before submission; use the task's .coact-tmp or ignored node_modules for temporary output. Do not edit the original project, Coact control data, global settings, credentials or unrelated workspaces. Do not commit, push, publish or delegate to other agents. Existing native permission rules still apply; report a denied operation instead of bypassing it. There is no task execution deadline.
Read supplementary messages with get_assignment/read_context(messages) before submitting. Stop and await ALL commands and background work before calling submit with a concise summary (under 3000 characters) of changes, native self-tests and blockers. Self-tests are executor claims, not independent review evidence. submit only queues the handoff; after it returns submission_pending_exit, perform no more edits or commands and finish immediately. Coact freezes the files after this session and its owned processes exit. A zero process exit alone never submits or approves an artifact.`;
