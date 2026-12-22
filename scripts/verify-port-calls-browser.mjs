import assert from 'node:assert/strict';
import fs from 'node:fs';

import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRecordStorageLocalQa} from './record-storage-local-qa.mjs';
import {installVesselHistory} from './itinerary-vessel-history-fixture.mjs';
import {rpc,installAndSeed,correction,installation,verification} from './port-call-fixture.mjs';
import {fillNativeDate} from './browser-native-date-input.mjs';

const evidenceRoot=process.env.QA_EVIDENCE_ROOT;
assert.ok(evidenceRoot&&path.isAbsolute(evidenceRoot),'Explicit external QA_EVIDENCE_ROOT required');
fs.mkdirSync(evidenceRoot,{recursive:true});
const output=fs.mkdtempSync(path.join(evidenceRoot,'port-history-'));
const profile=path.join(output,'chrome-profile');
const evidence={label:'真實 App UI＋測試資料＋本機 PGlite；非正式 Supabase',status:'RUNNING',cases:[],errors:[],externalRequests:[],geometry:[],head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()};
const files=['src/App.tsx','src/Dashboard.tsx','src/ReportDailyHistories.tsx','src/styles.css','src/itinerary/ItineraryDashboard.tsx','src/itinerary/itineraryVesselDisplay.ts','src/vesselDisplay.ts',...fs.readdirSync('src/portCalls').map(f=>'src/portCalls/'+f),installation,verification];
evidence.inputs=Object.fromEntries(files.map(p=>[p,createHash('sha256').update(fs.readFileSync(p)).digest('hex')]));
const save=()=>fs.writeFileSync(path.join(output,'evidence.json'),JSON.stringify(evidence,null,2));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label,timeout=25000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await wait(40);}throw new Error('QA timeout: '+label);};
let qa,browser,ws,sessionId,id=0,failure,holdPredicate,held;
const pending=new Map();
const call=(method,params={},session=sessionId)=>new Promise((resolve,reject)=>{const n=++id,timer=setTimeout(()=>{pending.delete(n);reject(new Error('CDP timeout '+method));},15000);pending.set(n,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});ws.send(JSON.stringify({id:n,method,params,...(session?{sessionId:session}:{})}));});
const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
const text=()=>evaluate("document.body?.innerText||''");
const button=(label,scope='document')=>`[...${scope}.querySelectorAll('button')].find(n=>n.innerText.trim()===${JSON.stringify(label)}&&n.getClientRects().length&&!n.disabled)`;
const clickNode=async expr=>{const pos=await evaluate(`(()=>{const n=${expr};if(!n||n.disabled||!n.getClientRects().length)throw Error('visible enabled target missing');n.scrollIntoView({block:'center'});const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);for(const type of ['mousePressed','mouseReleased'])await call('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...pos});};
const click=async(label,scope)=>{const expr=button(label,scope);await until(()=>evaluate(`Boolean(${expr})`),'button '+label);await clickNode(expr);};
const press=async key=>{const code={Home:36,ArrowDown:40,Enter:13,Escape:27,Tab:9}[key];for(const type of ['keyDown','keyUp'])await call('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,...(type==='keyDown'&&key==='Enter'?{text:'\r'}:{})});};
const fill=async(selector,value)=>{await evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)throw Error('input missing');n.focus();n.select();})()`);await call('Input.insertText',{text:value});};
const screen=async name=>{await evaluate("document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))");fs.writeFileSync(path.join(output,name+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));};
const check=async(name,fn)=>{await fn();evidence.cases.push({name,status:'PASS'});save();};
// Switching ships aborts the old read. Accept a stale CDP interception only
// when Chrome confirms cancellation of that exact request in this session.
const canceled=new Set();
const resume=async(target,session)=>{
  try{await call('Fetch.continueResponse',{requestId:target.requestId},session);}
  catch(e){
    if(e.message!=='Invalid InterceptionId.'||!target.networkId||target.request.url!==`${qa.origin}/rest/v1/rpc/${rpc}`)throw e;
    const key=session+':'+target.networkId;
    await until(()=>canceled.has(key),'matching canceled port read',1500);
    (evidence.canceledReads??=[]).push({networkId:target.networkId,confirmed:true});
  }
};
const release=async()=>{assert.ok(held);const target=held;held=null;await resume(target,sessionId);await wait(180);};
try{
 qa=await createRecordStorageLocalQa({browserAuthority:true});
 const {installMorningOracle,schedulerSql}=await import('./record-daily-morning-local-fixture.mjs');
 await installMorningOracle(qa.db);await qa.db.exec(fs.readFileSync(schedulerSql,'utf8'));
 for(const file of ['supabase/migrations/20260904161000_appdata_compact_ack_receipts.sql','supabase/migrations/20260817143000_data_management_storage.sql','supabase/migrations/20260818154500_data_management_prune_batch_limit.sql','supabase/normalized-legacy-cutover.sql','supabase/development/20260911_legacy_report_workspace_binding.sql','supabase/development/20260911_business_quiescence.sql','supabase/development/20260911_paused_record_legacy_transfer.sql','supabase/development/20260911_source_authority_publication.sql','supabase/development/20260912_browser_source_authority.sql'])await qa.db.exec(fs.readFileSync(file,'utf8'));
 await installVesselHistory(qa.db);
 evidence.readback=await installAndSeed(qa);
 assert.equal((await fetch(qa.origin+'/__qa/health')).status,200);
 browser=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0',`--explicitly-allowed-ports=${new URL(qa.origin).port}`,`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 let port,socket;
 await until(()=>{
   try{[port,socket]=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/);return Number(port)>0&&socket?.startsWith('/devtools/');}
   catch(e){if(!['ENOENT','EBUSY'].includes(e.code))throw e;return false;}
 },'Chrome debug endpoint ready');
 ws=new WebSocket(`ws://127.0.0.1:${port}${socket}`);
 await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}return;}
  void(async()=>{
   if(m.method==='Network.loadingFailed'&&m.params.canceled)canceled.add(m.sessionId+':'+m.params.requestId);
   if(m.method==='Runtime.exceptionThrown')evidence.errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
   if(m.method==='Page.javascriptDialogOpening'){const allowed=m.params.type==='confirm'&&m.params.message.startsWith('同步最新會保留本機修改');if(!allowed)evidence.errors.push('Unexpected dialog: '+m.params.message);await call('Page.handleJavaScriptDialog',{accept:allowed},m.sessionId);}
   if(m.method==='Network.requestWillBeSent'&&/^https?:/.test(m.params.request.url)&&new URL(m.params.request.url).origin!==qa.origin)evidence.externalRequests.push(new URL(m.params.request.url).origin);
   if(m.method==='Fetch.requestPaused'){const body=JSON.parse(m.params.request.postData||'{}');if(holdPredicate?.(body,m.params.request.url)){holdPredicate=null;held=m.params;return;}await resume(m.params,m.sessionId);}
  })().catch(e=>evidence.errors.push(e.message));
 });
 const {targetId}=await call('Target.createTarget',{url:'about:blank'},null);({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true},null));
 for(const method of ['Page.enable','Runtime.enable','Network.enable'])await call(method);
 await call('Network.setBlockedURLs',{urls:['https://*','http://*.supabase.co/*']});
 await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
 await call('Fetch.enable',{patterns:[{urlPattern:`${qa.origin}/rest/v1/rpc/${rpc}`,requestStage:'Response'}]});
 await call('Page.navigate',{url:qa.origin});
 await until(async()=>(await text()).includes('請輸入管理者設定的進站密碼。'),'site gate');await fill('input[type=password]',qa.password);await click('進入系統');
 await until(async()=>(await text()).includes('人員登入／切換'),'identity gate');await fill('input[type=password]',qa.password);await click('登入');
 await until(async()=>(await text()).includes('QA OWNER')&&!(await text()).includes('人員登入／切換'),'logged in');await click('同步最新（安全合併）');
 await until(async()=>!(await text()).includes('身份、權限或船舶範圍已變更，請同步最新資料'),'authority ready');
 await until(()=>evaluate("Boolean(document.querySelector('[aria-label=關閉保存提醒]'))"),'sync notification');await clickNode("document.querySelector('[aria-label=關閉保存提醒]')");
 const recordsBefore=await qa.read(),start=qa.metrics.length;let before=await qa.itinerarySnapshot();
 const modal="document.querySelector('dialog.port-history[open]')";
 const q=selector=>`${modal}.querySelector(${JSON.stringify(selector)})`;
 const txt=()=>evaluate(`${modal}?.innerText||''`);
 const rows=()=>evaluate(`[...${modal}.querySelectorAll('tr[data-level]')].map(r=>r.innerText)`);
 const count=()=>qa.metrics.filter(m=>m.rpc===rpc).length;
 const ready=async n=>until(async()=>await evaluate(`${modal}?.querySelector('.pc-screen')?.getAttribute('aria-busy')==='false' && !${q('[role=alert]')}`) && (await rows()).length===n,'completed '+n);
 const select=async (name,value)=>{
   const target=q(`[aria-label="${name}"]`);
   const idx=await evaluate(`(()=>{const n=${target};n.focus();return [...n.options].findIndex(o=>o.value===${JSON.stringify(value)});})()`);
   assert.ok(idx>=0,'available '+name+' '+value);await press('Home');for(let i=0;i<idx;i++)await press('ArrowDown');await press('Enter');await press('Tab');
   assert.equal(await evaluate(target+'.value'),value);
 };
 const narrow=async width=>{
   await call('Emulation.setDeviceMetricsOverride',{width,height:860,deviceScaleFactor:1,mobile:false});await screen('width-'+width);
   assert.equal(await evaluate(`${modal}.getBoundingClientRect().right<=document.documentElement.clientWidth+1`),true,'modal within viewport');
   const size=await evaluate(`[${modal},${q('.pc-screen')},${q('.pc-shell')}].map(n=>[n.clientWidth,n.scrollWidth])`);
   evidence.geometry.push({width,size});assert.ok(size.every(([a,b])=>b<=a+1),JSON.stringify(size));
 };
 const checkEntry=async(name,container,neighbor,width)=>{
   await call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
   await evaluate(`${button('到港歷史')}.scrollIntoView({block:'center'})`);await screen('entry-'+name+'-'+width);
   const entry=await evaluate(`(()=>{
     const node=${button('到港歷史')},rect=node.getBoundingClientRect(),cs=getComputedStyle(node);
     return {count:[...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='到港歷史').length,
       inToolbar:node.parentElement.matches('${container}'),next:node.nextElementSibling?.innerText.trim(),
       visible:rect.left>=0&&rect.right<=document.documentElement.clientWidth+1&&rect.height>0&&node.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)),
       color:cs.color,fill:cs.backgroundColor,icon:!!node.querySelector('svg[aria-hidden=true]')};
   })()`);
   evidence.geometry.push({name,width,entry});assert.equal(entry.count,1);assert.equal(entry.inToolbar,true);
   assert.equal(entry.next,neighbor);assert.ok(entry.visible&&entry.icon);assert.equal(entry.color,'rgb(255, 255, 255)');
   assert.notEqual(entry.fill,'rgb(255, 255, 255)');assert.notEqual(entry.fill,'rgba(0, 0, 0, 0)');
 };
 const checkOrder=async()=>{
   const options=await evaluate(`[...${q('.pc-ship')}.options].filter(o=>o.value==='qa-v1'||o.value==='qa-v2').map(o=>[o.value,o.text])`);
   assert.deepEqual(options,[['qa-v1','測試二號 QA 2'],['qa-v2','測試一號 QA 10']],'same English numeric order as the Itinerary selector, not the Chinese labels');
   assert.match(await evaluate(q('header .pc-wide')+'.textContent'),/每 2 分鐘檢查/);
 };
 const active=()=>evaluate(q('.pc-tally [aria-pressed=true]')+'.dataset.level');
 const grades=()=>evaluate(`[...${modal}.querySelectorAll('tr[data-level]')].map(n=>n.dataset.level)`);
 const choose=async(k,n)=>{await clickNode(q(`.pc-tally [data-level=${k}]`));await ready(n);assert.equal(await active(),k);};
 const download=async label=>{
   const folder=path.join(output,label);fs.mkdirSync(folder);
   await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:folder},null);
   await click('匯出 Excel',modal);
   const file=()=>fs.readdirSync(folder).find(f=>f.endsWith('.xlsx'));await until(()=>file(),'spreadsheet');
   const {default:Excel}=await import('exceljs');const book=new Excel.Workbook();await book.xlsx.readFile(path.join(folder,file()));
   return book.worksheets[0];
 };
 await check('dashboard entry position, immediate and measured progress',async()=>{
   await click('顯示Itinerary');await until(()=>evaluate(`Boolean(${button('到港歷史')})`),'toolbar');
   for(const width of [390,1440])await checkEntry('dashboard','.itinerary-toolbar-actions','打開船端網頁',width);
   assert.equal(count(),0);holdPredicate=b=>!b.p_ranges;await click('到港歷史');await until(()=>held,'manifest held');
   assert.equal(await evaluate(q('progress')+`.hasAttribute('value')`),false);assert.match(await txt(),/核對雲端/);
   holdPredicate=b=>b.p_ranges?.some(r=>r.lo>0);await release();await until(()=>held,'second page held');
   assert.deepEqual(await evaluate(`[${q('progress')}.value,${q('progress')}.max]`),[128,133]);
   assert.equal((await rows()).length,0);await screen('progress');await release();assert.equal(await active(),'AB');await ready(2);
   assert.match(await txt(),/裝貨/);assert.doesNotMatch(await txt(),/裝貨中|卸貨中|OMIT-|ALTERNATIVE/);
   assert.match(await txt(),/非油量/);assert.match(await txt(),/測試二號 QA 2/);assert.match(await txt(),/測試一號 QA 10/);await checkOrder();await screen('dashboard-list');
 });
 await check('A+B default, grades, plan exclusion and reset without requests',async()=>{
   const old=count();assert.deepEqual(await grades(),['A','B']);
   for(const [k,port] of [['A','SINGAPORE'],['B','KAOHSIUNG'],['C','JIAXING'],['D','NINGBO']]) {
     await choose(k,1);assert.deepEqual(await grades(),[k]);assert.ok((await rows())[0].includes(port));
     if(k==='C') {assert.match((await rows())[0],/港名不符/);assert.match(await txt(),/港名不符 1/);}
   }
   await choose('ABCD',4);assert.deepEqual(await grades(),['A','B','C','D']);await screen('all-grades');
   await click('篩選',modal);await select('日期比對','exact');await ready(3);assert.deepEqual(await grades(),['A','B','C']);
   await select('日期比對','first');await ready(2);assert.deepEqual(await grades(),['A','B']);
   await click('重設',modal);await ready(2);assert.equal(await active(),'AB');assert.equal(count(),old);
 });
 await check('no query on filters, LT range, zero results and detail trace',async()=>{
   const old=count();await select('區域','東亞');await ready(1);assert.match((await rows())[0],/KAOHSIUNG/);
   await fillNativeDate(evaluate,call,'dialog.port-history input[aria-label="起日（港口 LT）"]','2026-02-01');
   await fillNativeDate(evaluate,call,'dialog.port-history input[aria-label="迄日（含當日）"]','2026-02-01');await ready(1);
   await clickNode(q('tr[data-level] td button'));assert.match(await txt(),/v137/);assert.match(await txt(),/v138/);assert.match(await txt(),/依行程推定/);await screen('trace');
   await fill('dialog.port-history input[type=search]','missing');await ready(0);await click('重設',modal);await ready(2);
   await select('港口','SINGAPORE');await ready(1);assert.match((await rows())[0],/加油/);
   assert.equal(count(),old);await click('重設',modal);await ready(2);
 });
 await check('one changed version only, cached filter and stale refresh, real retry',async()=>{
   const old=count();await click('更新',modal);await until(()=>count()>old,'manifest');await ready(2);
   assert.equal(count(),old+1);assert.match(await txt(),/無新增版本/);
   assert.deepEqual(await qa.itinerarySnapshot(),before);await correction(qa.db);before=await qa.itinerarySnapshot();holdPredicate=b=>b.p_ranges!=null;await click('更新',modal);await until(()=>held,'delta held');
   assert.deepEqual(JSON.parse(held.request.postData).p_ranges,[{id:'qa-v1',lo:138,hi:139}]);assert.match(await txt(),/Test cargo/);
   const f=held;held=null;await call('Fetch.failRequest',{requestId:f.requestId,errorReason:'Failed'});
   await until(async()=>/並非最新/.test(await txt()),'stale warning');assert.match(await txt(),/Test cargo/);await screen('retry');
   await click('重試',modal);await until(async()=>/Revised 140 MT/.test(await txt()),'delta published');await ready(2);
   assert.deepEqual(await grades(),['A','A']);assert.match((await rows())[1],/02\/01.*02\/02/);
   await choose('ABCD',4);const sheet=await download('all');assert.equal(sheet.rowCount,5);
   assert.deepEqual([2,3,4,5].map(i=>sheet.getCell(`A${i}`).value),['A 高可信','A 高可信','C 待核','D 計畫']);
   assert.equal(sheet.getCell('W4').value,'QINGDAO');assert.equal(sheet.getCell('X4').value,'JIAXING');
   assert.equal(sheet.getCell('T3').value,'2026-02-02');assert.equal(sheet.getCell('U3').value,'2026-02-01');
   assert.equal(sheet.getCell('F3').value,'2026-02-01、2026-02-02');assert.equal(sheet.getCell('M3').value,'Revised 140 MT');
   assert.match(sheet.getCell('C5').value,/計畫/);assert.ok(!sheet.getCell('F5').value);assert.equal(sheet.getCell('V5').value,'v135');
   await choose('AB',2);
 });
 await check('switch while loading, filtered Excel download with real cells',async()=>{
   holdPredicate=b=>b.p_vessel_id==='qa-v1';await select('船舶','qa-v1');await until(()=>held,'old ship paused');
   assert.deepEqual(await rows(),[]);await select('船舶','qa-v2');await ready(1);assert.match((await rows())[0],/SINGAPORE/);
   await release();
   assert.match((await rows())[0],/SINGAPORE/);const sheet=await download('single');assert.equal(sheet.getCell('A2').value,'A 高可信');assert.equal(sheet.rowCount,2);assert.equal(sheet.getCell('H2').value,'SINGAPORE');assert.match(sheet.getCell('M2').value,/非油量/);
   await click('重設',modal);await ready(2);await narrow(390);await narrow(1280);await press('Escape');await until(()=>evaluate('!'+modal),'close');
 });
 await check('reports entry and separate vessel snapshot preserved',async()=>{
   await click('報告中心');await until(()=>evaluate(`Boolean(${button('單船歷程')})`),'other history');
   await checkEntry('fleet','.itinerary-history-actions','單船歷程',1280);
   await click('單船歷程');await until(()=>evaluate(`Boolean(${button('返回全船記錄')})`),'single history');
   for(const width of [390,1440])await checkEntry('single','.itinerary-history-actions','返回全船記錄',width);
   await click('到港歷史');await ready(2);assert.match(await txt(),/Revised 140 MT/);await checkOrder();await screen('reports-list');
   const old=count(),started=Date.now();await until(()=>count()>old,'two-minute visible refresh',128000);
   evidence.portAutoRefreshMs=Date.now()-started;assert.ok(evidence.portAutoRefreshMs>=115000,evidence.portAutoRefreshMs);
   await ready(2);assert.equal(count(),old+1);
   assert.match(await txt(),/無新增版本/);await click('關閉',modal);
   await until(()=>evaluate('!'+modal),'close');
   await click('返回全船記錄');await click('到港歷史');await ready(2);await click('關閉',modal);
 });
 await check('read-only-ledgers-existing-documents-and-snapshot-save-untouched',async()=>{
  assert.deepEqual(await qa.itinerarySnapshot(),before);assert.deepEqual(await qa.read(),recordsBefore);
  assert.ok(qa.metrics.slice(start).some(m=>m.rpc===rpc&&m.status==='SQL_OK'));assert.equal(qa.metrics.slice(start).some(m=>/^apply_|save_|delete_|sd_itinerary_record_report_save|sd_itinerary_record_report_delete/.test(m.rpc)),false);
  assert.deepEqual(evidence.errors,[]);assert.deepEqual(evidence.externalRequests,[]);
  // The minimal itinerary fixture does not serve the unrelated risk and internal-control widgets.
  const background=new Set(['read_ship_fleet_risk_v1','issue_ship_dynamics_internal_control_admin_session_v1','read_ship_dynamics_internal_control_public_revision_v1']);
  evidence.outsideFixture=[...new Set(qa.metrics.filter(m=>m.status==='UNSUPPORTED').map(m=>m.rpc))];
  assert.deepEqual(evidence.outsideFixture.filter(name=>!background.has(name)),[]);
  assert.ok(qa.metrics.filter(m=>m.rpc===rpc).every(m=>m.status==='SQL_OK'));
 });
 evidence.status='PASS';
}catch(error){failure=error;evidence.status='FAIL';evidence.error=error.message;try{evidence.failureText=(await text()).slice(0,9000);await screen('failure');}catch{}}
finally{
 if(held){try{await release();}catch{}}
 if(ws?.readyState===WebSocket.OPEN){try{await call('Browser.close',{},null);}catch{}ws.close();}
 const stopped=()=>!browser || browser.exitCode!==null || browser.signalCode!=null;
 if(browser){try{await until(stopped,'owned Chrome stopped',8000);}catch{browser.kill();await until(stopped,'owned Chrome exited');}}
 try{if(qa)await qa.close();}catch(e){failure??=e;}
 try{if(qa)await assert.rejects(()=>fetch(qa.origin+'/__qa/health'));assert.ok(stopped());evidence.cleanup={httpStopped:true,chromeStopped:true};}catch(e){failure??=e;evidence.cleanup={error:e.message};}
 evidence.metrics=qa?.metrics||[];
 if(failure)evidence.status='FAIL';save();console.log(JSON.stringify({status:evidence.status,output,cases:evidence.cases,error:evidence.error,cleanup:evidence.cleanup}));if(failure)process.exitCode=1;
}