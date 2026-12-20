import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_ROOT, configFile } from '../src/runtime/config.mjs';
import { Ledger } from '../src/runtime/ledger.mjs';
import { processAlive } from '../src/runtime/adapters.mjs';
import { invoke } from '../src/runtime/client.mjs';

try {
  const file = join(DATA_ROOT, 'service.json');
  const receipt = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (process.argv[2] === 'repair-submission') {
    const [run_id, task_id] = process.argv.slice(3);
    if (!run_id || !task_id) throw new Error('Usage: npm run service -- repair-submission RUN_ID TASK_ID');
    const result = await invoke('repair_legacy_submission', { run_id, task_id }, undefined);
    console.log(JSON.stringify(result, null, 2));
  } else if (!receipt || !processAlive(receipt)) console.log(JSON.stringify({ running: false, data_directory: DATA_ROOT, config_file: configFile() }));
  else if (process.argv[2] === 'stop') {
    const ledger = new Ledger(DATA_ROOT);
    const live = ledger.list(null, -1).flatMap(r => [r.review_worker, r.command, ...r.tasks.flatMap(t => [t.worker, t.review_worker, t.command])]).filter(Boolean).filter(processAlive);
    ledger.close();
    if (live.length) throw new Error('Active work is retained. Cancel or complete its tasks before stopping the service.');
    process.kill(receipt.pid, 'SIGTERM'); console.log(JSON.stringify({ stopping: true, pid: receipt.pid, data_retained: true }));
  } else console.log(JSON.stringify({ running: true, pid: receipt.pid, detail_url: `http://127.0.0.1:${receipt.port}`, data_directory: DATA_ROOT, config_file: configFile() }, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
