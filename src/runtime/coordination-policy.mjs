import { readFileSync } from 'node:fs';
import { DATA_ROOT, configFile } from './config.mjs';

export const COORDINATION_DEFAULTS = Object.freeze({
  wait_response_ms: 55000,
  wait_repair_ms: 1000,
  host_tool_timeout_ms: 1800000,
  wait_return_margin_ms: 5000,
  host_reconcile_ms: 30000,
  host_debounce_ms: 200,
  progress_stale_ms: 300000,
  progress_observation_ms: 60000,
  native_progress_ms: 30000,
});

// These are transport/monitoring policies, never worker execution deadlines.
export function coordinationPolicy(root = DATA_ROOT) {
  let config;
  try {
    config = JSON.parse(readFileSync(configFile(root), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { ...COORDINATION_DEFAULTS };
    throw new Error(`Cannot read Coact coordination policy: ${error.message}`);
  }

  return validateCoordination(config);
}

export function validateCoordination(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('config.json must be a JSON object');
  }
  // An explicit coordination:null is malformed, not "no coordination": only a
  // MISSING key falls back to the defaults, keeping every null/false/0 override
  // on the same loud "must be an object" path.
  const overrides = config.coordination === undefined ? {} : config.coordination;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('config.json coordination must be an object');
  }

  const result = { ...COORDINATION_DEFAULTS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(result, key)) throw new Error(`Unknown coordination policy: ${key}`);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`coordination.${key} must be a positive integer in milliseconds`);
    }
    result[key] = value;
  }

  // The merged values, not just the defaults, must keep the wait relationship
  // coherent: the host tool call has to outlive one full wait window plus the
  // margin it needs to return the result, whatever was overridden.
  if (result.host_tool_timeout_ms <= result.wait_return_margin_ms) {
    throw new Error(`coordination.host_tool_timeout_ms ${result.host_tool_timeout_ms} must be greater than wait_return_margin_ms ${result.wait_return_margin_ms}, or the host tool call times out before any wait can return`);
  }
  if (result.wait_response_ms > result.host_tool_timeout_ms - result.wait_return_margin_ms) {
    throw new Error(`coordination.wait_response_ms ${result.wait_response_ms} must not exceed host_tool_timeout_ms - wait_return_margin_ms (${result.host_tool_timeout_ms - result.wait_return_margin_ms}), or a full wait window cannot return with its margin inside the host tool timeout`);
  }
  return result;
}
