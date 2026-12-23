import { requireText } from './config.mjs';

const pending = new Set(['review_requested', 'reviewing']);

export function hasHandles(target) {
  return !!(target.worker || target.review_worker || target.command ||
    (target.native_submission && !(target.native_submission.exited === true && target.request_id
      && target.artifacts?.at(-1)?.request_id === target.request_id)));
}

// A stale handoff is a prompt to check ownership, never a deadline or proof
// that the leader has exited. Ignore polling and unrelated sibling activity.
export function reviewFollowup(db, run, now, staleMs) {
  if (!['active', 'review_requested', 'reviewing'].includes(run.status) || run.pending_pause) return;
  const targets = pending.has(run.status) ? [run] : run.tasks.filter(t => pending.has(t.state));
  const waiting = new Map();
  for (const target of targets) {
    const id = target === run ? '$run' : target.id;
    if (typeof id === 'string' && id && !hasHandles(target)) waiting.set(id, target);
  }
  if (!waiting.size) return;
  // One backwards scan for all pending tasks. A resume covers all remaining
  // targets, whereas progress on a sibling must not hide an older handoff.
  const recent = db.prepare(`SELECT at,type,json_extract(payload,'$.task_id') AS task_id
    FROM timeline WHERE run_id=? AND type IN ('leader.resumed','review.requested','review.started',
    'verification.completed','verification.interrupted') ORDER BY seq DESC`);
  const stale = [];
  const check = (id, at) => {
    if (now - Date.parse(at) >= staleMs) stale.push({id, at});
  };
  let resumed;
  for (const event of recent.iterate(run.id)) {
    if (event.type === 'leader.resumed') { resumed = event.at; break; }
    if (waiting.delete(event.task_id)) check(event.task_id, event.at);
    if (!waiting.size) break;
  }
  for (const [id, target] of waiting)
    check(id, resumed || target.review_owner?.started_at || run.created_at);
  if (!stale.length) return;
  stale.sort((a, b) => a.at.localeCompare(b.at));
  return { since: stale[0].at, task_id: stale[0].id, count: stale.length };
}

export function canCloseReview(run) {
  return !run.closure && !run.result && !run.pending_pause && !hasHandles(run)
    && ['active','review_requested','reviewing','attention'].includes(run.status)
    && (pending.has(run.status) || run.tasks.some(t => pending.has(t.state)))
    && run.tasks.every(t => !hasHandles(t) && ['accepted','completed','cancelled','reviewing','review_requested'].includes(t.state));
}

// Browser-only, explicit disposition of an outstanding review. Never call the
// cancel path: that signals processes and can dispose isolated workspaces.
export function closeReview(engine, input) {
  const id = requireText(input.run_id, 'run_id', 80);
  if (input.confirmed !== true || input.task_id != null) throw Error('请明确确认结束整项协作');
  const kind = input.kind;
  if (!['external', 'superseded'].includes(kind)) throw Error('请选择另行交付或已被替代');
  const reason = requireText(input.reason, '收口原因', 2000);
  const evidence = requireText(input.evidence, '交付位置与核对证据', 3000);
  const successor = kind === 'superseded' ? requireText(input.successor, '替代协作 ID', 80) : null;
  const { ledger } = engine;
  return ledger.transaction(() => {
    const run = ledger.read(id);
    if (run.revision !== input.expected_revision) throw Error('协作已变化，请刷新后重新核对');
    engine.assertNotCleaning(id);
    if (!canCloseReview(run)) throw Error('仅可结束待验收且没有待交付任务、未确认进程的协作');
    if (engine.integrations.has(id)
        || [...engine.children.keys(), ...engine.commands.keys()].some(key => key.startsWith(id + '/')))
      throw Error('还有任务未交付或进程状态未确认，不能收口');
    if (ledger.approvals(id).some(a => a.status === 'pending' && !a.used && Date.parse(a.expires_at) > Date.now()))
      throw Error('仍有授权等待处理，不能收口');
    if (successor) {
      const replacement = ledger.read(successor);
      if (replacement.id === id || replacement.workspace !== run.workspace ||
          replacement.status !== 'completed' || !replacement.result)
        throw Error('替代协作必须是同项目已完成交付的另一项协作');
    }
    const closure = {
      kind, reason, evidence, successor, at: new Date().toISOString(),
      previous_status: run.status, previous_revision: run.revision,
      artifact_hash: run.artifact?.digest ?? null,
      tasks: run.tasks.map(t => ({id:t.id, state:t.state, artifact_hash:t.artifacts?.at(-1)?.digest ?? null}))
    };
    // Reuse the existing stopped terminal state for old hosts. This is not
    // acceptance, and no result, review decision or previous receipt is edited.
    run.previous_status = run.status;
    run.status = 'cancelled';
    run.closure = closure;
    ledger.revoke(id);
    ledger.cancelApprovals(id);
    ledger.save(run);
    ledger.event(id, 'user', run.leader, 'run.closed', closure);
    return { id, revision:run.revision, status:run.status, closure };
  });
}
