import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../src/runtime/config.mjs';
import { collectScenarioResults } from '../src/runtime/scenario-reports.mjs';

test('scenario receipts require the exact preserved bytes and producer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coact-scenarios-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'expected-reports'));
  const file = join(dir,'expected-reports','0-coverage__scenarios.json');
  const bytes = JSON.stringify({version:1,scenarios:[{name:'HTTP round trip',status:'passed'}]}); writeFileSync(file,bytes);
  const artifact = {path:'coverage/scenarios.json',type:'coact-scenarios-v1',digest:hash(bytes),report_id:'command-report'};
  assert.deepEqual(collectScenarioResults(dir,[artifact],'command-report'),[{name:'HTTP round trip',status:'passed',path:artifact.path,digest:artifact.digest,report_id:artifact.report_id}]);
  assert.throws(()=>collectScenarioResults(dir,[artifact],'another-report'),/producing command/);
  writeFileSync(file,bytes+' ');
  assert.throws(()=>collectScenarioResults(dir,[artifact],'command-report'),/producing command/);
});

test('malformed or ambiguous scenario files cannot certify named checks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coact-scenarios-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'expected-reports'));
  for (const data of ['not JSON', {version:2,scenarios:[]}, {version:1,scenarios:[{name:'http',status:'unknown'}]},
    {version:1,scenarios:[{name:'http',status:'passed'},{name:'http',status:'skipped'}]}]) {
    const bytes=typeof data==='string'?data:JSON.stringify(data);writeFileSync(join(dir,'expected-reports','0-scenes.json'),bytes);
    assert.throws(()=>collectScenarioResults(dir,[{path:'scenes.json',type:'coact-scenarios-v1',digest:hash(bytes),report_id:'r'}],'r'),/Scenario report/);
  }
});
