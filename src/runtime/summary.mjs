// 纯函数：按 run/approvals/processes 的实际状态给出交接摘要。
// 不修改输入，不读取系统、不调用网络、不引入外部依赖。
import { evaluate } from './verification.mjs';

// 子任务状态的优先级：越靠前越需要在摘要中体现
const TASK_PRIORITY = {
  review_requested: 0,
  reviewing: 1,
  running: 2,
  paused: 3,
  cancelled: 3,
  attention: 4,
  failed: 4,
  completed: 5,
  accepted: 6,
  launching: 7,
  queued: 8,
  waiting_user: 4,
};

function validApprovals(approvals, now) {
  return approvals.filter(a => a && a.status === 'pending' && !a.used
    && Number.isFinite(Date.parse(a.expires_at)) && Date.parse(a.expires_at) > now);
}

function processFor(task, processes) {
  const pid = task && task.worker ? task.worker.pid : undefined;
  if (pid === undefined || pid === null) return undefined;
  return processes.find(p => p && p.pid === pid);
}

// 多任务并行时不只看最后一个 task，按优先级挑最需要关注的
function pickTask(tasks) {
  let best;
  let bestRank = Infinity;
  for (const t of tasks) {
    if (!t) continue;
    const rank = TASK_PRIORITY[t.state] ?? 99;
    if (rank < bestRank) { best = t; bestRank = rank; }
  }
  return best;
}

// 停止确认要看全部相关进程：任何 alive/paused 的执行、验收或命令进程都不得报已停止
function stoppedPhase(status, processes) {
  if (processes.some(p => p && p.state === 'alive')) {
    return status === 'cancelled' ? '取消请求中，进程仍在运行' : '暂停请求中，进程仍在运行';
  }
  if (processes.some(p => p && p.state === 'paused')) return '进程暂停中';
  return status === 'cancelled' ? '已取消' : '已暂停';
}

function taskPhase(task, run, processes) {
  const proc = processFor(task, processes);
  switch (task.state) {
    case 'review_requested': return { phase: '等待leader验收', responsible: run.leader };
    case 'reviewing': return { phase: 'leader验收中', responsible: run.leader };
    case 'running':
      return {
        phase: proc && proc.state === 'alive' ? '正在工作' : '执行状态待确认',
        responsible: task.executor,
      };
    case 'paused':
    case 'cancelled':
      return {
        phase: stoppedPhase(task.state, processes),
        responsible: task.executor,
      };
    case 'attention':
      return { phase: '需要处理', responsible: run.leader };
    case 'launching':
      return { phase: '正在连接执行端', responsible: task.executor };
    case 'queued':
      return { phase: '等待执行', responsible: task.executor };
    case 'waiting_user':
      return { phase: '等待重新确认授权', responsible: run.leader };
    case 'accepted':
      // The public phase string stays API-compatible; the accurate patch-vs-
      // integration explanation rides in the additive delivery_note field.
      return { phase: '子任务已验收，等待整体交付', responsible: run.leader,
        delivery_note: '已验收，补丁已交付；Coact 未自动合入原项目，外部手动合入状态未记录。' };
    case 'failed':
      return {
        phase: run.last_error ? `执行失败：${run.last_error}` : '执行失败，需要处理',
        responsible: run.leader,
      };
    case 'completed':
      // Only an actually integrated result may claim 合入; a patch delivery is
      // stated as such and the external manual merge state is never inferred.
      return run.result && run.result.integrated
        ? { phase: '已完成并集成', responsible: run.leader, delivery_note: '成果已集成到原项目。' }
        : { phase: '已完成（仅补丁，未集成）', responsible: run.leader,
            delivery_note: 'Coact 未自动合入原项目（仅补丁交付）；外部手动合入状态未记录。' };
    default:
      return { phase: `任务状态：${task.state}`, responsible: run.leader };
  }
}

export function summarizeRun(run, approvals = [], processes = [], now = Date.now(), taskMonitoring = null) {
  const tasks = Array.isArray(run.tasks) ? run.tasks : [];

  let phase;
  let responsible = run.leader;
  let needs_user = false;
  let delivery_note = null;

  if (run.closure) {
    phase = run.closure.kind === 'external' ? '已另行交付' : '已被替代';
    delivery_note = phase;
  } else if (validApprovals(approvals, now).length > 0) {
    phase = '等待用户授权';
    responsible = '用户';
    needs_user = true;
  } else if (run.status === 'completed') {
    // run 终态优先：Coact 里完成后的子任务是 accepted/completed，不能只看子任务。
    // 只有 result.integrated 为真才能宣称已合入；补丁交付如实说明未自动合入。
    // phase 保持既有 API 措辞，准确的交付解释放在新增的 delivery_note 字段。
    if (run.result && run.result.integrated) {
      phase = '已完成并集成';
      delivery_note = '成果已集成到原项目。';
    } else {
      phase = '已完成（仅补丁，未集成）';
      delivery_note = 'Coact 未自动合入原项目（仅补丁交付）；外部手动合入状态未记录。';
    }
  } else if (run.status === 'review_requested') {
    phase = '等待leader验收';
  } else if (run.status === 'reviewing') {
    phase = 'leader验收中';
  } else if (run.status === 'integrating') {
    phase = '正在集成验证';
  } else if (run.status === 'paused' || run.status === 'cancelled') {
    // 暂停/取消由 run.status 决定；是否已停止要看全部相关进程
    phase = stoppedPhase(run.status, processes);
  } else if (tasks.some(t => t.execution_blocker)) {
    phase = '原生执行等待项目授权'; responsible = '用户'; needs_user = true;
  } else if (run.status === 'attention' || run.status === 'failed') {
    phase = run.status === 'failed' && run.last_error
      ? `执行失败：${run.last_error}`
      : '需要处理';
  } else {
    const task = pickTask(tasks);
    if (task) {
      ({ phase, responsible, delivery_note } = taskPhase(task, run, processes));
    } else {
      phase = `状态：${run.status}`;
    }
  }

  const delivery = (run.artifact && run.artifact.directory) || run.workspace || '';
  // Per-task substantive progress (task_id/source/age_ms) rides along when the
  // engine supplies it, so a handoff can show that task A is stale even while
  // task B's progress or transport activity keeps the run looking busy.
  // delivery_note is additive: the API phase strings stay unchanged, and the
  // web app renders the note wherever the delivery status is shown.
  return { phase, responsible, needs_user, delivery,
    ...(delivery_note ? { delivery_note } : {}),
    ...(Array.isArray(taskMonitoring) ? { monitoring: { tasks: taskMonitoring } } : {}) };
}

// Public verification matrix: only REAL configured gates are reported. A run
// without a configured verification plan reports no scopes at all — a missing
// plan is never rendered as a pass. Each scope carries the full evaluator
// result (complete/status/layers/gates/required/baseline/exceptions), so the
// UI can distinguish 代码失败 / 环境受阻 / 未执行 instead of one red blob.
// Run-level V0 baseline preflight results, published from the ACTUAL preflight
// reports plus the frozen plan/input identity. These gates really executed
// against the frozen input copy BEFORE the executors started; they are history,
// never a waiver — integration still executes and enforces every final required
// gate (V0 included) with its own attempt bindings, so the gate list itself
// stays 未执行 until then and unexecuted V3/V4 gates never turn green.
function baselinePreflight(run) {
  if (!Array.isArray(run.preflight) || !run.preflight.length) return null;
  // The plan identity is the one FROZEN when the preflight initialized
  // (run.preflight_plan), never whatever plan happens to be current while a
  // summary is rendered. A missing frozen identity is omitted instead of
  // silently re-branded with the current plan.
  const plan = run.preflight_plan || null;
  return run.preflight.map(entry => {
    const report = entry.command_id ? (run.final_reports || []).find(r => r.command_id === entry.command_id) : null;
    let state = entry.state !== 'done' ? (entry.command_id ? 'running' : 'pending')
      : entry.code === 0 && !entry.reason ? 'passed'
      : String(entry.reason || '').startsWith('environment_blocked') ? 'environment_blocked' : 'code_failure';
    let unavailable = null;
    if (state === 'passed') {
      // 'passed' requires the MATCHING ACTUAL report: the same producing
      // command_id, the same argv, and the frozen input identity the
      // preflight declared. A missing or mismatching report stays
      // unavailable — a recorded outcome is never displayed as confirmed
      // without the actual report behind it.
      const confirmed = Boolean(report
        && JSON.stringify(report.argv) === JSON.stringify(entry.command)
        && run.preflight_input?.source_hash
        && report.input_hash === run.preflight_input.source_hash);
      if (!confirmed) {
        state = 'unavailable';
        unavailable = report ? 'the recorded report does not match the frozen baseline input/argv identity'
          : 'the actual baseline report is missing; the recorded outcome cannot be confirmed';
      }
    }
    return { gate_id: entry.gate_id, layer: 'V0', command: entry.command, state,
      ...(entry.state === 'done' ? { code: entry.code ?? null } : {}),
      ...(unavailable || entry.reason ? { reason: unavailable || entry.reason } : {}),
      workspace: run.preflight_input?.workspace_key || 'input',
      ...(run.preflight_input?.source_hash ? { source_hash: run.preflight_input.source_hash } : {}),
      ...(plan ? { plan } : {}),
      ...(entry.command_id ? { command_id: entry.command_id } : {}),
      ...(report ? { report_id: report.id, at: report.at } : {}) };
  });
}

export function summarizeVerification(run, taskScopes = []) {
  if (!run || typeof run !== 'object') return { scopes: [] };
  // Task verification scopes are public even when the run has no final plan:
  // a task's configured gates report their real states, never a vacuous pass.
  if (!run.final_plan || !Array.isArray(run.final_evidence)) return { scopes: [...taskScopes] };
  // Configured pending gates are public even before integration composes the
  // full binding context: with a minimal context every gate renders as 未执行
  // (not_run) instead of the matrix being hidden until the context exists.
  const context = run.verification_context || { contract_revision: run.contract_revision || 1, attempt: null,
    source_hashes: {}, environment_fingerprints: {}, git_base: null, executor_identity: null, leader_identity: null };
  let result;
  try { result = evaluate(run.final_plan, run.final_evidence, { context }); }
  catch (error) { return { scopes: [...taskScopes], evaluation_error: String(error?.message || error) }; }
  const baseline_preflight = baselinePreflight(run);
  // Publish the ACTUAL earlier baseline through the EXISTING gate projection:
  // the web consumes scopes[].gates, so every still-unexecuted (not_run) V0
  // gate displays its real preflight outcome with an explicit historical/
  // preflight marker. This is DISPLAY of the earlier baseline — never
  // pre-minted evidence: complete is untouched (stays false), unexecuted
  // V3/V4 gates stay not_run, a gate that already holds real integration
  // evidence is never overridden, and during integration the gate uses its
  // own real evidence normally.
  const gates = baseline_preflight
    ? result.gates.map(gate => {
        if (gate.state !== 'not_run' || gate.layer !== 'V0') return gate;
        const preflight = baseline_preflight.find(p => p.gate_id === gate.gate_id);
        if (!preflight) return gate;
        return { ...gate, state: preflight.state,
          ...(preflight.reason ? { reason: preflight.reason } : {}),
          preflight: true,
          preflight_outcome: { command: preflight.command, code: preflight.code ?? null, workspace: preflight.workspace,
            ...(preflight.source_hash ? { source_hash: preflight.source_hash } : {}),
            ...(preflight.plan ? { plan: preflight.plan } : {}),
            ...(preflight.command_id ? { command_id: preflight.command_id } : {}),
            ...(preflight.report_id ? { report_id: preflight.report_id } : {}) },
          preflight_note: 'Historical run-level V0 baseline preflight executed on the frozen input copy before the executors; this display never waives the final required gate, which integration still executes and enforces with its own evidence.' };
      })
    : result.gates;
  return { scopes: [{ task_id: null,
    ...(baseline_preflight ? { baseline_preflight,
      baseline_preflight_note: 'Run-level V0 baseline preflight executed before the executors on the frozen input copy; these are its real historical results (success / code failure / environment block). The final required gates are still executed and enforced during integration.' } : {}),
    ...result, ...(baseline_preflight ? { gates } : {}) }, ...taskScopes] };
}
