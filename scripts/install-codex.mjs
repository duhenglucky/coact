import { installCodex } from './install-runtime.mjs';
try { console.log(JSON.stringify(installCodex(), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
