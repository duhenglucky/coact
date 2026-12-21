import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_ROOT, DATA_ROOT } from '../src/runtime/config.mjs';

try {
  // Prefer Coact's installed runtime. Opening the web UI never installs an Agent
  // plugin, starts a model session, or claims leadership of an existing task.
  let directory = APP_ROOT;
  const receipt = join(DATA_ROOT, 'runtime.json');
  if (existsSync(receipt)) {
    const installed = JSON.parse(readFileSync(receipt, 'utf8'));
    const candidate = resolve(installed.directory);
    if (!candidate.startsWith(join(DATA_ROOT, 'runtime') + '/') || !existsSync(join(candidate, 'src/runtime/client.mjs')))
      throw new Error('Coact runtime receipt is invalid; reinstall the Coact runtime.');
    directory = candidate;
    for (const name of ['COACT_CLAUDE_PATH', 'COACT_CODEX_PATH', 'COACT_ANTIGRAVITY_PATH'])
      if (!process.env[name] && typeof installed.env?.[name] === 'string') process.env[name] = installed.env[name];
  } else if (!process.env.COACT_CODEX_PATH && process.env.CODEX_CLI_PATH) process.env.COACT_CODEX_PATH = process.env.CODEX_CLI_PATH;
  const { invoke } = await import(pathToFileURL(join(directory, 'src/runtime/client.mjs')).href);
  const run_id = process.argv[2];
  const result = await invoke('open_browser', run_id ? { run_id } : {}, null);
  console.log(JSON.stringify({ ...result, independent_web: true }, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
