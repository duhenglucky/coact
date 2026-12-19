import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { processState } from './adapters.mjs';
import { displayTitle } from '../../web/titles.js';

const lastDecision = reviews => reviews?.length ? [{ decision: reviews.at(-1).decision }] : [];

function project(run, revision) {
  // Only transitional pauses/cancellations need an OS process check for their list label.
  const workers = ['paused', 'cancelled'].includes(run.status) && !run.pending_pause
    ? [run.review_worker, run.command, ...run.tasks.flatMap(t => [t.worker, t.review_worker, t.command])].filter(Boolean)
    : [];
  return { workers, pendingPause: !!run.pending_pause, row: {
    id: run.id, revision, created_at: run.created_at, workspace: run.workspace, leader: run.leader,
    status: run.status, title: displayTitle(run), objective: (run.objective || '').slice(0, 240),
    last_error: (run.last_error || '').slice(0, 512), reviews: lastDecision(run.reviews),
    tasks: run.tasks.map(t => ({ id: t.id, state: t.state, execution_blocker: t.execution_blocker, reviews: lastDecision(t.reviews) }))
  } };
}

export class RunList {
  constructor(root) {
    this.db = new DatabaseSync(join(root, 'coact.sqlite'), { readOnly: true });
    this.cache = new Map();
  }

  page(before = null) {
    if (before !== null && (typeof before?.id !== 'string' || typeof before.created_at !== 'string' || !before.id || !before.created_at))
      throw new Error('Invalid collaboration page cursor');
    this.db.exec('BEGIN');
    try {
      const rows = this.db.prepare('SELECT id,revision,created_at FROM runs ' +
        (before ? 'WHERE (created_at,id) < (?,?) ' : '') + 'ORDER BY created_at DESC,id DESC LIMIT 21')
        .all(...(before ? [before.created_at, before.id] : []));
      const total = this.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
      const read = this.db.prepare('SELECT payload FROM runs WHERE id=?');
      const pending = this.db.prepare("SELECT task_id,status,expires_at FROM approvals WHERE run_id=? AND status='pending' AND used=0 AND expires_at>?");
      const now = new Date().toISOString();
      const runs = rows.slice(0, 20).map(({ id, revision }) => {
        let cached = this.cache.get(id);
        if (cached?.row.revision !== revision) {
          cached = project(JSON.parse(read.get(id).payload), revision);
          this.cache.set(id, cached);
        }
        const { row, workers, pendingPause } = cached;
        let status = row.status;
        if (pendingPause || (status === 'paused' && workers.some(w => processState(w) === 'alive'))) status = 'pausing';
        if (row.status === 'cancelled' && workers.some(w => processState(w) !== 'exited')) status = 'cancelling';
        return { ...row, status, approvals: pending.all(id, now) };
      });
      const last = runs.at(-1);
      return { runs, runs_page: { total, next_cursor: rows.length > 20 ? { created_at: last.created_at, id: last.id } : null } };
    } finally { this.db.exec('ROLLBACK'); }
  }
}
