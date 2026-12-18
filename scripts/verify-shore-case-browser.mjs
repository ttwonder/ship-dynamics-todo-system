import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {createNativeRecordQa} from './record-storage-native-qa.mjs';
import {createRecordStorageLocalQa} from './record-storage-local-qa.mjs';

const output=fs.mkdtempSync(path.join(process.env.QA_EVIDENCE_ROOT||os.tmpdir(),'shore-close-ui-'));
const profile=path.join(output,'chrome-profile');
let native,qa,browser,ws,sessionId,failure,expectPeer=false;
const pending=new Map(),evidence={label:'真實 UI＋測試資料｜本機 PostgreSQL；非正式環境',errors:[],blockedExternal:[],dialogs:[],cases:[]};
let id=0;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(test,label,timeout=25_000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await test())return;await wait(100);}throw new Error(`QA timeout: ${label}`);};
const call=(method,params={},session=sessionId)=>new Promise((resolve,reject)=>{
 const number=++id;const timer=setTimeout(()=>{pending.delete(number);reject(new Error(`CDP timeout ${method} (${evidence.cases.at(-1)||'startup'})`));},30_000);
 pending.set(number,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
 ws.send(JSON.stringify({id:number,method,params,...(session?{sessionId:session}:{})}));
});
const evaluate=async(expression)=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value;};
const click=async(text,index=0,expected=1)=>{
 // Native keyboard activation avoids scroll-driven coordinate drift. No handler calls.
 await evaluate(`(()=>{const nodes=[...document.querySelectorAll('button')].filter(n=>n.innerText.trim()===${JSON.stringify(text)}&&n.getClientRects().length&&!n.disabled);if(nodes.length!==${expected})throw new Error('button cardinality '+${JSON.stringify(text)}+': '+nodes.length);nodes[${index}].focus();if(document.activeElement!==nodes[${index}])throw new Error('button focus precondition');})()`);
 await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
};
const fill=async(selector,text)=>{
 await evaluate(`(()=>{const nodes=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(n=>n.getClientRects().length);if(nodes.length!==1)throw new Error('input cardinality: '+nodes.length);nodes[0].focus();nodes[0].select();})()`);
 await call('Input.insertText',{text});
};
const text=()=>evaluate("document.body?.innerText||''");

const nodeClick=async(expression)=>{
 const pos=await evaluate(`(()=>{const n=${expression};if(!n||!n.getClientRects().length||n.disabled)throw new Error('UI target unavailable: '+${JSON.stringify(expression)});n.scrollIntoView({block:'center'});const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
 await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...pos});await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...pos});
};
const field=(label,tag,scope='.modal')=>`[...document.querySelectorAll(${JSON.stringify(scope+' .field')})].find(n=>n.querySelector('label')?.innerText.trim()===${JSON.stringify(label)})?.querySelector(${JSON.stringify(tag)})`;
const key=async(key,code=key)=>{await call('Input.dispatchKeyEvent',{type:'keyDown',key,code});await call('Input.dispatchKeyEvent',{type:'keyUp',key,code});};
const select=async(expression,value)=>{
 const index=await evaluate(`(()=>{const n=${expression};if(!n||n.disabled)throw new Error('select unavailable');n.focus();return [...n.options].findIndex(o=>o.value===${JSON.stringify(value)});})()`);assert.ok(index>=0,'option '+value);
 // An intermediate tracking vessel starts a real asynchronous load. Wait for
 // that selection and refocus the control before sending the next arrow.
 await key('Home');
 for(let i=0;i<index;i++){
  await until(()=>evaluate(`!(${expression}).disabled`),'ready for selection');
  await evaluate(`(${expression}).focus()`);await key('ArrowDown');
  await until(()=>evaluate(`!(${expression}).disabled && (${expression}).selectedIndex===${i+1}`),'selection step '+(i+1));
 }
 await key('Enter');
 await until(async()=>await evaluate(`(${expression}).value`)===value,'selected '+value);
};
async function prepare(initial,vite){
 const at=initial.updatedAt;
 initial.settings.departments=['督導',...initial.settings.departments.filter(name=>name!=='督導')];
 const op=initial.users.find(u=>u.id==='qa-operator');op.managedVesselIds=[];initial.vessels.forEach(v=>v.assignedUserIds=[]);
 Object.assign(initial.settings.rolePermissions.operator,{editBusinessContent:false,closeTasks:false,manageMeetings:false,viewAllVessels:false});
 const plain=initial.tasks.find(t=>t.id==='qa-unrelated-task');
 initial.users.push({...op,id:'qa-former',username:'qa-former',name:'QA former',isActive:false});
 plain.ownerUserIds=['qa-former'];plain.createdBy='qa-former';plain.vesselResponsibilities=[{vesselId:'qa-v2',managerUserIds:['qa-former']}];
 const meeting={id:'qa-member-meeting',subject:'QA MEMBER MEETING',meetingDate:'2026-09-09',isInternalControl:false,isAbnormal:false,priority:'中',status:'追蹤中',vessels:['qa-v1','qa-v2'],vesselScopeMode:'vessels',participantUserIds:['qa-owner'],trackingUserIds:[],responsibleUserIds:['qa-owner'],taskItems:[{id:'qa-member-decision',description:'QA MEMBER TASK',categories:['船舶維護管理'],distributeToVessels:true}],statusLogs:[],createdAt:at,updatedAt:at,qaUnknown:{meeting:[3,2,1]}};
 initial.meetings=[meeting,{...structuredClone(meeting),id:'qa-company',subject:'Company decision',vessels:[],taskItems:[{id:'qa-note',description:'QA COMPANY FOLLOWUP',categories:['船舶維護管理'],isClosed:false}]}];
 const {reconcileMeetingTasks}=await vite.ssrLoadModule('/src/meetingTaskWorkflow.ts');
 reconcileMeetingTasks({tasks:initial.tasks,meetingId:meeting.id,vesselIds:meeting.vessels,vesselScopeMode:'vessels',followUps:meeting.taskItems,priority:meeting.priority,isAbnormal:false,isInternalControl:false,expectedDate:'',departments:['督導'],ownerUserIds:['qa-owner'],meetingTaskCategories:initial.settings.meetingTaskCategories,initialStatus:'QA initial',actorId:'qa-owner',actorName:'QA OWNER',at,createTaskId:()=> 'qa-member-task'});
 const member=initial.tasks.find(t=>t.id==='qa-member-task');
 member.vesselProgress=meeting.vessels.map(vesselId=>({vesselId,status:'member',isClosed:false,statusLogs:[],updatedAt:at,updatedBy:'qa-owner'}));
}
// Seed after installing the collection extension. The pre-upgrade importer stores
// unknown keys on the root, which does not create scoped tracking records.
async function seedSources(){
 const rpc=async(action,payload={},vessel='qa-v2')=>qa.db.transaction(async tx=>{await tx.exec('set local role anon');return (await tx.query('select public.ship_dynamics_tracking_public_v1($1,$2,$3::uuid,$4::uuid,$5,$6::jsonb) result',[qa.workspace,vessel,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',action,JSON.stringify(payload)])).rows[0].result;});
 const submit=async(name,ids,make,creation=false)=>{const bundleId=randomUUID(),claim=await rpc('claim',{bundleId,ids,creation});assert.equal(claim.ok,true,JSON.stringify(claim));const request={operationId:name,bundleId,command:make(claim.data.trackingItems)};try{return {request,result:await rpc('submit',request)};}finally{await rpc('release',{bundleId});}};
 const source={id:'qa-eng',kind:'engineering',requestType:'repair',vesselId:'qa-v2',referenceNo:'ENG-12',description:'QA engineering',applicationDate:'2026-09-01',urgency:'normal',progress:'kept',expectedDate:'2026-11-01',supplementalNotes:'',deliveryStatus:'not-delivered'};
 const items=[source,{...source,id:'qa-linked',description:'Linked tracking',referenceNo:'ENG-13'}];
 assert.equal((await submit('shore-fixture',items.map(r=>r.id),()=>({type:'create',items}),true)).result.status,'committed');
 assert.equal((await submit('note-sync',['qa-linked'],rows=>({type:'sync',reporterNameAndRole:'測試大副',items:[{id:'qa-linked',expectedUpdatedAt:rows.find(r=>r.id==='qa-linked').updatedAt,item:{id:'qa-linked-case',reportDate:'2026-09-01',reportSource:'日常',description:'保留內控內容',priority:'低',category:'維修',isAware:false,status:'原進度',departments:['督導'],expectedDate:''}}]}))).result.status,'committed');
}
const read=async()=> (await native.observer.query('select read_ship_dynamics_records_v1($1) r',[qa.workspace])).rows[0].r.payload;
try{
 native=await createNativeRecordQa(output,evidence,{httpTransactions:true});
 qa=await createRecordStorageLocalQa({internalControl:true,browserAuthority:true,scopedRead:true,shipInternalControl:true,shipTracking:true,tracking:true,taskMember:true,hmr:false,performanceTrace:[],preparePerformanceFixture:prepare,databaseFactory:async()=>native.adapter});
 await (await import('./tracking-browser-fixture.mjs')).installTrackingBrowserMigrations(native.adapter);
 await (await import('./tracking-browser-fixture.mjs')).installTrackingFieldRevision(qa.db);
 for(const name of ['20260929120000_tracking_delivery_close.sql','20260929180000_tracking_completion_close.sql','20261008090000_tracking_unrelated_patch_fast_path.sql','20261013110000_task_unrelated_tracking_fast_path.sql'])await qa.db.exec(fs.readFileSync('supabase/migrations/'+name,'utf8'));
 if(!process.argv.includes('--before-sql'))await qa.db.exec(fs.readFileSync('supabase/migrations/20261218090000_shore_case_lifecycle.sql','utf8'));
 await seedSources();
 const pre=await read();
 assert.equal((await native.observer.query("select entity_id from ship_dynamics_records where workspace_key=$1 and collection='trackingItems'",[qa.workspace])).rowCount,2);
 assert.ok(pre.trackingItems?.some(t=>t.id==='qa-eng'),'tracking source must be present in native fixture');
 assert.equal((await fetch(`${qa.origin}/__qa/health`)).status,200);
 const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';assert.ok(fs.existsSync(chrome));
 browser=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 let port,socketPath;
 await until(()=>{try{[port,socketPath]=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/);return /^\d+$/.test(port)&&socketPath?.startsWith('/devtools/browser/');}catch(error){if(['ENOENT','EBUSY','EPERM'].includes(error.code))return false;throw error;}},'Chrome readable handshake');
 ws=new WebSocket(`ws://127.0.0.1:${port}${socketPath}`);
 await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
 ws.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(message.id){const request=pending.get(message.id);if(!request)return;pending.delete(message.id);message.error?request.reject(new Error(message.error.message)):request.resolve(message.result);return;}
  if(message.method==='Network.responseReceived'&&message.params.response.status>=400)(evidence.httpErrors??=[]).push({status:message.params.response.status,path:new URL(message.params.response.url).pathname});
  if(message.method==='Network.loadingFailed')(evidence.loadErrors??=[]).push({type:message.params.type,error:message.params.errorText});
  if(message.method==='Runtime.exceptionThrown')evidence.errors.push(message.params.exceptionDetails.exception?.description||message.params.exceptionDetails.text);
  if(message.method==='Page.javascriptDialogOpening'){
   (evidence.dialogs??=[]).push({type:message.params.type,message:message.params.message});
   const expected=message.params.type==='confirm';
   if(!expected&&!(expectPeer&&message.params.type==='alert'&&message.params.message.includes('正在由 QA PEER 編輯')))evidence.errors.push(message.params.message);
   void call('Page.handleJavaScriptDialog',{accept:expected},message.sessionId);
  }
  if(message.method==='Network.requestWillBeSent'){const url=message.params.request.url;if(/^https?:/.test(url)&&!url.startsWith(qa.origin+'/'))evidence.blockedExternal.push(new URL(url).origin);}
 });
 const {targetId}=await call('Target.createTarget',{url:'about:blank'},null);
 ({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true},null));
 await call('Page.enable');await call('Runtime.enable');await call('Network.enable');
 await call('Network.setBlockedURLs',{urls:['https://*','http://*.supabase.co/*','http://*.supabase.in/*']});
 await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});

 await call('Page.navigate',{url:qa.origin});
 await until(async()=>(await text()).includes('請輸入管理者設定的進站密碼。'),'site gate');
 await fill('input[type="password"]',qa.password);await click('進入系統');
 await until(async()=>(await text()).includes('人員登入／切換'),'login');
 await select("document.querySelector('select[aria-label=登入人員]')",'qa-operator');
 if(await evaluate("Boolean(document.querySelector('input[type=password]'))"))await fill('input[type="password"]',qa.password);
 await click('登入');await until(async()=>!(await text()).includes('人員登入／切換')&&(await text()).includes('QA OPERATOR'),'operator');
 await click('待辦總表');await until(async()=>(await text()).includes('總清單'),'total');
 assert.ok(!(await text()).includes('QA UNRELATED TASK'),'ordinary scope unchanged');
 assert.ok((await text()).includes('全船結案'),'unassigned operator must have a close-only entry');
 await click('全船結案');
 const choose=async(id,member='')=>nodeClick(`document.querySelector('.shore-cases input[data-case="${id}"][data-member="${member}"]')`);
 const submit=async(label='確認結案')=>{
   const n=evidence.dialogs.length;await click(label);
   await until(async()=>evidence.dialogs.length>n&&await evaluate(`!!document.querySelector('.shore-cases [role=status][data-done=true]')`),'confirmed '+label);
   assert.deepEqual(evidence.errors,[]);
 };
 for(const width of [390,1440]){
  await call('Emulation.setDeviceMetricsOverride',{width,height:width===390?844:1000,deviceScaleFactor:1,mobile:false});
  assert.ok(await evaluate(`(()=>{const d=document.querySelector('.shore-cases'),r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&d.scrollWidth<=d.clientWidth+1})()`),'dialog overflow '+width);
 }
 const search='.shore-cases input[type=search]';
 await fill(search,'  qa UnReLaTed task  ');
 await until(()=>evaluate(`document.querySelectorAll('.shore-cases [data-case]').length===1&&!!document.querySelector('.shore-cases [data-case="qa-unrelated-task"]')`),'case-insensitive filtered list');
 await choose('qa-unrelated-task');
 await fill(search,'qa-member-task');
 await until(()=>evaluate(`!!document.querySelector('.shore-cases [data-case="qa-member-task"]')&&!document.querySelector('.shore-cases input:checked')`),'new search clears selection');
 await fill(search,'qa');
 await choose('qa-unrelated-task');await choose('qa-member-task','qa-v1');
 const peerKey='task:qa-unrelated-task';
 const lease=(await native.observer.query("select claim_ship_dynamics_edit_lock($1,$2,'qa-peer','QA PEER',75) r",[qa.workspace,peerKey])).rows[0].r;
 assert.equal(lease.ok,true);
 try{
  expectPeer=true;await click('確認結案');
  await until(()=>evidence.dialogs.some(d=>d.type==='alert'&&d.message.includes('正在由 QA PEER 編輯')),'peer lease blocked');
  await until(()=>evaluate(`!!document.querySelector('.shore-cases [data-done=false]')?.innerText`),'peer not confirmed');
  assert.deepEqual(await read(),pre,'peer contention must commit no part of the batch');
  evidence.cases.push('held-lock-no-partial-batch');
 }finally{
  expectPeer=false;
  assert.equal((await native.observer.query("select release_ship_dynamics_edit_lock($1,$2,'qa-peer') r",[qa.workspace,peerKey])).rows[0].r,true);
 }
 await submit();
 const first=await read(),ordinary=first.tasks.find(t=>t.id==='qa-unrelated-task');assert.equal(ordinary.closedBy,'qa-operator');assert.equal(ordinary.createdBy,'qa-former');assert.deepEqual(ordinary.ownerUserIds,['qa-former']);
 const progress=first.tasks.find(t=>t.id==='qa-member-task').vesselProgress;assert.equal(progress.find(p=>p.vesselId==='qa-v1').isClosed,true);assert.equal(progress.find(p=>p.vesselId==='qa-v2').isClosed,false);assert.deepEqual(first.meetings,pre.meetings);
 evidence.cases.push('cross-batch-retains-history-and-sibling');
 await choose('qa-member-task','qa-v2');await submit();
 const final=await read();assert.equal(final.meetings[0].taskItems[0].closedBy,'qa-operator');assert.equal(final.meetings[0].status,'追蹤中');
 evidence.cases.push('final-member-updates-decision-not-meeting');
 await click('已結案／重開');await choose('qa-member-task','qa-v2');await submit('確認重開');
 const reopened=await read();assert.equal(reopened.meetings[0].taskItems[0].isClosed,false);
 evidence.cases.push('reopen');
 await click('未結案');await select("document.querySelector('.shore-cases select[aria-label=案件類型]')",'internal-control');
 await choose('qa-restricted');await submit();const after=await read();const ic=after.internalControlCases.find(c=>c.id==='qa-restricted');assert.equal(ic.closedBy,'qa-operator');assert.equal(after.tasks.find(t=>t.id===ic.linkedTaskId).closedBy,'qa-operator');
 evidence.cases.push('linked-case-and-task');
 if(!process.argv.includes('--before-sql')){
  await select("document.querySelector('.shore-cases select[aria-label=案件類型]')",'tracking');
  await select("document.querySelector('.shore-cases select[aria-label=案件船舶]')",'qa-v2');
  await until(async()=>(await text()).includes('QA engineering'),'scoped tracking');await choose('qa-eng');await choose('qa-linked');await submit();
  const saved=await read();assert.equal(saved.trackingItems.find(t=>t.id==='qa-eng').closedBy,'qa-operator');assert.equal(saved.internalControlCases.find(r=>r.id==='qa-linked-case').closedBy,'qa-operator');assert.deepEqual(saved.vessels,pre.vessels);assert.deepEqual(saved.users,pre.users);assert.deepEqual(saved.settings,pre.settings);
  assert.ok(saved.auditLogs.some(a=>a.actorId==='qa-operator'&&a.action==='岸端結案'));evidence.cases.push('tracking-source-and-audit');
 }
 await select("document.querySelector('.shore-cases select[aria-label=案件類型]')",'task');
 assert.ok((await text()).includes('QA COMPANY FOLLOWUP'),'decision without vessel must be reachable');
 await choose('qa-company','qa-note');await submit();
 const company=(await read()).meetings.find(m=>m.id==='qa-company');
 assert.equal(company.taskItems[0].closedBy,'qa-operator');assert.equal(company.status,'追蹤中');
 evidence.cases.push('company-decision');
 // Fresh browser contexts, no shared session, no assumption of restored login.
 async function freshLogin(actor,name){
  const {browserContextId}=await call('Target.createBrowserContext',{},null);
  const {targetId}=await call('Target.createTarget',{url:'about:blank',browserContextId},null);
  ({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true},null));
  await call('Page.enable');await call('Runtime.enable');await call('Network.enable');
  await call('Network.setBlockedURLs',{urls:['https://*','http://*.supabase.co/*','http://*.supabase.in/*']});
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await call('Page.navigate',{url:qa.origin});
  await until(async()=>(await text()).includes('請輸入管理者設定的進站密碼。'),'fresh site gate');
  await fill('input[type="password"]',qa.password);await click('進入系統');
  await until(async()=>(await text()).includes('人員登入／切換'),'fresh login');
  await select("document.querySelector('select[aria-label=登入人員]')",actor);
  if(await evaluate("Boolean(document.querySelector('input[type=password]'))"))await fill('input[type="password"]',qa.password);
  await click('登入');await until(async()=>!(await text()).includes('人員登入／切換')&&(await text()).includes(name),'fresh '+name);
 }
 await freshLogin('qa-owner','QA OWNER');await click('管理');
 await until(()=>evaluate("!!document.querySelector('.management-view')"),'management');
 await nodeClick(`[...document.querySelectorAll('.management-sidebar button')].find(n=>n.textContent.endsWith('人員'))`);
 await click('＋ 新增');await until(async()=>(await text()).includes('建立人員'),'create person');
 assert.equal(await evaluate(`document.querySelector('select[aria-label=人員部門]').value`),'督導');
 for(const [label,value] of [['姓名','QA SUCCESSOR'],['用戶名','qa-successor']]){
  await evaluate(`(()=>{const input=[...document.querySelectorAll('.management-form label')].find(n=>n.textContent.trim()===${JSON.stringify(label)}).querySelector('input');input.focus();input.select();})()`);
  await call('Input.insertText',{text:value});
 }
 await nodeClick(`[...document.querySelectorAll('.management-assignment label')].find(n=>n.textContent.includes('QA VESSEL 2')&&n.querySelector('input[type=checkbox]')).querySelector('input')`);
 const prior=await read();
 await click('建立人員');
 await until(async()=>evidence.errors.length||(await read()).users.some(u=>u.username==='qa-successor'),'created and assigned');
 assert.deepEqual(evidence.errors,[]);
 const assigned=await read(),newId=assigned.users.find(u=>u.username==='qa-successor').id;
 assert.deepEqual(assigned.vessels.find(v=>v.id==='qa-v2').assignedUserIds,[newId]);
 assert.deepEqual(assigned.tasks.find(t=>t.id==='qa-unrelated-task'),prior.tasks.find(t=>t.id==='qa-unrelated-task'),'closed historical task');
 const openWork=assigned.tasks.find(t=>t.id==='qa-member-task');
 assert.deepEqual(openWork.vesselResponsibilities.find(r=>r.vesselId==='qa-v2').managerUserIds,[newId]);
 assert.deepEqual(openWork.vesselProgress,prior.tasks.find(t=>t.id==='qa-member-task').vesselProgress);
 assert.ok(assigned.auditLogs.some(a=>a.entityId===newId&&a.detail.includes('逐船責任交接')));
 evidence.cases.push('management-create-and-assign');
 await freshLogin(newId,'QA SUCCESSOR');
 await nodeClick(`[...document.querySelectorAll('button')].find(n=>n.innerText.trim().startsWith('我的待辦'))`);
 await until(async()=>(await text()).includes('QA MEMBER TASK'),'successor work center');
 await click('全船結案');await click('已結案／重開');
 assert.ok(await evaluate(`!!document.querySelector('.shore-cases input[data-case="qa-unrelated-task"]')`),'fresh closed readback');
 await click('未結案');await choose('qa-member-task','qa-v2');await submit();
 const successorDone=await read();
 assert.equal(successorDone.meetings.find(m=>m.id==='qa-member-meeting').taskItems[0].closedBy,newId);
 assert.equal(successorDone.tasks.find(t=>t.id==='qa-member-task').createdBy,'qa-owner');
 evidence.cases.push('fresh-login-assigned-my-work-completion');

 assert.deepEqual(evidence.errors,[]);assert.deepEqual(evidence.blockedExternal,[]);
} catch(e) {
 failure=e;console.error(e.stack,evidence.errors);if(ws&&sessionId)console.error((await text().catch(()=>'' )).slice(-520));
} finally {
 if(ws?.readyState===1)await call('Browser.close',{},null).catch(()=>{});ws?.close();
 await qa?.close();await native?.close();
 console.log(JSON.stringify({output,cases:evidence.cases,errors:evidence.errors,stopped:evidence.stopped}));
}
if(failure)process.exitCode=1;
