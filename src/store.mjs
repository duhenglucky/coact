import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, chmodSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { DATA_ROOT } from './runtime/config.mjs';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const legacyDB = resolve(DATA_ROOT, 'legacy.sqlite');
export const DEFAULT_DB = resolve(process.env.COACT_DB || legacyDB);

// Preserve old fixed-demo records without creating new files in the checkout.
export function migrateLegacyDatabase() {
  const oldDB = resolve(ROOT, '.coact', 'state.sqlite');
  if (!existsSync(legacyDB) && existsSync(oldDB)) {
    mkdirSync(DATA_ROOT, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(oldDB, { readOnly: true });
    try {
      db.exec(`VACUUM INTO '${legacyDB.replaceAll("'", "''")}'`);
      chmodSync(legacyDB, 0o600);
    } finally { db.close(); }
  }
  return legacyDB;
}

export const digest = value => createHash('sha256').update(value).digest('hex');

export class Store {
  constructor(path = DEFAULT_DB) {
    if (path === legacyDB) migrateLegacyDatabase();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, contract TEXT NOT NULL, state TEXT NOT NULL,
        worker_hash TEXT NOT NULL, content TEXT, artifact_hash TEXT,
        request_id TEXT, review TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
        at TEXT NOT NULL, actor TEXT NOT NULL, recipient TEXT,
        type TEXT NOT NULL, payload TEXT NOT NULL
      );`);
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  event(id, actor, recipient, type, payload = {}) {
    this.db.prepare('INSERT INTO events(task_id,at,actor,recipient,type,payload) VALUES(?,?,?,?,?,?)')
      .run(id, new Date().toISOString(), actor, recipient, type, JSON.stringify(payload));
  }
  row(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!row) throw new Error('Unknown task');
    return row;
  }
  task(id) {
    const row = this.row(id);
    return { id: row.id, state: row.state, contract: JSON.parse(row.contract),
      request_id: row.request_id, artifact_hash: row.artifact_hash,
      artifact: row.content, review: row.review ? JSON.parse(row.review) : null };
  }
  create(contract) {
    if (!contract || typeof contract.objective !== 'string' || !contract.objective.trim() ||
        !Array.isArray(contract.criteria) || !contract.criteria.length ||
        contract.criteria.some(x => typeof x !== 'string' || !x.trim()) ||
        contract.filename !== 'normalize-task-ids.mjs') throw new Error('Invalid PoC contract');
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const fixed = { objective: contract.objective.slice(0, 10000), criteria: contract.criteria,
      filename: contract.filename, coordinator: 'codex', executor: 'claude-code', reviewer: 'codex',
      revision: 1, scope: 'Only return one JavaScript module through submit_for_review. No shell or external file tools.' };
    this.transaction(() => {
      this.db.prepare('INSERT INTO tasks(id,contract,state,worker_hash,created_at) VALUES(?,?,?,?,?)')
        .run(id, JSON.stringify(fixed), 'assigned', digest(token), new Date().toISOString());
      this.event(id, 'codex', 'claude-code', 'task.assigned', { contract_revision: 1 });
    });
    return { task: this.task(id), token };
  }
  authorize(id, token) {
    const expected = this.row(id).worker_hash;
    const supplied = digest(typeof token === 'string' ? token : '');
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) throw new Error('Invalid task capability');
  }
  launch(id, token) {
    this.transaction(() => {
      this.authorize(id, token);
      if (this.row(id).state !== 'assigned') throw new Error('Task already launched; do not retry blindly');
      this.db.prepare('UPDATE tasks SET state=? WHERE id=?').run('launching', id);
      this.event(id, 'coact', 'claude-code', 'run.launching');
    });
  }
  claim(id, token) {
    this.transaction(() => {
      this.authorize(id, token);
      const state = this.row(id).state;
      if (state === 'running') return;
      if (state !== 'launching') throw new Error('Task is not awaiting this worker');
      this.db.prepare('UPDATE tasks SET state=? WHERE id=?').run('running', id);
      this.event(id, 'claude-code', 'codex', 'task.claimed');
    });
    return this.task(id);
  }
  submit(id, token, input) {
    if (!input || typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content) > 65536 ||
        typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 4000) throw new Error('Invalid artifact');
    return this.transaction(() => {
      this.authorize(id, token);
      const row = this.row(id);
      const hash = digest(input.content);
      if (row.request_id && row.artifact_hash === hash) return { request_id: row.request_id, artifact_hash: hash, status: row.state, duplicate: true };
      if (row.state !== 'running') throw new Error('Task is not accepting a submission');
      const requestId = randomUUID();
      this.db.prepare('UPDATE tasks SET state=?,content=?,artifact_hash=?,request_id=? WHERE id=?')
        .run('review_requested', input.content, hash, requestId, id);
      this.event(id, 'claude-code', 'codex', 'artifact.submitted', { version: 1, artifact_hash: hash });
      this.event(id, 'claude-code', 'codex', 'review.requested', { request_id: requestId, artifact_hash: hash,
        summary: input.summary, verification: 'Worker supplied source; no worker-side execution permitted. Reviewer must verify independently.' });
      return { request_id: requestId, artifact_hash: hash, status: 'review_requested', recipient: 'codex', delivery: 'queued' };
    });
  }
  beginReview(id) {
    this.transaction(() => {
      const row = this.row(id);
      if (row.state === 'reviewing') return;
      if (row.state !== 'review_requested') throw new Error('No pending review request');
      this.db.prepare('UPDATE tasks SET state=? WHERE id=?').run('reviewing', id);
      this.event(id, 'codex', 'claude-code', 'review.started', { request_id: row.request_id, artifact_hash: row.artifact_hash });
    });
    return this.task(id);
  }
  completeReview(id, input) {
    if (!input || !['accepted', 'changes_requested'].includes(input.decision) || typeof input.notes !== 'string' || !input.notes.trim() ||
      !Array.isArray(input.evidence) || !input.evidence.length || input.evidence.some(x => typeof x !== 'string' || !x.trim())) throw new Error('Review requires a decision, notes and evidence');
    return this.transaction(() => {
      const row = this.row(id);
      if (row.state !== 'reviewing') throw new Error('Review has not started or is already resolved');
      if (input.artifact_hash !== row.artifact_hash || input.request_id !== row.request_id) throw new Error('Stale review');
      this.db.prepare('UPDATE tasks SET state=?,review=? WHERE id=?').run(input.decision, JSON.stringify(input), id);
      this.event(id, 'codex', 'claude-code', 'review.' + input.decision, input);
      return this.task(id);
    });
  }
  runExit(id, code, reason = '') {
    this.transaction(() => {
      const row = this.row(id);
      const submitted = !!row.request_id;
      if (!submitted) this.db.prepare('UPDATE tasks SET state=? WHERE id=?').run('failed', id);
      this.event(id, 'coact', 'codex', 'run.exited', { code, submission_received: submitted, reason });
    });
  }
  events(id) {
    this.row(id);
    return this.db.prepare('SELECT seq,at,actor,recipient,type,payload FROM events WHERE task_id=? ORDER BY seq')
      .all(id).map(e => ({ ...e, payload: JSON.parse(e.payload) }));
  }
}
