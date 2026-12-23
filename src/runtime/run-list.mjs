import { hasHandles, reviewFollowup } from './closure.mjs';
import { coordinationPolicy } from './coordination-policy.mjs';
import { homedir } from 'node:os';
import { realpathSync, existsSync } from 'node:fs';
import { matchesRunFilter, RUN_FILTERS } from '../../web/run-filter.js';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve, dirname, basename } from 'node:path';
import { processState } from './adapters.mjs';
import { displayTitle } from '../../web/titles.js';

const lastDecision = reviews => reviews?.length ? [{ decision: reviews.at(-1).decision }] : [];

function project(run, revision) {
  // Only transitional pauses/cancellations need an OS process check for their list label.
  const workers = ['paused', 'cancelled'].includes(run.status) && !run.pending_pause
    ? [run.review_worker, run.command, ...run.tasks.flatMap(t => [t.worker, t.review_worker, t.command])].filter(Boolean)
    : [];
  return { workers, review: {
    id: run.id, created_at: run.created_at, status: run.status, pending_pause: run.pending_pause,
    worker: hasHandles(run), review_owner: {started_at:run.review_owner?.started_at},
    tasks: run.tasks.map(t => ({ id:t.id, state:t.state, worker:hasHandles(t), review_owner:{started_at:t.review_owner?.started_at} }))
  }, pendingPause: !!run.pending_pause, row: {
    id: run.id, revision, created_at: run.created_at, workspace: run.workspace, leader: run.leader,
    status: run.status, closure: run.closure ? {kind:run.closure.kind} : undefined, freeze_blocked: run.freeze_blocked, title: displayTitle(run), objective: (run.objective || '').slice(0, 240),
    last_error: (run.last_error || '').slice(0, 512), reviews: lastDecision(run.reviews),
    tasks: run.tasks.map(t => ({ id: t.id, state: t.state, execution_blocker: t.execution_blocker, reviews: lastDecision(t.reviews) }))
  } };
}

export class RunList {
  checkConfigDirectory(directory) {
    if (!directory || typeof directory !== 'string') throw Error('请填写配置目录');
    let parent = resolve(directory.startsWith('~/') ? join(homedir(),directory.slice(2)) : directory);
    const tail = [];
    while (!existsSync(parent) && parent !== dirname(parent)) {
      tail.unshift(basename(parent));
      parent = dirname(parent);
    }
    const target = join(realpathSync(parent), ...tail);
    if (target === this.root) return;
    if (target.startsWith(this.root + '/')) throw Error('配置目录不能放入运行数据目录');
    for (const {workspace:stored} of this.db.prepare('SELECT DISTINCT workspace FROM runs').iterate()) {
      const workspace = existsSync(stored) ? realpathSync(stored) : stored;
      if (workspace === target || target.startsWith(workspace + '/') || workspace.startsWith(target + '/'))
        throw Error('配置目录不能与协作项目重叠');
    }
  }

  limits(id) {
    return this.db.prepare(`SELECT
      json_extract(payload, '$.max_tasks') AS max_tasks,
      json_extract(payload, '$.max_parallel') AS max_parallel
      FROM runs WHERE id = ?`).get(id) ?? null;
  }

  constructor(root) {
    this.root = realpathSync(root);
    this.db = new DatabaseSync(join(root, 'coact.sqlite'), { readOnly: true });
    this.cache = new Map();
  }

  page(before = null, filter = 'all') {
    if (!RUN_FILTERS.includes(filter)) throw Error('Invalid collaboration filter');
    if (before !== null && (typeof before?.id !== 'string' || typeof before.created_at !== 'string' || !before.id || !before.created_at))
      throw new Error('Invalid collaboration page cursor');
    this.db.exec('BEGIN');
    try {
      const rows = this.db.prepare('SELECT id,revision,created_at FROM runs ' +
        (before ? 'WHERE (created_at,id) < (?,?) ' : '') + 'ORDER BY created_at DESC,id DESC' + (filter === 'all' ? ' LIMIT 21' : ''))
        .all(...(before ? [before.created_at, before.id] : []));
      const total = this.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
      const read = this.db.prepare('SELECT payload FROM runs WHERE id=?');
      const pending = this.db.prepare("SELECT task_id,status,expires_at FROM approvals WHERE run_id=? AND status='pending' AND used=0 AND expires_at>?");
      const staleMs = coordinationPolicy(this.root).progress_stale_ms;
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const runs = [];
      for (const {id, revision} of rows) {
        let cached = this.cache.get(id);
        if (cached?.row.revision !== revision) {
          cached = project(JSON.parse(read.get(id).payload), revision);
          this.cache.set(id, cached);
        }
        const { row, workers, pendingPause } = cached;
        let status = row.status;
        if (pendingPause || (status === 'paused' && workers.some(w => processState(w) === 'alive'))) status = 'pausing';
        if (row.status === 'cancelled' && workers.some(w => processState(w) !== 'exited')) status = 'cancelling';
        const item = { ...row, status, approvals: pending.all(id, now) };
        // Recompute elapsed time even for cached rows, before filtering or paging.
        if (matchesRunFilter(item, 'review', nowMs)) {
          const followup = reviewFollowup(this.db, cached.review, nowMs, staleMs);
          if (followup) item.review_followup = followup;
        }
        if (matchesRunFilter(item, filter, nowMs)) runs.push(item);
        if (runs.length === 21) break;
      }
      const more = runs.length > 20;
      if (more) runs.pop();
      const last = runs.at(-1);
      return { runs, runs_page: { total, next_cursor: more ? { created_at: last.created_at, id: last.id } : null } };
    } finally { this.db.exec('ROLLBACK'); }
  }
}
