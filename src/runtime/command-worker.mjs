// Own the command's pipes outside the coordinator, so a daemon restart cannot interrupt it.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { runVerificationCommand } from './verification-command.mjs';

const directory = process.argv[2];
const input = JSON.parse(readFileSync(join(directory, 'input.json'), 'utf8'));
const result = await runVerificationCommand(input, directory);
writeFileSync(join(directory, 'result.tmp'), JSON.stringify(result), { mode: 0o600 });
renameSync(join(directory, 'result.tmp'), join(directory, 'result.json'));
