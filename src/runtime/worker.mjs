import { serveStdio, workerTools } from './protocol.mjs';
import { invoke } from './client.mjs';

const token = process.env.COACT_WORKER_TOKEN;
if (!token) throw new Error('Task capability required');
const assignment = await invoke('worker_identity', {}, null, token);
serveStdio({ name: 'coact_worker', tools: workerTools(assignment.role, assignment.execution_mode), call: (name, args) => invoke('worker_' + name, args, null, token) });
