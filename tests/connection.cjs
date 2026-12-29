const {chromium}=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const root=process.cwd();
 const ctx=await chromium.launchPersistentContext('',{channel:'chromium',headless:true,args:['--disable-extensions-except='+root,'--load-extension='+root]});
 try{
  const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:5000});
  await ctx.route('https://**/*',r=>r.abort());
  const p=await ctx.newPage(),errors=[];
  p.on('pageerror',e=>errors.push(e.message));p.setDefaultTimeout(4000);
  await p.goto(new URL('workspace.html',sw.url()).href);
  await p.waitForSelector('#transcript-sources[open]');
  await p.evaluate(()=>{
   const tabs=[{id:71,url:'https://example.zoom.us/recording/meeting/transcript'},{id:72,url:'https://us01mynotes.zoom.us/allNotes'}];
   window.calls=[];window.login=true;
   chrome.tabs.query=async()=>tabs;
   chrome.tabs.get=async id=>tabs.find(t=>t.id===id);
   chrome.tabs.create=async()=>{throw Error('Unexpected tab')};
   chrome.runtime.sendMessage=async()=>({ok:true});
   chrome.tabs.sendMessage=async(id,m)=>{
     calls.push([id,m.type.split(':')[1]]);
     if(m.type.endsWith('checkAccess'))return {login,ok:!login};
     return {ok:true,exhausted:true,count:2,assets:['Alpha','Beta'].map((title,i)=>({title,sourceId:id+'-'+i,available:id===71?i===0:null,date:'2026-12-0'+(i+1)}))};
   };
  });
  await p.fill('#company','example');
  assert(await p.isDisabled('#primary'));
  await p.check('#notes');await p.click('#primary');
  await p.waitForSelector('#connection[data-state=login]');
  assert(await p.isVisible('#connect-zoom'));
  assert(!(await p.evaluate(()=>calls.some(c=>c[1].startsWith('scanGuided')))));
  await p.evaluate(()=>{login=false;calls=[];window.dispatchEvent(new Event('focus'))});
  await p.waitForSelector('#connection[data-state=ready]');
  await p.click('#primary');await p.waitForSelector('.asset-row');
  assert.deepEqual(await p.evaluate(()=>calls.filter(c=>c[1].startsWith('scanGuided'))),[[72,'scanGuidedNotes']]);
  await p.click('#select-all');await p.click('#primary');
  await p.waitForFunction(()=>document.querySelectorAll('.asset-row').length===4);
  assert.deepEqual(await p.locator('#asset-list-recordings .availability').allTextContents(),['Available','Unavailable']);
  assert.equal(await p.locator('#asset-list-myNotes .availability').count(),0);
  assert.equal(await p.getByText('Some transcripts may not be downloadable.',{exact:false}).count(),1);
  assert.equal(await p.getByText('Availability unknown until save',{exact:true}).count(),0);
  await p.fill('#asset-from','2026-12-02');
  for(const id of ['recordings','myNotes'])assert.match(await p.innerText('#heading-'+id),/1 of 2/);
  assert.match(await p.innerText('#selection-count'),/2 matching transcripts · 2 selected/);
  await p.fill('#asset-search','Alpha');
  for(const id of ['recordings','myNotes'])assert.match(await p.innerText('#heading-'+id),/0 of 2/);
  assert.deepEqual(errors,[]);console.log('Connection, source gating, isolated scan and dynamic counts passed');
 }finally{await ctx.close()}
})();
