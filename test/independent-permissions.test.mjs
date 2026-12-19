// Actual HTTP execution in temporary project settings, not a grant to Coact
// or any user project. The package-manager fixture is never executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const moduleAt = name => import('../src/runtime/' + name + '.mjs');
const { Engine } = await moduleAt('engine');
const { copySnapshot } = await moduleAt('files');
const config = await moduleAt('config');
const { sandboxAvailable } = await moduleAt('commands');
for (const recipe of [false, true]) test(`Full access works ${recipe ? 'with an existing controlled dependency recipe' : 'without a dependency recipe'} and disables future native commands`, async t => {
  assert.equal(typeof config.setProjectPermissions, 'function', 'Project switch implementation is required');
  const root = realpathSync(mkdtempSync('/tmp/coact-permission-check-')), project = join(root, 'project'), data = join(root, 'data');
  mkdirSync(project); mkdirSync(data);
  const serverSource = `import http from 'node:http'; import assert from 'node:assert/strict';
const server=http.createServer((req,res)=>res.end('native-http-ok'));
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
try {assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port)).text(),'native-http-ok');console.log('native-http-ok');}
finally {await new Promise(resolve=>server.close(resolve));}\n`;
  writeFileSync(join(project, 'server.mjs'), serverSource);
  if (recipe) {
    mkdirSync(join(project, 'node_modules'));
    writeFileSync(join(project, 'package.json'), '{"name":"permission-fixture","packageManager":"pnpm@10.33.0"}');
    writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const tool = join(root, 'tool'); mkdirSync(join(tool, 'bin'), { recursive: true });
    writeFileSync(join(tool, 'package.json'), '{"name":"pnpm","version":"10.33.0"}');
    const pnpm = join(tool, 'bin/pnpm.cjs');
    writeFileSync(pnpm, "#!/usr/bin/env node\nthrow new Error('This protocol fixture must never execute');\n", { mode: 0o755 });
    writeFileSync(join(data, 'config.json'), JSON.stringify({ development_environments: {
      [project]: { dependencies: 'copy', pnpm, outputs: ['dist'], execution_policy: { version: 1, writable_copy: true } }
    } }));
  }
  const engine = new Engine({ dataRoot: data, adapters: { available: () => true } }); engine.tick = async () => {};
  t.after(() => { engine.ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const leader = { role: 'leader', agent: 'codex', session: 'permission-fixture' };
  const created = await engine.start({ workspace: project, objective: 'Temporary permission execution test', request_key: randomUUID(),
    executor: 'claude-code', writable_paths: ['server.mjs'], acceptance_criteria: ['fixture'], delivery: 'patch' }, leader);
  const run = engine.ledger.read(created.id), task = run.tasks[0];
  task.workspace = join(run.directory, 'fixture-worker'); task.base = copySnapshot(run.staging, task.workspace);
  task.state = 'launching'; task.attempt = randomUUID(); engine.ledger.save(run);
  const cap = engine.ledger.authorize(engine.ledger.issue(run.id, task.id, task.attempt, 'executor', task.executor));
  await engine.claim(cap);
  await engine.write(cap, { path: 'server.mjs', content: serverSource + '// submitted version\n' });
  assert.equal(sandboxAvailable(task.workspace), true, 'Real off-mode sandbox verification is required');
  async function execute(network = false, who = cap, command = [process.execPath, 'server.mjs'], requestKey = randomUUID()) {
    let report = await engine.execute(run.id, task.id, { command, network, request_key: requestKey, wait_ms: 0 }, who);
    assert.equal(Boolean(report.approval_required), false, 'Enabled Full access must not request another per-command grant');
    while (report.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 25));
      report = await engine.execute(run.id, task.id, { command_id: report.command_id }, who);
    }
    return report;
  }
  assert.equal(config.projectPermissions(project, data).full_access, false);
  assert.notEqual((await execute()).code, 0, 'Controlled mode must refuse an HTTP listener');
  const granted = config.setProjectPermissions(project, { full_access: true, expected_revision: 0 }, data);
  assert.equal(granted.revision, 1);
  const nativeKey = randomUUID();
  const native = await execute(false, cap, [process.execPath, 'server.mjs'], nativeKey);
  assert.equal(native.code, 0, native.stderr || native.error);
  assert.match(native.stdout, /native-http-ok/);
  assert.equal(native.full_access, true, 'Evidence must honestly report native execution');
  await t.test('unlisted generated files stay in the verification copy, with no output recipe required',async()=>{
    const program="const fs=require('node:fs');fs.mkdirSync('new-package/dist',{recursive:true});fs.writeFileSync('new-package/dist/out.js','generated');fs.mkdirSync('.coact-tmp/.vite/vitest',{recursive:true});fs.writeFileSync('.coact-tmp/.vite/vitest/results.json','{}')";
    const generated=await execute(false,cap,[process.execPath,'-e',program]);
    assert.equal(generated.code,0,generated.error||generated.stderr);assert.equal(generated.process_exit_code,0);
    assert.equal(generated.source_validation.mode,'frozen-input');
    assert.ok(generated.source_validation.new_files.some(f=>f.path==='new-package/dist/out.js'));
    const {existsSync}=await import('node:fs');assert.equal(existsSync(join(project,'new-package/dist/out.js')),false);
    assert.equal(existsSync(join(task.workspace,'new-package/dist/out.js')),false);
  });
  await t.test('repeating a completed native request returns the same report without executing it again', async () => {
    const repeated = await execute(false, cap, [process.execPath, 'server.mjs'], nativeKey);
    assert.equal(repeated.id, native.id); assert.equal(repeated.command_id, native.command_id);
    assert.equal(repeated.duplicate, true);
  });
  const network = await execute(true);
  assert.equal(network.code, 0, network.stderr || network.error);
  config.setProjectPermissions(project, { full_access: false, expected_revision: 1 }, data);
  try {
    const off = await execute();
    assert.notEqual(off.code, 0, 'A reused environment cannot retain revoked native execution');
    assert.notEqual(off.full_access, true);
  } catch (error) {
    assert.match(error.message, /disabled|Full access|permission/i, 'Only an explicit permission blocker is an acceptable alternative to reprepare');
  }
  if (recipe) await t.test('native reviewer cannot accept evidence after its prepared source copy was modified', async () => {
    config.setProjectPermissions(project, { full_access: true, expected_revision: 2 }, data);
    const submitted = await engine.submit(cap, { summary: 'HTTP fixture for independent source-binding check.' });
    const reference = { run_id: run.id, task_id: task.id, request_id: submitted.request_id, artifact_hash: submitted.artifact_hash };
    await engine.review({ ...reference, action: 'begin' }, leader);
    assert.equal((await engine.artifact({ ...reference, path: 'server.mjs' }, leader)).content, serverSource + '// submitted version\n');
    const report = await execute(false, leader, [process.execPath, '-e',
      "require('node:fs').appendFileSync('server.mjs', '\\n// changed inside the independent verification copy\\n')"]);
    await assert.rejects(engine.review({ ...reference, action: 'accept', notes: 'A source-mutating verification must never certify the submitted version.', evidence: [report.id] }, leader));
    assert.notEqual(engine.ledger.read(run.id).tasks[0].state, 'accepted');
    config.setProjectPermissions(project, { full_access: false, expected_revision: 3 }, data);
  });
});
