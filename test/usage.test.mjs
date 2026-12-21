import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUsageObserver, registerUsageSession, recordUsage, summarizeUsage } from '../src/runtime/usage.mjs';
import { Adapters } from '../src/runtime/adapters.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { usageGroups } from '../web/usage.js';
const identity = { task_id: 'a', role: 'executor', attempt_id: 'attempt-1', agent: 'claude-code' };
const claude = (input = 10, output = 5) => ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: 20, cacheCreationInputTokens: 3, costUSD: 0.012 });
function observer(agent) { const events = []; const observer = createUsageObserver(agent, e => events.push(e)); return { ...observer, events, last: () => events.at(-1).usage }; }
function result(modelUsage) { return { type: 'result', subtype: 'success', is_error: false, modelUsage }; }

test('Codex turns deduplicate completions but count identical usage on separate turns; cache and reasoning are subsets', () => {
  const o = observer('codex'), usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, reasoning_output_tokens: 12 };
  o.observe({ type: 'turn.started' }); o.observe({ type: 'turn.completed', usage }); o.observe({ type: 'turn.completed', usage });
  assert.equal(o.last().totals.input_tokens, 100);
  o.observe({ type: 'turn.started' }); o.observe({ type: 'turn.completed', usage }); o.finish({ code: 0 });
  assert.equal(o.last().totals.input_tokens, 200); assert.equal(o.last().totals.output_tokens, 40);
  assert.equal(o.last().totals.cache_read_tokens, 160); assert.equal(o.last().totals.reasoning_tokens, 24);
  assert.equal(o.last().totals.cache_write_tokens, null); assert.equal(o.last().totals.estimated_cost_usd, null);
  assert.equal(o.last().coverage, 'reported');
});

test('Claude final whole-tree model totals replace duplicate assistant samples and successive cumulative results', () => {
  const o = observer('claude-code');
  const assistant = { type: 'assistant', message: { id: 'message-1', model: 'model-a', usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 3, output_tokens: 1 } } };
  o.observe(assistant); o.observe(assistant); assert.equal(o.last().totals.input_tokens, 33); assert.equal(o.last().totals.output_tokens, null);
  o.observe(result({ 'model-a': claude() })); o.observe(result({ 'model-a': claude() }));
  assert.equal(o.last().totals.input_tokens, 33);
  o.observe(result({ 'model-a': claude(30, 7), 'model-b': claude(2, 1) })); o.finish({ code: 0 });
  assert.equal(o.last().totals.input_tokens, 78); assert.equal(o.last().totals.output_tokens, 8);
  assert.equal(o.last().models.length, 2); assert.equal(o.last().includes_native_subagents, true);
  assert.equal(o.last().totals.estimated_cost_usd, 0.024); assert.equal(o.last().coverage, 'reported');
});

test('a Codex turn without usage makes the session partial even if a later turn completes', () => {
  const o = observer('codex');
  o.observe({ type: 'turn.started' }); o.observe({ type: 'turn.failed' });
  o.observe({ type: 'turn.started' }); o.observe({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } });
  o.finish({ code: 0 }); assert.equal(o.last().coverage, 'partial'); assert.equal(o.last().totals.input_tokens, 10);
});

test('failed and zeroed crash results retain observed input and remain partial; absent usage stays unknown', () => {
  const o = observer('claude-code');
  o.observe({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  o.observe({ type: 'result', is_error: true, modelUsage: { a: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } });
  o.finish({ code: 1 }); assert.equal(o.last().totals.input_tokens, 10); assert.equal(o.last().totals.output_tokens, null); assert.equal(o.last().coverage, 'partial');
  const unknown = observer('codex'); unknown.finish({ code: 1 }); assert.equal(unknown.last().totals.input_tokens, null); assert.equal(unknown.last().coverage, 'unknown');
  const failed = observer('claude-code'); failed.observe({ ...result({ a: claude() }), is_error: true }); failed.finish({ code: 1 });
  assert.equal(failed.last().totals.output_tokens, 5); assert.equal(failed.last().coverage, 'partial');
});

test('unsupported/malformed fields are unknown; real zero is retained and private payloads never escape', () => {
  const o = observer('codex');
  o.observe({ type: 'turn.completed', model: 'SECRET PROMPT', prompt: 'PRIVATE', usage: { input_tokens: -3, output_tokens: '5', cached_input_tokens: Infinity, reasoning_output_tokens: 0, secret: 'PRIVATE' } });
  o.finish({ code: 0 }); assert.equal(o.last().totals.input_tokens, null); assert.equal(o.last().totals.output_tokens, null);
  assert.equal(o.last().totals.reasoning_tokens, 0); assert.equal(o.last().models[0].model, null); assert.ok(!JSON.stringify(o.events).includes('PRIVATE'));
  const zero = observer('codex'); zero.observe({ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }); zero.finish({ code: 0 });
  assert.equal(zero.last().coverage, 'reported'); assert.equal(zero.last().totals.input_tokens, 0);
});

test('result fallback records main-loop scope and missing cache fields do not become zero', () => {
  const o = observer('claude-code'); o.observe({ type: 'system', subtype: 'init', model: 'model-a' });
  o.observe({ type: 'result', usage: { input_tokens: 2, output_tokens: 7 }, total_cost_usd: 0.2 }); o.finish({ code: 0 });
  assert.equal(o.last().totals.input_tokens, null); assert.equal(o.last().totals.cache_read_tokens, null);
  assert.equal(o.last().totals.output_tokens, 7); assert.equal(o.last().totals.estimated_cost_usd, 0.2); assert.equal(o.last().includes_native_subagents, false);
});

test('session snapshots replace, reworks and managed reviews add, historical/leader gaps remain visible', () => {
  const run = { id: 'run', usage_sessions: {} }, o = observer('claude-code'); o.observe(result({ a: claude() })); o.finish({ code: 0 });
  recordUsage(run, identity, o.last()); recordUsage(run, identity, o.last());
  recordUsage(run, { ...identity, attempt_id: 'attempt-2' }, o.last());
  registerUsageSession(run, { ...identity, role: 'reviewer', agent: 'codex' });
  let summary = summarizeUsage(run); assert.equal(summary.session_count, 3); assert.equal(summary.totals.input_tokens.value, 66);
  assert.equal(summary.totals.input_tokens.complete, false); assert.equal(summary.unknown_sessions, 1); assert.equal(summary.leader.coverage, 'unavailable');
  const clean = { id: 'clean' }; recordUsage(clean, identity, o.last());
  summary = summarizeUsage([clean, { id: 'old' }]); assert.equal(summary.historical_runs, 1); assert.equal(summary.totals.input_tokens.complete, false);
  assert.equal(summarizeUsage({ id: 'old' }).totals.input_tokens.value, null);
  const groups = usageGroups(summary.rows); assert.equal(groups[0].totals.input_tokens.value, 33);
});

test('actual public CLI fixtures deliver usage through adapter stream and process exit; no model is called', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-usage-cli-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = { claude: process.env.COACT_CLAUDE_PATH, codex: process.env.COACT_CODEX_PATH };
  t.after(() => { for (const [key, value] of [['COACT_CLAUDE_PATH', previous.claude], ['COACT_CODEX_PATH', previous.codex]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const agent of ['claude-code', 'codex']) {
    const cli = join(root, agent), directory = join(root, agent + '-session');
    const events = agent === 'claude-code' ? [result({ 'model-a': claude() })]
      : [{ type: 'turn.started' }, { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 } }];
    writeFileSync(cli, '#!/usr/bin/env node\n' + `if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}if(process.argv.includes('list')){console.log('[]');process.exit(0)}process.stdin.resume();process.stdin.on('end',()=>process.stdout.end(${JSON.stringify(events.map(e => JSON.stringify(e)).join('\n') + '\n')}));`, { mode: 0o755 });
    process.env[agent === 'codex' ? 'COACT_CODEX_PATH' : 'COACT_CLAUDE_PATH'] = cli;
    const emitted = [];
    const exit = await new Promise(resolve => new Adapters().launch({ agent, workspace: root, directory, dataRoot: join(root, 'data'), token: 'fixture-only', onEvent: e => emitted.push(e), onExit: resolve }));
    assert.equal(exit.code, 0); const usage = emitted.filter(e => e.type === 'adapter.usage').at(-1).usage;
    assert.equal(usage.coverage, 'reported'); assert.equal(usage.totals.input_tokens, agent === 'codex' ? 100 : 33);
  }
});

test('engine persists callback usage across reopen; synchronous overall-review callbacks are not overwritten (fake adapter)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-usage-engine-')), project = join(root, 'project'), data = join(root, 'data'); mkdirSync(project); writeFileSync(join(project, 'value.mjs'), 'export const value=1;\n');
  let engine; t.after(() => { engine?.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const adapters = { available: () => true, launch(options) { const o = createUsageObserver(options.agent, options.onEvent); o.observe({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }); o.finish({ code: 0 }); return { pid: 99999999, stamp: 'fixture' }; } };
  engine = new Engine({ dataRoot: data, adapters });
  const run = engine.start({ workspace: project, executor: 'codex', request_key: 'usage', objective: 'Fixture usage', writable_paths: ['value.mjs'], acceptance_criteria: ['fixture'] }, { role: 'leader', agent: 'codex', session: 'fixture' });
  await engine.tick(); await new Promise(r => setTimeout(r, 10));
  let saved = engine.ledger.read(run.id); assert.equal(engine.publicRun(saved).usage.totals.input_tokens.value, 4);
  const revision = saved.revision;
  engine.saveUsage(run.id, { ...identity, agent: 'codex' });
  assert.equal(engine.ledger.read(run.id).revision, revision, 'usage does not invalidate workflow optimistic locks');
  assert.equal(engine.ledger.usageRuns(saved.workspace)[0].usage_sessions !== undefined, true);
  engine.children.clear(); saved.status = 'review_requested'; saved.background_review = true; saved.request_id = 'fixture-overall'; engine.ledger.save(saved);
  await engine.tick(); saved = engine.ledger.read(run.id); assert.equal(engine.publicRun(saved).usage.totals.input_tokens.value, 8);
  engine.ledger.close(); engine = new Engine({ dataRoot: data, adapters });
  assert.equal(engine.publicRun(engine.ledger.read(run.id)).usage.session_count, 3);
});

test('phase totals use session totals once, preserve unknowns and separate independent review from development', () => {
  const run = { id: 'r', usage_sessions: {} }, o = observer('claude-code'); o.observe(result({ a: claude() })); o.finish({ code: 0 });
  recordUsage(run, identity, o.last());
  registerUsageSession(run, { ...identity, role: 'reviewer', attempt_id: 'review-1' });
  const summary = summarizeUsage([run]), dev = summary.phases.find(p => p.phase === 'development'), review = summary.phases.find(p => p.phase === 'review');
  assert.equal(dev.totals.input_tokens.value, 33); assert.equal(dev.totals.cache_read_tokens.value, 20); assert.equal(dev.totals.output_tokens.value, 5);
  assert.equal(review.totals.input_tokens.value, null); assert.equal(review.totals.input_tokens.complete, false); assert.equal(summary.totals.input_tokens.value, 33);
});
test('Antigravity counts the final result once and preserves cached and thinking subsets', () => {
  const o = observer('antigravity');
  o.observe({event:'init',init:{model:'example-model'}});
  const usage = {input_tokens:100,cache_read_tokens:80,output_tokens:20,thinking_tokens:12};
  o.observe({event:'step_update',step_update:{usage}});
  const result = {event:'result',result:{status:'SUCCESS',usage}};
  o.observe(result); o.observe(result); o.finish({code:0});
  const {coverage, totals, models} = o.last();
  assert.equal(coverage,'reported');
  assert.equal(models[0].model,'example-model');
  assert.equal(totals.input_tokens,100);
  assert.equal(totals.output_tokens,20);
  assert.equal(totals.cache_read_tokens,80);
  assert.equal(totals.reasoning_tokens,12);
});
