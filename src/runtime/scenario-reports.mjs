// Read only engine-preserved, digest-bound reports. Test runners can adapt their
// own output to this small versioned format; an absent result is never a pass.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from './config.mjs';

export function collectScenarioResults(directory, artifacts, reportId) {
  const results = [], names = new Set();
  for (const [index, artifact] of artifacts.entries()) {
    if (artifact.type !== 'coact-scenarios-v1') continue;
    const file = join(directory, 'expected-reports', `${index}-${artifact.path.split('/').join('__')}`);
    const bytes = readFileSync(file);
    if (artifact.report_id !== reportId || hash(bytes) !== artifact.digest)
      throw new Error('Scenario report evidence does not match its producing command');
    let data;
    try { data = JSON.parse(bytes.toString('utf8')); }
    catch { throw new Error('Scenario report is not valid JSON'); }
    if (data?.version !== 1 || !Array.isArray(data.scenarios)) throw new Error('Scenario report requires version 1 and a scenarios array');
    for (const row of data.scenarios) {
      if (!row || typeof row.name !== 'string' || !row.name.trim() || !['passed', 'failed', 'skipped'].includes(row.status))
        throw new Error('Scenario report contains an invalid name or status');
      if (names.has(row.name)) throw new Error('Scenario report contains duplicate names');
      names.add(row.name);
      results.push({ name: row.name, status: row.status, path: artifact.path, digest: artifact.digest, report_id: reportId });
    }
  }
  return results;
}
