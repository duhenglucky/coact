import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, relative, sep } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { displayTitle } from '../../web/titles.js';

const execute = promisify(execFile);
const terminal = new Set(['completed', 'cancelled', 'failed']);

async function diskSizes(root, scopes) {
  const depth = Math.max(0, ...scopes.map(scope => relative(root, scope.path).split(sep).length));
  const { stdout } = await execute('/usr/bin/du', ['-k', '-d', String(depth), root], { maxBuffer: 16 * 1024 * 1024 });
  const sizes = new Map();
  for (const line of stdout.trimEnd().split('\n')) {
    const tab = line.indexOf('\t');
    const blocks = Number(line.slice(0, tab));
    if (tab < 0 || !Number.isFinite(blocks) || blocks < 0) throw new Error('无法读取目录占用');
    sizes.set(line.slice(tab + 1), blocks * 1024);
  }
  return sizes;
}

// Scans are explicit, shared by browser sessions, and never delete data.
export class StorageScan {
  constructor(engine) {
    this.engine = engine;
    this.state = { status: 'idle', rows: [], completed: 0, total: 0 };
  }
  start() {
    if (this.state.status === 'scanning') return this.state;
    this.state = { id: randomUUID(), status: 'scanning', rows: [], completed: 0, total: 0 };
    this.pending = this.scan().catch(error => {
      this.state.status = 'failed'; this.state.error = error.message;
    });
    return this.state;
  }
  async scan() {
    const ids = this.engine.ledger.db.prepare('SELECT id FROM runs ORDER BY created_at DESC,id DESC').all();
    this.state.total = ids.length;
    if (!ids.length) { this.state.status = 'ready'; return; }
    const root = await realpath(join(this.engine.root, 'runs'));
    for (const { id } of ids) {
      const run = this.engine.ledger.read(id);
      const row = { id, title: displayTitle(run), status: run.status, bytes: null, removable_bytes: 0, scopes: [] };
      try {
        const path = join(root, id);
        if ((await lstat(path)).isSymbolicLink() || await realpath(path) !== path || await realpath(run.directory) !== path)
          throw new Error('目录路径异常，请单独核查');
        let scopes = [];
        if (terminal.has(run.status)) {
          const preview = await this.engine.cleanupPreview(id);
          row.preview = preview;
          row.reason = preview.reason;
          scopes = preview.scopes.filter(s => s.present && !s.blocked);
          row.selectable = preview.status === 'ready' && preview.counts.removable > 0;
        } else row.reason = '协作尚未结束，保留工作区';
        const sizes = await diskSizes(path, scopes);
        row.bytes = sizes.get(path);
        if (row.bytes === undefined) throw new Error('目录占用统计不完整，请重新扫描');
        for (const scope of scopes) {
          // Cleanup already validates exact allowlisted paths. Ignore nested
          // entries when adding sizes so the estimate counts each tree once.
          if (row.scopes.some(s => scope.path === s.path || scope.path.startsWith(s.path + '/'))) continue;
          const bytes = sizes.get(scope.path);
          if (bytes === undefined) throw new Error('清理目录已变化，请重新扫描');
          row.scopes = row.scopes.filter(s => !s.path.startsWith(scope.path + '/'));
          row.scopes.push({ path: scope.path, kind: scope.kind, bytes });
        }
        row.removable_bytes = row.scopes.reduce((n, s) => n + s.bytes, 0);
      } catch (error) {
        row.error = error.message; row.selectable = false;
      }
      this.state.rows.push(row); this.state.completed++;
    }
    this.state.status = 'ready'; this.state.finished_at = new Date().toISOString();
  }
}
