import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {createRecordStorageLocalQa} from './record-storage-local-qa.mjs';
import {seedShipExcelFixture,shipExcelRpcArgs} from './ship-itinerary-excel-local-fixture.mjs';
import {excelBusinessSnapshot,assertOnlyFormalWrites} from './record-itinerary-excel-local-fixture.mjs';

// Same native-CDP download/input technique as the original Office Excel verifier;
// this runner visits ONLY the existing anonymous ship-itinerary.html entry.
const output=fs.mkdtempSync(path.join(process.env.QA_EVIDENCE_ROOT||os.tmpdir(),'ship-itinerary-excel-'));
const profile=path.join(output,'chrome-profile'),downloads=path.join(output,'downloads');fs.mkdirSync(downloads);
const tracerOnly=false,mode=process.argv[2]||'f2';assert.ok(['f2','f3','f4','f5','stale-draft','rejected-draft'].includes(mode));
let qa,browser,ws,sessionId,failure=null,id=0,hold=null,held=null,declineSave=false,vesselName='';
const pending=new Map(),evidence={label:'真實 UI＋測試資料｜本機 SQL，非正式環境',layer:'original-anonymous-ship-UI/SupabaseJS/private-PGlite-SET-LOCAL-ROLE-anon',tracerOnly,scenarios:[],errors:[],blockedExternal:[],downloads:[],requests:[],dialogs:[]};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(test,label,timeout=25_000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await test())return;await wait(100);}throw new Error('QA timeout: '+label);};
const call=(method,params={},session=sessionId)=>new Promise((resolve,reject)=>{const n=++id,timer=setTimeout(()=>{pending.delete(n);reject(new Error('CDP timeout '+method));},15_000);pending.set(n,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});ws.send(JSON.stringify({id:n,method,params,...(session?{sessionId:session}:{})}));});
const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
const key=async(key,code=key)=>{await call('Input.dispatchKeyEvent',{type:'keyDown',key,code,...(key==='Enter'?{windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'}:{})});await call('Input.dispatchKeyEvent',{type:'keyUp',key,code});};
const click=async text=>{await evaluate(`(()=>{const n=[...document.querySelectorAll('button')].filter(n=>n.innerText.trim()===${JSON.stringify(text)}&&n.getClientRects().length&&!n.disabled);if(n.length!==1)throw new Error('button cardinality '+${JSON.stringify(text)}+': '+n.length);n[0].focus();if(document.activeElement!==n[0])throw new Error('focus precondition');})()`);await key('Enter');};
const text=()=>evaluate("document.body?.innerText||''");
const notice=()=>evaluate("document.querySelector('.ship-notice')?.innerText||''");
const screen=async name=>fs.writeFileSync(path.join(output,name+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).data,'base64'));
const persist=(name,value)=>fs.writeFileSync(path.join(output,name+'.json'),JSON.stringify(value,null,2));
const check=async(id,run)=>{await run();assert.ok(!evidence.scenarios.includes(id));evidence.scenarios.push(id);persist('evidence',evidence);console.log('PASS',id);};
const snapshot=async name=>{const s=await excelBusinessSnapshot(qa);persist(name,s);return s;};
const document=async()=> (await qa.db.query("select sd_itinerary_document_for_vessel(workspace_id,'isolated-record-ui-qa',vessel_id) doc from sd_itinerary_documents where vessel_id='qa-v1'")).rows[0].doc;
const saves=start=>qa.metrics.slice(start).filter(m=>m.rpc==='sd_itinerary_save_public'&&m.status==='SQL_OK');
const withoutLeases=s=>Object.fromEntries(Object.entries(s).filter(([t])=>t!=='sd_itinerary_leases'));
const draftFields=()=>evaluate("[...document.querySelectorAll('.ship-editor input,.ship-editor textarea,.ship-editor select')].map(n=>({tag:n.tagName,name:n.name,label:n.getAttribute('aria-label'),value:n.value,checked:n.checked}))");
const assertPending=async()=>{assert.ok(await evaluate("Boolean(document.querySelector('.ship-editor'))"));assert.ok(await evaluate("[...document.querySelectorAll('.ship-editor button')].some(n=>n.innerText==='保存中…'&&n.disabled)"));assert.doesNotMatch(await notice(),/已保存並同步/);};
const release=async()=>{const item=held;held=null;hold=null;if(item)await call('Fetch.continueRequest',{requestId:item.requestId});};
const selectVessel=async()=>{await until(()=>evaluate("document.querySelectorAll('#ship-vessel-select option').length===4"),'real public list');await evaluate("document.querySelector('#ship-vessel-select').focus()");await key('Home');await key('ArrowDown');await key('Enter');await until(()=>evaluate("document.querySelector('#ship-vessel-select').value==='qa-v1'&&Boolean(document.querySelector('.ship-latest-card'))"),'select first active vessel');};
const openEditor=async()=>{const start=qa.metrics.length;await click('從最新狀態修改');await until(()=>evaluate("Boolean(document.querySelector('.ship-editor'))"),'original latest editor');const metrics=qa.metrics.slice(start),claim=metrics.findIndex(m=>m.rpc==='sd_itinerary_claim_public_lease'&&m.status==='SQL_OK'),load=metrics.findIndex(m=>m.rpc==='sd_itinerary_public_load'&&m.status==='SQL_OK');assert.ok(claim>=0&&load>claim,'claim then authoritative reload');};
const importFile=async(file,expected='已匯入 1 列，尚未同步')=>{await click('匯入單船 Excel');const {root}=await call('DOM.getDocument');const {nodeId}=await call('DOM.querySelector',{nodeId:root.nodeId,selector:'.itinerary-file-input'});assert.ok(nodeId);await call('DOM.setFileInputFiles',{nodeId,files:[file]});await until(async()=>(await notice()).includes(expected),'original file input parsed');assert.equal(await evaluate("document.querySelector('.itinerary-file-input').value"),'');};
const exportFile=async(name,all=false)=>{
 const before=evidence.downloads.length;await click(all?'匯出正式＋備選 Excel':'匯出最新 Excel');await until(()=>evidence.downloads.length===before+1&&evidence.downloads.at(-1).state==='completed','native xlsx download');
 const download=evidence.downloads.at(-1),file=path.join(downloads,download.guid);await until(()=>fs.existsSync(file),'download on disk');const buffer=fs.readFileSync(file);assert.ok(buffer.length>10000);const artifact=path.join(output,name+'.xlsx');fs.copyFileSync(file,artifact);
 const book=new ExcelJS.Workbook();await book.xlsx.load(buffer);Object.assign(download,{sha256:createHash('sha256').update(buffer).digest('hex'),bytes:buffer.length,artifact});assert.match(download.suggestedFilename,all?/^Itinerary_All_Plans_.*\.xlsx$/:/^Itinerary_.*\.xlsx$/);
 assert.deepEqual(book.worksheets.map(s=>s.name),all?['正式方案','備選方案1','_Itinerary_Meta']:[vesselName,'_Itinerary_Meta']);assert.equal(book.getWorksheet('_Itinerary_Meta').state,'veryHidden');
 const zip=await JSZip.loadAsync(buffer);for(let i=1;i<=book.worksheets.length;i++){const xml=await zip.file(`xl/worksheets/sheet${i}.xml`).async('string'),props=xml.match(/<sheetPr>.*?<\/sheetPr>/)?.[0]||'';assert.ok(!props.includes('<outlinePr')||!props.includes('<pageSetUpPr')||props.indexOf('<outlinePr')<props.indexOf('<pageSetUpPr'));}
 return {book,buffer,file:artifact};
};
const assertWorkbook=(book,doc,all=false)=>{
 const sheet=book.worksheets[0],meta=book.getWorksheet('_Itinerary_Meta'),row=doc.rows[0];
 assert.equal(sheet.getCell('A2').value,'Vsl name: '+vesselName);assert.equal(sheet.getCell('B4').value,row.portDockName);assert.equal(sheet.getCell('C4').value,row.operation);assert.equal(sheet.getCell('D4').value,row.cargoQuantityText);assert.equal(sheet.getCell('N4').value,row.notesText);assert.equal(sheet.getCell('O4').value,'UTC+8');assert.equal(sheet.getCell('AA4').value,'UTC+5:45');assert.equal(sheet.getCell('E4').value.toISOString(),'2026-09-07T05:45:00.000Z');assert.equal(sheet.getCell('AE4').value.toISOString(),'2026-09-07T08:00:00.000Z');assert.equal(sheet.getCell('AF4').value,'UTC+8');
 assert.equal(meta.getCell('B2').value,'qa-v1');assert.equal(meta.getCell('D2').value,doc.schemaVersion);assert.equal(meta.getCell('E2').value,doc.revision);assert.equal(Date.parse(meta.getCell('F2').value),Math.floor(Date.parse(doc.updatedAt)/1000)*1000,'original cloud normalizeInstant publishes whole seconds');assert.equal(meta.getCell('J2').value,row.previousPortName);
 if(all){assert.equal(book.worksheets[1].getCell('B4').value,doc.alternativePlans[0].rows[0].portDockName);assert.equal(meta.getCell('A2').value,'正式方案');assert.equal(meta.getCell('A3').value,'備選方案1');assert.equal(meta.getCell('B3').value,'qa-v1');assert.equal(meta.getCell('E3').value,doc.revision);assert.equal(meta.getCell('J3').value,'');}else assert.ok(!JSON.stringify(book.model).includes('QA ALTERNATIVE MUST NOT PROJECT'));
 assert.ok(!JSON.stringify(book.model).includes('qa-v2'));assert.ok(!JSON.stringify(book.model).includes('qa-v3'));
};
const assertOneSave=async(start,previous,port)=>{
 const writes=saves(start);assert.equal(writes.length,1);const write=writes[0];assert.equal(write.vesselId,'qa-v1');const doc=await document();assert.equal(doc.revision,previous.revision+1);assert.deepEqual(doc.alternativePlans,previous.alternativePlans);
 const sent=evidence.requests.find(r=>r.rpc==='sd_itinerary_save_public'&&r.body.p_operation_id===write.operationId);assert.ok(sent);assert.equal(sent.body.p_expected_revision,previous.revision);assert.ok(sent.body.p_actor_key);assert.ok(!Object.hasOwn(sent.body,'p_actor_user_id'));assert.deepEqual(doc.rows,sent.body.p_rows);assert.deepEqual(doc.alternativePlans,sent.body.p_alternative_plans);assert.equal(doc.updatedActorKind,'public');assert.equal(doc.rows[0].portDockName,port);assert.equal(doc.rows[0].previousPortName,'QA FORMAL BUSAN');assert.equal(doc.rows[0].etaUtc,'2026-09-07T00:00:00Z');assert.equal(doc.rows[0].etaTimeZone,'UTC+5:45');assert.equal(doc.rows[0].calculationStartUtc,'2026-09-07T00:00:00Z');assert.equal(doc.rows[0].operation,'To Load / To Unload');
 const history=(await qa.db.query('select * from sd_itinerary_history where operation_id=$1::uuid',[write.operationId])).rows;assert.equal(history.length,1);assert.equal(history[0].revision,doc.revision);assert.deepEqual(history[0].rows_payload,doc.rows);assert.deepEqual(history[0].alternative_plans_payload,doc.alternativePlans);
 const operations=(await qa.db.query('select * from sd_itinerary_operations where operation_id=$1::uuid',[write.operationId])).rows;assert.equal(operations.length,1);assert.equal(operations[0].target_key,'vessel:qa-v1');assert.equal(operations[0].actor_kind,'public');assert.equal(operations[0].actor_key,sent.body.p_actor_key);assert.deepEqual(operations[0].result.document,doc);persist('confirmed-'+doc.revision,{request:sent.body,history:history[0],operation:operations[0],document:doc});return doc;
};
try{
 qa=await createRecordStorageLocalQa({shipExcel:true});for(const file of ['20260916090000_itinerary_current_vessel_state.sql','20260917090000_itinerary_bunker_status.sql','20260923160000_itinerary_vessel_history.sql','20260923170000_itinerary_vessel_history_summary.sql','20260924093000_itinerary_destination_schedule.sql'])await qa.db.exec(fs.readFileSync('supabase/migrations/'+file,'utf8'));await seedShipExcelFixture(qa);await qa.db.exec("update sd_itinerary_documents set rows_payload=jsonb_set(jsonb_set(rows_payload #- '{0,id}','{0,calculationStartUtc}', '\"2026-09-07T00:00:00Z\"'::jsonb),'{0,calculationStartTimeZone}', '\"UTC+8\"'::jsonb) where vessel_id='qa-v2'");assert.equal((await fetch(qa.origin+'/__qa/health')).status,200);const baseline=await snapshot('baseline'),initialDoc=await document(),appBefore=await qa.read();
 const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';assert.ok(fs.existsSync(chrome));browser=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 let port,socketPath;await until(()=>{try{[port,socketPath]=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/);return /^\d+$/.test(port)&&socketPath?.startsWith('/devtools/browser/');}catch(e){if(['ENOENT','EBUSY','EPERM'].includes(e.code))return false;throw e;}},'Chrome readable handshake');
 ws=new WebSocket(`ws://127.0.0.1:${port}${socketPath}`);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
 ws.addEventListener('message',event=>{
  const message=JSON.parse(event.data);if(message.id){const p=pending.get(message.id);if(!p)return;pending.delete(message.id);message.error?p.reject(new Error(message.error.message)):p.resolve(message.result);return;}const p=message.params;
  if(message.method==='Runtime.exceptionThrown')evidence.errors.push(p.exceptionDetails.exception?.description||p.exceptionDetails.text);
  if(message.method==='Page.javascriptDialogOpening'){
   if(mode==='stale-draft'&&p.type==='confirm'&&p.message==='載入最新版本後，下次修改或保存將取代本機草稿。確定繼續？'){
    const accept=evidence.dialogs.some(d=>d.message===p.message);
    evidence.dialogs.push({type:p.type,message:p.message,accept});void call('Page.handleJavaScriptDialog',{accept},message.sessionId);return;
   }
   if(p.type==='confirm'&&['stale-draft','rejected-draft'].includes(mode)&&p.message==='找到本機草稿，是否恢復？'){
    evidence.dialogs.push({type:p.type,message:p.message,accept:true});void call('Page.handleJavaScriptDialog',{accept:true},message.sessionId);return;
   }
   const isSave=p.type==='confirm'&&p.message==='請確認以下項目：\n1. 上一港名稱已更新；\n2. 報告時間已更新；\n3. 其他需要更新的項目已完整更新。\n\n是否繼續保存並同步？';
   const expected=isSave||(p.type==='confirm'&&p.message==='確定丟棄這份本機草稿？此動作不會改動雲端最新版。')||p.type==='beforeunload';const accept=expected&&!(isSave&&declineSave);evidence.dialogs.push({type:p.type,message:p.message,accept});if(!expected)evidence.errors.push('Unexpected dialog '+p.message);void call('Page.handleJavaScriptDialog',{accept},message.sessionId).catch(e=>evidence.errors.push(e.message));
  }
  if(message.method==='Network.requestWillBeSent'){const url=p.request.url;if(/^https?:/.test(url)&&!url.startsWith(qa.origin+'/'))evidence.blockedExternal.push(new URL(url).origin);if(url.startsWith(qa.origin+'/rest/v1/rpc/')&&p.request.postData)evidence.requests.push({rpc:url.split('/').at(-1),body:JSON.parse(p.request.postData)});}
  if(message.method==='Browser.downloadWillBegin')evidence.downloads.push({...p,state:'started'});
  if(message.method==='Browser.downloadProgress'){const d=evidence.downloads.find(d=>d.guid===p.guid);if(d)Object.assign(d,p);}
  if(message.method==='Fetch.requestPaused'){const rpc=p.request.url.split('/').at(-1),matches=(hold==='save'&&rpc==='sd_itinerary_save_public'&&(mode==='rejected-draft'?!p.responseStatusCode:p.responseStatusCode===200))||(hold==='status'&&rpc==='sd_itinerary_operation_status_public'&&!p.responseStatusCode)||(hold==='loadB'&&rpc==='sd_itinerary_public_load'&&JSON.parse(p.request.postData||'{}').p_vessel_id==='qa-v2'&&p.responseStatusCode===200);if(matches&&!held){held=p;persist('held-'+hold,{rpc,body:JSON.parse(p.request.postData),responseStatusCode:p.responseStatusCode});}else void call('Fetch.continueRequest',{requestId:p.requestId}).catch(e=>evidence.errors.push(e.message));}
 });
 const {targetId}=await call('Target.createTarget',{url:'about:blank'},null);({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true},null));await call('Page.enable');await call('Runtime.enable');await call('Network.enable');await call('Network.setBlockedURLs',{urls:['https://*','http://*.supabase.co/*','http://*.supabase.in/*']});await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});await call('Browser.setDownloadBehavior',{behavior:'allowAndName',downloadPath:downloads,eventsEnabled:true},null);
 await call('Page.addScriptToEvaluateOnNewDocument',{source:`document.addEventListener('DOMContentLoaded',()=>{const n=document.querySelector('#isolated-qa-label');if(n)n.textContent=${JSON.stringify(evidence.label)};});`});
 await call('Fetch.enable',{patterns:[{urlPattern:'*/rest/v1/rpc/sd_itinerary_save_public',requestStage:mode==='rejected-draft'?'Request':'Response'},{urlPattern:'*/rest/v1/rpc/sd_itinerary_operation_status_public',requestStage:'Request'},{urlPattern:'*/rest/v1/rpc/sd_itinerary_public_load',requestStage:'Response'}]});
 await call('Page.navigate',{url:qa.origin+'/ship-itinerary.html'});await selectVessel();vesselName=await evaluate("document.querySelector('.ship-latest-heading h2').innerText");evidence.vesselName=vesselName;
 const inputHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const input=async(selector,value)=>{await evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)throw Error('editable input missing');n.focus();n.select();})()`);await call('Input.insertText',{text:value});await key('Tab');await wait(80);};
 const markInput=async(value,id)=>{await evaluate(`(()=>{const n=[...document.querySelectorAll('.ship-editor input')].find(n=>n.value===${JSON.stringify(value)});if(!n)throw Error('input value missing');n.setAttribute('data-r4',${JSON.stringify(id)});})()`);return '[data-r4="'+id+'"]';};
 const drafts=()=>evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('ship-dynamics-itinerary-drafts-v1',1);r.onsuccess=()=>{const db=r.result;if(!db.objectStoreNames.contains('drafts')){db.close();resolve([]);return;}const t=db.transaction('drafts','readonly'),q=t.objectStore('drafts').getAll();q.onsuccess=()=>{resolve(q.result);db.close();};q.onerror=()=>reject(q.error);};r.onerror=()=>reject(r.error);})`);
 const leaseRows=async()=> (await qa.db.query('select vessel_id,lease_id,holder_session,fencing_token,expires_at from sd_itinerary_leases where expires_at>now()')).rows;
 const caseResult=(name,result)=>{evidence[name]=result;persist(name,result);persist('evidence',evidence);console.log(name,result.verdict||'PASS');};
 if(mode==='stale-draft'||mode==='rejected-draft'){
  await openEditor();
  const formal='QA UNSENT A',later='QA UNSENT B',alternative='QA LATE ALTERNATIVE';
  await input(await markInput(initialDoc.rows[0].portDockName,'early'),formal);
  await until(async()=>(await drafts())[0]?.document.rows[0]?.portDockName===formal,'real local draft written');
  const [saved]=await drafts();
  if(mode==='stale-draft'){
   // Only the isolated fixture changes its revision; no App setter or draft injection.
   await evaluate('window.__beforeReload=true');await call('Page.reload');
   await until(()=>evaluate('!window.__beforeReload&&document.readyState==="complete"'),'new ship page');
   await qa.db.exec("update sd_itinerary_leases set expires_at=now()-interval '1 second' where vessel_id='qa-v1';update sd_itinerary_documents set revision=revision+1 where vessel_id='qa-v1'");
   await selectVessel();await openEditor();await wait(850);
   const [retained]=await drafts();
   assert.equal(retained?.document.rows[0].portDockName,formal,'opening a newer revision must not replace a local draft');
   assert.deepEqual(retained,saved);assert.equal((await document()).revision,initialDoc.revision+1);
   assert.ok(await evaluate("!!document.querySelector('.ship-conflict-banner')"));
   assert.equal(await evaluate("document.querySelector('.ship-editor-actions .primary').disabled"),true);
   await click('關閉（保留草稿）');await wait(650);assert.deepEqual((await drafts())[0],saved);
   await openEditor();assert.equal((await leaseRows()).length,0,'conflict view is not a writer');
   await click('同步最新');await wait(120);assert.ok((await draftFields()).some(n=>n.value===formal));
   assert.deepEqual((await drafts())[0],saved);assert.equal((await leaseRows()).length,0);
   await click('同步最新');await until(async()=>(await text()).includes('取消編輯'),'confirmed load of current revision');
   assert.ok((await draftFields()).some(n=>n.value===initialDoc.rows[0].portDockName));
   await click('取消編輯');await wait(650);assert.deepEqual((await drafts())[0],saved,'untouched latest is not a discard');
   assert.equal(saves(0).length,0);
  }else{
   hold='save';await click('保存並同步');await until(()=>held,'hold save request before SQL');
   assert.equal(JSON.parse(held.request.postData).p_rows[0].portDockName,formal);
   await qa.db.exec("update sd_itinerary_leases set expires_at=now()-interval '1 second' where vessel_id='qa-v1'");
   await input(await markInput(formal,'later'),later);
   await input(await markInput(initialDoc.alternativePlans[0].rows[0].portDockName,'late-alt'),alternative);
   await wait(850);const [before]=await drafts();assert.equal(before.document.rows[0].portDockName,later);
   assert.equal(before.document.alternativePlans[0].rows[0].portDockName,alternative);
   await release();await until(async()=>(await text()).includes('關閉（保留草稿）'),'rejected lease freezes editor');
   await wait(750);const [retained]=await drafts();
   assert.equal(retained?.document.rows[0].portDockName,later,'rejection of A must not replace newer draft B');
   assert.deepEqual(retained.document,before.document);assert.equal(retained.pendingOperation,undefined);
   await click('關閉（保留草稿）');await wait(200);await openEditor();
   assert.ok((await draftFields()).some(n=>n.value===later));assert.ok((await draftFields()).some(n=>n.value===alternative));
   await click('取消編輯');assert.deepEqual(await document(),initialDoc);
  }
  await until(async()=>!(await leaseRows()).length,'owned lease released');
  caseResult(mode,{status:'PASS',layer:evidence.layer});
 }else if(mode==='f2'){
 await openEditor();await input(await markInput(initialDoc.rows[0].portDockName,'control'),'R4 CONTROL ACK');await wait(700);
 await click('保存並同步');await until(()=>evaluate("!document.querySelector('.ship-editor')"),'ordinary ACK closes');assert.equal((await drafts()).length,0);assert.equal((await document()).rows[0].portDockName,'R4 CONTROL ACK');caseResult('F2-control',{status:'PASS'});
 await openEditor();await input(await markInput('R4 CONTROL ACK','formal'),'R4 FROZEN SUBMIT');hold='save';await click('保存並同步');await until(()=>held,'real SQL ACK held');await assertPending();
 await input(await markInput('R4 FROZEN SUBMIT','formal-late'),'R4 LATE FORMAL UNSENT');await input(await markInput(initialDoc.alternativePlans[0].rows[0].portDockName,'alt-late'),'R4 LATE ALTERNATIVE UNSENT');await wait(850);
 const beforeAck=await drafts();assert.equal(beforeAck[0].document.rows[0].portDockName,'R4 LATE FORMAL UNSENT');assert.equal(beforeAck[0].document.alternativePlans[0].rows[0].portDockName,'R4 LATE ALTERNATIVE UNSENT');await release();await wait(850);
 const afterAck=await drafts(),sqlAfter=await document();caseResult('F2-late-observation',{beforeAck,afterAck,sqlAfter,leases:await leaseRows()});
 assert.equal(await evaluate("!!document.querySelector('.ship-editor')"),true,'R4-F2 old ACK must retain late input editor');assert.equal(afterAck[0].document.rows[0].portDockName,'R4 LATE FORMAL UNSENT');assert.equal(afterAck[0].document.alternativePlans[0].rows[0].portDockName,'R4 LATE ALTERNATIVE UNSENT');assert.equal(afterAck[0].baseRevision,sqlAfter.revision);assert.equal(sqlAfter.rows[0].portDockName,'R4 FROZEN SUBMIT');
 await click('保存並同步');await until(()=>evaluate("!document.querySelector('.ship-editor')"),'late draft next own ACK closes');assert.equal((await drafts()).length,0);assert.equal((await document()).rows[0].portDockName,'R4 LATE FORMAL UNSENT');assert.equal((await document()).alternativePlans[0].rows[0].portDockName,'R4 LATE ALTERNATIVE UNSENT');
 await openEditor();await input(await markInput('R4 LATE FORMAL UNSENT','adj-old'),'R4 ADJ OLD COMMIT');hold='save';await click('保存並同步');await until(()=>held,'adjacent real commit');await click('取消編輯');await until(()=>evaluate("!document.querySelector('.ship-editor')"),'cancel old');await wait(150);await openEditor();await input(await markInput('R4 ADJ OLD COMMIT','adj-new'),'R4 SUCCESSOR UNSENT');await wait(800);
 const successor=await drafts(),successorLease=await leaseRows();await release();await wait(850);assert.equal(await evaluate("!!document.querySelector('.ship-editor')"),true,'successor must remain mounted');assert.deepEqual(await drafts(),successor,'successor durable draft unchanged');assert.deepEqual(await leaseRows(),successorLease,'old ACK must not release successor lease');
 caseResult('R4-F2',{status:'PASS',layer:evidence.layer,lateDrafts:afterAck,successor,sql:await document()});await screen('F2-GREEN');await click('取消編輯');
 }else if(mode==='f3'){
 hold='loadB';await evaluate("document.querySelector('#ship-vessel-select').focus()");await key('ArrowDown');await key('Enter');await until(()=>held,'held B load');const requestStart=evidence.requests.length;
 assert.equal(await evaluate("document.querySelector('#ship-vessel-select').value"),'qa-v2');
 assert.equal(await evaluate("[...document.querySelectorAll('button')].some(n=>n.innerText==='從最新狀態修改'&&!n.disabled)"),false,'R4-F3 cannot edit stale A while selector is loading B');assert.equal((await leaseRows()).length,0);
 await release();await until(()=>evaluate("!!document.querySelector('.ship-latest-card')"),'B loaded');await openEditor();const fields=await draftFields();const oldPort=(await qa.db.query("select rows_payload from sd_itinerary_documents where vessel_id='qa-v2'")).rows[0].rows_payload[0].portDockName;
 await input(await markInput(oldPort,'b-port'),'R4 B ONLY SAVE');await click('保存並同步');await until(()=>evaluate("!document.querySelector('.ship-editor')"),'B own save ACK closes');
 const scoped=evidence.requests.slice(requestStart).filter(r=>['sd_itinerary_claim_public_lease','sd_itinerary_save_public'].includes(r.rpc));assert.ok(scoped.some(r=>r.rpc==='sd_itinerary_save_public'));assert.ok(scoped.every(r=>r.body.p_vessel_id==='qa-v2'));assert.deepEqual(await document(),initialDoc,'A untouched');
 // Adjacent failure control: an errored B load must not expose cached A.
 await selectVessel();hold='loadB';await evaluate("document.querySelector('#ship-vessel-select').focus()");await key('ArrowDown');await key('Enter');await until(()=>held,'held B error control');
 const failedLoad=held;held=null;hold=null;await call('Fetch.failRequest',{requestId:failedLoad.requestId,errorReason:'Failed'});await until(async()=>/失敗|fetch|Failed|網路|載入|連線/i.test(await notice()),'B load error surfaced');
 assert.equal(await evaluate("document.querySelector('#ship-vessel-select').value"),'qa-v2');assert.equal(await evaluate("[...document.querySelectorAll('button')].some(n=>n.innerText==='從最新狀態修改'&&!n.disabled)"),false,'failed B load cannot reopen stale A');assert.equal((await leaseRows()).length,0);assert.deepEqual(await document(),initialDoc);
 caseResult('R4-F3',{status:'PASS',fields,requests:scoped,failedLoadNotice:await notice(),sqlB:(await qa.db.query("select rows_payload from sd_itinerary_documents where vessel_id='qa-v2'")).rows});
 }else {await (await import('./review-itinerary-components.mjs')).runComponents({mode,qa,evaluate,call,until,input,click,text,screen,caseResult,output,drafts,inputHash});}
 assert.deepEqual(await qa.read(),appBefore,'no AppData write');await snapshot('final');assert.deepEqual(evidence.blockedExternal,[]);assert.deepEqual(evidence.errors,[]);evidence.status='PASS';console.log(JSON.stringify({qa:'FOCUSED_R4_COMPLETED',output}));

}catch(error){failure=error;evidence.status='FAIL';evidence.error=error.stack;try{evidence.failureText=await text();await snapshot('failure-readback');await screen('failure');}catch{}console.error(JSON.stringify({qa:'FAILED',error:error.message,output,body:evidence.failureText?.slice(0,10000)}));}
finally{
 try{await release();}catch{}evidence.metrics=qa?.metrics||[];persist('evidence',evidence);if(ws?.readyState===WebSocket.OPEN){try{await call('Browser.close',{},null);}catch{}ws.close();}
 if(browser){try{await until(()=>browser.exitCode!==null||browser.signalCode!==null,'owned Chrome closed',5000);}catch{spawnSync('taskkill',['/PID',String(browser.pid),'/T','/F'],{stdio:'ignore'});await until(()=>browser.exitCode!==null||browser.signalCode!==null,'owned Chrome tree stopped',5000);}}
 try{if(qa)await qa.close();}catch(e){failure??=e;}try{fs.rmSync(profile,{recursive:true,force:true});}catch{}
 try{if(qa)await assert.rejects(()=>fetch(qa.origin+'/__qa/health'));assert.ok(!browser||browser.exitCode!==null||browser.signalCode!==null);evidence.cleanup={httpStopped:true,chromeStopped:true,ownedChromePid:browser?.pid,origin:qa?.origin};}catch(e){failure??=e;evidence.cleanup={error:e.message};}persist('evidence',evidence);if(failure)process.exitCode=1;
}
