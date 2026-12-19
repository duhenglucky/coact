import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/runtime/ledger.mjs';

test('collaboration pages count all records, sort newest first and remain stable when new work arrives', t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-run-pages-')), ledger = new Ledger(root);
  t.after(() => { ledger.close();rmSync(root, {recursive:true,force:true}); });
  assert.deepEqual(ledger.runPage(), {runs:[],total:0,next_cursor:null});
  const expected = [];
  for (let i=0;i<45;i++) {
    const run = {id:'run-'+String(i).padStart(2,'0'),created_at:new Date(Date.UTC(2026,9,1,0,Math.floor(i/5))).toISOString(),
      workspace:root,leader:'codex',status:'cancelled',tasks:[]};
    ledger.create(run, run.id);expected.push(run);
  }
  expected.sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id));
  const first=ledger.runPage();assert.equal(first.total,45);assert.equal(first.runs.length,20);
  assert.deepEqual(first.runs.map(r=>r.id),expected.slice(0,20).map(r=>r.id));
  ledger.create({id:'new',created_at:'2026-10-24T00:00:00.000Z',workspace:root,leader:'codex',status:'active',tasks:[]},'new');
  const second=ledger.runPage(first.next_cursor),third=ledger.runPage(second.next_cursor);
  assert.equal(second.total,46);assert.equal(second.runs.length,20);assert.equal(third.runs.length,5);
  assert.equal(third.next_cursor,null);
  const ids=[...first.runs,...second.runs,...third.runs].map(r=>r.id);
  assert.deepEqual(ids,expected.map(r=>r.id));assert.equal(new Set(ids).size,45);
  assert.equal(ledger.runPage().runs[0].id,'new');
  assert.throws(()=>ledger.runPage({id:'only'}),/cursor/);
  assert.equal(ledger.runPage({created_at:"' OR 1=1 --",id:'x'}).runs.length,0);
});
