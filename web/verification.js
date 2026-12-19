// Display projection only. Acceptance decisions remain in the trusted engine.
const LAYERS = [
  ['V0', '原始基线'], ['V1', '执行者自测'], ['V2', '独立验收'],
  ['V3', '集成候选'], ['V4', '目标复验'],
];
const STATES = new Set(['passed', 'code_failure', 'environment_blocked', 'not_run', 'not_applicable']);
export const verificationLabels = {
  passed: '通过', code_failure: '检查失败', environment_blocked: '环境受阻',
  not_run: '待验证', not_applicable: '不适用', unconfigured: '未配置',
};

export function verificationLayers(verification) {
  const scopes = Array.isArray(verification?.scopes) ? verification.scopes : [];
  return LAYERS.map(([id, name]) => {
    const gates = scopes.flatMap(scope => {
      if (!scope?.plan || !Array.isArray(scope.gates)) return [];
      return scope.gates.filter(g => g && g.layer === id).map(g => ({
        ...g, task_id: scope.task_id ?? null,
        state: STATES.has(g.state) ? g.state : 'not_run',
      }));
    });
    // Empty layers are unconfigured, even if an evaluator returns vacuous success.
    const state = !gates.length ? 'unconfigured'
      : ['code_failure', 'environment_blocked', 'not_run'].find(s => gates.some(g => g.state === s))
        || (gates.every(g => g.state === 'not_applicable') ? 'not_applicable' : 'passed');
    return { id, name, state, gates, required: gates.filter(g => g.required === true).length,
      passed: gates.filter(g => g.state === 'passed').length };
  });
}
