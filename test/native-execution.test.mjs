import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Engine } from '../src/runtime/engine.mjs';
import { Adapters, processStamp, processAlive, processState, sessionProcesses, signalSession, NATIVE_OBSERVATION_ERROR } from '../src/runtime/adapters.mjs';
import { setProjectPermissions } from '../src/runtime/config.mjs';
import { copySnapshot } from '../src/runtime/files.mjs';
import { prepareNativeDependencies } from '../src/runtime/development.mjs';
import { workerTools } from '../src/runtime/protocol.mjs';
import { executionMode, selectExecutionMode } from '../src/runtime/native-execution.mjs';
import { waitForAction } from '../src/runtime/wait.mjs';
import { attentionGuide } from '../web/attention.js';

const leader = { role: 'leader', agent: 'codex', session: 'native-fixture' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(t, { granted = true, gates, git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coact-native-')), project = join(root, 'project'), data = join(root, 'data'); mkdirSync(project);
  writeFileSync(join(project, 'value.mjs'), 'export const value = 1;\n');
  writeFileSync(join(project, 'value.test.mjs'), "import assert from 'node:assert/strict';import{value}from './value.mjs';assert.equal(value,2);\n");
  const initGit = cwd => {
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Coact Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture']]) {
      const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
      assert.equal(result.status, 0, result.stderr);
    }
  };
  if (git) { writeFileSync(join(project, '.gitignore'), 'dist/\n'); initGit(project); }
  let launches = 0;
  const adapters = { available: () => true, supportsNative: agent => agent === 'claude-code', defaultExecutionMode: () => 'native',
    launch() { launches++; throw new Error('Fixture stopped at launch boundary; no model called'); } };
  const engine = new Engine({ dataRoot: data, adapters }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  // Permission changes below apply ONLY to this temporary test project/ledger.
  if (granted) setProjectPermissions(project, { full_access: true, expected_revision: 0 }, data);
  const run = engine.start({ workspace: project, request_key: 'one', objective: 'Native execution fixture', writable_paths: ['value.mjs'],
    acceptance_criteria: ['value is two'], verification_commands: [[process.execPath, 'value.test.mjs']],
    tasks: gates ? [{ key: 'implementation', executor: 'claude-code', objective: 'native gate fixture', writable_paths: ['value.mjs'],
      acceptance_criteria: ['value is two'], verification_plan: { gates } }] : undefined, delivery: 'patch' }, leader);
  const task = run.tasks[0]; task.workspace = join(run.directory, 'native-workspace'); task.base = copySnapshot(run.staging, task.workspace);
  if (git) initGit(task.workspace);
  task.attempt = 'native-attempt'; task.state = 'launching'; engine.ledger.save(run);
  const token = engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor), cap = engine.ledger.authorize(token);
  engine.claim(cap);
  return { root, project, data, engine, run, task, cap, launches: () => launches };
}
function finish(f, code = 0) {
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  task.worker = { pid: 99999999, stamp: 'nonexistent fixture', execution_mode: 'native', processes: [] };
  f.engine.ledger.save(run);
  f.engine.exited(run.id, task.id, 'executor', run.id + '/' + task.id + '/executor', { code, reason: '' });
}

test('native observation retries transient query errors and rejects missing or malformed process tables', () => {
  const worker = { pid: 1234, stamp: 'fixture stamp', execution_mode: 'native' };
  let calls = 0;
  const rows = sessionProcesses(worker, () => ++calls === 1
    ? { status: null, error: { code: 'ETIMEDOUT' } }
    : { status: 0, stdout: '1234 1 1234 S fixture stamp\n1235 1234 1234 S child stamp\n' });
  assert.deepEqual(rows.map(p => p.pid), [1234, 1235]);assert.equal(calls, 2);
  assert.throws(() => sessionProcesses(worker, () => ({ status: null, error: { code: 'EACCES' } })), /unavailable.*EACCES/);
  for (const stdout of ['', '1234 1 1234 S fixture stamp\ntruncated record'])
    assert.throws(() => sessionProcesses(worker, () => ({ status: 0, stdout })), /unavailable.*process table/);
});

test('native observation recovers without restarting work and never freezes a submission while exit observation fails', async t => {
  const f = fixture(t), run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
  const worker = { pid: 99999999, stamp: 'fixture stamp', execution_mode: 'native', processes: [] };
  const key = run.id + '/' + task.id + '/executor';task.worker = worker;f.engine.children.set(key, worker);f.engine.ledger.save(run);
  const unavailable = () => sessionProcesses(worker, () => ({ status: null, error: { code: 'EACCES' } }));
  f.engine.observeNativeProcesses = unavailable;
  await Engine.prototype.tick.call(f.engine);
  let saved = f.engine.ledger.read(run.id);
  assert.equal(saved.status, 'active');assert.match(saved.tasks[0].worker.observation_error, /EACCES/);
  assert.throws(() => f.engine.submit(f.cap, { summary: 'fixture' }), /unavailable/);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].native_submission, undefined);
  saved.status = 'attention';saved.last_error = NATIVE_OBSERVATION_ERROR;f.engine.ledger.save(saved);
  f.engine.observeNativeProcesses = () => [{ ...worker, state: 'alive', ppid: 1, pgid: worker.pid }];
  await Engine.prototype.tick.call(f.engine);
  saved = f.engine.ledger.read(run.id);
  assert.equal(saved.status, 'active');assert.equal(saved.last_error, undefined);assert.equal(saved.tasks[0].worker.observation_error, undefined);
  assert.equal(saved.tasks[0].attempt, task.attempt);assert.equal(saved.leader_session, run.leader_session);
  writeFileSync(join(task.workspace, 'value.mjs'), 'export const value = 2;\n');
  assert.equal(f.engine.submit(f.cap, { summary: 'Existing source ready' }).status, 'submission_pending_exit');
  f.engine.observeNativeProcesses = unavailable;
  const exit = { code: 0, reason: '' };f.engine.exited(run.id, task.id, 'executor', key, exit);
  saved = f.engine.ledger.read(run.id);assert.equal(saved.tasks[0].artifacts.length, 0);assert.ok(!saved.tasks[0].native_submission.exited);
  assert.ok(saved.tasks[0].worker.exit_result);
  f.engine.observeNativeProcesses = () => [];
  f.engine.exited(run.id, task.id, 'executor', key, exit);
  saved = f.engine.ledger.read(run.id);await f.engine.advanceNativeSubmission(saved, saved.tasks[0]);
  saved = f.engine.ledger.read(run.id);assert.equal(saved.tasks[0].state, 'review_requested');assert.equal(saved.tasks[0].artifacts.length, 1);
  saved.status = 'attention';saved.last_error = 'Unrelated integration problem';f.engine.ledger.save(saved);
  await Engine.prototype.tick.call(f.engine);
  saved = f.engine.ledger.read(run.id);assert.equal(saved.last_error, 'Unrelated integration problem');
  saved.last_error = NATIVE_OBSERVATION_ERROR;f.engine.ledger.save(saved);
  await Engine.prototype.tick.call(f.engine);
  saved = f.engine.ledger.read(run.id);assert.equal(saved.status, 'active');assert.equal(saved.last_error, undefined);
  assert.equal(saved.tasks[0].state, 'review_requested');assert.equal(saved.tasks[0].artifacts.length, 1);
  assert.equal(f.launches(), 0);assert.match(readFileSync(join(f.project, 'value.mjs'), 'utf8'), /value = 1/);
});

test('native capabilities are explicit; historical records and unadapted agents retain their boundaries', () => {
  const adapters = new Adapters();
  assert.equal(selectExecutionMode('claude-code', undefined, adapters), 'native');
  assert.equal(selectExecutionMode('codex', undefined, adapters), 'coact_proxy');
  assert.equal(executionMode({}), 'coact_proxy');
  assert.throws(() => selectExecutionMode('codex', 'native', adapters), /no verified native/);
  assert.throws(() => selectExecutionMode('claude-code', 'other', adapters), /Unknown/);
  assert.deepEqual(workerTools('executor', 'native').map(t => t.name), ['get_assignment', 'read_context', 'submit']);
  assert.ok(workerTools('reviewer', 'native').some(t => t.name === 'verify'), 'Independent reviewer evidence path is retained');
  assert.ok(workerTools('executor').some(t => t.name === 'write_file'));
});

test('native handoff freezes source when ignored build caches appear before and after submit', async t => {
  const f = fixture(t, { git: true });
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  mkdirSync(join(f.task.workspace, 'dist'));
  writeFileSync(join(f.task.workspace, 'dist/.tsbuildinfo'), 'before submit');
  f.engine.submit(f.cap, { summary: 'Source ready; build cache is not a delivery.' });
  writeFileSync(join(f.task.workspace, 'dist/.tsbuildinfo'), 'after submit');
  finish(f);
  await f.engine.advanceNativeSubmission(f.engine.ledger.read(f.run.id), f.engine.ledger.read(f.run.id).tasks[0]);
  const task = f.engine.ledger.read(f.run.id).tasks[0];
  assert.equal(task.state, 'review_requested');
  const artifact = task.artifacts.at(-1);
  assert.deepEqual(artifact.delta.map(d => d.path), ['value.mjs']);
  await f.engine.review({ action: 'begin', run_id: f.run.id, task_id: task.id,
    request_id: task.request_id, artifact_hash: artifact.digest }, leader);
  const reviewTask = f.engine.ledger.read(f.run.id).tasks[0];
  assert.ok(!existsSync(join(reviewTask.review_workspace, 'dist/.tsbuildinfo')));
});

test('native grant blockers start no model and are visible to the original chat and page; enabling resumes only the pinned mode', async t => {
  const f = fixture(t, { granted: false });
  const run = f.engine.ledger.read(f.run.id), task = run.tasks[0]; task.state = 'launching'; f.engine.ledger.save(run);
  await f.engine.startSession(run, task, 'executor', task.attempt, run.id + '/' + task.id + '/executor');
  assert.equal(f.launches(), 0);
  const blocked = f.engine.ledger.read(run.id);
  assert.equal(blocked.tasks[0].state, 'waiting_user');
  assert.equal(blocked.tasks[0].execution_mode, 'native');
  const waited = await waitForAction(f.engine, { run_id: run.id, wait_ms: 0 }, leader);
  assert.equal(waited.actions[0].reason, 'native_requires_project_full_access');
  assert.equal(attentionGuide(f.engine.publicRun(blocked)).owner, 'user');
  setProjectPermissions(f.project, { full_access: true, expected_revision: 0 }, f.data);
  f.engine.nativePermissionsChanged(f.project);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'queued');
  assert.equal(f.launches(), 0, 'Changing a grant only queues, never directly invokes a model');
});

test('native submission is queued until successful process exit, then frozen; reviewer independently executes the actual source', async t => {
  const f = fixture(t);
  const assignment = f.engine.claim(f.cap);
  assert.equal(assignment.verification_environment.kind, 'native-agent-tools');
  assert.throws(() => f.engine.read(f.cap, { path: 'value.mjs' }), /native/);
  assert.throws(() => f.engine.write(f.cap, { path: 'value.mjs', content: 'no' }), /native/);
  await assert.rejects(f.engine.workerVerify(f.cap, { command: ['true'] }), /native/);
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  assert.equal(f.engine.submit(f.cap, { summary: 'Native edit and self-test claim.' }).status, 'submission_pending_exit');
  assert.equal(f.engine.submit(f.cap, { summary: 'Duplicate' }).duplicate, true);
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].request_id, undefined);
  assert.equal(f.engine.ledger.read(f.run.id).tasks[0].artifacts.length, 0);
  finish(f);
  await f.engine.advanceNativeSubmission(f.engine.ledger.read(f.run.id), f.engine.ledger.read(f.run.id).tasks[0]);
  const saved = f.engine.ledger.read(f.run.id), task = saved.tasks[0], artifact = task.artifacts.at(-1);
  assert.equal(task.state, 'review_requested');
  assert.ok(artifact.digest); assert.equal(task.submitted_snapshot, artifact.source_hash);
  const ref = { run_id: saved.id, task_id: task.id, request_id: task.request_id, artifact_hash: artifact.digest };
  await f.engine.review({ ...ref, action: 'begin' }, leader);
  const source = f.engine.artifact({ ...ref, path: 'value.mjs' }, leader);
  assert.match(source.content, /value = 2/);
  const report = await f.engine.execute(saved.id, task.id, { command: [process.execPath, 'value.test.mjs'] }, leader);
  assert.equal(report.code, 0, report.stderr);
  assert.equal(report.identity.role, 'leader');
  await f.engine.review({ ...ref, action: 'accept', notes: 'Actual source inspected; independent Node assertion passed', evidence: [report.id] }, leader);
  assert.equal(f.engine.ledger.read(saved.id).tasks[0].state, 'accepted');
  assert.match(readFileSync(join(f.project, 'value.mjs'), 'utf8'), /value = 1/, 'Native implementation never writes the original');
});

test('native post-submit writes, out-of-scope changes and unsuccessful exits cannot request review', async t => {
  for (const kind of ['late-write', 'unowned', 'failed-exit']) {
    await t.test(kind, async t => {
      const f = fixture(t);
      writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
      if (kind === 'unowned') writeFileSync(join(f.task.workspace, 'unowned.txt'), 'reject');
      f.engine.submit(f.cap, { summary: 'Please review' });
      if (kind === 'late-write') writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 3;\n');
      finish(f, kind === 'failed-exit' ? 1 : 0);
      if (kind !== 'failed-exit') await f.engine.advanceNativeSubmission(f.engine.ledger.read(f.run.id), f.engine.ledger.read(f.run.id).tasks[0]);
      const task = f.engine.ledger.read(f.run.id).tasks[0];
      assert.equal(task.request_id, undefined); assert.equal(task.artifacts.length, 0);
      assert.ok(['attention', 'failed'].includes(task.state));
    });
  }
});

test('configured V1 checks run once at native handoff and retain executor provenance, separately from reviewer evidence', async t => {
  const f = fixture(t, { gates: [{ id: 'self', layer: 'V1', command: [process.execPath, 'value.test.mjs'], required: true }] });
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  f.engine.submit(f.cap, { summary: 'Native implementation.' }); finish(f);
  for (let i = 0; i < 100; i++) {
    const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
    if (task.state !== 'running') break;
    await f.engine.advanceNativeSubmission(run, task); await sleep(20);
  }
  const task = f.engine.ledger.read(f.run.id).tasks[0];
  assert.equal(task.state, 'review_requested', f.engine.ledger.read(f.run.id).last_error);
  assert.equal(task.reports.length, 1); assert.equal(task.reports[0].identity.role, 'executor');
  assert.equal(task.reports[0].gate_evidence.gate_id, 'self');
  const ref = { run_id: f.run.id, task_id: task.id, request_id: task.request_id, artifact_hash: task.artifacts.at(-1).digest };
  await f.engine.review({ ...ref, action: 'begin' }, leader);
  await assert.rejects(f.engine.review({ ...ref, action: 'accept', notes: 'Cannot reuse executor evidence', evidence: [task.reports[0].id] }, leader), /reviewer/);
});

test('native dependency instances are copies and cannot mutate the original installation', t => {
  const f = fixture(t), pkg = join(f.project, 'node_modules', 'dependency'); mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'index.js'), 'original');
  const receipt = prepareNativeDependencies(f.project, f.task.workspace);
  assert.ok(receipt.dependency_hash);
  const copy = join(f.task.workspace, 'node_modules', 'dependency', 'index.js');
  assert.notEqual(realpathSync(copy), realpathSync(join(pkg, 'index.js')));
  writeFileSync(copy, 'edited'); assert.equal(readFileSync(join(pkg, 'index.js'), 'utf8'), 'original');
});

test('public CLI fixture uses native tools, keeps coordination minimal and reports aggregate activity without proxy reads', async t => {
  const f = fixture(t), cli = join(f.root, 'claude-fixture'), directory = join(f.root, 'session');
  const old = process.env.COACT_CLAUDE_PATH;
  t.after(() => { if (old === undefined) delete process.env.COACT_CLAUDE_PATH; else process.env.COACT_CLAUDE_PATH = old; });
  writeFileSync(cli, '#!/usr/bin/env node\n' + `
if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{
 const args=process.argv.slice(2);
 const config=JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--mcp-config')+1],'utf8'));
 require('node:assert/strict').equal(config.mcpServers.coact_worker.env.COACT_WORKER_TOKEN,'fixture');
 require('node:fs').writeFileSync('.coact-tmp/capture.json',JSON.stringify({args,prompt,bg:process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS}));
 require('node:fs').writeFileSync('value.mjs','export const value = 2;\\n');
 require('node:child_process').execFileSync(process.execPath,['value.test.mjs']);
 for(const name of ['Read','Edit','Bash'])console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name}]}}));
 console.log(JSON.stringify({type:'result',is_error:false}));
});`, { mode: 0o755 });
  process.env.COACT_CLAUDE_PATH = cli;
  const events = [];
  const result = await new Promise(resolve => new Adapters().launch({ agent: 'claude-code', workspace: f.task.workspace,
    directory, dataRoot: f.data, project: f.project, execution_mode: 'native', token: 'fixture', onEvent: e => events.push(e), onExit: resolve }));
  assert.equal(result.code, 0, result.reason);
  const capture = JSON.parse(readFileSync(join(f.task.workspace, '.coact-tmp/capture.json')));
  assert.ok(capture.args[capture.args.indexOf('--tools') + 1].includes('Bash'));
  assert.ok(!capture.args.includes('--dangerously-skip-permissions'));
  assert.ok(!capture.args.some(arg => /mcp__coact_worker__(read_file|write_file|verify)/.test(arg)));
  assert.equal(capture.bg, '1'); assert.match(capture.prompt, /native development tools/);
  assert.deepEqual(events.find(e => e.type === 'adapter.native_summary').tool_counts, { Read: 1, Edit: 1, Bash: 1 });
  assert.ok(!events.some(e => e.type === 'adapter.tools_requested'));
  assert.equal(existsSync(join(directory, 'mcp.json')), false);
});

test('native session process tracking survives the CLI exiting and signals an observed detached shell by its actual identity', async t => {
  const f = fixture(t), root = f.root, receipt = join(root, 'pid');
  const child = spawn(process.execPath, ['-e', `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(receipt)},String(c.pid));setInterval(()=>{},1000);`], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close'); await once(child, 'spawn');
  const worker = { pid: child.pid, stamp: processStamp(child.pid), execution_mode: 'native', processes: [] };
  t.after(async () => { try { signalSession(worker, 'SIGKILL'); } catch {} await closed; rmSync(root, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !existsSync(receipt); i++) await sleep(10);
  const descendant = Number(readFileSync(receipt, 'utf8'));
  worker.processes = sessionProcesses(worker);
  assert.ok(worker.processes.some(p => p.pid === descendant));
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  let run = f.engine.ledger.read(f.run.id); run.tasks[0].worker = worker; f.engine.ledger.save(run);
  f.engine.submit(f.cap, { summary: 'Wait for all owned processes before freezing' });
  child.kill('SIGTERM'); await closed;
  assert.ok(processAlive(worker), 'Root exit cannot hide the live shell');
  const key = run.id + '/implementation/executor';
  f.engine.exited(run.id, 'implementation', 'executor', key, { code: 0, reason: '' });
  run = f.engine.ledger.read(run.id); assert.equal(run.status, 'attention');
  assert.equal(run.tasks[0].request_id, undefined, 'No review while the detached shell can still write');
  signalSession(worker, 'SIGSTOP');
  for (let i = 0; i < 50 && processState(worker) !== 'paused'; i++) await sleep(10);
  assert.equal(processState(worker), 'paused');
  signalSession(worker, 'SIGCONT'); signalSession(worker, 'SIGKILL');
  for (let i = 0; i < 100 && processAlive(worker); i++) await sleep(10);
  assert.equal(processAlive(worker), false);
  f.engine.exited(run.id, 'implementation', 'executor', key, { code: 0, reason: '' });
  run = f.engine.ledger.read(run.id); await f.engine.advanceNativeSubmission(run, run.tasks[0]);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'review_requested');
});

test('optional V1 failure remains a failed executor report without waiving or inventing independent evidence', async t => {
  const f = fixture(t, { gates: [{ id: 'optional', layer: 'V1', command: [process.execPath, '-e', 'process.exit(1)'], required: false }] });
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  f.engine.submit(f.cap, { summary: 'Optional gate failure must stay visible' }); finish(f);
  for (let i = 0; i < 100; i++) {
    const run = f.engine.ledger.read(f.run.id); if (run.tasks[0].state !== 'running') break;
    await f.engine.advanceNativeSubmission(run, run.tasks[0]); await sleep(20);
  }
  const task = f.engine.ledger.read(f.run.id).tasks[0];
  assert.equal(task.state, 'review_requested'); assert.equal(task.reports[0].code, 1);
  assert.equal(task.reports[0].identity.role, 'executor');
});

test('a confirmed native exit survives recovery and handoff without launching the model again', async t => {
  const f = fixture(t);
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  f.engine.submit(f.cap, { summary: 'Pending stable handoff' }); finish(f);
  f.engine.recover();
  const run = f.engine.ledger.read(f.run.id);
  assert.equal(run.status, 'active'); assert.equal(run.tasks[0].native_submission.exited, true);
  await f.engine.advanceNativeSubmission(run, run.tasks[0]);
  assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'review_requested'); assert.equal(f.launches(), 0);
});

test('start canonicalizes recursive writable paths and rejects unsupported patterns and overlapping ownership', t => {
  const f = fixture(t);
  const start = paths => f.engine.start({ workspace: f.project, request_key: JSON.stringify(paths), objective: 'Check scope syntax',
    tasks: paths.map((writable_paths, index) => ({ key: 'scope-' + index, executor: 'claude-code',
      objective: 'Own these paths', acceptance_criteria: ['Stay in scope'], writable_paths })) }, leader);
  assert.deepEqual(start([['apps/worker/**', 'apps/worker'], ['apps/worker-extra']]).tasks.map(t => t.writable_paths),
    [['apps/worker'], ['apps/worker-extra']]);
  for (const path of ['apps/*', 'apps/**/src', 'apps/[ab]', '.git/**', '../apps/**', '**'])
    assert.throws(() => start([[path]]), /protected component|trailing \/\*\*|relative workspace path/);
  assert.throws(() => start([['apps/worker/**'], ['apps/worker/README.md']]), /Overlapping write ownership/);
});

test('scope-only revision freezes the original blocked native submission and retains V1 evidence', async t => {
  const f = fixture(t, { gates: [{ id: 'handoff', layer: 'V1', command: [process.execPath, '-e', 'process.exit(0)'] }] });
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  mkdirSync(join(f.task.workspace, 'docs'));
  writeFileSync(join(f.task.workspace, 'docs', 'README.md'), 'Original executor content');
  f.engine.submit(f.cap, { summary: 'Original executor summary' }); finish(f);
  for (let i = 0; i < 100; i++) {
    const run = f.engine.ledger.read(f.run.id);
    if (run.tasks[0].state === 'attention') break;
    await f.engine.advanceNativeSubmission(run, run.tasks[0]); await sleep(20);
  }
  const blocked = f.engine.ledger.read(f.run.id), original = blocked.tasks[0];
  assert.equal(original.state, 'attention'); assert.equal(original.reports.length, 1);
  const revise = paths => ({ action: 'revise', run_id: blocked.id, task_id: original.id, writable_paths: paths });
  await assert.rejects(f.engine.control(revise(['value.mjs', 'docs/**']), { ...leader, session: 'other' }), /current leader/);
  await assert.rejects(f.engine.control(revise(['value.mjs']), leader), /outside writable paths: docs\/README.md/);
  assert.deepEqual(f.engine.ledger.read(blocked.id), blocked, 'a failed freeze does not persist scope changes');
  await f.engine.control(revise(['value.mjs', 'docs/**']), leader);
  await f.engine.control(revise(['value.mjs', 'docs']), leader); // retry after an uncertain response
  const run = f.engine.ledger.read(blocked.id), task = run.tasks[0];
  assert.equal(run.status, 'active'); assert.equal(run.last_error, undefined); assert.equal(task.state, 'review_requested');
  assert.deepEqual(task.native_submission, original.native_submission);
  assert.deepEqual(task.reports, original.reports);
  assert.equal(f.engine.evaluateTaskPlan(task, leader, run).gates[0].state, 'passed');
  assert.equal(task.attempt, original.attempt); assert.equal(task.workspace, original.workspace);
  assert.equal(task.artifacts.length, 1); assert.equal(task.reviews.length, 0);
  assert.equal(task.artifacts[0].summary, original.native_submission.summary);
  assert.equal(task.artifacts[0].source_hash, original.native_submission.source_hash);
  const events = f.engine.ledger.events(run.id);
  assert.equal(events.find(e => e.type === 'task.contract_changed').payload.blocked_event_seq,
    events.find(e => e.type === 'submission.blocked').seq);
  assert.equal(f.launches(), 0);
});

test('local legacy repair preserves ownership and refuses changed source or genuinely out-of-scope files', async t => {
  for (const kind of ['unchanged', 'late-write', 'unowned']) await t.test(kind, async t => {
    const f = fixture(t), subdir = join(f.task.workspace, 'docs'); mkdirSync(subdir);
    writeFileSync(join(subdir, 'README.md'), 'Original executor content');
    if (kind === 'unowned') writeFileSync(join(f.task.workspace, 'unowned.txt'), 'Outside the declared directory');
    f.engine.submit(f.cap, { summary: 'Keep the original legacy summary' }); finish(f);
    const run = f.engine.ledger.read(f.run.id), task = run.tasks[0];
    task.writable_paths = ['docs/**']; task.state = 'attention'; run.status = 'attention';
    run.last_error = 'Unexpected change outside writable paths: docs/README.md';
    f.engine.ledger.save(run);
    f.engine.ledger.event(run.id, 'coact', run.leader, 'submission.blocked', { task_id: task.id, reason: run.last_error });
    if (kind === 'late-write') writeFileSync(join(subdir, 'README.md'), 'Edited after submit');
    if (kind !== 'unchanged') {
      assert.throws(() => f.engine.repairLegacySubmission(run.id, task.id), /changed after submission|outside writable paths: unowned.txt/);
      assert.equal(f.engine.ledger.read(run.id).tasks[0].state, 'attention');
      return;
    }
    assert.equal(f.engine.repairLegacySubmission(run.id, task.id).status, 'review_requested');
    const saved = f.engine.ledger.read(run.id);
    assert.equal(saved.leader_session, leader.session); assert.equal(saved.tasks[0].attempt, task.attempt);
    assert.deepEqual(saved.tasks[0].writable_paths, ['docs']);
    assert.equal(saved.tasks[0].artifacts[0].summary, task.native_submission.summary);
    assert.equal(f.launches(), 0);
  });
});

function blockSibling(f, { pending = false } = {}) {
  const run = f.engine.ledger.read(f.run.id);
  const sibling = structuredClone(run.tasks[0]);
  sibling.id = 'blocked-sibling'; sibling.attempt = 'old-sibling-attempt';
  sibling.state = pending ? 'running' : 'attention';
  sibling.native_submission = { ...sibling.native_submission, attempt: sibling.attempt, source_hash: '0'.repeat(64) };
  run.tasks.unshift(sibling);
  if (!pending) { run.status = 'attention'; run.last_error = 'Sibling submission needs attention'; }
  f.engine.ledger.save(run);
}

test('scheduler drains exited native submissions despite sibling attention, including failure earlier in the same tick', async t => {
  for (const pending of [false, true]) await t.test(pending ? 'sibling fails in this tick' : 'sibling already blocked', async t => {
    const f = fixture(t);
    writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
    f.engine.submit(f.cap, { summary: 'Keep this exact pending submission' }); finish(f);
    blockSibling(f, { pending });
    f.engine.recover();
    await Engine.prototype.tick.call(f.engine);
    let run = f.engine.ledger.read(f.run.id), task = f.engine.task(run, f.task.id);
    assert.equal(run.status, 'attention');
    assert.equal(run.tasks[0].state, 'attention');
    assert.equal(task.state, 'review_requested');
    assert.equal(task.artifacts.length, 1);
    assert.equal(task.attempt, f.task.attempt);
    const request = task.request_id;
    await Engine.prototype.tick.call(f.engine);
    run = f.engine.ledger.read(run.id); task = f.engine.task(run, f.task.id);
    assert.equal(task.request_id, request); assert.equal(task.artifacts.length, 1);
    assert.equal(run.artifact, undefined, 'Sibling failure still blocks overall delivery');
    assert.equal(f.launches(), 0, 'Draining submission never relaunches either agent');
    await f.engine.review({ action: 'begin', run_id: run.id, task_id: task.id,
      request_id: task.request_id, artifact_hash: task.artifacts[0].digest }, leader);
    assert.equal(f.engine.task(f.engine.ledger.read(run.id), task.id).state, 'reviewing');
  });
});

test('attention handoffs retain source, writable scope, attempt and Full access checks', async t => {
  for (const kind of ['late-write', 'unowned', 'wrong-attempt', 'grant-revoked']) await t.test(kind, async t => {
    const f = fixture(t);
    writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
    if (kind === 'unowned') writeFileSync(join(f.task.workspace, 'unowned.txt'), 'outside scope');
    f.engine.submit(f.cap, { summary: 'Pending submission still needs validation' }); finish(f);
    blockSibling(f);
    if (kind === 'late-write') writeFileSync(join(f.task.workspace, 'value.mjs'), 'late change');
    if (kind === 'wrong-attempt') {
      const run = f.engine.ledger.read(f.run.id); f.engine.task(run, f.task.id).native_submission.attempt = 'stale'; f.engine.ledger.save(run);
    }
    if (kind === 'grant-revoked') setProjectPermissions(f.project, { full_access: false, expected_revision: 1 }, f.data);
    await Engine.prototype.tick.call(f.engine);
    const run = f.engine.ledger.read(f.run.id), task = f.engine.task(run, f.task.id);
    assert.equal(run.status, 'attention'); assert.equal(task.state, 'attention');
    assert.equal(task.request_id, undefined); assert.equal(task.artifacts.length, 0); assert.equal(f.launches(), 0);
  });
});

test('attention handoffs execute required V1 gates once and retain failures', async t => {
  for (const code of [0, 1]) await t.test(`required gate exits ${code}`, async t => {
    const f = fixture(t, { gates: [{ id: 'handoff', layer: 'V1', command: [process.execPath, '-e', `process.exit(${code})`], required: true }] });
    writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
    f.engine.submit(f.cap, { summary: 'Gates must run under attention too' }); finish(f); blockSibling(f);
    for (let i = 0; i < 100; i++) {
      await Engine.prototype.tick.call(f.engine);
      if (f.engine.task(f.engine.ledger.read(f.run.id), f.task.id).state !== 'running') break;
      await sleep(20);
    }
    const run = f.engine.ledger.read(f.run.id), task = f.engine.task(run, f.task.id);
    assert.equal(run.status, 'attention'); assert.equal(task.reports.length, 1);
    assert.equal(task.reports[0].code, code); assert.equal(task.reports[0].identity.role, 'executor');
    assert.equal(task.state, code === 0 ? 'review_requested' : 'attention');
    assert.equal(task.artifacts.length, code === 0 ? 1 : 0); assert.equal(f.launches(), 0);
  });
});

test('paused and terminal runs never drain a pending native handoff', async t => {
  for (const status of ['paused', 'cancelled', 'completed']) await t.test(status, async t => {
    const f = fixture(t);
    f.engine.submit(f.cap, { summary: 'Pending before lifecycle transition' }); finish(f);
    const run = f.engine.ledger.read(f.run.id); run.status = status; f.engine.ledger.save(run);
    await Engine.prototype.tick.call(f.engine);
    const saved = f.engine.ledger.read(run.id), task = saved.tasks[0];
    assert.equal(saved.status, status); assert.equal(task.artifacts.length, 0); assert.equal(task.request_id, undefined);
    assert.equal(f.launches(), 0);
  });
});

test('revoking the existing grant stops an active native process and discards pending submission', async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close'); await once(child, 'spawn');
  const worker = { pid: child.pid, stamp: processStamp(child.pid), execution_mode: 'native', processes: [] };
  t.after(async () => { try { signalSession(worker, 'SIGKILL'); } catch {} await closed; });
  const run = f.engine.ledger.read(f.run.id); run.tasks[0].worker = worker;
  run.tasks[0].native_submission = { summary: 'must not be frozen' }; f.engine.ledger.save(run);
  f.engine.children.set(run.id + '/implementation/executor', worker);
  setProjectPermissions(f.project, { full_access: false, expected_revision: 1 }, f.data);
  f.engine.nativePermissionsChanged(f.project); await closed;
  const task = f.engine.ledger.read(run.id).tasks[0];
  assert.equal(task.state, 'waiting_user'); assert.equal(task.native_submission, undefined);
  assert.equal(task.artifacts.length, 0); assert.equal(processAlive(worker), false);
});

test('native rework starts a new handoff and an explicit compatibility revision preserves mode history', async t => {
  const f = fixture(t);
  writeFileSync(join(f.task.workspace, 'value.mjs'), 'export const value = 2;\n');
  f.engine.submit(f.cap, { summary: 'First native result' }); finish(f);
  let run = f.engine.ledger.read(f.run.id);
  await f.engine.advanceNativeSubmission(run, run.tasks[0]);
  run = f.engine.ledger.read(run.id); const task = run.tasks[0], oldAttempt = task.attempt;
  const ref = { run_id: run.id, task_id: task.id, request_id: task.request_id, artifact_hash: task.artifacts.at(-1).digest };
  await f.engine.review({ ...ref, action: 'begin' }, leader);
  await f.engine.review({ ...ref, action: 'changes', notes: 'Fixture feedback tests a new native attempt', evidence: ['manual:fixture feedback, not an executed test'] }, leader);
  run = f.engine.ledger.read(run.id);
  await f.engine.launch(run, run.tasks[0]); // fake adapter stops before any model call
  run = f.engine.ledger.read(run.id);
  assert.notEqual(run.tasks[0].attempt, oldAttempt);
  assert.equal(run.tasks[0].native_submission, undefined);
  assert.equal(run.tasks[0].artifacts.length, 1); assert.equal(run.tasks[0].execution_mode, 'native');
  await f.engine.control({ run_id: run.id, task_id: task.id, action: 'revise', execution_mode: 'coact_proxy', reason: 'Explicit compatibility choice in test' }, leader);
  run = f.engine.ledger.read(run.id); assert.equal(run.tasks[0].execution_mode, 'coact_proxy');
  const changed = f.engine.ledger.events(run.id).findLast(e => e.type === 'task.contract_changed');
  assert.equal(changed.payload.previous.execution_mode, 'native'); assert.equal(changed.payload.execution_mode, 'coact_proxy');
});
