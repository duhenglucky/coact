import { installClaude } from './install-runtime.mjs';
try { console.log(JSON.stringify(installClaude(), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
