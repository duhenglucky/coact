import { cleanTitle, displayTitle } from '../../web/titles.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, existsSync, mkdirSync, writeFileSync,
  lstatSync, unlinkSync, openSync, fstatSync, readSync, closeSync, constants as FS_CONSTANTS } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, isAbsolute, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ledger } from './ledger.mjs';
import { APP_ROOT, DATA_ROOT, now, requireText, hash, schedulingDefaults, schedulingLimit, projectPermissions, rawDevelopmentEntry } from './config.mjs';
import { relativePath, scoped, manifest, manifestHash, copySnapshot, writeWorkspace, editWorkspace, deleteWorkspace,
  safePath, freezeArtifact, readArtifact, applyArtifact, changes, writablePaths, scopeRoot, OUTSIDE_WRITABLE_PATHS } from './files.mjs';
import { validateCommand, signalGroup, sandboxAvailable } from './commands.mjs';
import { processAlive, processStamp, processState, sessionProcesses, signalSession, NATIVE_OBSERVATION_ERROR } from './adapters.mjs';
import { recordReview } from './review.mjs';
import { defaultExecutorFor, agentDefinition, isKnownAgent } from './agents.mjs';
import { coordinationPolicy } from './coordination-policy.mjs';
import { executionMode, selectExecutionMode, NATIVE_EXECUTION } from './native-execution.mjs';
import { summarizeRun, summarizeVerification } from './summary.mjs';
import { compactAssignment, compactVerification, reportSummary, textPage, clipText } from './context.mjs';
import { compactRun, contextValue, pagedValue, nextAction } from './progressive.mjs';
import { developmentSettings, prepareDevelopment, prepareNativeDependencies } from './development.mjs';
import { WorkspaceManager } from './workspaces.mjs';
import { previewCleanup, executeCleanup } from './cleanup.mjs';
import { createPlan, evaluate, recordEvidence } from './verification.mjs';
import { collectScenarioResults } from './scenario-reports.mjs';
import { registerUsageSession, recordUsage, summarizeUsage } from './usage.mjs';

const TERMINAL = new Set(['completed', 'cancelled', 'failed']);
const signalWorker = (worker, signal) => { if (!signalSession(worker, signal)) signalGroup(worker.pid, signal); };
function assertDisjointScopes(tasks, taskId, paths) {
  for (const other of tasks) if (other.id !== taskId && paths.some(path =>
    scoped(path, other.writable_paths) || other.writable_paths.some(p => scoped(scopeRoot(p), [path]))))
    throw new Error(`Overlapping write ownership: ${taskId} / ${other.id}; combine those changes into one task`);
}

// A manually cleaned workspace is never silently rebuilt. Reconstruction from
// the preserved frozen baseline + accepted artifact (design 15.4.1) keeps
// staging and artifacts alive but does not produce a continuable task
// workspace, so a relaunch would start from the bare baseline and lose the
// accepted implementation. Tasks whose accepted workspace was cleared carry a
// persistent workspace_cleanup marker (set by cleanup.mjs in the same ledger
// save as the cleared references); retry/revise/reassign refuse them with this
// follow-up guidance and launch refuses to resurrect them as a backstop.
const CLEANED_WORKSPACE_BLOCK = '此任务的工作区已手动清理；已验收实现暂无法自动重建为可继续的工作区，为避免丢失已验收成果，不接受重新分派或修改此任务（retry/revise/reassign）。成果版本与冻结基线已保留，如需继续请新建协作任务并在任务说明中引用该成果（设计 15.4.1）。';

// Full access runs without the sandboxed command worker: this engine-written
// runner executes runCommand directly with the trusted-native policy and the
// CURRENT permission grant the engine pinned into input.json. Full access is
// permission loosening, never evidence unbinding: the runner re-verifies the
// prepared environment with the accepted developmentDrift contract before the
// command runs (prepared source/dependency changes fail with code -1 and can
// never be accepted) and records real environment metadata with the report. It
// only reads engine-written files and produces the same result.json contract
// as command-worker, so collection and recovery stay uniform.
function fullAccessRunnerSource() {
  return `// Engine-written full-access command runner.\nimport { readFileSync, writeFileSync, renameSync } from 'node:fs';\nimport { join } from 'node:path';\nimport { runVerificationCommand } from ${JSON.stringify(pathToFileURL(join(APP_ROOT, 'src/runtime/verification-command.mjs')).href)};\nconst directory = process.argv[2];\nconst input = JSON.parse(readFileSync(join(directory, 'input.json'), 'utf8'));\nconst result = await runVerificationCommand(input, directory, {fullAccessRunner:true});\nwriteFileSync(join(directory, 'result.tmp'), JSON.stringify(result), {mode:0o600});\nrenameSync(join(directory, 'result.tmp'), join(directory, 'result.json'));\n`;
}

// Segment-wise lstat inspection of an expected-report path inside an
// engine-owned verification copy. Every intermediate component must be a real
// directory (a symlink there could carry reads, copies or deletions outside
// the owned copy) and the final component, when present, must be a regular
// file or a link (cleanup removes the link itself, never its target). The
// result is returned, never thrown, so callers can record the exact reason.
function inspectExpectedReportPath(base, relative) {
  const segments = relative.split('/');
  if (!segments.length || segments.some(s => !s || s === '.' || s === '..'))
    return { state: 'blocked', reason: `expected report path must be a normalized relative path: ${relative}` };
  let current = base;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]);
    let st;
    try { st = lstatSync(current); }
    catch (error) {
      if (error.code === 'ENOENT') return { state: 'absent' };
      return { state: 'blocked', reason: `${relative}: ${error.message}` };
    }
    if (i === segments.length - 1) {
      if (st.isSymbolicLink()) return { state: 'symlink', file: current, reason: `${relative}: symlinked report path; the engine never follows it` };
      if (!st.isFile()) return { state: 'other', file: current, reason: `${relative}: not a regular file` };
      return { state: 'file', file: current };
    }
    if (st.isSymbolicLink() || !st.isDirectory())
      return { state: 'blocked', reason: `${relative}: path component ${segments.slice(0, i + 1).join('/')} is a symlink or non-directory` };
  }
  return { state: 'blocked', reason: `${relative}: empty path` };
}

// Read a verified regular file ONCE and return its bytes: the digest and the
// preserved evidence copy are both computed from this single read, so the
// hash can never describe content different from the stored copy. O_NOFOLLOW
// refuses a symlink swapped in after inspection, and the descriptor is
// re-checked to be a regular file.
function readRegularFileBytes(path) {
  const fd = openSync(path, FS_CONSTANTS.O_RDONLY | (FS_CONSTANTS.O_NOFOLLOW || 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    const chunks = []; const buffer = Buffer.alloc(65536);
    for (;;) { const read = readSync(fd, buffer, 0, buffer.length, null); if (read === 0) break; chunks.push(Buffer.from(buffer.subarray(0, read))); }
    return Buffer.concat(chunks);
  } finally { closeSync(fd); }
}

export class Engine {
  constructor({ dataRoot = DATA_ROOT, adapters = null } = {}) {
    this.ledger = new Ledger(dataRoot); this.root = dataRoot; this.adapters = adapters;
    this.children = new Map(); this.commands = new Map(); this.integrations = new Set(); this.ticking = false;
    this.observeNativeProcesses = sessionProcesses;
    this.workspaceManagers = new Map(); this.cleanups = new Map();
    // Contract with the host delivery layer: when the host hands a verification
    // report to a model it records the report id in handledReports (optional
    // Set), so the original-chat wait stops re-surfacing it; a missing/null Set
    // keeps reads recoverable — the explicit command_id query is never filtered.
    // handledProgress records the delivered stale-progress conditions (the
    // inspect_progress progress_markers entries) with the same semantics.
    this.handledReports = null;
    this.handledProgress = null;
  }
  task(run, id) { const task = run.tasks.find(t => t.id === id); if (!task) throw new Error('Unknown task'); return task; }
  leader(run, who) {
    if (who.role !== 'leader' || who.agent !== run.leader || who.session !== run.leader_session)
      throw new Error('Only the current leader session may coordinate or review; explicitly resume to transfer a disconnected session');
  }
  reviewer(run, who) {
    if (who.role !== 'reviewer' || who.agent !== run.leader || !run.background_review) throw new Error('Managed reviewer is no longer designated or authorized');
  }
  workspaceManager(run) {
    let manager = this.workspaceManagers.get(run.id);
    if (!manager) {
      manager = new WorkspaceManager({ directory: join(run.directory, 'coact-workspaces'), dataRoot: this.root });
      this.workspaceManagers.set(run.id, manager);
    }
    return manager;
  }
  // Capture the frozen effective input of the user's project once per run:
  // pinned commit, dirty/untracked overlay digest and the diff-coverage base
  // decision. A linked worktree shares the source repository history, so this
  // is provenance, never a secret-isolation boundary. Failure falls back to
  // the existing controlled file-copy snapshot path and is recorded.
  async ensureBaseline(run) {
    if (run.workspace_baseline) return run.workspace_baseline.failed ? null : run.workspace_baseline;
    run = this.ledger.read(run.id);
    if (run.workspace_baseline) return run.workspace_baseline.failed ? null : run.workspace_baseline;
    try {
      const baseline = await this.workspaceManager(run).captureBaseline(run.workspace, { coverageBase: run.coverage_base || null, label: run.id.slice(0, 8) });
      // The run's input is the frozen effective input captured at start
      // (run.base). A late capture from the live workspace is usable only
      // when it still matches that frozen input: no carried file may differ
      // from the start snapshot, nothing new may have appeared, and no start
      // file may have disappeared. Post-start user changes stay in the
      // user's project — they never silently become this run's input.
      const carried = path => { try { relativePath(path); return true; } catch { return false; } };
      const changed = Object.entries(baseline.input).filter(([path, entry]) =>
        carried(path) && run.base[path] && (run.base[path].hash !== entry.hash || run.base[path].mode !== entry.mode));
      const added = Object.keys(baseline.input).filter(path => carried(path) && !run.base[path]);
      if (changed.length || added.length)
        throw new Error(`Late baseline capture refused: the project changed after start (${[...changed.map(([path]) => path), ...added].slice(0, 5).join(', ')})`);
      const vanished = Object.keys(run.base).filter(path => !baseline.input[path] && !existsSync(join(run.workspace, path)));
      if (vanished.length)
        throw new Error(`Late baseline capture refused: project files present at start are gone (${vanished.slice(0, 5).join(', ')})`);
      const latest = this.ledger.read(run.id);
      latest.workspace_baseline = { manager: this.workspaceManager(run).root, baseline_id: baseline.id, kind: baseline.kind,
        head: baseline.head, branch: baseline.branch, input_digest: baseline.input_digest,
        overlay: baseline.overlay ? { deleted: baseline.overlay.deleted.length, excluded: baseline.overlay.excluded.length } : null,
        source_digest: baseline.source?.digest ?? null, coverage_base: baseline.coverage_base,
        coverage_base_blocked: baseline.coverage_base_blocked, coverage_base_reason: baseline.coverage_base_reason,
        fallback_reason: baseline.fallback_reason, captured_at: baseline.captured_at,
        note: 'Effective dirty input and pinned commit were captured; a linked worktree shares repository history and is not a secret-isolation boundary.' };
      this.ledger.save(latest);
      this.ledger.event(run.id, 'coact', latest.leader, 'workspace.baseline_captured', { kind: baseline.kind, head: baseline.head,
        input_digest: baseline.input_digest, coverage_base: baseline.coverage_base, coverage_base_blocked: baseline.coverage_base_blocked });
      return latest.workspace_baseline;
    } catch (error) {
      const latest = this.ledger.read(run.id);
      latest.workspace_baseline = { failed: true, reason: error.message,
        note: 'WorkspaceManager capture failed; tasks continue on the controlled file-copy snapshot path.' };
      this.ledger.save(latest);
      this.ledger.event(run.id, 'coact', latest.leader, 'workspace.baseline_fallback', { reason: error.message });
      return null;
    }
  }
  workspaceKeyFor(run, cwd, task) {
    if (task) {
      // A task has TWO real workspaces: the executor's task workspace and the
      // independent review copy constructed from the frozen submission. The
      // recorded workspace_key names the one the command ACTUALLY ran in.
      if (task.review_workspace && task.review_request_id === task.request_id) {
        const real = path => { try { return realpathSync(path); } catch { return null; } };
        if (real(cwd) && real(cwd) === real(task.review_workspace)) return 'review';
      }
      return 'task';
    }
    const real = path => { try { return realpathSync(path); } catch { return null; } };
    const target = real(cwd);
    if (!target) return null;
    // The run's frozen input copy is the 'input' workspace wherever a command
    // runs against it, not only while the integration baseline phase is active
    // (run-level V0 preflights run there before executors start).
    if (target === real(join(run.directory, 'base'))) return 'input';
    if (run.integration?.target && target === real(run.integration.target)) return 'target';
    if (run.integration?.candidate && target === real(run.integration.candidate)) return 'candidate';
    if (run.integration?.check && target === real(run.integration.check)) return 'target';
    if (target === real(run.staging)) return 'candidate';
    return null;
  }
  buildFinalPlan(input, commands) {
    const requested = input.verification_plan?.gates;
    if (requested !== undefined && !Array.isArray(requested)) throw new Error('verification_plan.gates must be an array');
    const gates = [...(requested || [])];
    // Legacy verification_commands migrate to per-command required candidate
    // (V3) gates: every command, duplicate and order is preserved, and one
    // passing execution can never satisfy two required commands.
    commands.forEach((argv, index) => gates.push({ id: `cmd-${index + 1}`, layer: 'V3', command: argv, required: true }));
    // V1 self-test and V2 independent-review gates are wired into the candidate
    // phase of run integration; requested V0/V3/V4 gates are honored as
    // configured. Refusing whole layers would silently narrow the user's plan.
    if (!gates.length) return null;
    // By default V4 re-verifies a fresh copy of the ACTUAL applied target by
    // re-running EVERY required candidate command; a fresh target directory
    // with zero target gates is never a pass. Explicitly configured V4 gates
    // are honored instead of the default mirrors.
    if (!gates.some(g => g?.layer === 'V4')) {
      const candidateGates = gates.filter(g => g?.layer === 'V3' && g.required !== false);
      gates.push(...candidateGates.map(g => ({ ...g, id: `${g.id}-target`, layer: 'V4', cwd: 'target', required: true,
        ...(g.coverage ? { coverage: { ...g.coverage, collection_gate: `${g.coverage.collection_gate}-target` } } : {}) })));
    }
    return createPlan({ id: 'run-final', revision: 1, gates, inputs: input.verification_plan?.inputs || {} });
  }
  evaluateRunPlan(run) {
    return evaluate(run.final_plan, run.final_evidence, { context: { ...run.verification_context,
      source_hashes: { ...run.verification_context.source_hashes },
      environment_fingerprints: { ...run.verification_context.environment_fingerprints } } });
  }
  // Safe owned cleanup: only workspaces registered by this run's WorkspaceManager
  // are removed, never user directories or foreign Git metadata.
  async disposeWorkspaces(runId) {
    const manager = this.workspaceManagers.get(runId);
    if (!manager) return;
    if (this.cleanups.has(runId)) return;
    this.cleanups.set(runId, null);
    try { await manager.disposeAll(); }
    catch (error) { this.ledger.event(runId, 'coact', null, 'workspace.dispose_failed', { reason: error.message }); }
    finally { this.cleanups.delete(runId); }
  }
  // Manual cleanup (browser-only; design 15.4): the local user previews and
  // removes exactly the Coact-owned disposable directories of a finished run or
  // an accepted task. cleanupPreview is a read-only digest-bound scope report;
  // cleanupWorkspaces revalidates that digest, deletes only allowlisted paths
  // through the guarded checks in cleanup.mjs, persists a per-scope receipt and
  // records a workspace.cleanup event. It never touches artifacts, baselines,
  // logs, the ledger, the original project or foreign paths, and Agents get no
  // RPC surface for it.
  cleanupPreview(runId, taskId = null) {
    const run = this.ledger.read(runId);
    if (taskId) this.task(run, taskId);
    if (this.cleanups.has(runId)) return { run_id: runId, task_id: taskId, status: 'cleaning',
      reason: '此协作正在清理临时工作区，可继续查看其他页面；清理结束后重新获取预览。',
      scopes: [], digest: null, counts: { removable: 0, absent: 0, blocked: 0 }, receipt: null };
    return previewCleanup({ engine: this, run, taskId: taskId || null });
  }
  assertNotCleaning(runId, taskId = null) {
    if (this.cleanups.has(runId) && (this.cleanups.get(runId) === null || taskId === null || this.cleanups.get(runId) === taskId))
      throw new Error('此范围正在清理临时工作区，请等待清理完成后再执行此操作');
  }
  async cleanupWorkspaces(input) {
    if (input?.confirmed !== true) throw new Error('Cleanup requires the explicit confirmed:true acknowledgement from the local page');
    const run = this.ledger.read(requireText(input?.run_id, 'run_id', 80));
    const taskId = input.task_id ? this.task(run, input.task_id).id : null;
    // Run and task cleanups overlap. Serialize them per run, while allowing
    // reads and unrelated collaborations to keep using the service.
    const key = run.id;
    if (this.cleanups.has(key)) throw new Error('This scope already has a cleanup in progress; wait for it to finish');
    this.cleanups.set(key, taskId);
    try {
      return await executeCleanup({ engine: this, run, taskId, expectedDigest: input.expected_digest });
    } finally { this.cleanups.delete(key); }
  }
  start(input, who) {
    if (who.role !== 'leader') throw new Error('Only a host leader can start a run');
    if (input.background_review === true && isKnownAgent(who.agent) && agentDefinition(who.agent).leader_only)
      throw new Error('This leader reviews in its original chat; managed background review is unavailable');
    const key = requireText(input.request_key, 'request_key', 200);
    const idem = hash(who.agent + ':' + who.session + ':' + key);
    const previous = this.ledger.duplicate(idem); if (previous) return previous;
    if (!isAbsolute(input.workspace || '')) throw new Error('workspace must be the actual absolute project directory');
    const workspace = realpathSync(input.workspace);
    if (workspace === '/' || workspace === realpathSync(this.root) || workspace.startsWith(realpathSync(this.root) + '/'))
      throw new Error('The filesystem root and Coact control data cannot be task workspaces');
    const objective = requireText(input.objective, 'objective');
    const title = input.title === undefined ? displayTitle({ objective }) : cleanTitle(input.title);
    // The default collaboration direction is registry policy: a codex leader
    // defaults to claude-code executors and vice versa; unknown ids keep the
    // previous codex fallback.
    const plan = input.tasks || [{ key: 'implementation', title, objective, executor: input.executor || defaultExecutorFor(who.agent),
      writable_paths: input.writable_paths, acceptance_criteria: input.acceptance_criteria, verification_commands: input.verification_commands || [], execution_mode: input.execution_mode }];
    const defaults = schedulingDefaults(this.root);
    const max_tasks = schedulingLimit(input.max_tasks === undefined ? defaults.max_tasks : input.max_tasks, 'max_tasks');
    const max_parallel = schedulingLimit(input.max_parallel === undefined ? defaults.max_parallel : input.max_parallel, 'max_parallel');
    if (!Array.isArray(plan) || !plan.length) throw new Error('Plan requires at least one task');
    if (max_tasks > 0 && plan.length > max_tasks) throw new Error(`Plan exceeds configured max_tasks (${max_tasks})`);
    const keys = new Set();
    const tasks = plan.map(item => {
      const id = requireText(item.key, 'task key', 80);
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || keys.has(id)) throw new Error('Task keys must be unique simple identifiers'); keys.add(id);
      const executor = requireText(item.executor, 'executor', 60);
      if (!this.adapters?.available(executor)) throw new Error(`${executor} has no verified automatic adapter; inspect capabilities first`);
      const execution_mode = selectExecutionMode(executor, item.execution_mode ?? input.execution_mode, this.adapters);
      const writable_paths = writablePaths(item.writable_paths);
      if (!Array.isArray(item.acceptance_criteria) || !item.acceptance_criteria.length) throw new Error('Each task needs acceptance_criteria');
      const criteria = item.acceptance_criteria.map(c => requireText(c, 'acceptance criterion', 2000));
      const commands = (item.verification_commands || []).map(validateCommand);
      // A task-scoped verification plan (design section 15.8) is validated and
      // saved with the task contract; task review must execute/evaluate it and
      // blocks acceptance honestly while it is unsatisfied.
      let verification_plan = null;
      if (item.verification_plan !== undefined && item.verification_plan !== null) {
        if (!item.verification_plan || typeof item.verification_plan !== 'object' || Array.isArray(item.verification_plan))
          throw new Error(`Task ${id}: verification_plan must be an object with gates`);
        verification_plan = createPlan({ id: `task-${id}`, revision: 1,
          // Task-plan gates default to the workspace they really execute in:
          // V2 evidence comes from the independent review copy ('review'),
          // every other task gate runs in the executor's task workspace.
          gates: item.verification_plan.gates.map(gate => ({ ...gate,
            ...(gate.cwd === undefined ? { cwd: gate.layer === 'V2' ? 'review' : 'task' } : {}) })),
          inputs: item.verification_plan.inputs || {} });
      }
      return { id, title: item.title === undefined ? displayTitle(item) : cleanTitle(item.title), objective: requireText(item.objective, 'task objective'), executor, execution_mode, writable_paths, criteria,
        verification_commands: commands, dependencies: item.dependencies || [], state: 'queued', round: 0,
        artifacts: [], reviews: [], reports: [], contract_revision: 1, worker: null,
        ...(verification_plan ? { verification_plan } : {}) };
    });
    for (const task of tasks) {
      if (!Array.isArray(task.dependencies) || task.dependencies.some(id => !keys.has(id) || id === task.id)) throw new Error('Invalid dependency');
      assertDisjointScopes(tasks, task.id, task.writable_paths);
    }
    const visiting = new Set(), visited = new Set();
    const visit = task => { if (visiting.has(task.id)) throw new Error('Dependency cycle'); if (visited.has(task.id)) return;
      visiting.add(task.id); task.dependencies.forEach(id => visit(tasks.find(t => t.id === id))); visiting.delete(task.id); visited.add(task.id); };
    tasks.forEach(visit);
    if (input.coverage_base !== undefined && input.coverage_base !== null && !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(input.coverage_base))
      throw new Error('coverage_base must be a full hexadecimal commit SHA of the project repository');
    const id = randomUUID(), dir = join(this.root, 'runs', id);
    const base = manifest(workspace); copySnapshot(workspace, join(dir, 'base'), base); copySnapshot(workspace, join(dir, 'staging'), base);
    const run = { id, title, workspace, objective, leader: who.agent, leader_session: who.session, created_at: now(),
      status: 'active', tasks, base, directory: dir, staging: join(dir, 'staging'), revision: 1,
      final_criteria: (input.acceptance_criteria || [objective]).map(c => requireText(c, 'acceptance criterion', 2000)),
      final_commands: (input.verification_commands || []).map(validateCommand), final_reports: [], final_evidence: [],
      delivery: input.delivery === 'patch' ? 'patch' : 'apply', background_review: input.background_review === true,
      max_reworks: Math.max(0, input.max_reworks ?? 2), max_tasks, max_parallel, coverage_base: input.coverage_base ?? null };
    const final_plan = this.buildFinalPlan(input, run.final_commands);
    if (final_plan) {
      run.final_plan = final_plan;
      // Minimal pre-integration context: every gate reports 未执行 (not_run)
      // until real evidence is recorded under the integration attempt.
      run.verification_context = { contract_revision: 1, attempt: null, source_hashes: {}, environment_fingerprints: {},
        git_base: null, executor_identity: null, leader_identity: null };
    }
    if (input.effort) { if (!['low', 'medium', 'high'].includes(input.effort)) throw new Error('Invalid effort'); run.effort = input.effort; }
    this.ledger.transaction(() => { this.ledger.create(run, idem); this.ledger.event(id, who.agent, null, 'run.created', { objective, workspace, leader_session: who.session });
      for (const task of tasks) this.ledger.event(id, who.agent, task.executor, 'task.assigned', { task_id: task.id, objective: task.objective, criteria: task.criteria }); });
    queueMicrotask(() => this.tick()); return this.ledger.read(id);
  }
  observe(input, who) {
    if (who.role !== 'leader') throw new Error('Host identity required');
    if (input.section && !input.run_id) throw new Error('run_id is required for details');
    const runs = input.run_id ? [this.ledger.read(input.run_id)] : this.ledger.list(input.workspace ? realpathSync(input.workspace) : null, 6, input.run_offset || 0);
    if (!input.run_id) return runs.slice(0, 5).map(run => ({ id: run.id, revision: run.revision, status: run.status,
      leader: run.leader, title: displayTitle(run), objective: clipText(run.objective, 200), workspace: clipText(run.workspace, 250),
      tasks_total: run.tasks.length, next_action: nextAction(run, who), events: [],
      runs_page: { offset: input.run_offset || 0, next_offset: runs.length > 5 ? (input.run_offset || 0) + 5 : null },
      details: { tool: 'coact_observe', run_id: run.id } }));
    return runs.map(run => {
      if (input.section) {
        const task = input.task_id && input.task_id !== '$run' ? this.task(run, input.task_id) : null;
        const value = input.section === 'verification' ? this.publicRun(run).summary.verification || null
          : contextValue(run, task, input.section, input, this.ledger, () => this.usage([run]));
        return { id: run.id, section: input.section, task_id: input.task_id, report_id: input.report_id,
          ...pagedValue(value, input), ...(input.section === 'events' ? { next_event_cursor: value.at(-1)?.seq || input.cursor || 0, events_more: value.length === 200 } : {}) };
      }
      return compactRun(run, this.ledger, who, input, processState);
    });
  }
  // Milliseconds since the last SUBSTANTIVE event. Transport activity, process
  // observation and policy monitoring never count. Task-scoped when a task id
  // is given: another task's progress can never refresh this one's age.
  staleSince(run, taskId) {
    const last = this.ledger.progress(run.id, taskId && taskId !== '$run' ? taskId : null);
    return Date.now() - Date.parse(last?.at || run.created_at);
  }
  usage(runs) {
    return summarizeUsage(runs.map(run => ({ ...run, usage_sessions: this.ledger.usageSessions(run.id) })));
  }
  saveUsage(runId, identity, usage) {
    const holder = { usage_sessions: this.ledger.usageSessions(runId) };
    const key = registerUsageSession(holder, identity);
    if (usage) recordUsage(holder, identity, usage);
    this.ledger.saveUsageSession(runId, key, holder.usage_sessions[key]);
  }
  publicRun(run) {
    const { base, ...publicRun } = run;
    publicRun.title = displayTitle(run);
    publicRun.tasks = run.tasks.map(({ base, ...task }) => ({ ...task, title: displayTitle(task) }));
    publicRun.usage = this.usage([run]);
    publicRun.processes = [
      ...run.tasks.flatMap(task => [task.worker, task.review_worker, task.command].filter(Boolean)
        .map(worker => ({ pid: worker.pid, role: worker.role || 'verification', task_id: task.id, state: processState(worker) }))),
      ...(run.review_worker ? [{ pid: run.review_worker.pid, role: run.review_worker.role || 'reviewer', task_id: '$run', state: processState(run.review_worker) }] : []),
      ...(run.command ? [{ pid: run.command.pid, role: run.command.role || 'verification', task_id: '$run', state: processState(run.command) }] : [])];
    const last = this.ledger.progress(run.id);
    // Wait/monitoring thresholds are coordination policy read from the
    // trusted config: how long a live task may lack substantive progress and
    // the reconcile cadence the host should poll with.
    const policy = coordinationPolicy(this.root);
    // Per-task substantive progress: every live process is judged by its OWN
    // task's last substantive event, so task B's file writes cannot hide that
    // live task A is stale, and no transport/observation activity counts.
    const stale = publicRun.processes.some(p => p.state === 'alive' && this.staleSince(run, p.task_id) >= policy.progress_stale_ms);
    // Actual per-task substantive progress: each task reports its OWN last
    // substantive event type/time, so task A's age can never be covered by
    // task B's progress, run.created or transport activity.
    const taskMonitoring = run.tasks.map(task => {
      const lastTask = this.ledger.progress(run.id, task.id);
      const at = lastTask?.at || run.created_at;
      return { task_id: task.id, state: task.state, source: lastTask?.type || 'run.created', at,
        age_ms: Math.max(0, Date.now() - Date.parse(at)) };
    });
    publicRun.monitoring = { execution_time_limit: null, poll_after_ms: policy.host_reconcile_ms, last_progress_at: last?.at || run.created_at,
      needs_check: stale, tasks: taskMonitoring,
      note: stale ? `进程仍在，其任务超过${Math.round(policy.progress_stale_ms / 60000)}分钟没有新的实质性进度记录；请查询确认，不会自动终止。` : null };
    // The actual persistent project switch, read from trusted state. A missing
    // or unreadable project is reported as unsupported, never as silently off.
    try {
      const grant = projectPermissions(run.workspace, this.root);
      publicRun.permissions = { workspace: grant.workspace, full_access: grant.full_access, revision: grant.revision, supported: true };
    } catch (error) {
      publicRun.permissions = { workspace: run.workspace, full_access: false, revision: 0, supported: false, reason: error.message };
    }
    if (run.pending_pause || (run.status === 'paused' && publicRun.processes.some(p => p.state === 'alive'))) publicRun.status = 'pausing';
    if (run.status === 'cancelled' && publicRun.processes.some(p => p.state !== 'exited')) publicRun.status = 'cancelling';
    publicRun.summary = summarizeRun(run, this.ledger.approvals(run.id), publicRun.processes, Date.now(), taskMonitoring);
    // Task verification plans are public too: every task with a configured
    // plan contributes its REAL evaluated scope (pending/failed/passed states),
    // so a task's gates are never hidden behind the run-level matrix.
    const taskScopes = run.tasks.filter(task => task.verification_plan).map(task => {
      try { return { task_id: task.id, ...this.evaluateTaskPlan(task, null, run) }; }
      catch (error) { return { task_id: task.id, evaluation_error: String(error?.message || error) }; }
    });
    if (run.final_plan || taskScopes.length) publicRun.summary.verification = summarizeVerification(run, taskScopes);
    return publicRun;
  }
  claim(cap) {
    const run = this.ledger.read(cap.run_id);
    const messages = this.ledger.messages(run.id, cap.task_id);
    if (cap.role === 'reviewer') this.reviewer(run, cap);
    if (cap.role === 'reviewer' && cap.task_id === '$run') {
      if (run.request_id !== cap.attempt || !['review_requested', 'reviewing'].includes(run.status)) throw new Error('Overall review request is no longer current');
      if (run.status === 'review_requested') { run.status = 'reviewing'; this.ledger.save(run);
        this.ledger.event(run.id, cap.agent, null, 'review.started', { task_id: '$run', request_id: run.request_id, managed: true }); }
      return compactAssignment({ run, role: 'reviewer', messages });
    }
    const task = this.task(run, cap.task_id);
    if (cap.role === 'reviewer') {
      if (task.request_id !== cap.attempt) throw new Error('Review request is no longer current');
      if (task.state === 'review_requested') { task.state = 'reviewing'; this.ledger.save(run);
        this.ledger.event(run.id, cap.agent, task.executor, 'review.started', { task_id: task.id, request_id: task.request_id, managed: true }); }
      if (task.state !== 'reviewing') throw new Error('Task is not awaiting review');
      return compactAssignment({ task, run, role: 'reviewer', messages });
    }
    if (task.attempt !== cap.attempt || !['launching', 'running'].includes(task.state) || !['active', 'attention'].includes(run.status)) throw new Error('Assignment is not active');
    if (task.state !== 'running') { task.state = 'running'; this.ledger.save(run);
      this.ledger.event(run.id, cap.agent, run.leader, 'task.claimed', { task_id: task.id, attempt_id: task.attempt }); }
    return compactAssignment({ task, run, role: 'executor', messages, files: executionMode(task) === NATIVE_EXECUTION ? [] : Object.keys(manifest(task.workspace)) });
  }
  context(cap, input) {
    this.claim(cap); // Validate the current role, assignment and request before reading anything.
    const run = this.ledger.read(cap.run_id), task = cap.task_id === '$run' ? null : this.task(run, cap.task_id);
    const target = task || run, reports = task?.reports || run.final_reports || [];
    let value;
    switch (input.section) {
      case 'contract': value = { objective: task?.objective || run.objective, criteria: task?.criteria || run.final_criteria,
        execution_mode: executionMode(task),
        writable_paths: task?.writable_paths || run.final_writable_paths, verification_commands: task?.verification_commands || run.final_commands,
        // The reviewer/executor sees the FULL gate content: every gate's layer,
        // command, cwd and requirements — not just the plan digest.
        ...(task?.verification_plan ? { verification_plan: { id: task.verification_plan.id,
          revision: task.verification_plan.revision, digest: task.verification_plan.digest,
          gates: task.verification_plan.gates, inputs: task.verification_plan.inputs } } : {}),
        contract_revision: target.contract_revision || 1 }; break;
      case 'files': value = Object.keys(manifest(cap.role === 'reviewer' && task?.review_workspace
        && task.review_request_id === task.request_id ? task.review_workspace : (task?.workspace || run.staging))); break;
      case 'messages': value = this.ledger.messages(run.id, cap.task_id); break;
      case 'reviews': value = task?.reviews || run.reviews || []; break;
      case 'reports':
        value = input.report_id ? reports.find(r => r.id === input.report_id) : reports.map(reportSummary);
        if (!value) throw new Error('Unknown verification report for this assignment'); break;
      case 'artifact': value = task?.artifacts.at(-1) || run.artifact || null; break;
      case 'approvals': value = this.ledger.approvals(run.id).filter(a => a.task_id === cap.task_id); break;
      default: throw new Error('Unknown assignment context section');
    }
    return { section: input.section, report_id: input.report_id, ...pagedValue(value, input) };
  }
  async workerVerify(cap, input) {
    if (cap.role === 'executor' && executionMode(this.task(this.ledger.read(cap.run_id), cap.task_id)) === NATIVE_EXECUTION)
      throw new Error('Use native development tools; Coact only coordinates this execution');
    return compactVerification(await this.execute(cap.run_id, cap.task_id, input, cap));
  }
  workerRun(cap) {
    this.assertNotCleaning(cap.run_id, cap.task_id);
    const run = this.ledger.read(cap.run_id), task = this.task(run, cap.task_id);
    if (cap.role !== 'executor' || cap.attempt !== task.attempt || !['active', 'attention'].includes(run.status) || task.state !== 'running') throw new Error('Execution capability is not active');
    return { run, task };
  }
  read(cap, input) {
    const { run, task } = this.workerRun(cap);
    if (executionMode(task) === NATIVE_EXECUTION) throw new Error('Use native file tools');
    if (input.files) {
      if (input.query !== undefined || input.start_line !== undefined || input.end_line !== undefined || input.offset !== undefined || input.if_digest !== undefined) throw new Error('Put file-specific options in each batch request');
      if (input.path || !Array.isArray(input.files) || !input.files.length) throw new Error('Provide path or non-empty files, not both');
      let remaining = Math.min(30000, Math.max(1, input.limit || 6000)); const files = [];
      for (const request of input.files) {
        if (remaining < 4) break;
        const file = this.read(cap, { ...request, limit: Math.min(request.limit || remaining, remaining) });
        files.push(file); remaining -= Buffer.byteLength(file.content || '') + Buffer.byteLength(JSON.stringify({ ...file, content: '' }));
      }
      return { files, next_index: files.length < input.files.length ? files.length : null,
        instruction: 'Each file has its own next_offset/digest. Continue unfinished files; next_index marks unstarted requests.' };
    }
    const path = safePath(task.workspace, input.path), text = readFileSync(path, 'utf8'), digest = hash(text);
    if (input.if_digest === digest) return { path: input.path, digest, unchanged: true };
    let offset = input.offset || 0, source = text, rangeEnd = text.length;
    if (input.start_line !== undefined || input.end_line !== undefined) {
      if (input.offset !== undefined && input.start_line !== undefined) throw new Error('Use start_line or offset, not both');
      const start = input.start_line || 1, end = input.end_line || Infinity;
      if (start < 1 || end < start) throw new Error('Invalid line range');
      const lines = text.split('\n');
      if (input.offset === undefined) offset = lines.slice(0, start - 1).reduce((n, l) => n + l.length + 1, 0);
      offset = Math.min(offset, text.length); rangeEnd = Math.min(text.length, lines.slice(0, end).join('\n').length);
      source = text.slice(0, rangeEnd);
    }
    if (input.query !== undefined) {
      if (input.start_line !== undefined || input.end_line !== undefined) throw new Error('Use query or a line range, not both');
      if (!input.query) throw new Error('query must be a non-empty literal string');
      const matches = []; let at = offset, used = 0, next = null;
      const budget = Math.min(30000, Math.max(1, input.limit || 6000));
      while ((at = text.indexOf(input.query, at)) !== -1) {
        const start = text.lastIndexOf('\n', at - 1) + 1, stop = text.indexOf('\n', at);
        const snippet = textPage(text.slice(start, stop < 0 ? text.length : stop), { limit: Math.min(600, budget) });
        const match = { offset: at, line: text.slice(0, at).split('\n').length, content: snippet.content, truncated: snippet.next_offset !== null };
        const size = Buffer.byteLength(JSON.stringify(match));
        if (matches.length && used + size > budget) { next = at; break; }
        matches.push(match); used += size; at += input.query.length;
      }
      return { path: input.path, digest, matches, next_offset: next, search: 'literal; read matching ranges for full source' };
    }
    const page = textPage(source, { ...input, offset }), { content } = page;
    // A selected range can end before EOF. The continuation stays in original
    // file coordinates so it also works as a normal offset read.
    const next = offset + content.length;
    if (next < rangeEnd) page.next_offset = next;
    this.ledger.recordRead(cap, input.path, digest, offset, content);
    this.ledger.event(run.id, cap.agent, run.leader, 'file.read', { task_id: task.id, path: input.path, offset, count: content.length });
    return { path: input.path, ...page, total: text.length, range_end: rangeEnd, digest };
  }
  workerMutation(cap, operation, action) {
    try { return action(); }
    catch (error) {
      // The service has authenticated this capability. Record only its current
      // assignment identity and a category; never copy arguments or raw errors.
      try {
        const run = this.ledger.read(cap.run_id), task = this.task(run, cap.task_id);
        if (cap.role === 'executor' && cap.agent === task.executor && cap.attempt === task.attempt) {
          const message = String(error?.message || '');
          const category = /submission summary/.test(message) ? 'summary_validation'
            : /digest|changed since/.test(message) ? 'stale_file'
            : /scope|protected|relative workspace|symlink|outside writable/.test(message) ? 'write_scope'
            : /active verification/.test(message) ? 'verification_pending'
            : /capability|attempt|assignment|not active/.test(message) ? 'assignment_state' : 'invalid_operation';
          this.ledger.event(run.id, cap.agent, run.leader, 'worker.operation_rejected', {
            task_id: task.id, attempt_id: cap.attempt, operation, reason_category: category });
        }
      } catch { /* Preserve the original rejection even if audit storage fails. */ }
      throw error;
    }
  }
  write(cap, input) {
    return this.workerMutation(cap, 'write', () => {
      const { run, task } = this.workerRun(cap);
      if (executionMode(task) === NATIVE_EXECUTION) throw new Error('Use native file tools');
      if (this.commands.has(run.id + '/' + task.id)) throw new Error('Wait for active verification before editing');
      if (Object.hasOwn(input, 'action')) {
        if (input.action !== 'delete' || Object.hasOwn(input, 'content') || Object.hasOwn(input, 'edits')) throw new Error('Deletion cannot be combined with content or edits');
        const result = deleteWorkspace(task.workspace, input.path, input.expected_digest, task.writable_paths);
        this.ledger.event(run.id, cap.agent, null, 'file.deleted', { task_id: task.id, path: input.path, ...result });
        return { path: input.path, ...result };
      }
      if (Object.hasOwn(input, 'edits')) {
        if (Object.hasOwn(input, 'content')) throw new Error('Use either content or edits, not both');
        const result = editWorkspace(task.workspace, input.path, input.edits, input.expected_digest, task.writable_paths);
        this.ledger.event(run.id, cap.agent, null, 'file.written', { task_id: task.id, path: input.path, ...result });
        return { path: input.path, saved: true, ...result };
      }
      if (Object.hasOwn(input, 'expected_digest')) throw new Error('expected_digest requires edits');
      if (typeof input.content !== 'string') throw new Error('Use a separate explicit deletion operation for deleting files; file writes require text');
      writeWorkspace(task.workspace, input.path, input.content, task.writable_paths);
      this.ledger.event(run.id, cap.agent, null, 'file.written', { task_id: task.id, path: input.path });
      return { path: input.path, saved: true };
    });
  }
  submit(cap, input) {
    return this.workerMutation(cap, 'submit', () => {
      if (typeof input.summary !== 'string' || input.summary.length > 4000)
        throw new Error(`submission summary must be at most 4000 characters (actual ${typeof input.summary === 'string' ? input.summary.length : typeof input.summary}, max 4000)`);
      const summary = requireText(input.summary, 'submission summary', 4000);
      let run = this.ledger.read(cap.run_id), task = this.task(run, cap.task_id);
      if (cap.role !== 'executor' || cap.attempt !== task.attempt) throw new Error('Wrong execution attempt');
      if (task.request_id && task.submitted_snapshot === manifestHash(manifest(task.workspace))) return { request_id: task.request_id, artifact: task.artifacts.at(-1), duplicate: true };
      ({ run, task } = this.workerRun(cap));
      if (this.commands.has(run.id + '/' + task.id)) throw new Error('Wait for active verification');
      if (executionMode(task) === NATIVE_EXECUTION) {
        if (!projectPermissions(run.workspace, this.root).full_access) throw new Error('Native execution Full access grant is no longer active');
        const source_hash = manifestHash(manifest(task.workspace));
        if (task.native_submission) {
          if (task.native_submission.source_hash !== source_hash) throw new Error('Native source changed after submission; stop work and request retry');
          return { status: 'submission_pending_exit', duplicate: true, next_action: 'Exit immediately; do not edit or start commands.' };
        }
        if (task.worker) task.worker.processes = this.observeNativeProcesses(task.worker);
        task.native_submission = { summary, source_hash, attempt: task.attempt, at: now(),
          gates: (task.verification_plan?.gates || []).filter(g => g.layer === 'V1').map(g => ({ id: g.id, command: g.command, required: g.required !== false, command_id: null, report_id: null })) };
        this.ledger.save(run);
        this.ledger.event(run.id, cap.agent, run.leader, 'submission.queued', { task_id: task.id, attempt_id: task.attempt });
        return { status: 'submission_pending_exit', next_action: 'Exit immediately; Coact will freeze the stable source after the session exits. Native self-tests are not independent reviewer evidence.' };
      }
      return this.freezeSubmission(run, task, cap, summary);
    });
  }
  freezeSubmission(run, task, cap, summary, { sourceHash, revisionEvent } = {}) {
      const artifact = freezeArtifact(task.workspace, task.base, join(run.directory, 'artifacts', task.id, randomUUID()), task.writable_paths, sourceHash);
      const request = randomUUID();
      this.ledger.transaction(() => {
        task.artifacts.push({ ...artifact, version: task.artifacts.length + 1, contract_revision: task.contract_revision, criteria: [...task.criteria], request_id: request, summary });
        task.request_id = request; task.submitted_snapshot = artifact.source_hash; task.state = 'review_requested';
        this.ledger.save(run); this.ledger.cancelApprovals(run.id, task.id);
        if (revisionEvent) this.ledger.event(run.id, revisionEvent.actor, task.executor, 'task.contract_changed', revisionEvent.payload);
        this.ledger.event(run.id, cap.agent, run.leader, 'artifact.submitted', { task_id: task.id, artifact_hash: artifact.digest, version: task.artifacts.length });
        this.ledger.event(run.id, cap.agent, run.leader, 'review.requested', { task_id: task.id, request_id: request, artifact_hash: artifact.digest, summary, delivery: 'queued' });
      });
      queueMicrotask(() => this.tick()); return { request_id: request, artifact_hash: artifact.digest, status: 'review_requested' };
  }
  async execute(runId, taskId, input, who, integration = false, gate = null, cwdOverride = null) {
    this.assertNotCleaning(runId, taskId === '$run' ? null : taskId || null);
    if (taskId === '$run') taskId = undefined;
    let run = this.ledger.read(runId), task = taskId ? this.task(run, taskId) : null;
    if (who.role === 'executor') {
      const current = this.workerRun(who); run = current.run; task = current.task;
    } else if (who.role === 'reviewer') {
      this.reviewer(run, who);
      if (who.run_id !== runId || who.task_id !== (taskId || '$run') || (task ? task.request_id !== who.attempt || task.state !== 'reviewing' : run.request_id !== who.attempt || run.status !== 'reviewing')) throw new Error('Wrong review capability');
    } else this.leader(run, who);
    if (run.status === 'paused' || TERMINAL.has(run.status)) throw new Error('Run is not active');
    const key = runId + '/' + (taskId || '$run');
    this.collectCommand(key); run = this.ledger.read(runId); task = taskId ? this.task(run, taskId) : null;
    const reports = task ? task.reports : run.final_reports;
    const active = task ? task.command : run.command;
    if (input.command_id) {
      const report = reports.find(r => r.command_id === input.command_id);
      if (report) return { ...report, status: 'completed' };
      if (active?.id === input.command_id) return { command_id: active.id, status: 'running', executed: true, poll_after_ms: 5000 };
      throw new Error('Unknown command for this assignment');
    }
    let cwd;
    // cwdOverride is engine-internal only (the run-level V0 preflight runs
    // against the run's frozen input copy); callers can never pass a cwd.
    if (cwdOverride) cwd = cwdOverride;
    else if (task) cwd = who.role !== 'executor' && task.review_workspace && task.review_request_id === task.request_id
      // Reviewers (and the leader reviewing) verify the FROZEN submission on
      // its own independent review copy — never the executor's live workspace.
      ? task.review_workspace : task.workspace;
    else if (integration) {
      const state = run.integration || {};
      cwd = state.phase === 'baseline' ? join(run.directory, 'base')
        : state.phase === 'target' ? state.target : state.candidate || state.check || run.staging;
    } else cwd = run.staging;
    const argv = validateCommand(input.command);
    // The evidence identity is the ACTUAL authorized session executing the
    // command; it is never re-labeled into another role to satisfy a layer.
    const identity = { role: who.role, agent: who.agent, session: who.session || who.attempt };
    const requestScope = hash(JSON.stringify({ identity, attempt: task?.attempt || run.request_id, key: input.request_key }));
    if (input.request_key) {
      const previous = reports.find(r => r.request_scope === requestScope);
      if (previous) {
        // requested_network is the ORIGINAL request (saved by collectCommand);
        // the effective network of a native run must never shadow it.
        if (JSON.stringify(previous.argv) !== JSON.stringify(argv) || (previous.requested_network ?? previous.network) !== (input.network === true)) throw new Error('request_key was used for a different command');
        return { ...previous, status: 'completed', duplicate: true };
      }
      if (active?.request_scope === requestScope) {
        if (JSON.stringify(active.operation.command) !== JSON.stringify(argv) || active.operation.network !== (input.network === true)) throw new Error('request_key was used for a different command');
        return { command_id: active.id, status: 'running', executed: true, poll_after_ms: 5000, duplicate: true };
      }
    }
    if (this.commands.has(key)) throw new Error('Another command is already active; query its command_id instead of starting another');
    const submitted = task?.submitted_snapshot || run.submitted_snapshot;
    if (!integration && who.role !== 'executor' && submitted && manifestHash(manifest(cwd)) !== submitted) throw new Error('Verification workspace no longer matches the immutable submission');
    if (run.status === 'integrating' && !integration) throw new Error('Integration validation is already in progress; observe its result');
    // A task-scoped verification plan binds its gate at command START: the
    // exact argv, the acting role allowed for the layer and the workspace the
    // command really runs in. Duplicate-argv gates consume executions by
    // binding each new execution to the gate with the fewest bound reports, so
    // a repeated command always needs a second real execution.
    const planGate = !gate && task?.verification_plan ? this.matchTaskPlanGate(run, task, argv, who, cwd) : null;
    const gateSpec = gate || planGate;
    // The plan identity a gate is bound under is frozen at command START:
    // collection and evaluation read this snapshot, so a plan revised while
    // the command runs can never re-brand the finished report as evidence
    // for the current plan.
    const planIdentity = planGate ? { id: task.verification_plan.id, revision: task.verification_plan.revision,
        digest: task.verification_plan.digest }
      : gate && run.final_plan ? { id: run.final_plan.id, revision: run.final_plan.revision, digest: run.final_plan.digest }
      : null;
    // The review this verification serves is bound at START: the exact request,
    // artifact version and frozen source. A check that started under an older
    // request or version keeps that binding even when it only completes after
    // a takeover or a new submission, so a late completion can never be
    // re-branded as a new result of the current review.
    const reviewTarget = task ? task.request_id ? task : null : run.request_id ? run : null;
    const reviewArtifact = reviewTarget ? (task ? task.artifacts.at(-1) : run.artifact) : null;
    const reviewBinding = submitted && who.role !== 'executor' && reviewArtifact
      ? { request_id: reviewTarget.request_id, artifact_hash: reviewArtifact.digest, source_hash: submitted } : null;
    const operation = { agent: who.agent, task_id: taskId || '$run', attempt: task?.attempt || run.request_id,
      contract_revision: task?.contract_revision || run.contract_revision || 1,
      workspace_hash: manifestHash(manifest(cwd)), cwd, command: argv, network: input.network === true, request_key: input.request_key || 'first',
      network_scope: input.network === true ? 'external destinations inside task sandbox; host loopback blocked' : 'none',
      workspace_key: this.workspaceKeyFor(run, cwd, task),
      ...(reviewBinding ? { review_binding: reviewBinding } : {}),
      ...(gateSpec ? { verification_gate: gateSpec.id, verification_layer: gateSpec.layer,
        ...(planIdentity ? { verification_plan: planIdentity } : {}), gate_contract: gateSpec } : {}) };
    // The real project Full access switch is read from trusted state BEFORE
    // the settings and network authorization guards, immediately before every
    // command. It is never derived from developmentSettings.host_permissions,
    // policy receipts, old approval receipts, worker input or caller options.
    const grant = projectPermissions(run.workspace, this.root);
    const hostPermissions = grant.full_access ? { workspace: run.workspace, full_access: true, revision: grant.revision } : null;
    if (!hostPermissions) {
      // Read the RAW recipe before normalization: a trusted-native recipe is
      // by definition full access, so while the switch is OFF it is refused
      // with the switch's own decision — the stale prepared grant never
      // bypasses the switch and never masquerades as a malformed-policy error.
      const raw = rawDevelopmentEntry(run.workspace, this.root);
      if (raw?.execution_policy?.backend === 'trusted-native')
        throw new Error('Project Full access is currently disabled; the prepared trusted-native environment cannot execute. Re-enable the switch or reprepare a controlled environment — the stale prepared grant never bypasses the switch.');
    }
    // The CURRENT grant travels with the settings read (the environment module
    // accepts an optional {fullAccess}); the two-argument signature ignores it.
    const settings = developmentSettings(run.workspace, this.root, { fullAccess: grant.full_access });
    // One switch: while Full access is ON, network commands run without an
    // extra per-command approval, so the offline-recipe rule only governs
    // commands while the switch is off.
    if (!hostPermissions && settings && operation.network) throw new Error('Configured development validation is offline; prepare dependencies separately rather than approving a different test environment');
    if (!hostPermissions && settings?.execution_policy?.backend === 'trusted-native')
      throw new Error('Project Full access is currently disabled; the prepared trusted-native environment cannot execute. Re-enable the switch or reprepare a controlled environment — the stale prepared grant never bypasses the switch.');
    if (operation.network && !hostPermissions) {
      if (task?.network_denied) throw new Error('User denied network execution for this task');
      if (!input.approval_id) {
        const approval = this.ledger.requestApproval(runId, taskId || '$run', operation);
        if (!approval.used && approval.status === 'pending') this.onApproval?.(runId);
        return approval.used ? { executed: false, already_executed: true, approval_id: approval.id } : { approval_required: approval, executed: false };
      }
      this.ledger.consume(input.approval_id, operation);
    }
    const verificationScope = hash(JSON.stringify({ task: taskId || '$run', phase: integration ? 'integration' : who.role,
      identity, attempt: who.role === 'executor' ? task.attempt : task?.request_id || run.request_id || task?.attempt,
      contract_revision: operation.contract_revision }));
    const requestedGitBase = task ? run.workspace_baseline?.coverage_base
      : run.verification_context?.git_base?.commit || run.workspace_baseline?.coverage_base;
    const environment = prepareDevelopment({ project: run.workspace, workspace: cwd,
      directory: join(run.directory, 'verification-environments', verificationScope), settings, scope: verificationScope,
      hostPermissions, gitBase:requestedGitBase });
    if (gateSpec?.requires_diff_base && environment?.git_baseline
        && environment.git_baseline.commit !== requestedGitBase)
      throw new Error('Prepared verifier Git baseline differs from the requested coverage base; reprepare the matching baseline before validation');
    // Full access without a prepared development recipe: the engine itself is
    // the trusted source of the native policy intent, so the switch never
    // depends on an installed pnpm or a prepared environment. With a prepared
    // recipe the CURRENT actual grant still selects the backend — the copied
    // dependencies, prepared pnpm and outputs are preserved — while a stale
    // prepared native environment can never execute while the switch is off
    // (the guard above refuses it instead of silently downgrading).
    const nativeBackend = Boolean(hostPermissions);
    const nativePolicy = nativeBackend ? { version: 1, backend: 'trusted-native', network: true } : null;
    // Record the actual execution backend and permission revision honestly.
    operation.backend = nativeBackend ? 'trusted-native' : 'controlled-sandbox';
    operation.permission_revision = grant.revision;
    // The real working directory the command runs in (the prepared copy when
    // one exists) — expected-report provenance is collected from there.
    operation.execution_cwd = environment?.workspace || cwd;
    // The prepared-environment identity travels with the intent: collection
    // and evaluation bind the report to the environment scope the command
    // really ran in, never to one re-derived after the fact.
    operation.environment_scope = verificationScope;
    // Expected-report provenance: BEFORE the producing command starts, remove
    // the gate's own previous outputs from the engine-owned verification copy
    // (never the user's project directory — command cwds are always owned
    // copies) and snapshot the pre-state. Every path is lstat-checked segment
    // by segment: symlinks and non-regular files are recorded but NEVER read
    // (a link's target may lie outside the owned copy), a blocked path aborts
    // an owned launch before the command could write through it, and the
    // cleanup is verified to have actually removed the path. Collection
    // afterwards accepts only files THIS execution actually produced: a
    // cleaned path must simply exist; an uncleaned path must differ from its
    // pre-start content, so a command that exits zero without regenerating
    // its report stays blocked.
    if (gateSpec?.expected_reports?.length) {
      const base = operation.execution_cwd;
      const owned = Boolean(environment) || integration === true
        || (task !== null && cwd === task.review_workspace) || (task !== null && cwd === task.workspace);
      operation.expected_reports = gateSpec.expected_reports.map(spec => {
        const entry = { path: spec.path, type: spec.type, existed: false, digest: null, cleaned: false };
        const found = inspectExpectedReportPath(base, spec.path);
        if (found.state === 'file') { entry.existed = true; entry.digest = hash(readRegularFileBytes(found.file)); }
        else if (found.state === 'symlink') { entry.existed = true; entry.kind = 'symlink'; }
        else if (found.state !== 'absent') entry.error = found.reason;
        if (owned && found.state === 'blocked')
          throw new Error(`Expected report path is not safely cleanable inside the owned verification copy; refusing to launch: ${found.reason}`);
        if (owned) {
          try { this.clearExpectedReports(base, [spec]); entry.cleaned = true; }
          catch (error) { entry.error = error.message; }
        }
        return entry;
      });
    }
    if (!nativeBackend && !sandboxAvailable(cwd)) throw new Error('Command execution requires the verified platform sandbox');
    const usePnpm = environment?.pnpm && (argv[0] === 'pnpm' || (isAbsolute(argv[0]) && realpathSync(argv[0]) === settings?.pnpm));
    const executionArgv = usePnpm ? [environment.pnpm, ...argv.slice(1)] : argv;
    const intent = { id: randomUUID(), operation, identity, request_scope: input.request_key ? requestScope : null, started_at: now(), pid: null };
    intent.directory = join(run.directory, 'commands', intent.id);
    mkdirSync(intent.directory, { recursive: true, mode: 0o700 });
    const workerInput = { cwd: environment?.workspace || cwd, argv: executionArgv, original_argv: argv, environment, options: {
      network: operation.network, writablePaths: environment ? environment.outputs : who.role === 'executor' ? task.writable_paths.map(scopeRoot) : [],
      readOnlyPaths: environment?.read_only_paths || [], extraPath: environment?.pnpm ? [dirname(environment.pnpm)] : [] },
      // The engine pins the canonical project and the CURRENT permission grant
      // for every command; a worker, project file or caller option can never
      // supply them.
      project: run.workspace, ...(hostPermissions ? { host_permissions: hostPermissions } : {}),
      ...(nativePolicy ? { policy: nativePolicy } : {}) };
    writeFileSync(join(intent.directory, 'input.json'), JSON.stringify(workerInput), { mode: 0o600, flag: 'wx' });
    if (task) task.command = intent; else run.command = intent;
    this.ledger.save(run); this.commands.set(key, intent);
    this.ledger.event(runId, who.agent, null, 'verification.started', { task_id: taskId, command_id: intent.id, command: argv, reviewer: who.role !== 'executor' });
    let child;
    try {
      if (nativePolicy) writeFileSync(join(intent.directory, 'full-access-runner.mjs'), fullAccessRunnerSource(), { mode: 0o700, flag: 'wx' });
      child = spawn(process.execPath, nativePolicy ? [join(intent.directory, 'full-access-runner.mjs'), intent.directory]
        : [join(APP_ROOT, 'src/runtime/command-worker.mjs'), intent.directory],
        { detached: true, stdio: 'ignore', env: { ...process.env, COACT_DATA_DIR: this.root } });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
      run = this.ledger.read(runId); task = taskId ? this.task(run, taskId) : null;
      const handle = { ...intent, pid: child.pid, stamp: processStamp(child.pid) };
      if (task) task.command = handle; else run.command = handle;
      this.ledger.save(run); this.commands.set(key, handle);
    } catch (error) {
      this.commands.delete(key); run = this.ledger.read(runId);
      if (taskId) this.task(run, taskId).command = null; else run.command = null;
      run.last_error = error.message; this.ledger.save(run); throw error;
    }
    // This is a response wait, never an execution deadline. Long work is queried by ID.
    const respondBy = Date.now() + Math.min(1000, Math.max(0, input.wait_ms ?? 1000));
    do {
      const report = this.collectCommand(key);
      if (report) return { ...report, status: 'completed' };
      if (Date.now() >= respondBy) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (true);
    return { command_id: intent.id, status: 'running', executed: true, poll_after_ms: 5000 };
  }
  // Remove one expected-report path from an engine-owned verification copy so
  // only files the upcoming execution creates can be collected later. A
  // symlinked path component must never carry the deletion outside the owned
  // copy, and the path itself is removed as a link, never followed.
  clearExpectedReports(base, specs) {
    for (const spec of specs) {
      // Segment-wise lstat before deleting: a symlinked component must never
      // carry the deletion outside the owned copy, only THIS gate's own report
      // file (or the link itself) is removed — never a directory tree — and
      // the removal is verified to have actually happened. A missing path is
      // success: the command's output parent may legitimately not exist yet.
      const found = inspectExpectedReportPath(base, spec.path);
      if (found.state === 'blocked' || found.state === 'other')
        throw new Error(`expected report cleanup refused: ${found.reason}`);
      if (found.state === 'absent') continue;
      unlinkSync(found.file);
      if (inspectExpectedReportPath(base, spec.path).state !== 'absent')
        throw new Error(`expected report cleanup did not remove: ${spec.path}`);
    }
  }
  // Bind a task verification_plan gate to a command at START: exact argv, the
  // acting role allowed for the layer (V1 executor, V2 independent reviewer,
  // V0/V3/V4 the designated leader) and the workspace the command really runs
  // in. Duplicate-argv gates each need their own execution: every new
  // execution binds to the matching gate with the fewest bound reports.
  matchTaskPlanGate(run, task, argv, who, cwd) {
    const roleAllowed = layer => layer === 'V1' ? who.role === 'executor'
      : layer === 'V2' ? who.role === 'reviewer' || who.role === 'leader'
      : who.role === 'leader';
    const workspaceKey = this.workspaceKeyFor(run, cwd, task);
    const candidates = task.verification_plan.gates.filter(gate =>
      JSON.stringify(gate.command) === JSON.stringify(argv) && roleAllowed(gate.layer)
      && (gate.cwd === workspaceKey || gate.cwd === cwd));
    if (!candidates.length) return null;
    const boundCount = id => task.reports.filter(r => r.gate_evidence?.gate_id === id).length;
    return candidates.reduce((best, gate) => boundCount(gate.id) < boundCount(best.id) ? gate : best);
  }
  collectCommand(key) {
    const command = this.commands.get(key); if (!command?.directory) return null;
    const resultFile = join(command.directory, 'result.json'); if (!existsSync(resultFile)) return null;
    const report = JSON.parse(readFileSync(resultFile, 'utf8'));
    const [runId, taskId] = key.split('/'), run = this.ledger.read(runId), task = taskId === '$run' ? null : this.task(run, taskId);
    if ((task ? task.command : run.command)?.id !== command.id) return null;
    const record = { id: randomUUID(), command_id: command.id, request_scope: command.request_scope, at: now(), ...report,
      identity: command.identity, contract_revision: command.operation.contract_revision, input_hash: command.operation.workspace_hash,
      // The start-bound review identity travels with the collected report: a
      // late completion is only a new result of the review the command was
      // actually started for, never of whichever review is current at collect
      // time.
      ...(command.operation.review_binding ? { review_request_id: command.operation.review_binding.request_id,
        artifact_hash: command.operation.review_binding.artifact_hash,
        source_hash: command.operation.review_binding.source_hash } : {}),
      backend: command.operation.backend || null, permission_revision: command.operation.permission_revision ?? null,
      requested_network: command.operation.network === true,
      // Trusted environment identity bound at command START (operation), not
      // reverse-minted from the report: source hashes stay input bindings.
      environment_fingerprint: hash(JSON.stringify({ backend: command.operation.backend || 'controlled-sandbox',
        permission_revision: command.operation.permission_revision ?? null, workspace_key: command.operation.workspace_key ?? null,
        verification_environment: report.verification_environment ?? null, sandbox: report.sandbox ?? null })),
      result_hash: manifestHash(manifest(command.operation.cwd)),
      ...(command.operation.workspace_key ? { workspace_key: command.operation.workspace_key, cwd: command.operation.cwd } : {}) };
    // Real command artifacts (coverage / expected reports) are collected ONLY
    // from files THIS execution actually produced: the engine removed the
    // gate's own previous outputs from the owned verification copy before the
    // command started (cleaned), so a collected path must simply exist now;
    // a path that could not be cleaned must at least differ from its pre-start
    // content. Missing, unprovable-fresh or unreadable reports are recorded as
    // collection issues and block the gate — file existence alone never
    // completes it. Every collected file is preserved as an immutable copy
    // under the command directory, digested and bound to the producing report.
    // The FULL gate contract frozen in the intent at command START governs
    // collection and certification — expected-report paths can never be
    // re-interpreted against a plan revised while the command ran. There is
    // deliberately NO fallback to the current plan: a legacy or recovered
    // command whose operation lost its start-bound gate/plan snapshot keeps
    // its raw result and logs, but certifies NO gate and produces no
    // gate/final evidence — the gate requires a fresh execution whose own
    // binding is frozen at its start. Re-minting bindings from the current
    // plan at collection time is exactly the replay this engine refuses.
    const gateSpec = command.operation.gate_contract || null;
    const artifacts = []; const collectionIssues = [];
    for (const spec of gateSpec?.expected_reports || []) {
      const base = command.operation.execution_cwd || command.operation.cwd;
      const pre = (command.operation.expected_reports || []).find(item => item.path === spec.path);
      try {
        if (pre?.error) throw new Error(`pre-start cleanup failed (${pre.error}); freshness cannot be established`);
        // Segment-wise lstat: symlinked, non-regular or out-of-copy report
        // paths are refused unread — the engine never reads or copies a
        // target outside its own verification copy.
        const found = inspectExpectedReportPath(base, spec.path);
        if (found.state !== 'file')
          throw new Error(found.reason || (pre?.cleaned
            ? 'cleaned before the command and never regenerated'
            : 'report file is missing'));
        const bytes = readRegularFileBytes(found.file);
        const digest = hash(bytes);
        if (pre && pre.cleaned === false && pre.existed && pre.digest === digest) {
          collectionIssues.push(`stale_expected_report:${spec.path}: existed before the command with identical content; freshness cannot be proven`);
          continue;
        }
        const copy = join(command.directory, 'expected-reports', `${artifacts.length}-${spec.path.split('/').join('__')}`);
        mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
        // The digest and the preserved evidence copy come from the SAME read
        // bytes — the report file is never read a second time.
        writeFileSync(copy, bytes, { mode: 0o600 });
        artifacts.push({ path: spec.path, type: spec.type, digest, report_id: record.id });
      } catch (error) { collectionIssues.push(`missing_expected_report:${spec.path}: ${error.message}`); }
    }
    if (gateSpec?.required_scenarios?.length) {
      try { record.scenario_results = collectScenarioResults(command.directory, artifacts, record.id); }
      catch (error) { record.scenario_report_error = error.message; record.scenario_results = []; }
    }
    if (gateSpec?.expected_reports?.length)
      record.expected_report_collection = { expected: gateSpec.expected_reports.length, collected: artifacts.length,
        ...(collectionIssues.length ? { issues: collectionIssues } : {}) };
    const startedPlan = command.operation.verification_plan || null;
    if (!task && command.operation.verification_gate && (!command.operation.gate_contract || !startedPlan)) {
      // A run-level command without its complete start-bound gate/plan
      // snapshot (a legacy persisted intent) certifies nothing: the raw
      // result is preserved, and the gate requires a fresh execution under
      // the current plan instead of being re-signed at collection time.
      record.uncertified_command = { gate_id: command.operation.verification_gate,
        reason: 'start-bound gate/plan snapshot missing; this execution cannot certify any gate and must be re-run' };
    } else if (!task && run.final_plan && run.verification_context && command.operation.verification_gate) {
      // Bind the authentic stored report to its plan gate, contract revision,
      // candidate/target source hash and the integration attempt. The engine
      // adapts the stored report to the trusted identities it executed with;
      // the evaluator still fails closed on any binding mismatch.
      const layer = command.operation.verification_layer;
      const gate = run.final_plan.gates.find(g => g.id === command.operation.verification_gate);
      // Run-level gates obey the same frozen-binding principle: the plan
      // identity stamped on the evidence is the one the command STARTED
      // under, never whatever plan happens to be current at collection time.
      const binding = { plan_revision: startedPlan.revision, plan_digest: startedPlan.digest,
        contract_revision: run.verification_context.contract_revision,
        source_hash: command.operation.workspace_hash, result_hash: record.result_hash,
        environment_fingerprint: record.sandbox_profile_hash || record.sandbox || 'coact-command-backend',
        attempt: run.verification_context.attempt,
        // The diff-coverage base is the ACTUAL trusted coverage_base commit.
        ...(run.verification_context.git_base?.commit ? { diff_base_commit: run.verification_context.git_base.commit } : {}) };
      try {
        run.final_evidence.push(recordEvidence({ gate_id: command.operation.verification_gate, report: record, binding,
          ...(artifacts.length ? { artifacts } : {}),
          ...(gate?.coverage ? { coverage: { collection_gate_id: gate.coverage.collection_gate } } : {}) }));
        run.verification_context.source_hashes[layer] = binding.source_hash;
        run.verification_context.environment_fingerprints[layer] = binding.environment_fingerprint;
      } catch (error) { run.last_error = `Verification evidence was rejected for gate ${command.operation.verification_gate}: ${error.message}`; }
    }
    const startedTaskPlan = command.operation.verification_plan || null;
    if (task && task.verification_plan && gateSpec && startedTaskPlan) {
      // Task-plan gate evidence is frozen at COLLECTION time from the
      // START-bound operation snapshot: plan revision/digest, contract
      // revision, the source the command actually started on, the real
      // attempt, the environment identity and the run's actual coverage-base
      // commit. There is deliberately no fallback to the CURRENT plan — a
      // legacy or recovered command without its snapshot certifies no gate
      // (marked uncertified below) and the gate requires a fresh execution.
      // Review and public summary only verify these original bindings — they
      // are never re-minted from the current state at acceptance time.
      record.gate_evidence = { gate_id: gateSpec.id, artifacts,
        plan_id: startedTaskPlan.id,
        plan_revision: startedTaskPlan.revision,
        plan_digest: startedTaskPlan.digest,
        contract_revision: command.operation.contract_revision,
        source_hash: command.operation.workspace_hash, result_hash: record.result_hash,
        environment_fingerprint: record.environment_fingerprint,
        environment_scope: command.operation.environment_scope ?? null,
        attempt: command.operation.attempt || null,
        ...(run.workspace_baseline && !run.workspace_baseline.failed && run.workspace_baseline.coverage_base
          ? { diff_base_commit: run.workspace_baseline.coverage_base } : {}) };
    } else if (task && command.operation.verification_gate && !record.gate_evidence && !record.uncertified_command) {
      record.uncertified_command = { gate_id: command.operation.verification_gate,
        reason: 'start-bound gate/plan snapshot missing; this execution cannot certify any gate and must be re-run' };
    }
    if (task) { task.command = null; task.reports.push(record);
      if (task.resume_after_command && run.status !== 'cancelled') {
        delete task.resume_after_command; task.state = 'queued'; run.status = 'active'; this.ledger.revoke(runId, task.id);
      }
    } else { run.command = null; run.final_reports.push(record); }
    this.ledger.save(run); this.commands.delete(key);
    this.ledger.event(runId, command.identity.agent, run.leader, 'verification.completed',
      { task_id: taskId, command_id: command.id, evidence_id: record.id, code: record.code, cancelled: run.status === 'cancelled' });
    if (run.pending_pause) queueMicrotask(() => this.control({ run_id: runId, action: 'pause' },
      { role: 'leader', agent: run.leader, session: run.leader_session }).catch(() => {}));
    return record;
  }
  artifact(input, who) {
    if (input.task_id === '$run') input = { ...input, task_id: undefined };
    const run = this.ledger.read(input.run_id), task = input.task_id ? this.task(run, input.task_id) : null;
    if (who.role === 'reviewer') this.reviewer(run, who);
    if (who.role !== 'leader' && !(who.role === 'reviewer' && who.run_id === run.id && who.task_id === (task?.id || '$run') && who.attempt === (task?.request_id || run.request_id)))
      throw new Error('Artifact access is not allowed');
    const history = task ? task.artifacts : run.artifacts_history || (run.artifact ? [run.artifact] : []);
    const artifact = input.artifact_hash ? history.find(a => a.digest === input.artifact_hash) : input.version ? history.find(a => a.version === input.version) : task ? task.artifacts.at(-1) : run.artifact;
    if (!artifact) throw new Error('No submitted artifact');
    const disk = readArtifact(artifact);
    if (input.path) {
      const item = disk.delta.find(d => d.path === relativePath(input.path));
      if (!item) throw new Error('Path is not part of the submitted artifact');
      if (!item.after) return { path: item.path, deleted: true, artifact_hash: artifact.digest };
      const data = readFileSync(safePath(join(artifact.directory, 'files'), item.path), 'utf8');
      return { path: item.path, ...textPage(data, input), file_hash: item.after.hash, artifact_hash: artifact.digest };
    }
    return { ...artifact, request_id: artifact.request_id || task?.request_id || run.request_id, criteria: artifact.criteria || task?.criteria || run.final_criteria,
      verification_commands: task?.verification_commands || run.final_commands,
      reports: (task?.reports || run.final_reports).map(reportSummary), reviews: task?.reviews || run.reviews || [] };
  }
  // Thin delegate: the review/acceptance contract — begin receipts and
  // takeover, independent evidence rules, rework handling, acceptance
  // application and the reviewer's independent workspace — lives in review.mjs.
  // `this` is passed explicitly so the extracted code keeps operating through
  // the engine's own methods and ledger.
  async review(input, who) {
    return recordReview(this, input, who);
  }
  // Trusted task-plan binding context: built from the CURRENT task/ledger
  // state (contract revision, attempt, frozen submission hash, recorded review
  // session), NEVER reverse-minted from whichever report gets selected. V0
  // binds the task's frozen input (its baseline); every other layer binds the
  // submitted snapshot the review is deciding on.
  taskPlanContext(run, task) {
    const plan = task.verification_plan;
    const submitted = task.submitted_snapshot
      || (task.workspace && existsSync(task.workspace) ? manifestHash(manifest(task.workspace)) : null);
    const baseline = task.base ? manifestHash(task.base) : submitted;
    const layers = [...new Set(plan.gates.map(g => g.layer))];
    const latestReview = (task.reviews || []).at(-1)?.reviewer || null;
    return { contract_revision: task.contract_revision || 1, attempt: task.attempt,
      source_hashes: Object.fromEntries(layers.map(layer => [layer, layer === 'V0' ? baseline : (submitted || 'pending')])),
      environment_fingerprints: {},
      // The diff base for task gates is the run's ACTUAL trusted coverage_base
      // commit captured at start — never absent when a real baseline exists.
      git_base: run.workspace_baseline && !run.workspace_baseline.failed && run.workspace_baseline.coverage_base
        ? { commit: run.workspace_baseline.coverage_base, trustworthy: true } : null,
      executor_identity: { role: 'executor', agent: task.executor, session: task.attempt },
      reviewer_identity: latestReview ? { agent: latestReview.agent, session: latestReview.session }
        : { agent: run.leader, session: task.request_id || run.leader_session },
      leader_identity: { role: 'leader', agent: run.leader, session: run.leader_session } };
  }
  // Task-scoped verification plan (V0–V4 gates configured for THIS task): the
  // plan is saved at start and evaluated here against the task's REAL recorded
  // reports. A report counts only when its actual role, session, contract
  // revision and argv match the gate's trusted binding — a leader command is
  // never re-labeled into an old executor attempt, and a failed report from an
  // earlier round never shadows a valid retest (the LATEST fully matching
  // report is the evidence). Every report identity is consumed at most once,
  // and the evaluator fails closed on stale source/environment/attempt
  // bindings. An unsatisfied plan blocks acceptance.
  evaluateTaskPlan(task, who, run) {
    const plan = task.verification_plan;
    const context = this.taskPlanContext(run, task);
    // The ACTUAL accepting session is the trusted reviewer identity when a
    // review decision is being recorded; summaries fall back to the recorded
    // review session (taskPlanContext).
    if (who) context.reviewer_identity = { agent: who.agent, session: who.session || who.attempt };
    const evidence = [];
    const used = new Set();
    for (const gate of plan.gates) {
      const roles = gate.layer === 'V1' ? ['executor'] : gate.layer === 'V2' ? ['reviewer', 'leader'] : ['leader'];
      const sessions = gate.layer === 'V1' ? [task.attempt]
        : gate.layer === 'V2' ? [context.reviewer_identity.session]
        : [run.leader_session];
      // Only reports bound to THIS gate at command start can be its evidence:
      // a report without a frozen gate binding (legacy records, hand-written
      // unit fixtures) or bound to a different duplicate-argv gate is never
      // re-signed with the current plan — satisfying the gate requires a
      // fresh execution whose own binding is frozen at its start.
      const report = task.reports.filter(r => !used.has(r.id)
        && r.gate_evidence?.gate_id === gate.id
        && (!r.gate_evidence?.plan_id || r.gate_evidence.plan_id === plan.id)
        && JSON.stringify(r.argv) === JSON.stringify(gate.command)
        && roles.includes(r.identity?.role) && sessions.includes(r.identity?.session)
        && (r.contract_revision ?? 1) === (task.contract_revision || 1)).at(-1);
      if (!report) continue; // the evaluator reports missing_evidence, never a vacuous pass
      used.add(report.id);
      context.environment_fingerprints[gate.layer] = report.environment_fingerprint
        || report.sandbox_profile_hash || report.sandbox || 'coact-command-backend';
      // Provenance frozen at COLLECTION time (plan revision/digest, contract,
      // source, attempt, environment, diff base) is verified as-is against
      // the CURRENT plan — never re-issued from the current state at
      // acceptance time. A plan revised while the command ran therefore
      // surfaces as stale_plan_revision/stale_plan_digest and blocks the
      // gate: old records and unit fixtures are never re-signed.
      const frozen = report.gate_evidence;
      const binding = { plan_revision: frozen.plan_revision, plan_digest: frozen.plan_digest,
        contract_revision: frozen.contract_revision, source_hash: frozen.source_hash,
        result_hash: frozen.result_hash, environment_fingerprint: frozen.environment_fingerprint,
        attempt: frozen.attempt, ...(frozen.diff_base_commit !== undefined ? { diff_base_commit: frozen.diff_base_commit } : {}) };
      evidence.push(recordEvidence({ gate_id: gate.id, report, binding,
        ...(frozen?.artifacts?.length ? { artifacts: frozen.artifacts } : {}),
        ...(gate.coverage ? { coverage: { collection_gate_id: gate.coverage.collection_gate } } : {}) }));
    }
    return evaluate(plan, evidence, { context });
  }
  async integrate(id, resume = false) {
    let run = this.ledger.read(id); run.status = 'integrating';
    run.integration_intent = { artifact_hash: run.artifact.digest, at: now() }; this.ledger.save(run);
    this.ledger.event(id, 'coact', run.leader, 'integration.started', run.integration_intent);
    try {
      if (run.final_plan) {
        // Gated integration: the candidate is verified (V0 baseline, then V3
        // combined-candidate gates) BEFORE any target write; only a complete
        // candidate phase reaches applyArtifact, and V4 re-verifies a fresh
        // copy of the actual applied target before completion.
        await this.ensureBaseline(run);
        const suffix = run.integration_intent.at.replace(/[^a-zA-Z0-9_-]/g, '-');
        let candidate = join(run.directory, 'candidate-' + suffix);
        const manager = this.workspaceManager(run);
        try {
          if (run.workspace_baseline && !run.workspace_baseline.failed) {
            const reference = await manager.createIntegrationWorkspace(run.workspace_baseline.baseline_id,
              { id: ('candidate-' + suffix).slice(0, 80), artifacts: [run.artifact] });
            candidate = reference.workspace; // baseline input + the combined artifact, freshly built by the WorkspaceManager
          } else copySnapshot(run.staging, candidate);
        } catch (error) {
          copySnapshot(run.staging, candidate);
          this.ledger.event(id, 'coact', run.leader, 'workspace.candidate_fallback', { reason: error.message });
        }
        run = this.ledger.read(id);
        const sourceTask = run.tasks.find(t => t.attempt);
        run.integration = { phase: 'baseline', candidate, target: null, files: null, index: 0, gate_index: 0, reports: [], command_id: null,
          resumed: resume === true };
        run.verification_context = { contract_revision: run.contract_revision || 1,
          attempt: `${id}:integration:${run.integration_intent.at}`, source_hashes: {}, environment_fingerprints: {},
          git_base: run.workspace_baseline && !run.workspace_baseline.failed
            // The diff-coverage base is the ACTUAL trusted coverage_base
            // commit — never the HEAD the worktree happened to sit on.
            ? { commit: run.workspace_baseline.coverage_base || '', trustworthy: Boolean(run.workspace_baseline.coverage_base) } : null,
          executor_identity: sourceTask ? { agent: sourceTask.executor, session: sourceTask.attempt } : { agent: run.leader, session: run.leader_session },
          // No run-level reviewer identity is fabricated: V2 evidence must come
          // from a real independent review session, and a leader-run command is
          // never re-labeled as one.
          leader_identity: { role: 'leader', agent: run.leader, session: run.leader_session } };
        this.ledger.save(run);
      } else {
        const files = applyArtifact(run.artifact, run.workspace, { resume });
        const check = join(run.directory, 'integration-check', randomUUID()); copySnapshot(run.workspace, check);
        run = this.ledger.read(id); run.integration = { phase: 'legacy', files, check, index: 0, reports: [], command_id: null }; this.ledger.save(run);
      }
      await this.advanceIntegration(id);
    } catch (error) { this.integrationFailed(id, error); }
  }
  integrationFailed(id, error) {
    const run = this.ledger.read(id); if (run.status === 'cancelled') return;
    run.status = 'attention'; run.last_error = error.message; this.ledger.save(run);
    this.ledger.event(id, 'coact', run.leader, 'integration.blocked', { reason: error.message });
  }
  async advanceIntegration(id) {
    if (this.integrations.has(id)) return; this.integrations.add(id);
    try {
      let run = this.ledger.read(id);
      while (run.status === 'integrating' && run.integration) {
        // Every mutation below applies to run.integration of the CURRENTLY
        // read run. collectCommand and execute re-read the ledger internally,
        // so mutating an integration snapshot captured before that re-read
        // would save the fresh run with the stale snapshot's command_id left
        // set forever — the reproduced infinite loop. After any re-read, the
        // integration state is mutated on the fresh run and persisted.
        const state = run.integration;
        if (run.command && !state.command_id) { run.integration.command_id = run.command.id; this.ledger.save(run); continue; }
        if (state.command_id) {
          this.collectCommand(id + '/$run');
          run = this.ledger.read(id);
          if (!run.integration) return;
          const report = run.final_reports.find(r => r.command_id === run.integration.command_id);
          if (!report) return;
          run.integration.reports.push(report); run.integration.index++; run.integration.gate_index++;
          run.integration.command_id = null; this.ledger.save(run);
          continue;
        }
        if (state.phase === 'legacy') {
          if (state.index < run.final_commands.length) {
            const report = await this.execute(id, null, { command: run.final_commands[state.index],
              request_key: 'integration-' + run.integration_intent.at + '-' + state.index },
              { role: 'leader', agent: run.leader, session: run.leader_session }, true);
            run = this.ledger.read(id); if (run.status !== 'integrating') return;
            run.integration.command_id = report.command_id; this.ledger.save(run); continue;
          }
          for (const item of run.artifact.delta) {
            const path = safePath(run.workspace, item.path);
            if ((existsSync(path) ? hash(readFileSync(path)) : null) !== (item.after?.hash || null)) throw new Error(`Destination changed during validation: ${item.path}`);
          }
          run.status = 'completed'; run.result = { integrated: true, files: state.files, artifact_hash: run.artifact.digest, reports: state.reports };
          this.ledger.save(run); this.ledger.event(id, 'coact', run.leader, 'run.completed', run.result); return;
        }
        // Candidate phase wires the task layers (V1 self-test, V2 independent
        // review) together with the combined candidate gates (V3); the target
        // phase runs V4 on the fresh copy of the applied target.
        const layers = { baseline: ['V0'], candidate: ['V1', 'V2', 'V3'], target: ['V4'] }[state.phase];
        const gates = run.final_plan.gates.filter(g => layers.includes(g.layer));
        if (state.gate_index < gates.length) {
          const gate = gates[state.gate_index];
          // V1/V2 are task-scoped layers: V1 evidence is the task executor's
          // own recorded attempt reports, V2 evidence comes from a real
          // independent review session with its own review workspace. The
          // engine never re-labels a leader-launched command as either, so a
          // run-level gate without task scope is an honest integration block,
          // never a fabricated identity that lets the evaluator pass.
          if (gate.layer === 'V1' || gate.layer === 'V2')
            throw new Error(`Run-level ${gate.layer} gate ${gate.id} has no task scope binding: V1 must bind the task executor's recorded reports and V2 a real independent review session and review workspace. Configure these layers in the task verification plan instead of executing them here.`);
          const report = await this.execute(id, null, { command: gate.command,
            request_key: 'integration-' + run.integration_intent.at + '-' + gate.id },
            { role: 'leader', agent: run.leader, session: run.leader_session }, true, gate);
          run = this.ledger.read(id); if (run.status !== 'integrating') return;
          run.integration.command_id = report.command_id; this.ledger.save(run); continue;
        }
        const evaluation = this.evaluateRunPlan(run);
        run.verification = evaluation; this.ledger.save(run);
        const blocked = evaluation.gates.filter(g => layers.includes(g.layer) && g.required &&
          !(g.state === 'passed' || g.state === 'not_applicable' || (g.baseline_only && g.state === 'code_failure')));
        if (blocked.length) throw new Error(`Required ${layers.join('/')} gates are not satisfied before the next integration step: ` +
          blocked.map(g => `${g.gate_id} ${g.state}${g.reason ? ' (' + g.reason + ')' : ''}`).join('; '));
        if (state.phase === 'baseline') { state.phase = 'candidate'; state.gate_index = 0; this.ledger.save(run); continue; }
        if (state.phase === 'candidate') {
          // V1/V2/V3 passed: only now is the combined candidate applied to the
          // user's target. A failed V3 gate never reaches this write.
          state.files = applyArtifact(run.artifact, run.workspace, { resume: state.resumed === true });
          state.resumed = true;
          state.target = join(run.directory, 'target-' + run.integration_intent.at.replace(/[^a-zA-Z0-9_-]/g, '-'));
          copySnapshot(run.workspace, state.target); // fresh copy of the ACTUAL applied target for V4
          state.phase = 'target'; state.gate_index = 0; this.ledger.save(run);
          this.ledger.event(id, 'coact', run.leader, 'integration.applied', { files: state.files, target_copy: state.target });
          continue;
        }
        // Target phase complete: the WHOLE plan (all required gates across all
        // configured layers) must be satisfied, and the applied target must
        // still match what was verified, before the run may complete.
        if (!evaluation.complete) throw new Error('Required verification gates are not satisfied for the applied target; the run is not completed: ' +
          evaluation.gates.filter(g => g.required && !(g.state === 'passed' || g.state === 'not_applicable' || (g.baseline_only && g.state === 'code_failure')))
            .map(g => `${g.gate_id} ${g.state}${g.reason ? ' (' + g.reason + ')' : ''}`).join('; '));
        for (const item of run.artifact.delta) {
          const path = safePath(run.workspace, item.path);
          if ((existsSync(path) ? hash(readFileSync(path)) : null) !== (item.after?.hash || null)) throw new Error(`Destination changed during validation: ${item.path}`);
        }
        // Before completed, compare the ENTIRE actual delivered manifest
        // against the verified target copy — including user-edited files
        // outside artifact.delta. Concurrent edits are preserved and marked
        // for attention, never overwritten or silently accepted.
        const drift = changes(manifest(state.target), manifest(run.workspace));
        if (drift.length) {
          run.status = 'attention';
          run.last_error = 'Concurrent changes detected between the verified target copy and the delivered workspace: '
            + drift.map(d => d.path).slice(0, 8).join(', ');
          this.ledger.save(run);
          this.ledger.event(id, run.leader, null, 'integration.drift', { paths: drift.map(d => d.path) });
          return;
        }
        run.status = 'completed'; run.result = { integrated: true, files: state.files, artifact_hash: run.artifact.digest,
          reports: state.reports, verification: { plan: evaluation.plan, status: evaluation.status, complete: evaluation.complete,
            required: evaluation.required, layers: evaluation.layers } };
        this.ledger.save(run); this.ledger.event(id, 'coact', run.leader, 'run.completed', run.result); return;
      }
    } catch (error) { this.integrationFailed(id, error); }
    finally { this.integrations.delete(id); }
  }
  async launch(run, task, role = 'executor') {
    this.assertNotCleaning(run.id, task.id);
    const key = run.id + '/' + task.id + '/' + role;
    if (this.children.has(key)) return;
    const attempt = role === 'executor' ? randomUUID() : task.request_id;
    if (role === 'executor') {
      // Backstop for the manual-cleanup contract: a cleared accepted workspace
      // is never resurrected from the bare baseline (that would lose the
      // accepted implementation). Control actions refuse earlier; this catches
      // any relaunch path that still queued such a task, honestly parked in
      // attention instead of throwing inside the shared tick loop.
      if (!task.workspace && task.workspace_cleanup) {
        task.state = 'attention'; run.last_error = CLEANED_WORKSPACE_BLOCK;
        this.ledger.save(run); return;
      }
      if (!task.workspace) {
        let managed = null;
        if (!task.dependencies.length) {
          // Independent tasks start from the WorkspaceManager's frozen effective
          // input (Git worktree when the project has a usable repository, a
          // controlled file copy otherwise). Dependent tasks keep the staging
          // copy, which already carries the accepted upstream artifacts.
          try {
            const baseline = await this.ensureBaseline(run);
            if (baseline) {
              const reference = await this.workspaceManager(run).createTaskWorkspace(baseline.baseline_id,
                { id: `task-${task.id}-${attempt.slice(0, 8)}`.slice(0, 80) });
              managed = { workspace: reference.workspace, base: reference.base, reference: reference.id };
            }
          } catch (error) {
            this.ledger.event(run.id, 'coact', run.leader, 'workspace.task_fallback', { task_id: task.id, reason: error.message });
          }
          // ensureBaseline/createTaskWorkspace persisted a fresh run (possibly
          // writing workspace_baseline); re-read so the saves below can never
          // overwrite it with this stale snapshot.
          run = this.ledger.read(run.id); task = this.task(run, task.id);
        }
        if (managed) { task.workspace = managed.workspace; task.base = managed.base; task.workspace_reference = managed.reference; }
        else {
          // Manual cleanup may have removed the combined staging copy of a
          // finished run that is later retried: rebuild it from the preserved
          // frozen input plus the accepted artifacts (never from a missing
          // directory), so reconstruction follows design 15.4.1 instead of
          // failing on stale paths.
          if (!existsSync(run.staging)) {
            const staging = join(run.directory, 'staging-' + randomUUID());
            copySnapshot(join(run.directory, 'base'), staging, run.base);
            for (const other of run.tasks) if (other.state === 'accepted') applyArtifact(other.artifacts.at(-1), staging);
            run.staging = staging; this.ledger.save(run);
            this.ledger.event(run.id, 'coact', run.leader, 'workspace.staging_rebuilt',
              { reason: '组合暂存区已被手动清理；已从冻结输入与已验收成果重建' });
          }
          task.workspace = join(run.directory, 'tasks', task.id, 'workspace');
          task.base = copySnapshot(run.staging, task.workspace);
        }
      }
      delete task.native_submission;
      task.attempt = attempt; task.state = 'launching';
      // Persist the attempt BEFORE the V0 preflight: engine.execute re-reads
      // the ledger, so the attempt/workspace state must already be saved.
      this.ledger.save(run);
      // V0 baseline preflight: configured task-plan baseline gates run against
      // the frozen input BEFORE the executor starts, as design 15.8 intends —
      // the baseline is real recorded provenance, never a waived gate. The
      // preflight is PERSISTENT and ASYNCHRONOUS: the gates are recorded with
      // their command_ids, the first is launched, and launch() yields
      // immediately — later ticks collect results and advance. A slow baseline
      // never blocks other tasks, other runs or the tick loop; recovery
      // collects an existing command instead of re-executing it; pause/cancel
      // stops all launching. Code failures and environment blocks are recorded
      // as the baseline outcome — nothing is auto-waived.
      if (task.verification_plan && !task.preflight) {
        const v0 = task.verification_plan.gates.filter(g => g.layer === 'V0');
        if (v0.length) {
          task.preflight = v0.map(gate => ({ gate_id: gate.id, command: gate.command, state: 'pending', command_id: null, code: null, reason: null }));
          this.ledger.save(run);
        }
      }
      if (task.preflight?.some(g => g.state !== 'done')) return; // yielded; ticks advance the preflight and then start the session
    }
    await this.startSession(run, task, role, attempt, key);
  }
  // Launch the actual adapter session for one attempt (executor or managed
  // reviewer) once its V0 preflight, if any, is complete.
  async startSession(run, task, role, attempt, key) {
    const agent = role === 'executor' ? task.executor : run.leader;
    const mode = role === 'executor' ? executionMode(task) : 'coact_proxy';
    if (mode === NATIVE_EXECUTION && !projectPermissions(run.workspace, this.root).full_access) {
      task.state = 'waiting_user'; task.execution_blocker = 'native_requires_project_full_access';
      this.ledger.save(run);
      this.ledger.event(run.id, 'coact', run.leader, 'execution.blocked', { task_id: task.id, reason: task.execution_blocker });
      return;
    }
    const token = this.ledger.issue(run.id, task.id, attempt, role, agent);
    this.saveUsage(run.id, { task_id: task.id, role, attempt_id: attempt, agent });
    this.ledger.save(run);
    const directory = join(run.directory, 'sessions', task.id, role, attempt);
    try {
      if (mode === NATIVE_EXECUTION && !task.native_environment) {
        task.native_environment = prepareNativeDependencies(run.workspace, task.workspace);
        this.ledger.save(run);
      }
      const handle = this.adapters.launch({ agent, workspace: task.workspace, directory, token, dataRoot: this.root, role, effort: run.effort,
        project: run.workspace, execution_mode: mode,
        onEvent: data => {
          if (data.type === 'adapter.usage') {
            this.saveUsage(run.id, { task_id: task.id, role, attempt_id: attempt, agent }, data.usage);
          }
          if (data.session_id) {
            const latest = this.ledger.read(run.id), worker = this.task(latest, task.id)[role === 'executor' ? 'worker' : 'review_worker'];
            if (worker?.attempt === attempt) { worker.native_session = data.session_id; this.ledger.save(latest); }
          }
          this.ledger.event(run.id, agent, run.leader, data.type, { task_id: task.id, role, attempt_id: attempt, ...data });
        },
        onExit: result => this.exited(run.id, task.id, role, key, result) });
      this.children.set(key, handle);
      const latest = this.ledger.read(run.id), current = this.task(latest, task.id);
      current[role === 'executor' ? 'worker' : 'review_worker'] = { pid: handle.pid, stamp: handle.stamp, agent, role, directory, attempt, started_at: now(), execution_mode: mode,
        ...(mode === NATIVE_EXECUTION ? { permission_revision: projectPermissions(run.workspace, this.root).revision, processes: [] } : {}) };
      Object.assign(handle, current[role === 'executor' ? 'worker' : 'review_worker']);
      this.ledger.save(latest);
      this.ledger.event(run.id, 'coact', agent, 'session.started', { task_id: task.id, role, pid: handle.pid, attempt_id: attempt, execution_mode: mode });
    } catch (error) {
      this.ledger.revoke(run.id, task.id);
      const latest = this.ledger.read(run.id), current = this.task(latest, task.id);
      current.state = 'failed'; latest.status = 'attention'; latest.last_error = error.message; this.ledger.save(latest);
      this.ledger.event(run.id, 'coact', latest.leader, 'session.failed', { task_id: task.id, reason: error.message });
    }
  }
  exited(runId, taskId, role, key, result) {
    const run = this.ledger.read(runId);
    if (role === 'executor' && taskId !== '$run') {
      const task = this.task(run, taskId), worker = task.worker;
      if (worker?.execution_mode === NATIVE_EXECUTION) {
        let members;
        try { members = this.observeNativeProcesses(worker); } catch { members = null; }
        if (members === null || members.length) {
          worker.exit_result = result;
          if (members) worker.processes = members;
          this.children.set(key, { ...worker, restored: true });
          if (!TERMINAL.has(run.status)) { run.status = 'attention'; run.last_error = 'Native CLI exited but owned processes remain or cannot be observed; submission is blocked'; }
          this.ledger.save(run); return;
        }
        if (!TERMINAL.has(run.status) && task.state === 'running' && task.native_submission && result.code === 0 && !result.reason) {
          task.native_submission.exited = true;
          if (run.status === 'attention' && run.last_error?.startsWith('Native CLI exited')) { run.status = 'active'; delete run.last_error; }
        }
      }
    }
    this.children.delete(key);
    if (taskId === '$run') {
      run.review_worker = null;
      if (run.status === 'reviewing') { run.status = 'review_requested'; run.background_review = false; run.last_error = 'Managed final reviewer exited without a decision'; }
      this.ledger.save(run); this.ledger.event(runId, 'coact', run.leader, 'session.exited', { task_id: taskId, role, ...result }); return;
    }
    const task = this.task(run, taskId);
    task[role === 'executor' ? 'worker' : 'review_worker'] = null;
    if (!TERMINAL.has(run.status)) {
      if (role === 'executor' && ['launching', 'running'].includes(task.state) && !task.native_submission?.exited) {
        const awaiting = this.ledger.approvals(runId).some(a => a.task_id === taskId && a.status === 'pending');
        task.state = awaiting ? 'waiting_user' : 'failed';
        if (!awaiting) { run.status = 'attention'; run.last_error = 'Executor exited without submitting an artifact' + (result.reason ? ': ' + result.reason : ''); }
      }
      if (role === 'reviewer' && task.state === 'reviewing') { task.state = 'review_requested'; run.last_error = 'Managed reviewer exited without a decision; waiting for leader'; run.background_review = false; }
    }
    this.ledger.save(run); this.ledger.event(runId, 'coact', run.leader, 'session.exited', { task_id: taskId, role, ...result });
    queueMicrotask(() => this.tick());
  }
  // Native self-tests stay claims. Configured V1 gates are separately executed
  // at handoff by the existing evidence runner, with the real executor identity.
  // They never stand in for independent reviewer evidence.
  async advanceNativeSubmission(run, task) {
    run = this.ledger.read(run.id); task = this.task(run, task.id);
    const pending = task.native_submission;
    if (!['active', 'attention'].includes(run.status) || task.state !== 'running'
        || executionMode(task) !== NATIVE_EXECUTION || !pending?.exited) return;
    try {
      if (task.worker || this.children.has(run.id + '/' + task.id + '/executor')) return;
      if (pending.attempt !== task.attempt || manifestHash(manifest(task.workspace)) !== pending.source_hash)
        throw new Error('Native source changed after submission; no review was requested');
      if (!projectPermissions(run.workspace, this.root).full_access) throw new Error('Native Full access grant was revoked before handoff');
      const cap = { run_id: run.id, task_id: task.id, attempt: task.attempt, agent: task.executor, role: 'executor' };
      const gate = pending.gates.find(g => !g.report_id);
      if (gate) {
        const result = await this.execute(run.id, task.id, gate.command_id ? { command_id: gate.command_id }
          : { command: gate.command, request_key: `native-handoff-${task.attempt}-${gate.id}`, wait_ms: 0 }, cap);
        run = this.ledger.read(run.id); task = this.task(run, task.id);
        const saved = task.native_submission.gates.find(g => g.id === gate.id);
        if (result.status === 'running') saved.command_id = result.command_id;
        else if (result.id && (result.code === 0 || gate.required === false)) { saved.command_id = result.command_id; saved.report_id = result.id; }
        else throw new Error(`Native handoff gate ${gate.id} failed or is blocked; evidence retained`);
        this.ledger.save(run); return;
      }
      this.freezeSubmission(run, task, cap, pending.summary, { sourceHash: pending.source_hash });
    } catch (error) {
      run = this.ledger.read(run.id); task = this.task(run, task.id);
      task.state = 'attention'; run.status = 'attention'; run.last_error = error.message;
      this.ledger.save(run); this.ledger.event(run.id, 'coact', run.leader, 'submission.blocked', { task_id: task.id, attempt_id: task.attempt, reason: error.message });
    }
  }
  nativePermissionsChanged(workspace) {
    const grant = projectPermissions(workspace, this.root);
    let anyChanged = false;
    for (const run of this.ledger.active().filter(r => r.workspace === grant.workspace)) {
      let changed = false;
      for (const task of run.tasks.filter(t => executionMode(t) === NATIVE_EXECUTION)) {
        const key = run.id + '/' + task.id + '/executor', handle = this.children.get(key) || task.worker;
        if (!grant.full_access && !task.execution_blocker && handle && processAlive(handle)) {
          signalWorker(handle, 'SIGCONT'); signalWorker(handle, 'SIGTERM');
          setTimeout(() => { if (processAlive(handle)) signalWorker(handle, 'SIGKILL'); }, 3000).unref();
          task.state = 'waiting_user'; task.execution_blocker = 'native_requires_project_full_access'; delete task.native_submission; changed = true;
        } else if (grant.full_access && task.execution_blocker && !handle && !TERMINAL.has(run.status)) {
          delete task.execution_blocker; task.state = 'queued'; changed = true;
        }
      }
      if (changed) { this.ledger.save(run); anyChanged = true; }
    }
    if (anyChanged) queueMicrotask(() => this.tick());
  }
  recover() {
    for (const run of this.ledger.list(null, 10000)) {
      if (TERMINAL.has(run.status)) continue;
      let changed = false;
      // Historical limits are retired; recovery must never restore a kill deadline.
      if ('attempt_timeout_ms' in run) { delete run.attempt_timeout_ms; changed = true; }
      for (const handle of [run.review_worker, run.command, ...run.tasks.flatMap(t => [t.worker, t.review_worker, t.command])].filter(Boolean)) {
        for (const field of ['deadline', 'remaining']) if (field in handle) { delete handle[field]; changed = true; }
      }
      if (run.artifact && !run.submitted_snapshot) {
        const expected = { ...run.base };
        for (const change of readArtifact(run.artifact).delta) { if (change.after) expected[change.path] = change.after; else delete expected[change.path]; }
        run.submitted_snapshot = manifestHash(expected); changed = true;
      }
      if (run.status === 'integrating' && !run.integration) { run.status = 'attention'; run.last_error = 'Integration was interrupted; inspect destination before retrying'; changed = true; }
      if (run.review_worker) {
        if (processAlive(run.review_worker)) this.children.set(run.id + '/$run/reviewer', { ...run.review_worker, restored: true });
        else { run.review_worker = null; if (run.status === 'reviewing') run.status = 'review_requested'; changed = true; }
      }
      for (const task of run.tasks) for (const role of ['executor', 'reviewer']) {
        const worker = task[role === 'executor' ? 'worker' : 'review_worker'];
        if (!worker) {
          if (role === 'executor' && ['running', 'launching'].includes(task.state)
              && !(task.native_submission?.exited && task.native_submission.attempt === task.attempt)
              && !(task.state === 'launching' && task.preflight?.some(g => g.state !== 'done'))) {
            task.state = 'attention'; run.status = 'attention'; run.last_error = 'Launch outcome unknown; explicit retry required'; changed = true;
          }
          continue;
        }
        const key = run.id + '/' + task.id + '/' + role;
        if (processAlive(worker)) this.children.set(key, { ...worker, restored: true });
        else {
          task[role === 'executor' ? 'worker' : 'review_worker'] = null;
          if (role === 'executor' && ['launching', 'running'].includes(task.state)) { task.state = 'attention'; run.status = 'attention'; run.last_error = 'Executor disconnected before submission'; }
          if (role === 'reviewer' && task.state === 'reviewing') task.state = 'review_requested';
          changed = true;
        }
      }
      for (const task of [...run.tasks, { id: '$run', command: run.command }]) if (task.command) {
        if (processAlive(task.command) || (task.command.directory && existsSync(join(task.command.directory, 'result.json')))) this.commands.set(run.id + '/' + task.id, { ...task.command, restored: true });
        else {
          if (task.id === '$run') run.command = null; else task.command = null;
          run.status = 'attention'; run.last_error = 'Verification result lost after interruption; inspect before retrying'; changed = true;
        }
      }
      if (changed) this.ledger.save(run);
    }
  }
  // Advance ONE step of a task's persistent V0 preflight per call: collect a
  // finished baseline command, or launch the next pending gate and yield.
  // Polling is a scheduling yield spread over ticks, never an execution
  // deadline; the persisted preflight state and command_id mean recovery
  // collects an existing command instead of re-executing it. Code failures and
  // environment blocks are recorded as the baseline outcome — nothing is
  // auto-waived, and the plan's final required gates stay enforced at review.
  async advanceTaskPreflight(run, task) {
    const leaderIdentity = { role: 'leader', agent: run.leader, session: run.leader_session };
    const pending = task.preflight.find(g => g.state !== 'done');
    if (!pending) {
      if (!task.worker && task.state === 'launching')
        await this.startSession(run, task, 'executor', task.attempt, run.id + '/' + task.id + '/executor');
      return this.ledger.read(run.id);
    }
    if (task.command) {
      this.collectCommand(run.id + '/' + task.id);
      const fresh = this.ledger.read(run.id);
      const current = this.task(fresh, task.id);
      if (current.command) return null; // still running; a later tick collects it
      const entry = current.preflight?.find(g => g.gate_id === pending.gate_id);
      const report = entry?.command_id ? current.reports.find(r => r.command_id === entry.command_id) : null;
      if (entry && report) {
        entry.state = 'done'; entry.code = report.code ?? null;
        if (report.code !== 0) entry.reason = report.failure_kind === 'environment' || report.failure_kind === 'sandbox_unavailable'
          ? 'environment_blocked' : `code_failure (${report.code ?? 'signal'})`;
        this.ledger.save(fresh);
        this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_completed',
          { task_id: task.id, gate_id: entry.gate_id, code: entry.code, outcome: entry.reason || 'passed' });
        return fresh;
      }
      if (entry) {
        entry.state = 'done'; entry.code = null; entry.reason = 'environment_blocked: verification result lost after interruption';
        this.ledger.save(fresh);
        this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_blocked',
          { task_id: task.id, gate_id: entry.gate_id, reason: 'verification result lost' });
        return fresh;
      }
      return null;
    }
    try {
      // wait_ms 0: launch, persist the command_id and yield immediately — the
      // response wait is a scheduling yield, never an execution deadline.
      const started = await this.execute(run.id, task.id, { command: pending.command, wait_ms: 0,
        request_key: `preflight-${task.id}-${pending.gate_id}-${String(task.attempt).slice(0, 8)}` }, leaderIdentity);
      const after = this.ledger.read(run.id);
      const entry = this.task(after, task.id).preflight?.find(g => g.gate_id === pending.gate_id);
      if (!entry) return after;
      if (started.status === 'completed') { entry.state = 'done'; entry.code = started.code ?? null; this.ledger.save(after); }
      else { entry.command_id = started.command_id; this.ledger.save(after); }
    } catch (error) {
      const after = this.ledger.read(run.id);
      const entry = this.task(after, task.id).preflight?.find(g => g.gate_id === pending.gate_id);
      if (entry) { entry.state = 'done'; entry.code = null; entry.reason = 'environment_blocked: ' + error.message; this.ledger.save(after); }
      this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_blocked',
        { task_id: task.id, gate_id: pending.gate_id, reason: error.message });
    }
    return null; // launched or resolved one gate; yield the scheduler
  }
  // Run-level V0 baseline preflight: configured run-plan baseline gates run
  // against the run's frozen input copy BEFORE the first executor starts, with
  // the same persistent, asynchronous, non-blocking contract as task
  // preflights. The recorded baseline outcome is provenance, never a waiver:
  // integrate() still executes and enforces every final required gate with its
  // own bindings. Returns the fresh run when every gate is done (executors may
  // start) or null when this call launched/collected and yields.
  // Returns true while any run-level baseline gate is still outstanding.
  ensureRunPreflight(run) {
    if (!run.final_plan?.gates.some(g => g.layer === 'V0')) return false;
    if (!run.preflight) {
      run.preflight = run.final_plan.gates.filter(g => g.layer === 'V0')
        .map(g => ({ gate_id: g.id, command: g.command, state: 'pending', command_id: null, code: null, reason: null }));
      // Frozen input identity for the baseline preflight: the gates run in
      // the run's frozen input copy (captured at start), so the published
      // baseline result is bound to the exact input it verified.
      run.preflight_input = { workspace_key: 'input', source_hash: manifestHash(run.base), captured_at: now() };
      // The plan identity the baseline is claimed under is FROZEN here, at
      // preflight initialization — display and report checks read this
      // snapshot, never whatever plan happens to be current when a summary
      // is rendered.
      run.preflight_plan = { id: run.final_plan.id, revision: run.final_plan.revision, digest: run.final_plan.digest };
      this.ledger.save(run);
    }
    return run.preflight.some(g => g.state !== 'done');
  }
  async advanceRunPreflight(run) {
    const leaderIdentity = { role: 'leader', agent: run.leader, session: run.leader_session };
    const pending = run.preflight.find(g => g.state !== 'done');
    if (!pending) return this.ledger.read(run.id);
    if (run.command) {
      this.collectCommand(run.id + '/$run');
      const fresh = this.ledger.read(run.id);
      if (fresh.command) return null;
      const entry = fresh.preflight?.find(g => g.gate_id === pending.gate_id);
      const report = entry?.command_id ? fresh.final_reports.find(r => r.command_id === entry.command_id) : null;
      if (entry && report) {
        entry.state = 'done'; entry.code = report.code ?? null;
        if (report.code !== 0) entry.reason = report.failure_kind === 'environment' || report.failure_kind === 'sandbox_unavailable'
          ? 'environment_blocked' : `code_failure (${report.code ?? 'signal'})`;
        this.ledger.save(fresh);
        this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_completed',
          { task_id: '$run', gate_id: entry.gate_id, code: entry.code, outcome: entry.reason || 'passed' });
        return this.advanceRunPreflight(fresh);
      }
      if (entry) {
        entry.state = 'done'; entry.code = null; entry.reason = 'environment_blocked: verification result lost after interruption';
        this.ledger.save(fresh);
        this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_blocked',
          { task_id: '$run', gate_id: entry.gate_id, reason: 'verification result lost' });
        return this.advanceRunPreflight(fresh);
      }
      return null;
    }
    try {
      // The gate is deliberately NOT passed to execute(): the integration
      // evidence for the final required baseline is recorded by integrate()
      // with its own attempt bindings, never pre-minted here.
      const started = await this.execute(run.id, undefined, { command: pending.command, wait_ms: 0,
        request_key: `preflight-$run-${pending.gate_id}-${run.id.slice(0, 8)}` },
        leaderIdentity, false, null, join(run.directory, 'base'));
      const after = this.ledger.read(run.id);
      const entry = after.preflight?.find(g => g.gate_id === pending.gate_id);
      if (!entry) return after;
      if (started.status === 'completed') { entry.state = 'done'; entry.code = started.code ?? null; this.ledger.save(after); return this.advanceRunPreflight(after); }
      entry.command_id = started.command_id; this.ledger.save(after);
    } catch (error) {
      const after = this.ledger.read(run.id);
      const entry = after.preflight?.find(g => g.gate_id === pending.gate_id);
      if (entry) { entry.state = 'done'; entry.code = null; entry.reason = 'environment_blocked: ' + error.message; this.ledger.save(after); }
      this.ledger.event(run.id, 'coact', run.leader, 'verification.preflight_blocked',
        { task_id: '$run', gate_id: pending.gate_id, reason: error.message });
      return this.advanceRunPreflight(after);
    }
    return null;
  }
  async tick() {
    if (this.ticking || !this.adapters) return;
    this.ticking = true;
    try {
      // Shared wait/monitoring policy: how often an active run with live
      // children is re-observed, and how stale a task may become before a
      // check is requested. Never an execution deadline.
      const policy = coordinationPolicy(this.root);
      for (const [key, command] of [...this.commands]) {
        if (this.collectCommand(key)) continue;
        if (!processAlive(command)) {
          this.commands.delete(key); const [id, taskId] = key.split('/'), run = this.ledger.read(id);
          if (taskId === '$run') run.command = null; else this.task(run, taskId).command = null;
          if (run.status !== 'cancelled') { run.status = 'attention'; run.last_error = 'Interrupted verification exited; its output is unconfirmed'; }
          this.ledger.save(run);
          this.ledger.event(id, 'coact', run.leader, run.status === 'cancelled' ? 'verification.cancelled' : 'verification.interrupted', { task_id: taskId, command_id: command.id });
        }
      }
      const observedNativeRoots = new Set();
      for (const [key, handle] of [...this.children]) {
        if (handle.execution_mode === NATIVE_EXECUTION) {
          const [runId, taskId] = key.split('/');
          const current = this.ledger.read(runId), task = this.task(current, taskId);
          try {
            const processes = this.observeNativeProcesses({ ...handle, processes: task.worker?.processes || handle.processes });
            if (processes.some(p => p.pid === handle.pid && p.stamp === handle.stamp && p.state === 'alive')) observedNativeRoots.add(key);
            const recovered = !!task.worker?.observation_error;
            if (recovered || JSON.stringify(processes) !== JSON.stringify(task.worker?.processes)) {
              handle.processes = processes;
              if (task.worker) { task.worker.processes = processes; delete task.worker.observation_error; this.ledger.save(current); }
            }
            if (recovered) this.ledger.event(runId, 'coact', current.leader, 'session.observed', { task_id: taskId, native_observation: 'restored' });
            if (!projectPermissions(current.workspace, this.root).full_access && processAlive(handle)) this.nativePermissionsChanged(current.workspace);
          } catch (error) {
            if (error.code !== 'NATIVE_PROCESS_OBSERVATION_UNAVAILABLE') throw error;
            if (task.worker && !TERMINAL.has(current.status) && task.worker.observation_error !== error.message) {
              task.worker.observation_error = error.message; this.ledger.save(current);
              this.ledger.event(runId, 'coact', current.leader, 'session.observed', { task_id: taskId, native_observation: 'unavailable', reason: error.message });
            }
          }
        }
        if (handle.restored && !processAlive(handle)) {
          const [run, task, role] = key.split('/'); this.exited(run, task, role, key, handle.exit_result || { code: null, reason: 'reconciled exited process after restart' });
        }
      }
      for (let run of this.ledger.active()) {
        if (this.cleanups.has(run.id)) continue;
        // Old services stored transient monitoring errors as a workflow blocker.
        // Clear only that exact marker once each native attempt is observable or
        // has a confirmed handoff, leaving other workflow blockers alone.
        if (run.status === 'attention' && run.last_error === NATIVE_OBSERVATION_ERROR && !run.pending_pause && !run.integration && !run.request_id
            && !run.tasks.some(t => t.execution_blocker || ['failed', 'attention', 'waiting_user', 'paused'].includes(t.state))) {
          const native = run.tasks.filter(t => executionMode(t) === NATIVE_EXECUTION && t.state !== 'queued');
          if (native.length && native.every(t => t.worker ? observedNativeRoots.has(run.id + '/' + t.id + '/executor')
            : (t.native_submission?.exited && t.native_submission.attempt === t.attempt)
              || (['review_requested', 'reviewing', 'accepted'].includes(t.state) && t.request_id && t.artifacts.length))) {
            run.status = 'active'; delete run.last_error; this.ledger.save(run);
            this.ledger.event(run.id, 'coact', run.leader, 'session.observed', { task_ids: native.map(t => t.id), native_observation: 'restored' });
          }
        }
        if (run.status === 'integrating' && run.integration) { await this.advanceIntegration(run.id); continue; }
        if (run.status === 'active' || run.status === 'attention') { await this.ensureBaseline(run); run = this.ledger.read(run.id); }
        if ([...this.children.keys(), ...this.commands.keys()].some(key => key.startsWith(run.id + '/')) &&
            Date.now() - Date.parse(this.ledger.lastObservation(run.id) || 0) >= policy.progress_observation_ms) {
          const snapshot = this.publicRun(run);
          // The to-check identity travels with the observation: WHICH live
          // tasks are stale, each as of its own last substantive progress
          // marker. The original-chat wait dedups reminders by this condition
          // instead of every new observation seq, while real progress (a moved
          // marker) makes a task that resumed and went stale again promptable.
          const stale = snapshot.processes.filter(p => p.state === 'alive' && this.staleSince(run, p.task_id) >= policy.progress_stale_ms);
          const taskIds = [...new Set(stale.map(p => p.task_id))];
          const progressMarkers = [...new Set(stale.map(p =>
            p.task_id + '@' + (this.ledger.progress(run.id, p.task_id === '$run' ? null : p.task_id)?.at || run.created_at)))];
          this.ledger.event(run.id, 'coact', run.leader, 'session.observed', {
            processes: snapshot.processes, last_progress_at: snapshot.monitoring.last_progress_at,
            needs_check: snapshot.monitoring.needs_check,
            ...(taskIds.length ? { task_ids: taskIds, progress_markers: progressMarkers } : {}),
            note: snapshot.monitoring.note,
            meaning: '仅核实进程状态，不代表有新成果；不设置执行期限或自动终止。' });
        }
        if (run.status === 'attention' && run.tasks.some(task => task.state === 'queued' && task.dependencies.every(id => this.task(run, id).state === 'accepted'))) {
          run.status = 'active'; this.ledger.save(run);
        }
        if (run.status === 'active') for (const task of run.tasks) if (task.state === 'accepted' && task.staging_applied === false) {
          try { applyArtifact(task.artifacts.at(-1), run.staging, { resume: true }); task.staging_applied = true; this.ledger.save(run); }
          catch (error) { run.status = 'attention'; run.last_error = error.message; this.ledger.save(run); }
        }
        if (run.status === 'review_requested' && run.background_review && !run.review_worker &&
            (run.max_parallel === 0 || [...this.children.keys()].filter(key => key.startsWith(run.id + '/')).length < run.max_parallel)) {
          const key = run.id + '/$run/reviewer', token = this.ledger.issue(run.id, '$run', run.request_id, 'reviewer', run.leader);
          this.saveUsage(run.id, { task_id: '$run', role: 'reviewer', attempt_id: run.request_id, agent: run.leader });
          try {
            const handle = this.adapters.launch({ agent: run.leader, workspace: run.staging, effort: run.effort,
              directory: join(run.directory, 'sessions', 'overall', run.request_id), token, dataRoot: this.root, role: 'reviewer',
              onEvent: data => {
                if (data.type === 'adapter.usage') {
                  this.saveUsage(run.id, { task_id: '$run', role: 'reviewer', attempt_id: run.request_id, agent: run.leader }, data.usage);
                }
                if (data.session_id) { const latest = this.ledger.read(run.id); if (latest.review_worker) { latest.review_worker.native_session = data.session_id; this.ledger.save(latest); } }
                this.ledger.event(run.id, run.leader, null, data.type, { task_id: '$run', role: 'reviewer', ...data });
              },
              onExit: result => this.exited(run.id, '$run', 'reviewer', key, result) });
            this.children.set(key, handle); run = this.ledger.read(run.id); run.review_worker = { pid: handle.pid, stamp: handle.stamp, agent: run.leader, role: 'reviewer', started_at: now() }; this.ledger.save(run);
          } catch (error) { run.background_review = false; run.last_error = error.message; this.ledger.save(run); }
        }
        // Drain confirmed native exits independently of sibling failures.
        // Attention still prevents new launches and overall delivery, while
        // each pending handoff retains its own source/attempt/gate checks.
        if (['active', 'attention'].includes(run.status)) for (const candidate of run.tasks) {
          run = this.ledger.read(run.id);
          if (!['active', 'attention'].includes(run.status)) break;
          const task = this.task(run, candidate.id);
          if (task.state === 'running' && executionMode(task) === NATIVE_EXECUTION && task.native_submission?.exited)
            await this.advanceNativeSubmission(run, task);
        }
        run = this.ledger.read(run.id);
        if (run.status !== 'active') continue;
        // A grant can be re-enabled after the previous CLI finished stopping.
        if (run.tasks.some(t => t.execution_blocker) && projectPermissions(run.workspace, this.root).full_access) {
          this.nativePermissionsChanged(run.workspace); run = this.ledger.read(run.id);
        }
        // Run-level V0 baseline preflight: every configured baseline gate must
        // be recorded BEFORE the first executor of this run starts. One
        // launch/collection step per tick — other tasks and other runs are
        // never blocked by a slow baseline.
        if (this.ensureRunPreflight(run)) { run = await this.advanceRunPreflight(run) || run; continue; }
        for (const candidate of run.tasks) {
          run = this.ledger.read(run.id); const task = this.task(run, candidate.id);
          const active = [...this.children.keys()].filter(key => key.startsWith(run.id + '/')).length;
          if (run.max_parallel > 0 && active >= run.max_parallel) continue;
          if (task.state === 'launching' && task.preflight?.some(g => g.state !== 'done')) {
            // Advance the task's V0 preflight one step; launches yield the
            // scheduler immediately, so other tasks keep moving this tick.
            run = await this.advanceTaskPreflight(run, task) || run; continue;
          }
          if (task.state === 'launching' && task.preflight?.every(g => g.state === 'done') && !task.worker) {
            run = await this.advanceTaskPreflight(run, task) || run; continue;
          }
          if (task.state === 'queued' && task.dependencies.every(id => this.task(run, id).state === 'accepted')) await this.launch(run, task);
          else if (run.background_review && task.state === 'review_requested' && !this.children.has(run.id + '/' + task.id + '/executor')) await this.launch(run, task, 'reviewer');
        }
        run = this.ledger.read(run.id);
        if (run.tasks.every(t => t.state === 'accepted') && !run.artifact) {
          run.artifact = freezeArtifact(run.staging, run.base, join(run.directory, 'artifacts', 'overall', randomUUID()), [...run.tasks.flatMap(t => t.writable_paths), ...(run.final_writable_paths || [])]);
          run.submitted_snapshot = manifestHash(manifest(run.staging));
          run.request_id = randomUUID(); run.status = 'review_requested'; this.ledger.save(run);
          run.artifact.request_id = run.request_id; run.artifact.criteria = [...run.final_criteria];
          run.artifact.version = (run.artifacts_history?.length || 0) + 1; (run.artifacts_history ||= []).push(run.artifact); this.ledger.save(run);
          this.ledger.event(run.id, 'coact', run.leader, 'review.requested', { task_id: '$run', request_id: run.request_id, artifact_hash: run.artifact.digest, delivery: 'queued' });
        }
      }
    } finally { this.ticking = false; }
  }
  revalidateSubmission(run, task, paths, actor, reason) {
    const pending = task.native_submission, key = run.id + '/' + task.id;
    if (!['active', 'attention'].includes(run.status) || run.pending_pause || task.state !== 'attention'
        || executionMode(task) !== NATIVE_EXECUTION || !pending?.exited || pending.attempt !== task.attempt
        || !/^[a-f0-9]{64}$/.test(pending.source_hash)
        || task.worker || task.review_worker || task.command || task.request_id || this.commands.has(key)
        || this.children.has(key + '/executor') || this.children.has(key + '/reviewer'))
      throw new Error('Scope recovery requires a blocked native submission from the current, confirmed exited attempt');
    const block = this.ledger.submissionBlock(run.id, task.id, pending);
    if (!block?.reason?.startsWith(OUTSIDE_WRITABLE_PATHS))
      throw new Error('Scope recovery requires a recorded writable_paths rejection for this submission');
    if (pending.gates.some(gate => !gate.report_id || !task.reports.some(report => report.id === gate.report_id
        && (report.code === 0 || gate.required === false))))
      throw new Error('Scope recovery requires the original handoff gates to have completed');
    if (!projectPermissions(run.workspace, this.root).full_access)
      throw new Error('Native Full access grant was revoked before handoff');
    assertDisjointScopes(run.tasks, task.id, paths);
    const previous = { writable_paths: task.writable_paths, contract_revision: task.contract_revision };
    // The original attempt, verification contract and source stay bound to
    // their existing reports. The scope correction has its own audit event.
    task.writable_paths = paths;
    if (run.last_error === block.reason) {
      const siblingBlocks = run.tasks.filter(t => t !== task && t.state === 'attention' && t.native_submission?.exited)
        .map(t => this.ledger.submissionBlock(run.id, t.id, t.native_submission)).filter(Boolean);
      const otherBlock = siblingBlocks.sort((a, b) => b.seq - a.seq)[0];
      if (otherBlock) run.last_error = otherBlock.reason;
      else if (!run.tasks.some(t => t !== task && (['attention', 'failed', 'waiting_user'].includes(t.state) || t.execution_blocker || t.worker?.exit_result))) {
        delete run.last_error;
        if (run.status === 'attention') run.status = 'active';
      }
    }
    return this.freezeSubmission(run, task, { agent: task.executor }, pending.summary, {
      sourceHash: pending.source_hash, revisionEvent: { actor, payload: {
        task_id: task.id, attempt_id: task.attempt, previous, writable_paths: paths, contract_revision: task.contract_revision,
        recovered_submission: true, blocked_event_seq: block.seq, reason } }
    });
  }
  // Local owner maintenance only: recover the old literal /** misinterpretation
  // without changing the leader, widening ownership, or supplying new source.
  repairLegacySubmission(runId, taskId) {
    this.assertNotCleaning(runId, taskId);
    const run = this.ledger.read(runId), task = this.task(run, taskId);
    const paths = writablePaths(task.writable_paths);
    const block = task.native_submission && this.ledger.submissionBlock(runId, taskId, task.native_submission);
    const rejected = block?.reason?.startsWith(OUTSIDE_WRITABLE_PATHS) && block.reason.slice(OUTSIDE_WRITABLE_PATHS.length);
    if (!rejected || !scoped(rejected, paths)
        || task.writable_paths.some(scope => rejected === scope || rejected.startsWith(scope + '/')))
      throw new Error('The recorded rejection is not repaired by interpreting a legacy trailing /**');
    return this.revalidateSubmission(run, task, paths, 'coact', 'Corrected legacy trailing /** matching');
  }
  async control(input, who) {
    this.assertNotCleaning(input.run_id, input.task_id || null);
    let run = this.ledger.read(input.run_id);
    if (who.role !== 'leader') throw new Error('Only a host leader can control runs');
    if (['resume', 'transfer'].includes(input.action)) {
      if (input.action === 'resume' && run.leader !== who.agent) throw new Error('Use explicit transfer to change the leader agent');
      const previous = { agent: run.leader, session: run.leader_session };
      if (input.action === 'transfer' && run.leader !== who.agent) {
        this.ledger.db.prepare("UPDATE capabilities SET revoked=1 WHERE run_id=? AND role='reviewer'").run(run.id);
        for (const [key, handle] of this.children) if (key.startsWith(run.id + '/') && key.endsWith('/reviewer') && processAlive(handle)) signalWorker(handle, 'SIGTERM');
        for (const task of run.tasks) if (task.state === 'reviewing') task.state = 'review_requested';
        if (run.status === 'reviewing') run.status = 'review_requested';
      }
      run.leader = who.agent; run.leader_session = who.session;
      if (agentDefinition(who.agent).leader_only) run.background_review = false;
      this.ledger.event(run.id, who.agent, null, 'leader.resumed', { previous, session: who.session, reason: input.reason || 'User requested continuation' });
    } else this.leader(run, who);
    if (input.action === 'rename') {
      const title = cleanTitle(input.title), target = input.task_id && input.task_id !== '$run' ? this.task(run, input.task_id) : run;
      const previous = displayTitle(target);
      if (target.title === title) return this.publicRun(run);
      target.title = title; this.ledger.save(run);
      this.ledger.event(run.id, who.agent, null, 'title.changed', { task_id: input.task_id || '$run', previous, title });
      return this.publicRun(run);
    }
    if (input.action === 'note') {
      if (TERMINAL.has(run.status)) throw new Error('Run is already finished');
      if (input.task_id) this.task(run, input.task_id);
      const message = requireText(input.reason, 'reason');
      if (message.length > 4000) throw new Error('note is limited to 4000 characters; reference a document for longer context');
      const seq = this.ledger.event(run.id, who.agent, input.task_id || null, 'coordination.note', { task_id: input.task_id, message });
      return { id: run.id, seq, recorded: true, restarted: false, delivery: 'Available on the next get_assignment/read_context(messages). Does not interrupt or restart the agent; no automatic wake-up of an ended session.' };
    }
    if (input.action === 'cancel' || input.action === 'pause') {
      if (TERMINAL.has(run.status)) throw new Error('Run is already finished');
      run.pending_pause = false;
      for (const [key, handle] of this.children) if (key.startsWith(run.id + '/') && processAlive(handle)) {
        if (input.action === 'cancel') {
          signalWorker(handle, 'SIGCONT'); signalWorker(handle, 'SIGTERM');
          setTimeout(() => { if (processAlive(handle)) signalWorker(handle, 'SIGKILL'); }, 3000).unref();
        } else {
          signalWorker(handle, 'SIGSTOP');
        }
      }
      for (const [key, command] of this.commands) if (key.startsWith(run.id + '/') && command.pid) signalGroup(command.pid, input.action === 'cancel' ? 'SIGKILL' : 'SIGSTOP');
      run.previous_status = run.status; run.status = input.action === 'cancel' ? 'cancelled' : 'paused';
      if (input.action === 'cancel') { this.ledger.revoke(run.id); this.ledger.cancelApprovals(run.id); }
      this.ledger.save(run); this.ledger.event(run.id, who.agent, null, 'run.' + run.status);
      if (run.status === 'cancelled') await this.disposeWorkspaces(run.id);
      return { ...this.publicRun(run), process_confirmation: input.action === 'cancel' ? 'termination_requested; verify live processes on next observation' : 'SIGSTOP_sent' };
    }
    if (['resume', 'transfer'].includes(input.action)) {
      if (TERMINAL.has(run.status)) throw new Error('Run is already finished; start a follow-up run');
      for (const [key, handle] of this.children) if (key.startsWith(run.id + '/') && processAlive(handle)) {
        signalWorker(handle, 'SIGCONT');
      }
      for (const [key, command] of this.commands) if (key.startsWith(run.id + '/') && command.pid) signalGroup(command.pid, 'SIGCONT');
      if (run.status === 'paused') run.status = run.previous_status || 'active';
      this.ledger.save(run); queueMicrotask(() => this.tick()); return this.publicRun(run);
    }
    if (input.action === 'retry') {
      this.leader(run, who);
      const task = this.task(run, input.task_id);
      if (task.workspace_cleanup) throw new Error(CLEANED_WORKSPACE_BLOCK);
      if (!['failed', 'attention', 'waiting_user'].includes(task.state)) throw new Error('Task is not awaiting retry');
      if ([...this.children.keys()].some(k => k.startsWith(run.id + '/' + task.id + '/'))) throw new Error('Previous session is still live; cancel it before retrying');
      this.ledger.revoke(run.id, task.id); task.state = 'queued'; run.status = 'active'; delete task.worker; delete task.native_submission; delete task.execution_blocker; delete run.last_error;
      this.ledger.save(run); this.ledger.event(run.id, who.agent, task.executor, 'task.retry_requested', { task_id: task.id });
      queueMicrotask(() => this.tick()); return this.publicRun(run);
    }
    if (input.action === 'background') {
      if (typeof input.background_review !== 'boolean') throw new Error('background_review must be a boolean');
      if (input.background_review && agentDefinition(run.leader).leader_only)
        throw new Error('This leader reviews in its original chat; managed background review is unavailable');
      run.background_review = input.background_review; this.ledger.save(run);
      if (!run.background_review) {
        this.ledger.db.prepare("UPDATE capabilities SET revoked=1 WHERE run_id=? AND role='reviewer'").run(run.id);
        for (const [key, handle] of this.children) if (key.startsWith(run.id + '/') && key.endsWith('/reviewer') && processAlive(handle)) signalWorker(handle, 'SIGTERM');
      }
      this.ledger.event(run.id, who.agent, null, 'policy.background_review', { enabled: run.background_review });
      queueMicrotask(() => this.tick()); return this.publicRun(run);
    }
    if (input.action === 'limits') {
      const updates = {};
      for (const name of ['max_tasks', 'max_parallel']) if (input[name] !== undefined) updates[name] = schedulingLimit(input[name], name);
      if (updates.max_tasks > 0 && updates.max_tasks < run.tasks.length) throw new Error('max_tasks cannot be below the existing task count');
      if (input.effort !== undefined) { if (!['low', 'medium', 'high'].includes(input.effort)) throw new Error('Invalid effort'); updates.effort = input.effort; }
      if (input.max_reworks !== undefined) {
        if (!Number.isInteger(input.max_reworks) || input.max_reworks < 0) throw new Error('Invalid max_reworks');
        updates.max_reworks = input.max_reworks;
      }
      Object.assign(run, updates);
      this.ledger.save(run); this.ledger.event(run.id, who.agent, null, 'policy.limits', { max_tasks: run.max_tasks ?? 0, max_parallel: run.max_parallel, max_reworks: run.max_reworks, requested_effort: run.effort || 'inherit_native' });
      queueMicrotask(() => this.tick());
      return this.publicRun(run);
    }
    if (input.action === 'retry_integration') {
      const accepted = run.reviews?.at(-1);
      if (run.status !== 'attention' || accepted?.decision !== 'accepted' || accepted.artifact_hash !== run.artifact?.digest)
        throw new Error('Integration retry requires the current combined artifact to have passed review');
      await this.integrate(run.id, true); return this.publicRun(this.ledger.read(run.id));
    }
    if (input.writable_paths !== undefined && input.action !== 'revise') throw new Error('writable_paths can only be changed with revise');
    if (input.action === 'revise' && !input.task_id && (input.verification_commands !== undefined || input.writable_paths !== undefined)) {
      if (TERMINAL.has(run.status) || run.status === 'integrating' || this.commands.has(run.id + '/$run')) throw new Error('Wait until final validation is inactive before revising it');
      if (input.verification_commands !== undefined && !Array.isArray(input.verification_commands)) throw new Error('verification_commands must be an array');
      const integrationPaths = input.writable_paths === undefined ? undefined : writablePaths(input.writable_paths);
      const commands = input.verification_commands === undefined ? run.final_commands : input.verification_commands.map(validateCommand);
      for (const [key, handle] of this.children) if (key === run.id + '/$run/reviewer' && processAlive(handle)) throw new Error('Wait for the active overall reviewer before revising validation');
      if (integrationPaths) run.final_writable_paths = [...new Set(integrationPaths)];
      run.final_commands = commands; run.contract_revision = (run.contract_revision || 1) + 1;
      // Rebuild the verification matrix from the revised commands so the public
      // pending-gate summary always reflects the actually configured contract.
      const revised_plan = this.buildFinalPlan(input, commands);
      if (revised_plan) {
        run.final_plan = revised_plan; run.final_evidence = [];
        delete run.preflight; delete run.preflight_input; delete run.preflight_plan; // the rebuilt plan's V0 baseline preflights start fresh
        run.verification_context = { contract_revision: run.contract_revision, attempt: null, source_hashes: {}, environment_fingerprints: {},
          git_base: null, executor_identity: null, leader_identity: null };
      } else { delete run.final_plan; delete run.verification_context; run.final_evidence = []; }
      run.request_id = null; run.artifact = null; run.status = 'active'; delete run.last_error;
      this.ledger.revoke(run.id, '$run'); this.ledger.cancelApprovals(run.id, '$run');
      this.ledger.save(run); this.ledger.event(run.id, who.agent, null, 'verification.plan_changed',
        { task_id: '$run', verification_commands: commands, ...(integrationPaths ? { writable_paths: run.final_writable_paths } : {}), contract_revision: run.contract_revision, reason: input.reason });
      queueMicrotask(() => this.tick()); return this.publicRun(run);
    }
    if (['revise', 'reassign'].includes(input.action)) {
      if (TERMINAL.has(run.status)) throw new Error('Start a follow-up run for changes to a finished task');
      const task = this.task(run, input.task_id);
      if (task.workspace_cleanup) throw new Error(CLEANED_WORKSPACE_BLOCK);
      const revisedPaths = input.writable_paths === undefined ? undefined : writablePaths(input.writable_paths);
      if (revisedPaths) {
        assertDisjointScopes(run.tasks, task.id, revisedPaths);
        const scopeOnly = ['verification_commands', 'executor', 'execution_mode', 'objective', 'acceptance_criteria']
          .every(field => input[field] === undefined);
        if (task.state === 'attention' && task.native_submission?.exited) {
          if (!scopeOnly) throw new Error('Revise writable_paths alone to revalidate the preserved submission');
          this.revalidateSubmission(run, task, revisedPaths, who.agent, input.reason);
          return this.publicRun(run);
        }
        if (scopeOnly && revisedPaths.length === task.writable_paths.length
            && revisedPaths.every(path => task.writable_paths.includes(path))) return this.publicRun(run);
      }
      if (input.verification_commands !== undefined && !Array.isArray(input.verification_commands)) throw new Error('verification_commands must be an array');
      const revisedCommands = input.verification_commands?.map(validateCommand);
      const revisedMode = selectExecutionMode(input.executor || task.executor,
        input.execution_mode ?? (input.executor && input.executor !== task.executor ? undefined : executionMode(task)), this.adapters);
      if (this.commands.has(run.id + '/' + task.id)) throw new Error('Wait for active verification before changing the contract');
      if ((input.action === 'reassign' || input.executor) && !this.adapters.available(input.executor)) throw new Error('New executor is unavailable');
      if (input.objective !== undefined) requireText(input.objective, 'objective');
      if (input.acceptance_criteria !== undefined && (!Array.isArray(input.acceptance_criteria) || !input.acceptance_criteria.length || input.acceptance_criteria.some(c => typeof c !== 'string' || !c.trim()))) throw new Error('Acceptance criteria must not be empty');
      for (const [key, handle] of this.children) if (key.startsWith(run.id + '/' + task.id + '/') && processAlive(handle)) {
        signalWorker(handle, 'SIGCONT'); signalWorker(handle, 'SIGTERM');
        setTimeout(() => { if (processAlive(handle)) signalWorker(handle, 'SIGKILL'); }, 3000).unref();
      }
      this.ledger.revoke(run.id, task.id); this.ledger.cancelApprovals(run.id, task.id);
      const previous = { executor: task.executor, contract_revision: task.contract_revision, execution_mode: executionMode(task),
        ...(revisedPaths ? { writable_paths: task.writable_paths } : {}) };
      task.execution_mode = revisedMode; delete task.native_submission; delete task.execution_blocker;
      if (revisedPaths) task.writable_paths = revisedPaths;
      if (revisedCommands) task.verification_commands = revisedCommands;
      if (input.executor) task.executor = input.executor;
      if (input.objective) task.objective = requireText(input.objective, 'objective');
      if (input.acceptance_criteria) {
        if (!input.acceptance_criteria.length) throw new Error('Acceptance criteria must not be empty');
        task.criteria = input.acceptance_criteria.map(c => requireText(c, 'acceptance criterion'));
      }
      task.contract_revision++; task.request_id = null; task.state = 'queued'; run.artifact = null; run.request_id = null; run.status = 'active'; delete run.last_error;
      const staging = join(run.directory, 'staging-' + randomUUID()); copySnapshot(join(run.directory, 'base'), staging, run.base);
      for (const other of run.tasks) if (other.id !== task.id && other.state === 'accepted') applyArtifact(other.artifacts.at(-1), staging);
      run.staging = staging; this.ledger.save(run);
      this.ledger.event(run.id, who.agent, task.executor, 'task.contract_changed', { task_id: task.id, previous, execution_mode: revisedMode,
        ...(revisedPaths ? { writable_paths: revisedPaths } : {}), contract_revision: task.contract_revision, reason: input.reason });
      queueMicrotask(() => this.tick()); return this.publicRun(run);
    }
    throw new Error('Unknown control action');
  }
  async approvalDecision(id, decision) {
    this.ledger.decide(id, decision);
    const row = this.ledger.db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
    const op = JSON.parse(row.payload), run = this.ledger.read(row.run_id), task = row.task_id === '$run' ? null : this.task(run, row.task_id);
    if (!task || !['waiting_user', 'running'].includes(task.state)) return;
    const waiting = task.state === 'waiting_user';
    if (decision === 'approved') {
      if (op.attempt !== task.attempt || op.workspace_hash !== manifestHash(manifest(task.workspace))) throw new Error('Task changed while approval was pending; request a new operation');
      task.state = 'running'; this.ledger.save(run);
      try { const result = await this.execute(run.id, task.id, { command: op.command, network: true, approval_id: id, request_key: op.request_key },
        { role: 'executor', agent: task.executor, run_id: run.id, task_id: task.id, attempt: task.attempt });
        if (waiting && result.status === 'running') {
          const latest = this.ledger.read(run.id); this.task(latest, task.id).resume_after_command = true; this.ledger.save(latest); return;
        }
      }
      catch (error) { const latest = this.ledger.read(run.id); latest.last_error = error.message; this.ledger.save(latest); throw error; }
    } else { task.network_denied = true; this.ledger.save(run); }
    if (waiting) {
      const latest = this.ledger.read(run.id), current = this.task(latest, task.id);
      current.state = 'queued'; latest.status = 'active'; this.ledger.revoke(run.id, task.id); this.ledger.save(latest); queueMicrotask(() => this.tick());
    }
  }
}
