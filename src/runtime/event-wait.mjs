import { coordinationPolicy } from './coordination-policy.mjs';
import { pendingActions } from './actions.mjs';

// Event types that never wake a wait on their own: adapter chatter, transport
// keepalives and process observations are not handoffs. Their timeline rows
// still move the change probe below, so the periodic repair check remains the
// safety net for anything they could carry.
const noisy = new Set(['file.read', 'adapter.activity', 'adapter.usage', 'session.observed', 'policy.monitoring', 'heartbeat', 'transport.activity']);

const defaultSchedule = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

// Waits for real pending workflow work. Events wake the wait immediately, a
// repair check every wait_repair_ms recovers lost events and direct state
// saves, and a single cheap probe (workflow revision + timeline seq) skips the
// full run reload while nothing changed, so a large run is not re-read every
// second. Event mode has no response window at all: it ends only for real
// todos, cancellation or connection close, never because time passed. Bounded
// mode is the legacy call path — its ceiling derives from the coordination
// policy (host tool timeout minus the return margin), never an execution
// deadline, and models do not run this loop.
export async function waitForAction(engine, input, who, { signal, policy, schedule = defaultSchedule } = {}) {
  if (who?.role !== 'leader') throw new Error('Only the host leader can wait for handoffs');
  const timings = policy ?? coordinationPolicy(engine?.root);
  const mode = input.mode ?? 'bounded';
  if (mode !== 'event' && mode !== 'bounded') throw new Error('mode must be "event" or "bounded"');
  // An event wait ends only for real todos or cancellation by definition; a
  // wait_ms next to it is ambiguous about which contract the caller wants.
  if (mode === 'event' && input.wait_ms !== undefined)
    throw new Error('mode "event" returns only for real pending actions; drop wait_ms or request bounded mode');
  const repairMs = timings.wait_repair_ms;
  const windowCap = timings.host_tool_timeout_ms - timings.wait_return_margin_ms;
  if (!Number.isSafeInteger(repairMs) || repairMs <= 0 || !Number.isSafeInteger(windowCap) || windowCap <= 0)
    throw new Error('coordination policy needs a positive wait_repair_ms and a host_tool_timeout_ms above wait_return_margin_ms');
  const waitForever = mode === 'event';
  // Bounded wait_ms validation shares one bound with the bare API default.
  const windowMs = waitForever ? null : input.wait_ms ?? timings.wait_response_ms;
  const offset = input.action_offset ?? 0;
  if (!waitForever && (!Number.isInteger(windowMs) || windowMs < 0 || windowMs > windowCap)
    || !Number.isInteger(offset) || offset < 0
    || input.cursor !== undefined && (!Number.isInteger(input.cursor) || input.cursor < 0))
    throw new Error(`wait_ms must be 0..${windowCap} (host_tool_timeout_ms minus wait_return_margin_ms); action_offset must be nonnegative`);
  const deadline = waitForever ? null : Date.now() + windowMs;
  let wake;
  const notify = event => {
    if (event.run_id !== input.run_id || noisy.has(event.type)) return;
    wake?.();
  };
  engine.ledger.on('event', notify);
  try {
    // One prepared statement answers "did anything change?" without loading
    // the run payload: a workflow save bumps the revision, every persisted
    // event bumps the timeline seq, so lost events and eventless saves are
    // both caught while an unchanged large run is never re-read.
    const probe = engine.ledger.db
      .prepare('SELECT (SELECT MAX(seq) FROM timeline WHERE run_id=?) AS seq, (SELECT revision FROM runs WHERE id=?) AS revision');
    const observed = () => probe.get(input.run_id, input.run_id);
    // The baseline is the state the last check actually covered: anything
    // saved or persisted after it forces a fresh check, so no change is lost.
    let covered = null, status = null;
    for (;;) {
      signal?.throwIfAborted();
      const seen = observed();
      const settled = covered && covered.revision === seen.revision && covered.seq === seen.seq;
      if (!settled) {
        const run = engine.ledger.read(input.run_id);
        status = run.status;
        const all = pendingActions(engine, run, who, input);
        covered = seen;
        if (all.length) {
          if (offset >= all.length) throw new Error('action_offset is out of range; restart at 0 for the current pending actions');
          const actions = all.slice(offset, offset + 6);
          return { id: run.id, status: run.status, revision: run.revision, next_cursor: observed().seq,
            next_action: actions[0].action, actions, actions_total: all.length,
            next_action_offset: offset + actions.length < all.length ? offset + actions.length : null,
            ...(input.command_id ? { waiting_command_id: input.command_id } : {}), background_review: run.background_review === true };
        }
      }
      const remaining = waitForever ? null : deadline - Date.now();
      if (!waitForever && remaining <= 0) return { id: input.run_id, status, next_action: 'keep_waiting',
        next_cursor: observed().seq, command_id: input.command_id, wait_again: true };
      // Sleep until an event, the repair interval or the host signal ends the
      // wait. Every exit path releases the timer and the abort listener, so a
      // cancelled or disconnected wait leaves nothing behind and never touches
      // a running executor.
      await new Promise((resolve, reject) => {
        let cancelTimer = null;
        const leave = () => { cancelTimer?.(); signal?.removeEventListener('abort', onAbort); wake = null; };
        function onTimer() { leave(); resolve(); }
        function onAbort() { leave(); reject(signal.reason); }
        cancelTimer = schedule(onTimer, waitForever ? repairMs : Math.min(repairMs, remaining));
        wake = onTimer;
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
  } finally { engine.ledger.off('event', notify); }
}
