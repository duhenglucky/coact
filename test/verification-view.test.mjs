import test from 'node:test';
import assert from 'node:assert/strict';
import { verificationLayers } from '../web/verification.js';

const scope = (task_id, gates) => ({ task_id, plan: { id: 'actual-plan' }, gates });
test('legacy and empty configured layers never appear as passed', () => {
  for (const input of [undefined, { scopes: [] }, { scopes: [scope(null, [])] }])
    assert.ok(verificationLayers(input).every(layer => layer.state === 'unconfigured'));
});
test('one passing task cannot hide another task with missing or blocked evidence', () => {
  const input = { scopes: [
    scope('a', [{ gate_id: 'test', layer: 'V2', required: true, state: 'passed', evidence_id: 'a-report' }]),
    scope('b', [{ gate_id: 'test', layer: 'V2', required: true, state: 'not_run' }]),
  ] };
  let row = verificationLayers(input)[2];
  assert.equal(row.state, 'not_run');
  assert.equal(row.required, 2);
  assert.equal(row.passed, 1);
  assert.deepEqual(row.gates.map(g => g.task_id), ['a', 'b']);
  input.scopes[1].gates[0].state = 'environment_blocked';
  assert.equal(verificationLayers(input)[2].state, 'environment_blocked');
});
test('N/A, unknown states, and historical baseline failures retain their actual meaning', () => {
  const input = { scopes: [scope(null, [
    { gate_id: 'baseline', layer: 'V0', baseline_only: true, state: 'code_failure' },
    { gate_id: 'optional', layer: 'V1', state: 'not_applicable' },
    { gate_id: 'unknown', layer: 'V3', state: 'future-state' },
  ])] };
  const rows = verificationLayers(input);
  assert.equal(rows[0].state, 'code_failure');
  assert.equal(rows[0].gates[0].baseline_only, true);
  assert.equal(rows[1].state, 'not_applicable');
  assert.equal(rows[3].state, 'not_run');
  assert.equal(rows[4].state, 'unconfigured');
  assert.equal(input.scopes[0].gates[2].state, 'future-state', 'projection never alters evidence');
});
