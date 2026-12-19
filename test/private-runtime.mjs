// Loaded before application modules so tests cannot inherit the user's Coact
// database, grants, limits, or host service. Each test process owns its root.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'coact-unit-'));
process.env.COACT_DATA_DIR = root;
process.env.COACT_HEADLESS = '1';
delete process.env.COACT_DB;
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
