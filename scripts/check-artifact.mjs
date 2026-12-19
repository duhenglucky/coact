import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/store.mjs';

const [path, reportPath] = process.argv.slice(2);
if (!path || !reportPath) throw new Error('Usage: node scripts/check-artifact.mjs ARTIFACT_PATH REPORT_PATH. Inspect source before running.');
const source = readFileSync(path, 'utf8');
const { normalizeTaskIds: normalize } = await import(pathToFileURL(path).href);
assert.equal(typeof normalize, 'function');
const passed = [];
function check(name, fn) { fn(); passed.push(name); }
check('reject non-array inputs', () => {
  for (const value of [undefined, null, {}, 'task', 0, true, new Set(['x'])]) assert.throws(() => normalize(value), TypeError);
});
check('reject every non-string element', () => {
  for (const value of [0, null, undefined, false, {}, [], new String('x')]) assert.throws(() => normalize(['a', value]), TypeError);
});
check('reject sparse arrays', () => {
  assert.throws(() => normalize(new Array(2)), TypeError);
  const value = ['a', 'b']; delete value[0]; assert.throws(() => normalize(value), TypeError);
});
check('trim, drop empty values and deduplicate in original order', () => {
  assert.deepEqual(normalize([' b ', '', 'a', 'b', '\t\n', ' a ', 'c']), ['b', 'a', 'c']);
});
check('preserve case-sensitive identifiers', () => {
  assert.deepEqual(normalize(['A', 'a', 'A', ' a ']), ['A', 'a']);
});
check('treat prototype names as ordinary strings', () => {
  assert.deepEqual(normalize(['__proto__', 'constructor', '__proto__', 'toString']), ['__proto__', 'constructor', 'toString']);
});
check('do not mutate even a frozen input', () => {
  const input = Object.freeze([' x ', 'x', '']); assert.deepEqual(normalize(input), ['x']); assert.deepEqual(input, [' x ', 'x', '']);
});
check('handle empty arrays and Unicode whitespace', () => {
  const empty = []; const result = normalize(empty); assert.deepEqual(result, []); assert.notEqual(result, empty);
  assert.deepEqual(normalize(['\u3000任务一\u3000', '任务一', '\u00a0']), ['任务一']);
});
const report = { reviewer: 'codex', artifact_hash: digest(source), passed: passed.length, checks: passed,
  at: new Date().toISOString(), note: 'Independent reviewer execution after source inspection; worker had no execution tools.' };
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
