import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/runtime/ledger.mjs';
import { HANDOFF_EVENT_TYPES } from '../web/handoff.js';

test('task history bypasses noisy logs, includes approval receipts and preserves complete raw pagination', t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-event-page-')), ledger = new Ledger(root);
  t.after(() => { ledger.close();rmSync(root, { recursive: true, force: true }); });
  ledger.event('r', 'codex', 'claude-code', 'task.assigned', { task_id: 'a' });
  ledger.event('r', 'codex', 'claude-code', 'task.assigned', { task_id: 'b' });
  for (let i = 0; i < 450; i++) ledger.event('r', 'claude-code', null, 'file.read', { task_id: 'a' });
  const submitted = ledger.event('r', 'claude-code', 'codex', 'review.requested', { task_id: 'a' });
  const approval = ledger.requestApproval('r', 'a', { command: ['node', 'check.mjs'], agent: 'codex' });
  ledger.decide(approval.id, 'approved');
  const selected = ledger.eventPage('r', { task_id: 'a', types: HANDOFF_EVENT_TYPES });
  assert.equal(selected.has_more, false);assert.ok(selected.events.some(e => e.seq === submitted));
  assert.ok(selected.events.some(e => e.type === 'approval.approved'));
  assert.ok(!selected.events.some(e => e.type === 'file.read' || e.payload.task_id === 'b'));
  let cursor = 0, seen = [];
  do { const page = ledger.eventPage('r', { task_id: 'a', cursor });seen.push(...page.events);cursor = page.next_cursor;if (!page.has_more) break; } while (true);
  assert.equal(seen.filter(e => e.type === 'file.read').length, 450);
  assert.equal(new Set(seen.map(e => e.seq)).size, seen.length);
  assert.equal(ledger.eventPage('r', { task_id: "a' OR 1=1 --" }).events.length, 0);
  assert.equal(ledger.eventPage('r', { task_id: 'a', cursor: selected.next_cursor, types: HANDOFF_EVENT_TYPES }).events.length, 0);
});
