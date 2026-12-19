import { hash } from './config.mjs';

// Event types that only feed the web page. Ordinary adapter progress, file
// reads/writes and session lifecycle churn never justify interrupting the
// original chat, no matter how many arrive: the host reconciles real pending
// actions instead of echoing event types.
export const PROGRESS_EVENTS = new Set([
  'file.read', 'file.written', 'file.deleted',
  'adapter.activity', 'adapter.usage', 'adapter.native_progress', 'adapter.connected',
  'adapter.tools_requested', 'adapter.native_summary', 'adapter.stream_warning', 'adapter.retry',
  'session.observed', 'session.started', 'session.exited',
  'policy.monitoring', 'heartbeat', 'transport.activity', 'title.changed',
]);
export const isProgressEvent = type => PROGRESS_EVENTS.has(type);

const MESSAGES = {
  begin_review: 'Coact 有新交接；调用 coact_wait 接手，按需用 coact_observe 读取详情。',
  continue_review: 'Coact 有交接待继续；调用 coact_wait 接手，按需用 coact_observe 读取详情。',
  approval_required: 'Coact 有待你决定的审批；调用 coact_wait 获取详情。',
  needs_attention: 'Coact 协作需要处理；调用 coact_wait 获取原因与建议。',
  paused: 'Coact 协作已暂停；调用 coact_observe 查看状态，恢复用 coact_control。',
  finished: 'Coact 协作已结束；调用 coact_wait 读取最终结果。',
  verification_completed: 'Coact 验证已保存报告；用 coact_wait 的 command_id 读取，不会重跑。',
  inspect_progress: 'Coact 需要确认任务进度；调用 coact_observe 查看详情。',
  resume_required_for_coordination: '此协作由其他会话协调；需要接手时先用 coact_control 恢复或转移领导。',
  default: 'Coact 有新交接；调用 coact_wait 接手，按需用 coact_observe 读取详情。',
};

const TERMINAL_STATUS = new Set(['completed', 'cancelled', 'failed']);

// One stable dedup key per pending action. begin/continue review share the
// run+task+request+artifact handoff_id, so one immutable delivery can only
// ever produce one reminder.
export function actionKey(action) {
  if (typeof action?.handoff_id === 'string' && action.handoff_id) return 'handoff:' + action.handoff_id;
  if (typeof action?.approval_id === 'string' && action.approval_id) return 'approval:' + action.approval_id;
  if (typeof action?.report_id === 'string' && action.report_id) return 'report:' + action.report_id;
  switch (action?.action) {
    case 'inspect_progress': {
      // Stable identity first: per-minute observations of the same stall share
      // one reminder key, while a moved marker (real progress happened, the
      // task went stale again) is a genuinely new reminder. Real abnormal
      // states keep their own stable keys below.
      const markers = Array.isArray(action.progress_markers) ? action.progress_markers
        : typeof action.progress_markers === 'string' && action.progress_markers ? [action.progress_markers] : [];
      if (markers.length) return 'progress:' + hash(markers.join('\n'));
      const tasks = Array.isArray(action.task_ids) ? action.task_ids : [];
      if (tasks.length) return 'progress:' + hash(tasks.join('\n'));
      return 'progress:' + String(action.observation_seq ?? '');
    }
    case 'needs_attention': return 'attention:' + String(action.task_id ?? '$run') + ':' + hash(String(action.reason ?? ''));
    case 'resume_required_for_coordination': return 'resume:' + String(action.leader ?? '');
    case 'finished': return 'finished:' + String(action.status ?? '');
    case 'paused': return 'paused';
    default: return 'action:' + String(action?.action ?? 'unknown') + ':' + hash(JSON.stringify(action?.details ?? null));
  }
}

// handoff keys identify an immutable delivery and stay quiet for the whole
// process once reminded or taken over; every other key is episode-scoped and
// may remind again if it disappears and later reappears.
export const isImmutableKey = key => typeof key === 'string' && key.startsWith('handoff:');

// The host computes the same handoff_id the wait contract uses when its own
// session begins a review, so the follow-up continue_review never re-reminds.
export function reviewHandoffId(runId, { task_id, request_id, artifact_hash } = {}) {
  return hash([runId, task_id && task_id !== '$run' ? task_id : '$run', request_id, artifact_hash].join(':'));
}

// handledReports/handledProgress travel over RPC as arrays and must reach
// pendingActions as Sets (interface agreement with the engine-side wait
// contract). Reports and progress markers already handed to the model by a
// tool response are quiet; the record never consumes anything and a pure
// pendingActions call recovers them.
export function toHandledReports(value) {
  if (!Array.isArray(value)) return null;
  return new Set(value.filter(id => typeof id === 'string' && id && id.length <= 300).slice(0, 1000));
}

function freshCounters() {
  return { notifications: { generated: 0, written: 0, suppressed: 0, failed: 0 },
    waits: { returned: 0, timeouts: 0 }, background_queries: 0, tool_calls: {} };
}
function hasCounts(counters) {
  return counters.background_queries > 0 || Object.keys(counters.tool_calls).length > 0
    || Object.values(counters.notifications).some(n => n > 0) || Object.values(counters.waits).some(n => n > 0);
}

// The notification state machine. It only READS workflow state handed to it:
// reminding, failing to write and quieting a version never consumes a pending
// handoff, and write payloads carry task/version/action references only.
export function createNotifications({ write = () => false } = {}) {
  const runs = new Map(), metrics = new Map();
  const stateFor = runId => {
    let state = runs.get(runId);
    if (!state) runs.set(runId, state = { keys: new Map(), active: new Set(), reports: new Set(), progress: new Set(), finished: false });
    return state;
  };
  const countersFor = runId => {
    let counters = metrics.get(runId);
    if (!counters) metrics.set(runId, counters = freshCounters());
    return counters;
  };
  const tracked = runId => typeof runId === 'string' && runId && runs.has(runId);
  const attempt = payload => { try { return write(payload) === true; } catch { return false; } };
  const notification = (runId, action, meta) => ({
    run_id: runId, ...(Number.isInteger(meta.revision) ? { revision: meta.revision } : {}),
    ...(Number.isInteger(meta.seq) ? { seq: meta.seq } : {}),
    type: action?.action || 'coact.handoff', message: MESSAGES[action?.action] || MESSAGES.default,
    ...(Number.isInteger(meta.pending_total) ? { pending_total: meta.pending_total } : {}), ...action });

  return {
    track(runId) { if (typeof runId === 'string' && runId) stateFor(runId); },
    forget(runId) { runs.delete(runId); },
    tracking: tracked,
    tracked: () => [...runs.keys()],
    quiet(runId) { return runs.get(runId)?.finished === true; },
    // The host's own session began this review: the same artifact version stays
    // quiet instead of reverse-reminding the chat that just took it over.
    handledHandoff(runId, handoffId) {
      if (tracked(runId) && typeof handoffId === 'string' && handoffId) stateFor(runId).keys.set('handoff:' + handoffId, 'handoff');
    },
    // A report already returned by a tool response is recorded as delivered;
    // the record only quiets future reminders and explicit command_id reads
    // still work.
    deliveredReport(runId, reportId) {
      if (tracked(runId) && typeof reportId === 'string' && reportId) stateFor(runId).reports.add(reportId);
    },
    deliveredReports(runId) { return [...(runs.get(runId)?.reports || [])]; },
    // Progress-check markers recorded only when a tool response actually
    // delivered the check; a notification write never counts as a check.
    handledProgress(runId) { return [...(runs.get(runId)?.progress || [])]; },
    observeStatus(runId, status) {
      const state = runs.get(runId);
      if (!state || typeof status !== 'string') return;
      state.finished = TERMINAL_STATUS.has(status);
      // Episode history ends with the collaboration; a retry starts fresh.
      if (state.finished) state.active.clear();
    },
    // Actions handed to the model inside a tool response: quiet them so the
    // next reconciliation does not re-remind, without consuming any of them.
    deliver(runId, actions, { status } = {}) {
      const state = runs.get(runId);
      if (!state) return;
      for (const action of Array.isArray(actions) ? actions : []) {
        const key = actionKey(action);
        state.keys.set(key, isImmutableKey(key) ? 'handoff' : 'episode');
        state.active.add(key);
        if (action?.action === 'verification_completed' && typeof action.report_id === 'string') state.reports.add(action.report_id);
        if (action?.action === 'inspect_progress') {
          const markers = Array.isArray(action.progress_markers) ? action.progress_markers
            : typeof action.progress_markers === 'string' && action.progress_markers ? [action.progress_markers] : [];
          for (const marker of markers) if (typeof marker === 'string' && marker) state.progress.add(marker);
        }
      }
      if (typeof status === 'string') {
        state.finished = TERMINAL_STATUS.has(status);
        if (state.finished) state.active.clear();
      }
    },
    // Reconcile one run against the current pending actions. At most one
    // message is written per sync; extra new actions ride along as references
    // in pending_total and all become quiet together with the representative.
    sync(runId, actions, { revision, seq, inFlight = false } = {}) {
      const state = stateFor(runId), counters = countersFor(runId);
      const list = Array.isArray(actions) ? actions : [], previous = state.active, current = new Set();
      let suppressed = 0;
      const fresh = [];
      // A terminal result already handed back through a tool response ends
      // regular monitoring: nothing here generates reminders until it reopens.
      if (state.finished) return { written: 0, suppressed: list.length, failed: 0, payloads: [] };
      for (const action of list) {
        const key = actionKey(action);
        current.add(key);
        const held = state.keys.get(key);
        const reappeared = held === 'episode' && !previous.has(key);
        const delivered = action?.action === 'verification_completed' && typeof action.report_id === 'string'
          && state.reports.has(action.report_id);
        // While a wait is in flight its response delivers the handoffs; after
        // it returns they arrive here as delivered keys, not as new reminders.
        if (inFlight || (held && !reappeared) || delivered) { counters.notifications.suppressed++; suppressed++; continue; }
        fresh.push({ key, action });
      }
      state.active = current;
      for (const [key, kind] of state.keys) if (kind === 'episode' && !current.has(key)) state.keys.delete(key);
      if (inFlight || !fresh.length) return { written: 0, suppressed, failed: 0, payloads: [] };
      counters.notifications.generated += fresh.length;
      const payload = notification(runId, fresh[0].action, { revision, seq, pending_total: list.length });
      if (!attempt(payload)) { counters.notifications.failed++; return { written: 0, suppressed, failed: 1, payloads: [] }; }
      for (const { key } of fresh) state.keys.set(key, isImmutableKey(key) ? 'handoff' : 'episode');
      counters.notifications.written++;
      return { written: 1, suppressed, failed: 0, payloads: [payload] };
    },
    countTool(runId, tool) {
      if (typeof tool !== 'string' || !tool) return;
      const counters = countersFor(typeof runId === 'string' && runId ? runId : '_host');
      counters.tool_calls[tool] = (counters.tool_calls[tool] || 0) + 1;
    },
    countWait(runId, kind) {
      const counters = countersFor(typeof runId === 'string' && runId ? runId : '_host');
      counters.waits[kind === 'timeouts' ? 'timeouts' : 'returned']++;
    },
    countBackgroundQuery(runId) { countersFor(typeof runId === 'string' && runId ? runId : '_host').background_queries++; },
    // Cumulative per-session totals; the service stores them under
    // (run_id, session_key) so a flush can safely replace previous values.
    snapshot() {
      return [...metrics].filter(([, counters]) => hasCounts(counters))
        .map(([run_id, counters]) => ({ run_id, counters: structuredClone(counters) }));
    },
  };
}
