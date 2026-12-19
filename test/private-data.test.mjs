import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launchWithConfig } from '../src/private-config.mjs';
import { ROOT, Store } from '../src/store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'coact-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('temporary worker configuration is private and removed even after a failed command', async t => {
  const path = join(fixture(t), 'worker.mcp.json');
  const child = launchWithConfig(path, { test: true }, () => {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(path)), { test: true });
    return spawn(process.execPath, ['-e', 'process.exit(1)']);
  });
  assert.equal((await once(child, 'close'))[0], 1);
  assert.equal(existsSync(path), false);
});

test('launch errors clean up only the configuration created by this launch', async t => {
  const root = fixture(t), path = join(root, 'mcp.json');
  assert.throws(() => launchWithConfig(path, {}, () => { throw new Error('fixture'); }), /fixture/);
  assert.equal(existsSync(path), false);
  const child = launchWithConfig(path, {}, () => spawn(join(root, 'missing-program')));
  await once(child, 'error');
  assert.equal(existsSync(path), false);
  writeFileSync(path, 'original');
  assert.throws(() => launchWithConfig(path, {}, () => assert.fail()), { code: 'EEXIST' });
  assert.equal(readFileSync(path, 'utf8'), 'original');
});

test('fixed demo data stays outside the project and an old database migrates once', t => {
  const root = fixture(t), repo = join(root, 'checkout'), data = join(root, 'user data');
  mkdirSync(repo);
  cpSync(join(ROOT, 'src'), join(repo, 'src'), { recursive: true });
  const old = join(repo, '.coact', 'state.sqlite');
  function check(dir, expected) {
    const env = { ...process.env, COACT_DATA_DIR: dir };
    delete env.COACT_DB;
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { Store } from './src/store.mjs';
      const store = new Store();
      console.log(store.db.prepare('SELECT count(*) AS total FROM tasks').get().total);
      store.close();
    `], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout.trim(), String(expected));
    assert.ok(existsSync(join(dir, 'legacy.sqlite')));
  }
  check(data, 0);
  assert.equal(existsSync(join(repo, '.coact')), false);
  const store = new Store(old);
  try { store.create(JSON.parse(readFileSync(join(ROOT, 'examples', 'contract.json')))); }
  finally { store.close(); }
  check(join(root, 'migrated'), 1);
  check(data, 0);
  assert.ok(existsSync(old));
});
