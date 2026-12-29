const { chromium } = require('playwright');
const assert = require('node:assert/strict');
(async()=>{
 const root=process.cwd();
 const ctx=await chromium.launchPersistentContext('',{channel:'chromium',headless:true,args:['--disable-extensions-except='+root,'--load-extension='+root]});
 const p=await ctx.newPage(), errors=[];
 try {
  const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:5000});
  p.setDefaultTimeout(3500);
  p.on('pageerror',e=>errors.push(e.message));
  await ctx.route('https://**/*',r=>r.abort());
  await p.goto(new URL('workspace.html',sw.url()).href);
  await p.waitForFunction(()=>!!globalThis.ZTDReview && !!document.querySelector('#keep-history').onchange);
  await p.evaluate(()=>{
    const tabs=[{id:701,url:'https://example.zoom.us/recording/meeting/transcript',status:'complete'},{id:702,url:'https://us01mynotes.zoom.us/allNotes',status:'complete'}];
    chrome.tabs.query=async()=>tabs;
    chrome.tabs.get=async id=>tabs.find(t=>t.id===id);
    chrome.tabs.create=async()=>{throw Error('Unexpected tab request')};
    chrome.runtime.sendMessage=async()=>({ok:true});
    window.exportsSent=[];
    chrome.tabs.sendMessage=async(id,m)=>{
      if(m.type.endsWith('startGuidedDownload')) window.exportsSent.push(m.payload);
      return {ok:true,exhausted:true,count:2,pages:1,assets:['Project','Review'].map((title,i)=>({title,date:'2026-12-0'+(i+1),sourceId:id+'-'+i,available:true}))};
    };
  });
  await p.fill('#company','example');
  await p.click('#transcript-sources summary');
  await p.click('#select-all');
  await p.click('#primary');
  await p.waitForSelector('.asset-row');
  await p.fill('#asset-search','Project');
  assert.equal(await p.locator('.asset-row:visible').count(),2);
  await p.fill('#asset-from','2026-12-02');
  assert(await p.isDisabled('#primary'));
  await p.fill('#asset-search','');
  await p.locator('.asset-row:visible input').first().uncheck();
  await p.click('#primary');
  await p.waitForFunction(()=>exportsSent.length===1);
  assert.deepEqual(await p.evaluate(()=>exportsSent[0].itemIds),{myNotes:['702-1']});
  assert.equal(await p.evaluate(()=>document.activeElement.id),'job-stop');
  await sw.evaluate(()=>chrome.runtime.sendMessage({type:'zoomTranscriptExtension:guidedFinished',payload:{results:{myNotes:{saved:0,failed:1,failedItems:[{sourceId:'702-1'}]}}}}).catch(()=>{}));
  await p.click('#retry-items');
  await p.waitForFunction(()=>exportsSent.length===2);
  assert.deepEqual(await p.evaluate(()=>exportsSent[1].itemIds),{myNotes:['702-1']});
  await sw.evaluate(()=>chrome.runtime.sendMessage({type:'zoomTranscriptExtension:guidedFinished',payload:{results:{myNotes:{saved:1}}}}).catch(()=>{}));
  await p.click('#local-history summary');
  await p.check('#keep-history');
  await p.waitForFunction(async()=> (await chrome.storage.local.get('keepExportHistory')).keepExportHistory);
  await p.uncheck('#keep-history');
  await p.waitForFunction(async()=> (await chrome.storage.local.get('keepExportHistory')).keepExportHistory===false);
  assert.deepEqual(errors,[]);
  console.log('Browser scan, filters, scope, focus, retry and history controls passed');
 } catch(e){console.log(errors,await p.locator('#activity').innerText()); throw e}
 finally {await ctx.close()}
})();
