import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const src=fs.readFileSync(new URL('../content.js',import.meta.url),'utf8');
const scan=src.slice(src.indexOf('async function scanGuidedRecordingInventory'),src.indexOf('function recordingFailureDiagnostic'));
for (const mode of ['delayed','second','blocked','placeholder']) {
 let clicks=0,ticks=0,requests=0,empty=mode==='placeholder';
 const clear={getAttribute:()=> 'Clear date range',getClientRects:()=>[1],click(){clicks++;if(mode==='delayed'||(mode==='second'&&clicks===2))empty=true}};
 const parent={querySelectorAll:()=>ticks>4?[clear]:[]};
 const period={innerText:'',parentElement:parent,click(){},classList:{contains:()=>empty},querySelectorAll:()=>[]};
 const unrelated={...clear,click(){throw Error('Unrelated control was clicked')}};
 const result=await vm.runInNewContext(scan+';scanGuidedRecordingInventory()',{
   location:{pathname:'/recording/meeting/transcript'},guidedRecordingScanStopped:false,sleep:async()=>{ticks++},
   document:{querySelector:s=>s.includes('password')||s.includes('dialog')?null:s.includes('combobox')?period:{value:''},
   querySelectorAll:s=>s.includes('dialog')?[]:[unrelated]},
   requestRecordingMetadataScan:async()=>{requests++;return {rows:[],pages:1,expectedCount:0}}
 });
 assert.equal(result.ok,mode!=='blocked',mode);
 assert.equal(requests,mode==='blocked'?0:1);
 if(mode==='blocked')assert.match(result.error,/Retry Recording scan/);
 if(mode==='second')assert.equal(clicks,2);
 if(mode==='placeholder')assert.equal(clicks,0);
}

{
 let hovered=false,empty=false;
 const picker={dispatchEvent(e){if(e.type==='mouseenter')hovered=true},querySelector(){return hovered?{click(){empty=true}}:null}};
 const period={parentElement:picker,closest:()=>picker,dispatchEvent(){},classList:{contains:()=>empty},get innerText(){return empty?'From - To':'12/29/2025 - 12/29/2026'},click(){throw Error('Calendar is not the reset control')}};
 const result=await vm.runInNewContext(scan+';scanGuidedRecordingInventory()',{
  location:{pathname:'/recording/meeting/transcript'},guidedRecordingScanStopped:false,sleep:async()=>{},window:{},MouseEvent:class{constructor(type){this.type=type}},
  document:{querySelector:s=>s.includes('password')?null:s.includes('combobox')?period:{value:''}},
  requestRecordingMetadataScan:async()=>{assert.ok(empty);return {rows:[],pages:1,expectedCount:0}}
 });
 assert.equal(result.ok,true);
}
