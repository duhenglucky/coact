import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheHitRate, formatCacheHitRate, usageGroups } from '../web/usage.js';
const row = (input, cached, extra = {}) => ({ input_tokens: input, cache_read_tokens: cached, coverage: 'reported', ...extra });

test('real reported sample uses total input once, excludes cache writes, and formats 80.4%', () => {
  const rate = cacheHitRate([row(20448, 16448, { cache_write_tokens: 0 })]);
  assert.equal(rate.value, 16448 / 20448); assert.equal(formatCacheHitRate(rate), '80.4%');
  assert.equal(cacheHitRate([row(100, 30, { cache_write_tokens: 50 })]).value, 0.3);
});
test('rollup is token weighted rather than the mean of percentages', () => {
  const rows = [row(100, 100), row(900, 0)];
  assert.equal(cacheHitRate(rows).value, 0.1);
  const group = usageGroups(rows.map(r => ({...r,agent:'codex',model:'a'})))[0];
  assert.equal(formatCacheHitRate(group.cache_hit_rate), '10.0%');
});
test('missing pairs cannot bias numerator/denominator or become a misleading lower bound', () => {
  const rate = cacheHitRate([row(100, 80), row(null, 50), row(1000, null)]);
  assert.equal(rate.value, 0.8);assert.equal(rate.state, 'partial');
  assert.equal(formatCacheHitRate(rate), '80.0%（已知部分）');
  assert.equal(cacheHitRate([row(100,80)],true).state,'partial');
  assert.equal(cacheHitRate([row(100,80,{coverage:'partial'})]).state,'partial');
});
test('unknown, no-input, zero hits, full hits and invalid counts remain distinct', () => {
  assert.equal(formatCacheHitRate(cacheHitRate([])), '未知');
  assert.equal(formatCacheHitRate(cacheHitRate([row(0,0)])), '无输入');
  assert.equal(formatCacheHitRate(cacheHitRate([row(100,0)])), '0.0%');
  assert.equal(formatCacheHitRate(cacheHitRate([row(100,100)])), '100.0%');
  for(const r of [row(10,11),row(-1,0),row('100',80),row(Infinity,5)]) assert.equal(cacheHitRate([r]).state, 'unknown');
});
