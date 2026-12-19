import { Ledger } from './ledger.mjs';
import { connect, subscribeEvents, invoke } from './client.mjs';
import { pendingActions, waitForAction } from './wait.mjs';
import { createNotifications, isProgressEvent, reviewHandoffId } from './notifications.mjs';
import { coordinationPolicy } from './coordination-policy.mjs';

// The wait contract (wait.mjs, also the service RPC) owns how waiting works:
// mode=event holds one call until real pending actions arrive, and the bounded
// cap is derived from the coordination policy. The host never re-implements
// that loop; it validates the request against the actually configured
// transport window and delegates.
const WAIT_MODES = new Set(['event', 'bounded']);

// The waiting configuration is declared, never pretended. The default mode and
// the transport window always name their source: a host installed by the
// current installer receives COACT_HOST_WAIT_MODE=event plus the configured
// COACT_HOST_TOOL_TIMEOUT_MS, while a legacy host without that env keeps
// bounded waiting and reports its transport window as unknown instead of
// claiming an upgrade it did not get. The transport window is a client-side
// tool-call timeout — a transfer window only, never an execution deadline.
export function waitConfiguration(env = process.env, policy = coordinationPolicy()) {
  const modeEnv = env.COACT_HOST_WAIT_MODE;
  if (modeEnv !== undefined && !WAIT_MODES.has(modeEnv))
    throw new Error(`COACT_HOST_WAIT_MODE must be "event" or "bounded"; got ${JSON.stringify(modeEnv)}`);
  const budgetEnv = env.COACT_HOST_TOOL_TIMEOUT_MS;
  let transport_window_ms = null, transport_window_source = 'unknown';
  if (budgetEnv !== undefined) {
    const budget = Number(budgetEnv);
    if (!Number.isSafeInteger(budget) || budget <= 0)
      throw new Error(`COACT_HOST_TOOL_TIMEOUT_MS must be a positive integer number of milliseconds; got ${JSON.stringify(budgetEnv)}`);
    if (budget <= policy.wait_return_margin_ms)
      throw new Error('COACT_HOST_TOOL_TIMEOUT_MS must exceed the coordination wait_return_margin_ms');
    transport_window_ms = budget;
    transport_window_source = 'env:COACT_HOST_TOOL_TIMEOUT_MS';
  }
  return {
    mode: modeEnv ?? 'bounded',
    mode_source: modeEnv === undefined ? 'legacy_default' : 'env:COACT_HOST_WAIT_MODE',
    transport_window_ms,
    transport_window_source,
    transport_window_ms_declared_by_policy: policy.host_tool_timeout_ms,
    // A bounded wait must hand control back inside the transport window, so the
    // policy return margin is reserved from the configured budget. Without a
    // known window there is no lifted cap and the bare API bound stays
    // authoritative — an old integration keeps its old behavior exactly.
    bounded_wait_cap_ms: transport_window_ms === null ? null : transport_window_ms - policy.wait_return_margin_ms,
  };
}

// The host session owns everything the stdio wiring in host.mjs used to mix
// together: event listening and reconnect, pending-action receipts, reminders,
// statistics and shutdown management. createNotifications behavior and its
// data interface are unchanged; this module only orchestrates them. Collabs
// are injectable (connect/subscribe/waitForAction/invoke/openLedger) so tests
// can drive a real session without a daemon or a network hop.
export function createHostSession({
  identity, write = () => false, dataDir = process.env.COACT_DATA_DIR, env = process.env,
  policyRoot, openLedger: openLedgerOverride, connect: connectOverride, subscribe: subscribeOverride,
  waitForAction: waitForActionOverride, invoke: invokeOverride,
} = {}) {
  const policy = coordinationPolicy(policyRoot ?? dataDir);
  const waitConfig = waitConfiguration(env, policy);
  const connectImpl = connectOverride ?? connect;
  const subscribeImpl = subscribeOverride ?? subscribeEvents;
  const waitForActionImpl = waitForActionOverride ?? waitForAction;
  const invokeImpl = invokeOverride ?? invoke;

  let closed = false, started = false, unsubscribe, local, ownsLedger = false,
    reconcileTimer, poll, flushing, sweeping = false;
  const waiting = new Map(), reconciling = new Set(), reported = new Set();
  const controller = createNotifications({ write });
  const taskOf = (run, id) => { const task = run.tasks.find(t => t.id === id); if (!task) throw new Error('Unknown task'); return task; };

  // Recovery failures get one brief stderr diagnostic each; payloads, tokens
  // and repeated identical lines stay out of the log.
  const diagnostic = (what, error) => {
    const message = `coact-host: ${what}: ${error?.message || error}`;
    if (reported.has(message)) return;
    reported.add(message);
    console.error(message);
  };

  // One shared read-only ledger serves waits and background reconciliation: the
  // host never writes workflow state and never polls status through RPC observe.
  async function openLedger() {
    if (local) return local;
    const ledger = openLedgerOverride ? await openLedgerOverride() : await (async () => {
      const paths = await connectImpl(dataDir);
      return new Ledger(paths.root, { readOnly: true });
    })();
    if (!local) { local = ledger; ownsLedger = !openLedgerOverride; }
    return local;
  }

  // handledReports/handledProgress reach pendingActions as Sets: reports and
  // progress markers already delivered by a tool response stay quiet, while an
  // undelivered check survives cursor advancement and failed notifications.
  function handledInput(runId, asSet = true) {
    const input = {};
    const reports = controller.deliveredReports(runId);
    if (reports.length) input.handledReports = asSet ? new Set(reports) : reports;
    const progress = controller.handledProgress(runId);
    if (progress.length) input.handledProgress = asSet ? new Set(progress) : progress;
    return input;
  }

  // Reconcile persistent pending work after an event gap. The selector owns
  // event-mode filtering; the host must not suppress genuine abnormalities.
  async function reconcile(runId) {
    if (closed || !controller.tracking(runId) || controller.quiet(runId) || waiting.has(runId)) return;
    try {
      const ledger = await openLedger();
      if (closed || !controller.tracking(runId) || controller.quiet(runId) || waiting.has(runId)) return;
      controller.countBackgroundQuery(runId);
      let run;
      try { run = ledger.read(runId); }
      catch { controller.forget(runId); return; }
      const seq = ledger.db.prepare('SELECT MAX(seq) AS seq FROM timeline WHERE run_id=?').get(run.id).seq || 0;
      const actions = pendingActions({ ledger, task: taskOf }, run, identity,
        { ...handledInput(run.id), ...(waitConfig.mode === 'event' ? { mode: 'event' } : {}) });
      controller.sync(runId, actions, { revision: run.revision, seq, inFlight: waiting.has(runId) });
    } catch (error) { diagnostic('background reconcile failed', error); }
  }

  function scheduleReconcile(runId) {
    reconciling.add(runId);
    if (reconcileTimer) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      const ids = [...reconciling]; reconciling.clear();
      for (const id of ids) reconcile(id).catch(error => diagnostic('background reconcile failed', error));
    }, policy.host_debounce_ms);
    reconcileTimer.unref?.();
  }

  function handleEvent(event) {
    if (local) local.emit('event', event); // an in-flight wait wakes on the actual event
    if (!controller.tracking(event.run_id) || controller.quiet(event.run_id)) return;
    if (isProgressEvent(event.type)) return; // ordinary progress only updates the web page
    // No event type is echoed on its own: the resume response, the review
    // response and every other tool outcome already told this chat what
    // happened. Reconciliation alone turns real pending actions into reminders.
    scheduleReconcile(event.run_id);
  }

  async function listen() {
    if (closed || unsubscribe) return;
    const paths = await connectImpl(dataDir);
    const stop = await subscribeImpl(paths, handleEvent, error => {
      unsubscribe?.(); unsubscribe = undefined;
      // Event delivery is an enhancement: reconnect and immediately reconcile
      // the gap from persisted state.
      diagnostic('event stream lost; reconciling from persisted state', error);
      sweep().catch(error2 => diagnostic('background sweep failed', error2));
    });
    if (closed) stop?.();
    else unsubscribe = stop;
  }

  // The service declares its statistics capability in the ping response; a
  // service without the declaration stays unknown instead of being guessed at
  // from error messages, and no failure ever permanently disables statistics.
  async function metricsCapability() {
    try {
      const status = await invokeImpl('ping', {}, identity);
      if (status?.capabilities && typeof status.capabilities === 'object')
        return status.capabilities.host_metrics === true ? 'yes' : 'no';
    } catch (error) { diagnostic('service capability probe failed', error); }
    return 'unknown';
  }

  async function flushMetrics() {
    if (flushing) return;
    flushing = true;
    try {
      const entries = controller.snapshot();
      if (!entries.length) return;
      if ((await metricsCapability()) === 'no') return; // declared unsupported: keep stats in memory
      await invokeImpl('host_metrics', { entries }, identity);
    } catch (error) {
      // An unknown capability or a transient failure stays a deduplicated
      // diagnostic; statistics are retried on the next sweep.
      diagnostic('host metrics flush failed', error);
    } finally { flushing = false; }
  }

  async function sweep() {
    if (closed || sweeping) return;
    sweeping = true;
    try {
      await listen();
      for (const runId of controller.tracked()) {
        if (controller.quiet(runId)) continue; // a delivered terminal result ends regular monitoring
        await reconcile(runId);
      }
      await flushMetrics();
    } catch (error) { diagnostic('background sweep failed', error); } finally { sweeping = false; }
  }

  function runIdOf(args) { return typeof args?.run_id === 'string' && args.run_id ? args.run_id : null; }

  function recordResponse(name, args, result) {
    const runId = runIdOf(args);
    if (name === 'coact_start') {
      const started = Array.isArray(result) ? result[0] : result;
      if (typeof started?.id === 'string') { controller.track(started.id); controller.observeStatus(started.id, started.status); }
      return;
    }
    if (name === 'coact_wait') {
      if (runId) controller.deliver(runId, result?.actions, { status: result?.status });
      controller.countWait(runId, result?.next_action === 'keep_waiting' ? 'timeouts' : 'returned');
      flushMetrics().catch(error => diagnostic('host metrics flush failed', error));
      return;
    }
    // A verify response that carries a saved report delivers it: record it and
    // add nothing to any watch list — report ids are never run ids, and its
    // status describes the COMMAND, never the run, so it must not unsubscribe.
    if (name === 'coact_artifact') {
      if (args?.action === 'verify' && runId && typeof result?.id === 'string') controller.deliveredReport(runId, result.id);
      return;
    }
    if (name === 'coact_review') {
      if (args?.action === 'begin' && runId && typeof args.request_id === 'string' && typeof args.artifact_hash === 'string')
        controller.handledHandoff(runId, reviewHandoffId(runId, args));
    }
    // Every other response echoes the run view: a terminal result that already
    // came back through a tool response (review accept/changes, control cancel,
    // observe…) unsubscribes the run without another wait, and historical
    // observe output never starts monitoring.
    const status = Array.isArray(result) ? result[0]?.status : result?.status;
    if (runId && typeof status === 'string') controller.observeStatus(runId, status);
  }

  // wait/control/artifact/review attach this chat to the run; observe stays
  // pull-only and must never start background monitoring.
  function beginTool(name, args) {
    const runId = runIdOf(args);
    if (runId && name !== 'coact_observe' && !(name === 'coact_control' && args.action === 'open_detail')) controller.track(runId);
    controller.countTool(runId, name);
  }

  function resolveWaitMode(args) {
    // Explicit wait_ms always rides the bounded window, even on hosts whose
    // default mode is event; only event mode itself forbids wait_ms.
    const mode = args?.mode ?? (args?.wait_ms !== undefined ? 'bounded' : waitConfig.mode);
    if (!WAIT_MODES.has(mode)) throw new Error(`coact_wait mode must be "event" or "bounded"; got ${JSON.stringify(args?.mode)}`);
    if (mode === 'event' && args?.wait_ms !== undefined)
      throw new Error('coact_wait mode=event returns only real pending actions and rejects wait_ms; omit wait_ms or use mode=bounded');
    return mode;
  }

  function boundedInput(args, mode) {
    const { mode: declared, ...input } = args ?? {};
    const cap = waitConfig.bounded_wait_cap_ms;
    if (mode !== 'bounded') return input;
    // An old connection declares no transport budget: keep its conservative
    // response window rather than assuming that its client was upgraded.
    if (cap === null) {
      const legacyCap = policy.wait_response_ms + policy.wait_return_margin_ms;
      if (input.wait_ms > legacyCap)
        throw new Error(`Unconfigured legacy connection accepts wait_ms up to ${legacyCap}; reload an installation with a declared transport window for longer waits`);
      return input;
    }
    if (input.wait_ms === undefined) return { ...input, wait_ms: Math.min(policy.wait_response_ms, cap) };
    if (input.wait_ms > cap)
      throw new Error(`wait_ms ${input.wait_ms} exceeds the bounded wait cap ${cap} ms: transport window ${waitConfig.transport_window_ms} ms from ${waitConfig.transport_window_source} minus the ${policy.wait_return_margin_ms} ms return margin`);
    return input;
  }

  async function wait(args, options = {}) {
    const mode = resolveWaitMode(args);
    const input = boundedInput(args, mode);
    const ledger = await openLedger();
    waiting.set(args.run_id, (waiting.get(args.run_id) || 0) + 1);
    const handled = handledInput(args.run_id);
    const engine = { ledger, task: taskOf, root: policyRoot ?? dataDir };
    const waitPolicy = { ...policy,
      host_tool_timeout_ms: waitConfig.transport_window_ms ?? policy.host_tool_timeout_ms,
      wait_response_ms: Math.min(policy.wait_response_ms, waitConfig.bounded_wait_cap_ms ?? policy.wait_response_ms),
    };
    const payload = Object.keys(handled).length ? { ...input, ...handled } : input;
    try {
      // Direct delegation: the wait contract implements mode=event (one held
      // call that only real pending actions complete) and the policy-derived
      // bounded cap. The host validates the request against the actually
      // configured transport window and hands over once, abort signal and
      // progress callback included; a cancelled or closed connection aborts
      // the contract call without touching any worker.
      return await waitForActionImpl(engine, mode === 'event' ? { ...payload, mode: 'event' } : payload, identity, { ...options, policy: waitPolicy });
    } finally {
      const remaining = (waiting.get(args.run_id) || 1) - 1;
      if (remaining > 0) waiting.set(args.run_id, remaining); else waiting.delete(args.run_id);
    }
  }

  // Appended to coact_observe capabilities: the waiting ability this host can
  // honestly promise, together with the source of every declared number. MCP
  // Tasks are not implemented and no mode guarantees unlimited waiting; stream
  // notifications never wake the chat by themselves.
  function waitingCapability() {
    return { ...waitConfig, tasks: 'not_implemented', unlimited_wait_guaranteed: false,
      wake_semantics: 'Reminders are written to the notification stream and do not wake this chat; only a coact_wait or coact_observe(wait_ms) call already in flight observes events as they happen.',
      transport_semantics: 'The transport window is the MCP client tool-call timeout configured at install; reaching it cancels the in-flight call while workers keep running. Progress notifications report liveness and never extend it.' };
  }

  function start() {
    if (closed || started) return;
    started = true;
    poll = setInterval(() => { sweep().catch(error => diagnostic('background sweep failed', error)); }, policy.host_reconcile_ms);
    poll.unref?.();
    listen().catch(error => diagnostic('event subscription failed', error));
  }

  function close() {
    if (closed) return;
    closed = true;
    if (poll) clearInterval(poll);
    if (reconcileTimer) clearTimeout(reconcileTimer);
    unsubscribe?.();
    if (ownsLedger) local?.close();
    flushMetrics().catch(error => diagnostic('host metrics flush on close failed', error));
  }

  return { beginTool, recordResponse, wait, handleEvent, waitingCapability, start, close,
    get waitingCount() { return waiting.size; } };
}
