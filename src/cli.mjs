import { DATA_ROOT } from './runtime/config.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store, ROOT } from './store.mjs';
import { runClaude } from './runner.mjs';

const store = new Store();
const [command, id, file] = process.argv.slice(2);
try {
  let result;
  if (command === 'demo') {
    const contract = JSON.parse(readFileSync(join(ROOT, 'examples', 'contract.json'), 'utf8'));
    const created = store.create(contract);
    console.log(JSON.stringify({ event: 'task.assigned', task_id: created.task.id, from: 'codex', to: 'claude-code' }));
    result = await runClaude(store, created.task.id, created.token);
    // A process exit is never an acceptance decision.
    console.log(JSON.stringify({ task_id: result.task.id, state: result.task.state, exit_code: result.code,
      run_directory: result.run_directory,
      review_request: result.task.request_id, next: 'Codex must inspect source and run independent checks.' }, null, 2));
    if (!result.task.request_id) process.exitCode = 1;
  } else if (command === 'status') result = store.task(id);
  else if (command === 'events') result = store.events(id);
  else if (command === 'review-start') result = store.beginReview(id);
  else if (command === 'review') result = store.completeReview(id, JSON.parse(readFileSync(file, 'utf8')));
  else if (command === 'materialize') {
    const task = store.task(id);
    if (!task.artifact || task.state !== 'reviewing') throw new Error('Start review before materializing source');
    const dir = join(DATA_ROOT, 'legacy', 'artifacts', task.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, task.contract.filename);
    writeFileSync(path, task.artifact, { mode: 0o600, flag: 'wx' });
    result = { path, artifact_hash: task.artifact_hash };
  } else throw new Error('Commands: demo | status ID | events ID | review-start ID | materialize ID | review ID JSON_FILE');
  if (command !== 'demo') console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { store.close(); }
