// Bound model-facing messages in UTF-8 bytes. Full records remain in the ledger.
export const CONTEXT_PAGE_BYTES = 6000;
export const MAX_PAGE_BYTES = 30000;
export function clipText(value, bytes) {
  const text = String(value ?? '');
  if (Buffer.byteLength(text) <= bytes) return text;
  let result = '', used = 0;
  for (const char of text) { const size = Buffer.byteLength(char); if (used + size > bytes) break; result += char; used += size; }
  return result;
}
export function textPage(text, input = {}) {
  const offset = Math.max(0, input.offset || 0), limit = Math.min(MAX_PAGE_BYTES, Math.max(1, input.limit || CONTEXT_PAGE_BYTES));
  // limit is both the requested character span and UTF-8 budget. Never split
  // a surrogate pair at a page boundary; even limit=1 must make progress.
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  let content = clipText(text.slice(offset, end), limit);
  if (!content && offset < text.length) content = String.fromCodePoint(text.codePointAt(offset));
  return { content, offset, total: text.length, offset_unit: 'UTF-16 characters, not lines',
    next_offset: offset + content.length < text.length ? offset + content.length : null };
}

export function reportSummary(report) {
  return { id: report.id, command_id: report.command_id, code: report.code, status: report.status,
    ...(report.dependency_preparation ? {dependency_preparation:{status:report.dependency_preparation.status,mode:report.dependency_preparation.mode,
      process_exit_code:report.dependency_preparation.process_exit_code}} : {}),
    ...(report.evidence_status ? {process_exit_code:report.process_exit_code,evidence_status:report.evidence_status} : {}),
    ...(report.source_validation ? {source_validation:{mode:report.source_validation.mode,
      changes:report.source_validation.changes.slice(0,5).map(change=>({...change,path:clipText(change.path,180)})),
      changes_total:report.source_validation.changes.length,
      new_files:report.source_validation.new_files.slice(0,5).map(file=>({path:clipText(file.path,180),type:file.type,bytes:file.bytes})),
      new_files_count:report.source_validation.new_files_count,
      ...(report.source_validation.metadata_changes?.length ? {
        metadata_changes:report.source_validation.metadata_changes.slice(0,3).map(change=>({path:clipText(change.path,120),kind:change.kind})),
        metadata_changes_count:report.source_validation.metadata_changes_count ?? report.source_validation.metadata_changes.length} : {})}} : {}),
    argv: report.argv?.map(arg => clipText(arg, 120)).slice(0, 4), failure_kind: report.failure_kind,
    verification_environment: report.verification_environment ? {
      kind: report.verification_environment.kind, dependency_hash: report.verification_environment.dependency_hash,
      dependency_contract: report.verification_environment.dependency_contract, pnpm_version: clipText(report.verification_environment.pnpm_version, 80),
      ...(report.verification_environment.skipped_pnpm_links ? { skipped_pnpm_links_count:report.verification_environment.skipped_pnpm_links.count } : {}),
      dependency_source:report.verification_environment.dependency_source,dependency_setup:report.verification_environment.dependency_setup,
      backend: report.verification_environment.backend, network_mode: report.verification_environment.network_mode,
      full_access: report.verification_environment.full_access, permission_revision: report.verification_environment.permission_revision } : undefined,
    guidance: clipText(report.guidance, 1000), at: report.at };
}
function outputPreview(value) {
  const text = String(value || ''); if (Buffer.byteLength(text) <= 1800) return text;
  let start = Math.max(0, text.length - 850);
  while (Buffer.byteLength(text.slice(start)) > 850) start++;
  if (text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++;
  return clipText(text, 850) + '\n[... omitted; read full report by ID ...]\n' + text.slice(start);
}
export function compactVerification(report) {
  if (report.status === 'running') return { command_id: report.command_id, status: 'running', executed: report.executed, duplicate: report.duplicate, poll_after_ms: report.poll_after_ms || 5000 };
  if (report.already_executed) return { already_executed: true, approval_id: report.approval_id, stop_polling: true, next_action: 'Read saved reports; do not execute again.' };
  if (report.approval_required) return { executed: false, approval_required: {
    id: report.approval_required.id, status: report.approval_required.status, expires_at: report.approval_required.expires_at },
    details: { tool: 'read_context', section: 'approvals' } };
  const stdout = report.code === 0 ? '' : outputPreview(report.stdout), stderr = report.code === 0 ? '' : outputPreview(report.stderr);
  return { ...reportSummary(report), status: report.status, executed: report.executed, duplicate: report.duplicate,
    stop_polling: true, next_action: report.dependency_preparation?.status === 'failed'
      ? (report.executed ? 'Dependency preparation failed. ' : 'Verification did not run. ')+ 'Read the saved preparation diagnostics; keep the frozen source and supply its missing packages/tool version or explicitly request a pinned install. Do not restart development.'
      : report.evidence_status === 'rejected'
      ? 'Evidence rejected. Inspect the listed source changes; repair or reprepare the verification copy before retrying. Keep this report.'
      : 'Command completed. Use this evidence; read the full report only if needed. Do not poll again.',
    signal: report.signal, error: clipText(report.error, 1000), sandbox: report.sandbox, network: report.network,
    timed_out: report.timed_out, output_truncated: report.output_truncated, stdout, stderr,
    output_more: stdout !== (report.stdout || '') || stderr !== (report.stderr || ''),
    details: { tool: 'read_context', section: 'reports', report_id: report.id } };
}
export function compactAssignment({ task, run, role, files = [], messages = [] }) {
  const target = task || run;
  const criteria = task?.criteria || run.final_criteria || [], reviews = task?.reviews || run.reviews || [];
  const latest = reviews.at(-1);
  // Feedback comes before the contract and file index, even in a host's preview.
  const previous_reviews = latest ? [{ decision: latest.decision, request_id: latest.request_id,
    artifact_hash: latest.artifact_hash, notes: clipText(latest.notes, 2400), notes_truncated: Buffer.byteLength(latest.notes || '') > 2400 }] : [];
  const result = { task_id: task?.id || '$run', role, previous_reviews,
    execution_mode: role === 'executor' ? task?.execution_mode || 'coact_proxy' : 'coact_proxy',
    objective: clipText(task?.objective || run.objective, 1200), criteria: criteria.slice(0, 6).map(c => clipText(c, 400)),
    contract_truncated: Buffer.byteLength(task?.objective || run.objective) > 1200 || criteria.length > 6 || criteria.some(c => Buffer.byteLength(c) > 400)
      || (task?.writable_paths || []).length > 12 || (task?.writable_paths || []).some(p => Buffer.byteLength(p) > 200)
      || (task?.verification_commands || run.final_commands || []).length > 3
      || (task?.verification_commands || run.final_commands || []).some(argv => argv.length > 6 || argv.some(a => Buffer.byteLength(a) > 120)),
    writable_paths: (task?.writable_paths || []).slice(0, 12).map(p => clipText(p, 200)),
    files: files.slice(0, 12).map(p => clipText(p, 200)), files_total: files.length,
    files_truncated: files.length > 12 || files.some(p => Buffer.byteLength(p) > 200),
    verification_commands: (task?.verification_commands || run.final_commands || []).slice(0, 3).map(argv => argv.slice(0, 6).map(a => clipText(a, 120))),
    verification_reports: (task?.reports || run.final_reports || []).slice(-3).map(reportSummary),
    active_command: target.command ? { command_id: target.command.id, status: 'running' } : null,
    artifact: (task?.artifacts?.at(-1) || run.artifact) ? { digest: (task?.artifacts?.at(-1) || run.artifact).digest, request_id: target.request_id } : null,
    verification_environment: role === 'executor' && task?.execution_mode === 'native' ? {
      kind: 'native-agent-tools', workspace: task.workspace, full_access: true, isolation: 'none; original native deny/ask rules still apply',
      native_background_tasks: false, self_tests: 'executor claims; independent review is required', execution_time_limit: null } : { temporary_directory: '.coact-tmp (use os.tmpdir()/TMPDIR, not a hard-coded /tmp path)',
      local_services: false, network: 'disabled unless explicitly approved; host loopback remains blocked', execution_time_limit: null },
    messages: messages.slice(-3).map(m => ({ seq: m.seq, message: clipText(m.message, 500), task_id: m.task_id })),
    context: { tool: 'read_context', sections: ['contract', 'files', 'reviews', 'reports', 'artifact', 'approvals', 'messages'],
      instruction: 'Read contract before working when contract_truncated. Read reviews before rework when notes_truncated. Follow next_offset until null; full reports are fetched by report_id.' } };
  if (Buffer.byteLength(JSON.stringify(result)) > 12000) {
    result.files = []; result.files_truncated = files.length > 0; result.verification_reports = [];
    result.verification_commands = []; result.writable_paths = []; result.contract_truncated = true;
    result.objective = clipText(result.objective, 600); result.criteria = result.criteria.slice(0, 3).map(c => clipText(c, 200));
    if (result.previous_reviews[0]) { result.previous_reviews[0].notes = clipText(latest.notes, 1200); result.previous_reviews[0].notes_truncated = Buffer.byteLength(latest.notes || '') > 1200; }
  }
  return result;
}
export function commandDiagnostic(result) {
  if (result.code === 0) return {};
  if (result.evidence_status === 'rejected') {
    const paths = (result.source_validation?.changes || []).slice(0,5).map(change=>change.path).join(', ');
    return { failure_kind:'verification_integrity',guidance:'Evidence rejected'+(paths ? ': '+paths : '')+
      '. Preserve the report and inspect the frozen-input changes. Reprepare the verification copy or submit corrected source; do not restart development merely to fix an output directory.' };
  }
  if(result.dependency_preparation?.status === 'failed')
    return {failure_kind:'dependency_environment',guidance:(result.executed ? 'The requested dependency installation failed. ' : 'The requested verification did not run. ')+ 'Inspect the saved dependency preparation logs and provide the packages/tool version required by the frozen lockfile, or explicitly request a pinned install. Keep the submission and old failures; do not requeue developers or use the latest main dependency set.'};
  const output = (result.stderr || '') + '\n' + (result.stdout || '') + '\n' + (result.error || '');
  if (/EPERM[^\n]*(?:mkdtemp|listen)|(?:mkdtemp|listen)[^\n]*EPERM|file system sandbox blocked/i.test(output))
    return { failure_kind: 'sandbox_environment', guidance: 'Use os.tmpdir()/TMPDIR for temporary files. Local listening services are unavailable in this sandbox. Keep the failure evidence; select compatible verification commands or an explicitly authorized integration environment. Do not repeat the same blocked operation or bypass isolation.' };
  return { failure_kind: 'command_failed' };
}
