// Common evidence rules for both command-worker and the full-access runner.
import { join, dirname } from 'node:path';
import { writeFileSync, renameSync } from 'node:fs';
import { hash, now } from './config.mjs';
import { runCommand, validateHostPermissions } from './commands.mjs';
import { commandDiagnostic } from './context.mjs';
import { developmentChanges, recordDevelopmentEvidence, installedDependencyHash } from './development.mjs';

export async function runVerificationCommand(input, directory, { fullAccessRunner = false } = {}) {
  const environment = input.environment, currentGrant = input.host_permissions ?? input.hostPermissions;
  const options = { ...input.options, detached:false, evidenceDir:join(directory,'evidence') };
  // Only engine-written top-level fields carry policy/permission authority.
  delete options.policy;delete options.dataRoot;delete options.project;delete options.hostPermissions;
  if (fullAccessRunner && input.policy) options.policy = input.policy;
  else if (environment?.policy) options.policy = environment.policy;
  if (input.project || environment?.project) options.project = input.project || environment.project;
  if (currentGrant) options.hostPermissions = currentGrant;
  let result, before, preparation, allowNewFiles = false;
  try {
    if (options.policy?.backend === 'trusted-native') {
      validateHostPermissions(currentGrant,options.project);
      allowNewFiles = true;
    }
    if (environment) {
      before = developmentChanges(environment,{allowNewFiles});
      if (before.reason) {
        result = {argv:input.argv,code:-1,process_exit_code:null,executed:false,stdout:'',stderr:'',timed_out:false,
          evidence_status:'rejected',error:'Prepared development environment changed; refusing stale evidence ('+before.reason+
            (before.changes.length ? '; '+before.changes.slice(0,5).map(c=>c.path).join(', ') : '')+')',
          source_validation:{mode:allowNewFiles && environment.source_mode === 'frozen-input' ? 'frozen-input' : 'strict',
            changes:before.changes,new_files:[],new_files_count:0,metadata_changes:[],metadata_changes_count:0}};
      }
    }
    if (!result) {
      if(environment?.dependency_setup?.status === 'required') {
        if(!allowNewFiles) throw new Error('Frozen dependency preparation requires the current project Full access grant');
        // An explicit pinned install repairs a missing offline store instead
        // of being blocked by the very preparation it is meant to repair.
        const requestedInstall=input.argv[0] === environment.pnpm && input.argv[1] === 'install' &&
          input.argv.includes('--frozen-lockfile') && input.argv.includes('--ignore-scripts');
        const setupArgv=requestedInstall ? input.argv : environment.dependency_setup.command;
        const setup = await runCommand(environment.workspace,setupArgv,
          {...options,evidenceDir:join(directory,'dependency-evidence')});
        preparation={status:setup.code === 0 ? 'completed' : 'failed',command:setupArgv,
          mode:setupArgv.includes('--offline') ? 'offline' : 'requested-install',
          process_exit_code:setup.code,stdout:setup.stdout,stderr:setup.stderr,...(setup.evidence ? {evidence:setup.evidence} : {})};
        const checked=recordDevelopmentEvidence(setup,environment,{allowNewFiles:setup.full_access === true,before});
        if(setup.code !== 0 || checked.evidence_status === 'rejected') {
          if(checked.evidence_status === 'rejected') preparation.status='rejected';
          result={...checked,code:requestedInstall ? checked.code : -1,process_exit_code:requestedInstall ? checked.process_exit_code : null,executed:requestedInstall,
            evidence_status:checked.evidence_status === 'rejected' ? 'rejected' : requestedInstall ? 'valid' : 'not_executed',
            error:checked.error || (requestedInstall ? 'Requested frozen dependency installation failed. ' : 'Frozen dependency preparation failed; requested verification did not run. ')+
              'Preserve the frozen lockfile and inspect the package store; do not restart development or substitute current main dependencies.'};
        } else {
          environment.dependency_hash=hash(environment.dependency_hash+installedDependencyHash(environment.workspace));
          if(preparation.mode === 'requested-install') environment.dependency_source='frozen-lockfile-explicit-install';
          environment.dependency_setup={...environment.dependency_setup,status:'ready',completed_at:now()};
          const receipt=join(dirname(environment.workspace),'environment.json');
          writeFileSync(receipt+'.tmp',JSON.stringify(environment),{mode:0o600});renameSync(receipt+'.tmp',receipt);
          if(requestedInstall) result={...checked,executed:true};
        }
      }
    }
    if (!result) {
      result = await runCommand(input.cwd,input.argv,options);
      result = {...result,process_exit_code:result.code,executed:true,evidence_status:'valid'};
      if (environment) result = recordDevelopmentEvidence(result,environment,{allowNewFiles:result.full_access === true,before});
    }
  } catch (error) {
    result = {...result,argv:input.argv,code:-1,process_exit_code:result?.process_exit_code ?? null,executed:result?.executed === true,
      error:error.message,stdout:result?.stdout || '',stderr:result?.stderr || '',timed_out:false,
      evidence_status:result?.executed ? 'rejected' : 'not_executed'};
  }
  if(preparation) result.dependency_preparation=preparation;
  if (environment) {
    result.verification_environment = {kind:environment.kind || 'isolated-development-copy',scope:environment.scope,input_hash:environment.input_hash,
      dependency_contract:environment.dependency_contract,dependency_hash:environment.dependency_hash,pnpm_version:environment.pnpm_version,
      ...(environment.dependency_source ? {dependency_source:environment.dependency_source,dependency_setup:environment.dependency_setup?.status || 'ready'} : {}),
      outputs:environment.outputs,source_mode:environment.source_mode || 'strict',
      ...(environment.snapshot_limits ? {snapshot_limits:environment.snapshot_limits} : {}),
      ...(environment.skipped_pnpm_links ? {skipped_pnpm_links:environment.skipped_pnpm_links} : {}),
      ...(environment.recipe_diagnostics?.length ? {recipe_diagnostics:environment.recipe_diagnostics} : {}),
      ...(environment.git_baseline ? {git_baseline:environment.git_baseline} : {}),
      ...(environment.policy ? {policy_hash:environment.policy.policy_hash,network_mode:environment.policy.network.mode,
        backend:environment.policy.backend ?? 'controlled-native'} : {}),
      ...(currentGrant ? {full_access:result.full_access === true,
        ...(Number.isInteger(currentGrant.revision) ? {permission_revision:currentGrant.revision} : {})}
        : environment.host_permissions ? {full_access:false} : {}),
      ...(environment.fixture_paths?.length ? {fixture_paths:environment.fixture_paths} : {})};
  }
  result.argv = input.original_argv || input.argv;
  Object.assign(result,commandDiagnostic(result));return result;
}
