import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../content.js',import.meta.url),'utf8');
const plan=source.slice(source.indexOf('async function collectDownloadPlan'),source.indexOf('let guidedRecordingScanStopped'));
for (const reason of ['timeout','no-next-page']) {
 const result=await vm.runInNewContext(plan+';collectDownloadPlan({})',{
  saveAllController:{},sourceWorkerRun:{total:2},scanRows:()=>[{hasDownload:true}],getPaginationState:()=>({totalPages:2}),
  rowSignature:()=>'1',log(){},buildPlannedEntry:()=>({}),applyCollisionSafeFilenames:a=>a,gotoNextPage:async()=>({ok:false,reason})});
 assert.equal(result.ok,false);
}
const ui=fs.readFileSync(new URL('../workspace.js',import.meta.url),'utf8');
let now=1,tick;const button={};
await vm.runInNewContext(ui.slice(ui.indexOf('let cooldownTimer'),ui.indexOf('async function hydrate'))+';refreshResumeControl()',
 {resumeCheckpoint:null,activeRun:false,scanBusy:false,$:()=>button,chrome:{storage:{local:{get:async()=>({'ztd:guided-resume-checkpoint':{cooldownUntil:1001}})}}},Date:{now:()=>now},clearTimeout(){},setTimeout(fn){tick=fn}});
assert.equal(button.disabled,true);now=1002;await tick();assert.equal(button.disabled,false);

for(const key of ['b','missing']) {
 const planResult=await vm.runInNewContext(plan+';collectDownloadPlan({})',{
  saveAllController:{},sourceWorkerRun:{total:1,scope:{itemIds:{recordings:[key]}}},
  scanRows:()=>['a','b'].map(key=>({key,hasDownload:true})),getPaginationState:()=>({totalPages:1}),
  rowSignature:()=>'1',log(){},buildPlannedEntry:row=>row,applyCollisionSafeFilenames:a=>a,gotoNextPage:async()=>({ok:false,reason:'no-next-page'})});
 assert.equal(planResult.ok,key==='b');
 if(planResult.ok) assert.deepEqual(Array.from(planResult.entries,r=>r.key),['b']);
}
