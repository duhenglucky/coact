import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { prepareData, hash, secret, now } from './config.mjs';

// Host statistics are call/counter aggregates per original-chat session. They
// deliberately carry no token or usage fields: token accounting stays in the
// usage tables, and anything outside this shape is dropped before persisting.
const HOST_COUNTER_GROUPS = { notifications: ['generated', 'written', 'suppressed', 'failed'], waits: ['returned', 'timeouts'] };
const HOST_COUNTER_MAX = 1e9;
const boundedCount = value => Number.isInteger(value) && value >= 0 ? Math.min(value, HOST_COUNTER_MAX) : 0;
export function sanitizeHostCounters(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const counters = {};
  for (const [group, fields] of Object.entries(HOST_COUNTER_GROUPS)) {
    const source = value[group];
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const clean = {};
    for (const field of fields) { const count = boundedCount(source[field]); if (count) clean[field] = count; }
    if (Object.keys(clean).length) counters[group] = clean;
  }
  const queries = boundedCount(value.background_queries);
  if (queries) counters.background_queries = queries;
  if (value.tool_calls && typeof value.tool_calls === 'object' && !Array.isArray(value.tool_calls)) {
    const clean = {};
    for (const [name, count] of Object.entries(value.tool_calls).slice(0, 32)) {
      if (typeof name !== 'string' || !name || name.length > 40) continue;
      const bounded = boundedCount(count);
      if (bounded) clean[name] = bounded;
    }
    if (Object.keys(clean).length) counters.tool_calls = clean;
  }
  return Object.keys(counters).length ? counters : null;
}

export class Ledger extends EventEmitter {
  constructor(root, { readOnly = false } = {}) {
    super();
    this.paths = prepareData(root);
    const path = join(this.paths.root, 'coact.sqlite');
    this.db = new DatabaseSync(path, { readOnly });
    // Original-chat waits only read the service-owned ledger. They must not
    // migrate, chmod or write it, including while an older daemon is busy.
    if (readOnly) return;
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, leader TEXT NOT NULL,
        created_at TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, idem TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
        at TEXT NOT NULL, actor TEXT NOT NULL, recipient TEXT, type TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS timeline_run_seq ON timeline(run_id,seq);
      CREATE TABLE IF NOT EXISTS capabilities (digest TEXT PRIMARY KEY, run_id TEXT NOT NULL,
        task_id TEXT NOT NULL, attempt TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL,
        operation_hash TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0, decision_at TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS approval_operation ON approvals(run_id,task_id,operation_hash) WHERE status IN ('pending','approved') AND used=0;`);
    this.db.exec('CREATE INDEX IF NOT EXISTS runs_created_id ON runs(created_at DESC,id DESC)');
    this.db.exec("CREATE INDEX IF NOT EXISTS run_workflow_status ON runs(json_extract(payload,'$.status'))");
    this.db.exec('CREATE TABLE IF NOT EXISTS model_usage (run_id TEXT NOT NULL, session_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run_id, session_key))');
    this.db.exec(`CREATE TABLE IF NOT EXISTS host_metrics (run_id TEXT NOT NULL, session_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run_id, session_key))`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS tool_metrics (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT,
      role TEXT NOT NULL, phase TEXT NOT NULL, tool TEXT NOT NULL, response_bytes INTEGER NOT NULL, failed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS metrics_run ON tool_metrics(run_id);
      CREATE TABLE IF NOT EXISTS read_spans (run_id TEXT NOT NULL, task_id TEXT NOT NULL, role TEXT NOT NULL,
      attempt TEXT NOT NULL, path TEXT NOT NULL, digest TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      bytes INTEGER NOT NULL, repeated_bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS spans_scope ON read_spans(run_id,task_id,role,attempt,path,digest);`);
    const index = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='approval_operation'").get();
    if (index && !index.sql.includes(' WHERE ')) this.transaction(() => this.db.exec("DROP INDEX approval_operation; CREATE UNIQUE INDEX approval_operation ON approvals(run_id,task_id,operation_hash) WHERE status IN ('pending','approved') AND used=0"));
  }
  close() { this.db.close(); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  event(run, actor, recipient, type, payload = {}) {
    const at = now(), seq = Number(this.db.prepare('INSERT INTO timeline(run_id,at,actor,recipient,type,payload) VALUES(?,?,?,?,?,?)')
      .run(run, at, actor, recipient, type, JSON.stringify(payload)).lastInsertRowid);
    queueMicrotask(() => this.emit('event', { run_id: run, seq, at, type }));
    return seq;
  }
  events(id, cursor = 0) {
    return this.db.prepare('SELECT * FROM timeline WHERE run_id=? AND seq>? ORDER BY seq LIMIT 200')
      .all(id, cursor).map(e => ({ ...e, payload: JSON.parse(e.payload) }));
  }
  submissionBlock(runId, taskId, pending) {
    const row = this.db.prepare(`SELECT seq, payload FROM timeline WHERE run_id=? AND type='submission.blocked' AND at>=?
      AND json_extract(payload,'$.task_id')=?
      AND (json_extract(payload,'$.attempt_id') IS NULL OR json_extract(payload,'$.attempt_id')=?)
      ORDER BY seq DESC LIMIT 1`).get(runId, pending.at, taskId, pending.attempt);
    return row ? { seq: row.seq, ...JSON.parse(row.payload) } : null;
  }
  eventPage(id, { task_id, cursor = 0, types } = {}) {
    const predicates = ['run_id=?', 'seq>?'], params = [id, cursor];
    if (task_id) {
      predicates.push("(json_extract(payload,'$.task_id')=? OR json_extract(payload,'$.approval_id') IN (SELECT id FROM approvals WHERE run_id=? AND task_id=?))");
      params.push(task_id, id, task_id);
    }
    if (types?.length) { predicates.push('type IN (' + types.map(() => '?').join(',') + ')');params.push(...types); }
    const rows = this.db.prepare('SELECT * FROM timeline WHERE ' + predicates.join(' AND ') + ' ORDER BY seq LIMIT 201').all(...params);
    const has_more = rows.length > 200, events = rows.slice(0, 200).map(e => ({ ...e, payload: JSON.parse(e.payload) }));
    const latest = this.db.prepare('SELECT MAX(seq) AS seq FROM timeline WHERE run_id=?').get(id).seq || cursor;
    return { events, has_more, next_cursor: has_more ? events.at(-1).seq : Math.max(cursor, latest) };
  }
  eventIndex(id, cursor = 0, limit = 5) {
    const filter = "type NOT IN ('file.read','adapter.activity','adapter.usage','session.observed','policy.monitoring','heartbeat','transport.activity')";
    const rows = this.db.prepare(`SELECT seq,at,actor,recipient,type,json_extract(payload,'$.task_id') AS task_id
      FROM timeline WHERE run_id=? AND seq>? AND ${filter} ORDER BY seq ${cursor ? 'ASC' : 'DESC'} LIMIT ?`).all(id, cursor, limit + 1);
    const more = rows.length > limit;
    let events = rows.slice(0, limit); if (!cursor) events = events.reverse();
    const max = this.db.prepare('SELECT MAX(seq) AS seq FROM timeline WHERE run_id=?').get(id).seq || cursor;
    return { events, next_cursor: cursor && more ? events.at(-1).seq : max, more: cursor ? more : false, history_omitted: !cursor && more };
  }
  messages(id, taskId) {
    return this.db.prepare("SELECT seq,at,actor,payload FROM timeline WHERE run_id=? AND type='coordination.note' ORDER BY seq")
      .all(id).map(e => ({ seq: e.seq, at: e.at, actor: e.actor, ...JSON.parse(e.payload) }))
      .filter(e => !taskId || !e.task_id || e.task_id === taskId);
  }
  measure(runId, taskId, role, tool, bytes, failed = false) {
    const phase = role === 'executor' ? 'development' : role === 'reviewer' ? 'review' : 'coordination';
    this.db.prepare('INSERT INTO tool_metrics(run_id,task_id,role,phase,tool,response_bytes,failed) VALUES(?,?,?,?,?,?,?)')
      .run(runId, taskId || null, role, phase, tool, bytes, Number(failed));
  }
  recordRead(cap, path, digest, offset, content) {
    const params = [cap.run_id, cap.task_id, cap.role, cap.attempt, path, digest], end = offset + content.length;
    const spans = this.db.prepare('SELECT start,end FROM read_spans WHERE run_id=? AND task_id=? AND role=? AND attempt=? AND path=? AND digest=? AND end>? AND start<? ORDER BY start')
      .all(...params, offset, end);
    let covered = offset, repeated = 0;
    for (const span of spans) {
      const start = Math.max(offset, covered, span.start), stop = Math.min(end, span.end);
      if (stop > start) { repeated += Buffer.byteLength(content.slice(start - offset, stop - offset)); covered = stop; }
    }
    this.db.prepare('INSERT INTO read_spans VALUES(?,?,?,?,?,?,?,?,?,?)').run(...params, offset, end, Buffer.byteLength(content), repeated);
  }
  efficiency(runId) {
    return { scope: 'since progressive-reading instrumentation; older calls are not reconstructed',
      tools: this.db.prepare('SELECT phase,tool,COUNT(*) AS calls,SUM(response_bytes) AS response_bytes,MAX(response_bytes) AS largest_response_bytes,SUM(failed) AS failures FROM tool_metrics WHERE run_id=? GROUP BY phase,tool').all(runId),
      reads: this.db.prepare('SELECT role,COUNT(*) AS calls,SUM(bytes) AS bytes,SUM(repeated_bytes) AS repeated_bytes FROM read_spans WHERE run_id=? GROUP BY role').all(runId),
      host: this.hostMetrics(runId),
      note: 'Bytes are measured JSON data, not token estimates. Repeated reads overlap only within the same role, attempt, path and digest; independent reviews are separate. Token totals remain in usage by role/attempt; these metrics cannot attribute tokens to individual tools. Host rows are per original-chat session notification/wait/tool counters, not tokens.' };
  }
  read(id) {
    const row = this.db.prepare('SELECT payload,revision FROM runs WHERE id=?').get(id);
    if (!row) throw new Error('Unknown run');
    return { ...JSON.parse(row.payload), revision: row.revision };
  }
  progress(id, taskId = null) {
    // Substantive progress only: process observation, policy monitoring and
    // transport/heartbeat activity never count, so a chatty adapter cannot
    // hide that task A is stale while task B is the one actually progressing.
    // Task-scoped queries measure each task by its OWN events: task B's file
    // writes must never refresh stale task A's age.
    if (taskId === null)
      return this.db.prepare("SELECT at,type FROM timeline WHERE run_id=? AND type NOT IN ('session.observed','policy.monitoring','adapter.activity','heartbeat','transport.activity') ORDER BY seq DESC LIMIT 1").get(id);
    return this.db.prepare("SELECT at,type FROM timeline WHERE run_id=? AND json_extract(payload,'$.task_id')=? AND type NOT IN ('session.observed','policy.monitoring','adapter.activity','heartbeat','transport.activity') ORDER BY seq DESC LIMIT 1").get(id, taskId);
  }
  lastObservation(id) {
    return this.db.prepare("SELECT at FROM timeline WHERE run_id=? AND type='session.observed' ORDER BY seq DESC LIMIT 1").get(id)?.at;
  }
  list(workspace, limit = 10, offset = 0) {
    const rows = workspace
      ? this.db.prepare('SELECT payload,revision FROM runs WHERE workspace=? ORDER BY created_at DESC LIMIT ? OFFSET ?').all(workspace, limit, offset)
      : this.db.prepare('SELECT payload,revision FROM runs ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset);
    return rows.map(row => ({ ...JSON.parse(row.payload), revision: row.revision }));
  }
  runPage(before = null) {
    if (before && (typeof before.created_at !== 'string' || typeof before.id !== 'string' || !before.created_at || !before.id))
      throw new Error('Invalid collaboration page cursor');
    const rows = before
      ? this.db.prepare('SELECT id,created_at,payload,revision FROM runs WHERE created_at<? OR (created_at=? AND id<?) ORDER BY created_at DESC,id DESC LIMIT 21')
        .all(before.created_at, before.created_at, before.id)
      : this.db.prepare('SELECT id,created_at,payload,revision FROM runs ORDER BY created_at DESC,id DESC LIMIT 21').all();
    const page = rows.slice(0, 20), last = page.at(-1);
    return { runs: page.map(row => ({ ...JSON.parse(row.payload), revision: row.revision })),
      total: this.db.prepare('SELECT COUNT(*) AS total FROM runs').get().total,
      next_cursor: rows.length > 20 ? { created_at: last.created_at, id: last.id } : null };
  }
  active() {
    return this.db.prepare("SELECT payload,revision FROM runs WHERE json_extract(payload,'$.status') IN ('active','attention','paused','integrating','review_requested','reviewing','accepted') ORDER BY created_at,id")
      .all().map(row => ({ ...JSON.parse(row.payload), revision: row.revision }));
  }
  duplicate(key) {
    const row = this.db.prepare('SELECT id FROM runs WHERE idem=?').get(key);
    return row ? this.read(row.id) : null;
  }
  create(run, idem) {
    this.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(run.id, run.workspace, run.leader,
      run.created_at, 1, JSON.stringify(run), idem);
    return this.read(run.id);
  }
  save(run) {
    const result = this.db.prepare('UPDATE runs SET payload=?,revision=revision+1 WHERE id=? AND revision=?')
      .run(JSON.stringify(run), run.id, run.revision);
    if (!result.changes) throw new Error('Run changed; read current revision and retry');
    run.revision++;
    return run;
  }
  usageSessions(runId) {
    return Object.fromEntries(this.db.prepare('SELECT session_key,payload FROM model_usage WHERE run_id=?').all(runId)
      .map(row => [row.session_key, JSON.parse(row.payload)]));
  }
  saveUsageSession(runId, key, session) {
    // Usage updates must not change the workflow revision or contend with
    // commands/reviews that have an optimistic-lock snapshot in flight.
    this.db.prepare('INSERT INTO model_usage VALUES(?,?,?) ON CONFLICT(run_id,session_key) DO UPDATE SET payload=excluded.payload')
      .run(runId, key, JSON.stringify(session));
  }
  // Original-chat host counters arrive through the trusted service RPC: the
  // read-only host never opens this database for writing. Each host session
  // owns its (run_id, session_key) row and replaces it with cumulative totals.
  saveHostMetrics(entries, sessionKey) {
    let saved = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const counters = sanitizeHostCounters(entry?.counters);
      if (!counters) continue;
      this.db.prepare('INSERT INTO host_metrics VALUES(?,?,?) ON CONFLICT(run_id,session_key) DO UPDATE SET payload=excluded.payload')
        .run(typeof entry.run_id === 'string' && entry.run_id ? entry.run_id : '_host', sessionKey, JSON.stringify(counters));
      saved++;
    }
    return saved;
  }
  hostMetrics(runId) {
    const rows = runId === undefined
      ? this.db.prepare('SELECT run_id,session_key,payload FROM host_metrics').all()
      : this.db.prepare('SELECT run_id,session_key,payload FROM host_metrics WHERE run_id=?').all(runId);
    return rows.map(row => ({ run_id: row.run_id, session_key: row.session_key, ...JSON.parse(row.payload) }));
  }
  usageRuns(workspace, limit = 10000) {
    // Do not deserialize all source manifests, artifacts and reports just to
    // show usage. Project polling reads only IDs and the numeric usage table.
    const runs = new Map(this.db.prepare('SELECT id FROM runs WHERE workspace=? ORDER BY created_at DESC LIMIT ?').all(workspace, limit)
      .map(({ id }) => [id, { id, usage_sessions: {} }]));
    const rows = this.db.prepare('SELECT run_id,session_key,payload FROM model_usage WHERE run_id IN (SELECT id FROM runs WHERE workspace=? ORDER BY created_at DESC LIMIT ?)').all(workspace, limit);
    for (const row of rows) runs.get(row.run_id).usage_sessions[row.session_key] = JSON.parse(row.payload);
    return [...runs.values()];
  }
  issue(runId, taskId, attempt, role, agent) {
    const token = secret();
    this.db.prepare('INSERT INTO capabilities(digest,run_id,task_id,attempt,role,agent) VALUES(?,?,?,?,?,?)')
      .run(hash(token), runId, taskId, attempt, role, agent);
    return token;
  }
  authorize(token) {
    const cap = typeof token === 'string' && this.db.prepare('SELECT * FROM capabilities WHERE digest=? AND revoked=0').get(hash(token));
    if (!cap) throw new Error('Invalid or revoked execution capability');
    return cap;
  }
  revoke(run, task) {
    if (task) this.db.prepare('UPDATE capabilities SET revoked=1 WHERE run_id=? AND task_id=?').run(run, task);
    else this.db.prepare('UPDATE capabilities SET revoked=1 WHERE run_id=?').run(run);
  }
  requestApproval(run, task, operation) {
    const digest = hash(JSON.stringify(operation));
    let row = this.db.prepare('SELECT * FROM approvals WHERE run_id=? AND task_id=? AND operation_hash=? ORDER BY rowid DESC LIMIT 1').get(run, task, digest);
    if (row && !row.used && row.expires_at <= now()) { this.db.prepare("UPDATE approvals SET status='expired' WHERE id=?").run(row.id); row = null; }
    if (!row) {
      const id = randomUUID(), expires = new Date(Date.now() + 15 * 60000).toISOString();
      this.db.prepare('INSERT INTO approvals(id,run_id,task_id,operation_hash,payload,status,expires_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, run, task, digest, JSON.stringify(operation), 'pending', expires);
      this.event(run, operation.agent, 'user', 'approval.requested', { approval_id: id, task_id: task, operation });
      row = this.db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
    }
    return this.publicApproval(row);
  }
  publicApproval(row) { return { ...row, operation: JSON.parse(row.payload), payload: undefined }; }
  approvals(run) { return this.db.prepare('SELECT * FROM approvals WHERE run_id=? ORDER BY rowid').all(run).map(row => this.publicApproval(row)); }
  decide(id, decision) {
    if (!['approved', 'denied'].includes(decision)) throw new Error('Invalid approval decision');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
      if (!row || row.status !== 'pending' || row.expires_at <= now()) throw new Error('Approval is not pending or has expired');
      this.db.prepare('UPDATE approvals SET status=?,decision_at=? WHERE id=?').run(decision, now(), id);
      this.event(row.run_id, 'user', JSON.parse(row.payload).agent, 'approval.' + decision, { approval_id: id });
    });
  }
  consume(id, operation) {
    const result = this.db.prepare("UPDATE approvals SET used=1 WHERE id=? AND operation_hash=? AND status='approved' AND used=0 AND expires_at>?")
      .run(id, hash(JSON.stringify(operation)), now());
    if (!result.changes) throw new Error('Approval is absent, stale, changed or already consumed');
  }
  cancelApprovals(run, task) {
    this.db.prepare("UPDATE approvals SET status='cancelled' WHERE run_id=? AND (? IS NULL OR task_id=?) AND status IN ('pending','approved') AND used=0")
      .run(run, task || null, task || null);
  }
}
