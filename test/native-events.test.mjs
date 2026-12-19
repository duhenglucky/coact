import test from 'node:test';
import assert from 'node:assert/strict';
import { createStreamObserver, nativeFailure } from '../src/runtime/native-events.mjs';
import { Adapters } from '../src/runtime/adapters.mjs';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('partial stream observation never exports text, tool arguments, thoughts, or unknown payloads', () => {
  const events = [], observer = createStreamObserver(e => events.push(e));
  const secret = 'private-tool-argument-and-thought';
  for (const delta of [
    { type: 'thinking_delta', thinking: secret },
    { type: 'signature_delta', signature: secret },
    { type: 'text_delta', text: secret },
    { type: 'input_json_delta', partial_json: secret },
    { type: 'future_event', value: secret }
  ]) assert.equal(observer({ type: 'stream_event', event: { type: 'content_block_delta', delta } }), true);
  assert.deepEqual(events.map(e => e.kind), ['text_stream', 'tool_input_stream']);
  assert.ok(events.every(e => e.substantive_progress === false));
  assert.ok(!JSON.stringify(events).includes(secret));
  assert.equal(observer({ type: 'assistant', message: { content: [] } }), false);
});

test('ongoing streams produce bounded activity while transitions and native retries remain visible', () => {
  let at = 100;
  const events = [], observer = createStreamObserver(e => events.push(e), { clock: () => at });
  const chunk = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } };
  observer(chunk);
  for (let i = 0; i < 10000; i++) { at++; observer(chunk); }
  assert.equal(events.length, 1);
  at += 30000; observer(chunk); assert.equal(events.length, 2);
  observer({ type: 'stream_event', event: { type: 'message_stop' } });
  observer({ type: 'system', subtype: 'api_retry', error: 'private-provider-payload' });
  assert.deepEqual(events.slice(-2).map(e => e.kind), ['response_finished', 'request_retry']);
  assert.ok(!JSON.stringify(events).includes('private-provider-payload'));
});

test('provider error results surface as failure rather than an apparently successful process exit', () => {
  assert.ok(nativeFailure({ type: 'result', is_error: true, errors: ['private provider response'] }));
  assert.ok(!nativeFailure({ type: 'result', is_error: true, errors: ['private provider response'] }).includes('private provider response'));
  assert.equal(nativeFailure({ type: 'result', is_error: false }), null);
  const redacted = nativeFailure({ type: 'turn.failed', error: { message: 'bad Bearer token123 sk-ant-example ' + 'a'.repeat(64) } });
  assert.ok(!redacted.includes('token123') && !redacted.includes('sk-ant-example') && !redacted.includes('a'.repeat(64)));
  const privateMessage = 'https://user:plain-password@example.invalid/?key=arbitrary-private-value';
  assert.ok(!nativeFailure({ type: 'error', message: privateMessage }).includes('plain-password'));
  assert.ok(!nativeFailure({ type: 'error', error: { code: privateMessage } }).includes('arbitrary-private-value'));
  assert.match(nativeFailure({ type: 'turn.failed', error: { code: 'rate_limit_exceeded', message: privateMessage } }), /rate limited/);
});

test('native output-limit continuation is visible without counting as progress or exporting its text', () => {
  const events = [], observer = createStreamObserver(e => events.push(e), {clock:()=>100});
  const record = {type:'user',isSynthetic:true,message:{content:[
    {type:'text',text:'Output token limit hit. PRIVATE_RETRY_CONTEXT'}
  ]}};
  assert.equal(observer({...record,isSynthetic:false}),false, 'ordinary conversation text is not a native retry');
  assert.equal(observer(record),true);
  observer(record);
  assert.deepEqual(events,[{type:'adapter.retry',kind:'output_limit_retry',substantive_progress:false}]);
  assert.equal(nativeFailure(record),null, 'a native continuation is not a failed session');
  assert.ok(!JSON.stringify(events).includes('PRIVATE_RETRY_CONTEXT'));
});

test('adapter preserves split UTF-8, consumes a final unterminated record, and omits partial secrets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coact-stream-test-'));
  const cli = join(root, 'fixture-cli'), directory = join(root, 'session');
  const previous = process.env.COACT_CLAUDE_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.COACT_CLAUDE_PATH; else process.env.COACT_CLAUDE_PATH = previous;
    rmSync(root, { recursive: true, force: true });
  });
  // Public CLI protocol fixture; no real model or account is called.
  const records = [
    { type: 'system', subtype: 'init', session_id: 'fixture-session' },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'PRIVATE_THOUGHT' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: 'PRIVATE_INPUT' } } },
    { type: 'user', isSynthetic: true, message: { content: [{ type: 'text', text: 'Output token limit hit. PRIVATE_RETRY_CONTEXT' }] } },
    { type: 'assistant', thinking_display:'PRIVATE_DISPLAY', message: { content: [null, { type: 'thinking', thinking: 'PRIVATE_COMPLETE_THOUGHT' }, { type: 'text', text: 'public summary 中文交接' }] } },
    { type: 'result', is_error: true, message: { content: 'Failure in a native string message' } }
  ];
  writeFileSync(cli, '#!/usr/bin/env node\n' + `
if(process.argv.includes('--version')){console.log('2.1.303');process.exit(0)}
if(!process.argv.includes('--include-partial-messages'))process.exit(2);
process.stdin.resume();process.stdin.on('end',()=>{
  const stream=Buffer.from(${JSON.stringify(records.map(r => JSON.stringify(r)).join('\n'))});
  const split=stream.indexOf(Buffer.from('中'))+1;
  process.stdout.write(stream.subarray(0,split));
  setTimeout(()=>process.stdout.end(stream.subarray(split)),20);
});`, { mode: 0o755 });
  process.env.COACT_CLAUDE_PATH = cli;
  const events = [];
  const exit = await new Promise(resolve => new Adapters().launch({ agent: 'claude-code', workspace: root,
    directory, token: 'fixture-token', dataRoot: join(root, 'data'), onEvent: e => events.push(e), onExit: resolve }));
  assert.equal(exit.code, 0, 'fixture exits normally while reporting an unsuccessful provider result');
  assert.match(exit.reason, /unsuccessful result/);
  assert.ok(events.some(e => e.type === 'adapter.activity' && e.kind === 'tool_input_stream'));
  assert.ok(events.some(e => e.type === 'adapter.retry' && e.kind === 'output_limit_retry' && !e.substantive_progress));
  assert.ok(events.some(e => e.type === 'adapter.error'));
  const log = readFileSync(join(directory, 'native.jsonl'), 'utf8');
  assert.ok(log.includes('public summary'));
  assert.ok(log.includes('中文交接'));
  assert.ok(!log.includes('PRIVATE_') && !JSON.stringify(events).includes('PRIVATE_'));
});
