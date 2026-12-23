import assert from 'node:assert/strict';
import {createServer} from 'vite';
const vite=await createServer({server:{middlewareMode:true},logLevel:'silent'}),cases=[];
try{
 const {createInitialData}=await vite.ssrLoadModule('/src/data/seed.ts');
 const {applyVesselManagerHandover,changedVesselTeams,vesselResponsibilityIncludes,retainedVesselResponsibilities}=await vite.ssrLoadModule('/src/vesselManagerHandover.ts');

 // Use normalized bootstrap fixtures from the native runner via a minimal semantic graph.
 const d=createInitialData(),a={...d.users[0],id:'a',role:'operator',isActive:true,managedVesselIds:['s1','s2']},b={...a,id:'b',managedVesselIds:[]},c={...a,id:'c',managedVesselIds:[]};
 d.users=[a,b,c];d.vessels=['s1','s2'].map(id=>({...structuredClone(d.vessels[0]),id,isActive:true,assignedUserIds:['a'],delegateManagers:[]}));d.tasks=[{id:'t',vesselId:'s1',vesselIds:['s1','s2'],ownerUserIds:['a','c'],isClosed:false,statusLogs:[{id:'history',byUserId:'a'}]}];d.internalControlCases=[];d.meetings=[];
 const change=(base,ids)=>{const next=structuredClone(base);next.vessels[0].assignedUserIds=ids;next.users.forEach(u=>u.managedVesselIds=[...u.managedVesselIds.filter(id=>id!=='s1'),...(ids.includes(u.id)?['s1']:[])]);return next;};
 const check=(id,fn)=>{fn();cases.push({caseId:id,layer:'runtime-domain',status:'PASS'});};
 check('VH-REACTIVATE-ONLY-EXPLICIT-ASSIGNMENT',()=>{
  const old=structuredClone(d);Object.assign(old.users[1],{isActive:false,managedVesselIds:['s1']});
  old.internalControlCases=[{id:'open',vesselId:'s1',isClosed:false},{id:'closed',vesselId:'s1',isClosed:true}];
  const flip=structuredClone(old);flip.users[1].isActive=true;assert.deepEqual(changedVesselTeams(old,flip),[]);
  const next=change(old,['a','b']);next.users[1].isActive=true;
  assert.deepEqual(applyVesselManagerHandover(old,next),['s1']);
  assert.deepEqual(next.tasks[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['a','b']},{vesselId:'s2',managerUserIds:['a']}]);
  assert.deepEqual(next.internalControlCases[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['a','b']}]);
  assert.deepEqual(next.internalControlCases[1],old.internalControlCases[1]);
  assert.deepEqual(next.tasks[0].ownerUserIds,old.tasks[0].ownerUserIds);assert.deepEqual(next.tasks[0].statusLogs,old.tasks[0].statusLogs);
 });
 check('VH-NEW-ACCOUNT-WITH-ASSIGNMENT',()=>{
  const old=change(d,['b']);applyVesselManagerHandover(d,old);
  old.internalControlCases=[{id:'ic',vesselId:'s1',isClosed:false},{id:'history',vesselId:'s1',isClosed:true}];
  const next=structuredClone(old);next.users.push({...c,id:'new',managedVesselIds:['s1']});next.vessels[0].assignedUserIds.push('new');
  assert.deepEqual(applyVesselManagerHandover(old,next),['s1']);
  assert.deepEqual(next.tasks[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['b','new']},{vesselId:'s2',managerUserIds:['a']}]);
  assert.deepEqual(next.internalControlCases[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['b','new']}]);
  assert.deepEqual(next.internalControlCases[1],old.internalControlCases[1]);
  assert.deepEqual(next.tasks[0].ownerUserIds,old.tasks[0].ownerUserIds);assert.deepEqual(next.tasks[0].statusLogs,old.tasks[0].statusLogs);
  assert.equal(vesselResponsibilityIncludes(old.tasks[0],next.vessels[0],next.users.at(-1)),true,'already assigned new manager sees older stale open work');
 });
 check('VH-MULTI-TEAM',()=>{const n=change(d,['b','c']);applyVesselManagerHandover(d,n);assert.deepEqual(n.tasks[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['b','c']},{vesselId:'s2',managerUserIds:['a']}]);assert.deepEqual(n.tasks[0].ownerUserIds,['a','c']);assert.deepEqual(n.tasks[0].statusLogs,d.tasks[0].statusLogs);});
 check('VH-EMPTY-PRESERVED',()=>{const n=change(d,[]);assert.deepEqual(applyVesselManagerHandover(d,n),[]);assert.deepEqual(n.tasks,d.tasks);});
 check('VH-NO-VIEW-MUTATION',()=>{const before=JSON.stringify(d);vesselResponsibilityIncludes(d.tasks[0],d.vessels[0],a);retainedVesselResponsibilities(undefined);assert.equal(JSON.stringify(d),before);});
 check('VH-DELEGATE-NOT-PERMANENT',()=>{const n=structuredClone(d);n.vessels[0].delegateManagers=[{userId:'b',isActive:true}];assert.deepEqual(changedVesselTeams(d,n),[]);});
 check('VH-LIFECYCLE-NOT-HANDOVER',()=>{for(const fn of [n=>n.vessels[0].isActive=false,n=>n.users[0].isActive=false]){const n=change(d,['b']);fn(n);assert.deepEqual(changedVesselTeams(d,n),[]);}});
 const {taskToInternalControlCase}=await vite.ssrLoadModule('/src/internalControlWorkflow.ts');
 check('VH-LINKED-SAVE-RETAINS',()=>{const existing={id:'case',vesselResponsibilities:[{vesselId:'s1',managerUserIds:['a']}]};const t={...d.tasks[0],category:'維修',categories:['維修'],departments:[],reportDate:'2026-09-11',createdAt:'2026-09-11T00:00:00Z'};assert.deepEqual(taskToInternalControlCase(t,existing,{actorId:'b',at:'2026-09-11T00:00:00Z'}).vesselResponsibilities,existing.vesselResponsibilities);});
 const m=await vite.ssrLoadModule('/src/vesselManagerHandover.ts');
 check('VH-RETAINED-CONTACT-NOT-NEW-AUTHORITY',()=>{const row={ownerUserIds:['a'],vesselResponsibilities:[{vesselId:'s1',managerUserIds:['b']}]};assert.equal(m.canRetainVesselCommonContact(row,'a',['a'],{...a,managedVesselIds:[]}),true);assert.equal(m.canRetainVesselCommonContact(row,'b',['a'],b),false);assert.equal(m.canRetainVesselCommonContact(row,'a',['a'],{...a,isActive:false}),false);assert.equal(m.canRetainVesselCommonContact(undefined,'a',['a'],a),false);});
 check('VH-EMPTY-THEN-ASSIGN',()=>{const n=change(d,['b']);applyVesselManagerHandover(d,n);const empty=change(n,[]);applyVesselManagerHandover(n,empty);const assigned=change(empty,['c']);applyVesselManagerHandover(empty,assigned);assert.equal(vesselResponsibilityIncludes(assigned.tasks[0],assigned.vessels[0],assigned.users[2]),true);});
 check('VH-COMPLETED-SOURCE',()=>{const base=structuredClone(d);base.tasks[0].sourceMeetingId='m';base.meetings=[{id:'m',vessels:['s1','s2'],status:'已完成'}];const n=change(base,['b']);applyVesselManagerHandover(base,n);assert.deepEqual(n.tasks,base.tasks);assert.deepEqual(n.meetings,base.meetings);});
 for(const scopeMode of ['all','types']){
  check('VH-MEETING-LEGACY-SCOPE-'+scopeMode,()=>{const base=structuredClone(d);base.vessels[1].shipType='other-fixture-type';base.meetings=[{id:'legacy-scope',vessels:[],vesselScopeMode:scopeMode,vesselTypeScopes:[base.vessels[0].shipType],status:'追蹤中',trackingUserIds:['a','c'],statusLogs:[{id:'old',by:'a'}]}];const n=change(base,['b']);assert.ok(m.handoverReadTargets(base,['s1']).some(t=>t.collection==='meetings'&&t.id==='legacy-scope'),'legacy scope discovered before full graph load');applyVesselManagerHandover(base,n);assert.deepEqual(n.meetings[0].vesselResponsibilities,scopeMode==='all'?[{vesselId:'s1',managerUserIds:['b']},{vesselId:'s2',managerUserIds:['a']}]:[{vesselId:'s1',managerUserIds:['b']}]);const row=structuredClone(n.meetings[0]);delete row.vesselResponsibilities;assert.deepEqual(row,base.meetings[0],'scope metadata/history/contacts unchanged');});
  check('VH-MEETING-SAVED-SCOPE-WINS-'+scopeMode,()=>{const base=structuredClone(d);base.meetings=[{id:'frozen-scope',vessels:['s2'],vesselScopeMode:scopeMode,vesselTypeScopes:[base.vessels[0].shipType],status:'追蹤中'}];const n=change(base,['b']);assert.equal(m.handoverReadTargets(base,['s1']).some(t=>t.id==='frozen-scope'),false);applyVesselManagerHandover(base,n);assert.deepEqual(n.meetings,base.meetings,'all/types must not expand a persisted scope');});
 }
 check('VH-REOPEN-SELECTED-MEMBER-ONLY',()=>{const old=structuredClone(d);old.tasks[0]={...old.tasks[0],sourceMeetingId:'m',distributeToVessels:true,vesselProgress:['s1','s2'].map(vesselId=>({vesselId,isClosed:true,statusLogs:[]})),vesselResponsibilities:['s1','s2'].map(vesselId=>({vesselId,managerUserIds:['a']}))};const n=change(old,['b']);n.tasks[0].vesselProgress[0].isClosed=false;m.rebindReopenedVesselResponsibilities(old,n);assert.deepEqual(n.tasks[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['b']},{vesselId:'s2',managerUserIds:['a']}]);assert.deepEqual(n.tasks[0].vesselProgress[1],old.tasks[0].vesselProgress[1]);assert.deepEqual(n.tasks[0].ownerUserIds,old.tasks[0].ownerUserIds);});
 check('VH-REOPEN-MEETING-NOT-CHILD',()=>{const old=structuredClone(d);old.meetings=[{id:'m',status:'已完成',vessels:['s1','s2'],vesselResponsibilities:['s1','s2'].map(vesselId=>({vesselId,managerUserIds:['a']}))}];old.tasks[0].isClosed=true;old.tasks[0].sourceMeetingId='m';const n=change(old,['b']);n.meetings[0].status='追蹤中';m.rebindReopenedVesselResponsibilities(old,n);assert.deepEqual(n.tasks,old.tasks);assert.deepEqual(n.meetings[0].vesselResponsibilities,[{vesselId:'s1',managerUserIds:['b']},{vesselId:'s2',managerUserIds:['a']}]);});
 check('VH-HANDOVER-PERSONAL-DISMISSALS',()=>{for(const ids of [['b'],['b','c'],['c']]){const old=structuredClone(d);old.taskDismissals=['a','b','c'].map(userId=>({id:userId,userId,itemKind:'task',itemId:'t',dismissedBy:userId,dismissedAt:'2026-09-11'}));const n=change(old,ids);applyVesselManagerHandover(old,n);assert.deepEqual(n.taskDismissals,old.taskDismissals);assert.deepEqual(n.tasks[0].ownerUserIds,old.tasks[0].ownerUserIds);}});
 const {taskInternalControlCreationLockKeys}=await vite.ssrLoadModule('/src/collaborationLockPlan.ts');
 check('VH-PROJECTED-CASE-CREATION-LEASE',()=>{const task={id:'old-task',isInternalControl:true,internalControlCaseId:'internal-old-task'},base={tasks:[task],internalControlCases:[{id:'internal-old-task',linkedTaskId:task.id}]};assert.deepEqual(taskInternalControlCreationLockKeys(base,task,false,true),['internal-control-create:old-task']);assert.deepEqual(taskInternalControlCreationLockKeys(base,task,false),[],'legacy persisted snapshot keeps original lock plan');assert.deepEqual(taskInternalControlCreationLockKeys(base,task,true,true),[],'meeting source is not ordinary internal-case creation');assert.deepEqual(taskInternalControlCreationLockKeys(base,{...task,isInternalControl:false},false,true),[]);});
 console.log(JSON.stringify({status:'PASS',cases}));
}finally{await vite.close();}
