// Local synthetic SQL only. Default: node scripts/verify-shore-case-sql.mjs
// --baseline exercises the same behavior before the forward migration (expected RED).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { installItineraryFixture, itineraryWorkspaceId } from './record-itinerary-local-fixture.mjs';
import { installTrackingBrowserMigrations, installTrackingFieldRevision } from './tracking-browser-fixture.mjs';

const file = path => readFileSync(`supabase/${path}`, 'utf8').replaceAll('\r\n', '\n');
const workspace = 'isolated-record-ui-qa';
const role = { closeTasks:false, editBusinessContent:true, manageMeetings:false, viewAllVessels:false };
const at = '2026-12-15T00:00:00.000Z', day = '2026-12-15';
const progress = (vesselId, isClosed) => ({ vesselId, status:'unchanged', isClosed, statusLogs:[],
  ...(isClosed ? { closedBy:'owner', closedDate:day } : {}) });
const source = { id:'source', vesselId:'A', kind:'engineering', referenceNo:'REF', description:'retain',
  isClosed:false, urgency:'normal', deliveryStatus:'not-delivered', statusLogs:[], events:[{id:'old'}],
  applicationDate:'2026-12-01', expectedDate:'2026-12-31', completionDate:'2026-12-12', updatedAt:at };
const linked = {...source,id:'linked',kind:'supply',linkState:'active',linkedCaseId:'case',actualDeliveryDate:'2026-12-10'};
const endpoint = {vesselId:'A',isClosed:false,updatedAt:at,expectedDate:'2026-12-20',status:'keep',
  vesselResponsibilities:[{vesselId:'A',managerUserIds:['former']}],trackingLifecycle:[]};
const seed = {
  revision:1, updatedAt:at, settings:{rolePermissions:{operator:{...role,closeTasks:true},admin:{...role,editBusinessContent:false}}},
  users:[['unassigned','operator'],['assigned','operator',['A']],['admin','admin'],['owner','owner'],
    ['ship','vessel',['A']],['inactive','operator',['A']]].map(([id,role,managedVesselIds=[]]) =>
      ({ id, name:id, role, managedVesselIds, isActive:id!=='inactive' })),
  vessels:['A','B','disabled'].map(id=>({id,name:id,isActive:id!=='disabled'})),
  trackingItems:[source,linked,{...source,id:'disabled',vesselId:'disabled'}],
  internalControlCases:[{...endpoint,id:'case',trackingItemId:'linked',reportDate:'2026-12-01',syncToTask:true,linkedTaskId:'linked-task'}],
  taskDismissals:[], agendaReports:[], notifications:[], auditLogs:[],
  tasks:[{id:'distributed', sourceMeetingId:'meeting', sourceMeetingItemId:'item', sourceType:'temporary',
    isInternalControl:false, attentionDimension:'meeting', distributeToVessels:true, vesselIds:['A','B'],
    isClosed:false, vesselProgress:[progress('A',false),progress('B',true)]},
    {...endpoint,id:'linked-task',isInternalControl:true,internalControlCaseId:'case',vesselProgress:[]}],
  meetings:[{id:'meeting',status:'追蹤中',isInternalControl:false,vessels:['A','B'],
    taskItems:[{id:'item',distributeToVessels:true,isClosed:false}],statusLogs:[]}],
};

async function install(db) {
  await db.exec('create role anon nologin;create role authenticated nologin;');
  await db.exec(file('schema.sql'));
  await installItineraryFixture(db);
  await db.query(`insert into sd_workspaces(id,legacy_key,name) values($1,$2,'Synthetic')`,[itineraryWorkspaceId,workspace]);
  for (const m of ['20260905200000_manual_itinerary_daily_reports','20260905210000_manual_itinerary_legacy_compatibility'])
    await db.exec(file(`migrations/${m}.sql`));
  // Release components and exact RPC exposure, not a rerun of the one-time release/cutover.
  const release = file('release/05_install_record_storage.sql');
  const component = release.slice(release.indexOf('-- BEGIN COMPONENT:'),release.indexOf('-- BEGIN COMPONENT: supabase/development/20260906_record_daily_morning_scheduler.sql'));
  await db.exec(component);
  const acl = release.split('\n').filter(line => /^(ALTER FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION) public\.(apply_ship_dynamics_record_patch_v1|read_ship_dynamics_task_member_v1|save_ship_dynamics_task_member_v1)\(/.test(line));
  assert.equal(acl.length,12);
  await db.exec(acl.join('\n'));
  await installTrackingBrowserMigrations(db);
  await installTrackingFieldRevision(db);
  for (const m of ['20260929090000_tracking_delivery_notes','20260929120000_tracking_delivery_close',
    '20260929180000_tracking_completion_close','20261008090000_tracking_unrelated_patch_fast_path',
    '20261009060000_record_reader_inline_bodies','20261013110000_task_unrelated_tracking_fast_path'])
    await db.exec(file(`migrations/${m}.sql`));
  const imported = await db.query('select import_ship_dynamics_records_v1($1,$2::jsonb) result',[workspace,JSON.stringify(seed)]);
  assert.equal(imported.rows[0].result.ok,true);
}

function transition(b, actor, operationId, entry='tracking') {
  const isClosed=!b.isClosed, action=isClosed?'close':'reopen';
  const n={...b,isClosed,updatedBy:actor,updatedAt:at};
  if (isClosed) {
    Object.assign(n,{closedDate:day,closedBy:actor});
    if (n.kind==='engineering') n.closureOutcome='completed';
  } else { delete n.closedDate; delete n.closedBy; }
  const snap = row => ({isClosed:row.isClosed,closedDate:row.closedDate||'',closedBy:row.closedBy||''});
  n.events=[...b.events,{id:`${operationId}:${b.id}:${action}`,operationId,action,byUserId:actor,entry,at,before:snap(b),after:snap(n)}];
  return {kind:'entity',collection:'trackingItems',entityId:b.id,expected:b,value:n};
}

async function upgrade(db,read) {
  const migration=file('migrations/20261218090000_shore_case_lifecycle.sql');
  const catalog=async()=> (await db.query(`select oid,proowner,proname,proacl::text,prosecdef,proconfig,provolatile,
    md5(replace(prosrc,chr(13)||chr(10),chr(10))) digest from pg_proc where pronamespace='public'::regnamespace
    and proname in ('ship_dynamics_tracking_validate_v1','save_ship_dynamics_task_member_v1',
    'apply_ship_dynamics_record_patch_v1','read_ship_dynamics_task_member_v1','ship_dynamics_tracking_public_v1') order by oid`)).rows;
  const verify=()=>db.transaction(async tx=>{
    await tx.exec('set transaction read only');
    return (await tx.query(file('verify_shore_case_lifecycle.sql'))).rows[0];
  });
  const before=await catalog(),snapshot=await read();
  assert.equal(before.length,5);
  assert.equal((await verify()).status,'FAIL');
  for (const name of ['ship_dynamics_tracking_validate_v1','save_ship_dynamics_task_member_v1']) {
    const def=(await db.query(`select pg_get_functiondef($1::oid) body`,[before.find(x=>x.proname===name).oid])).rows[0].body;
    await db.exec(def.replace('begin\n','begin -- drift\n'));
    await assert.rejects(db.exec(migration),/shore-case-lifecycle-predecessor-mismatch/);
    await db.exec('rollback');
    await db.exec(def);
    assert.deepEqual(await catalog(),before); // no partial installation on second-function failure
  }
  await db.exec(migration.replaceAll('\n','\r\n'));
  const installed=await catalog();
  const metadata=rows=>rows.map(({digest,...meta})=>meta);
  assert.deepEqual(metadata(installed),metadata(before));
  assert.deepEqual(installed.filter((x,i)=>x.digest!==before[i].digest).map(x=>x.proname).sort(),
    ['save_ship_dynamics_task_member_v1','ship_dynamics_tracking_validate_v1']);
  await db.exec(migration);
  assert.deepEqual(await catalog(),installed);
  assert.deepEqual(await read(),snapshot);
  const report=await verify();
  assert.equal(report.status,'PASS',JSON.stringify(report));
  console.log('PASS drift rollback, CRLF/LF reapply, OIDs/ACL, read-only verifier',report.tracking_md5,report.member_md5);
}

export async function exercise(db, baseline) {
  await install(db);
  const q = async (sql,args=[]) => (await db.query(`select ${sql} result`,args)).rows[0].result;
  const read = () => q('read_ship_dynamics_records_v1($1)',[workspace]);
  const anon = (sql,args) => db.transaction(async tx => {
    await tx.exec('set local role anon');
    return (await tx.query(`select ${sql} result`,args)).rows[0].result;
  });
  const lease = async key => {
    const lock=await q(`claim_ship_dynamics_edit_lock($1,$2,'session','QA',90)`,[workspace,key]);
    assert.equal(lock.ok,true,JSON.stringify(lock));
    return {section_key:key, locked_by:lock.locked_by, lease_version:lock.lease_version};
  };
  const guard = async actor => q('ship_dynamics_actor_guard($1::jsonb,$2)',[JSON.stringify((await read()).payload),actor]);
  const patch = async (id,actor,ops,locks,ag) => anon('apply_ship_dynamics_record_patch_v1($1,$2,$3::jsonb,$4,$5,$6::jsonb,null,$7::jsonb)',
    [workspace,id,JSON.stringify(ops),'QA',actor,JSON.stringify(ag||await guard(actor)),JSON.stringify(locks)]);
  const context = (actor='assigned') => anon(`read_ship_dynamics_task_member_v1($1,'distributed','A',$2)`,[workspace,actor]);
  const member = (id,ctx,locks,cmd,actor='assigned') => anon(`save_ship_dynamics_task_member_v1($1,$2,'distributed','A',$3::jsonb,$4::jsonb,$5,$6::jsonb,$7::jsonb)`,
    [workspace,id,JSON.stringify(cmd),JSON.stringify(ctx.expected),actor,JSON.stringify(ctx.actor_guard),JSON.stringify(locks)]);
  const deny=async (code,run)=>{
    const before=await read(),out=await run();
    assert.equal(out.ok,false,JSON.stringify(out));
    assert.equal(out.code,code);
    assert.deepEqual(await read(),before,code);
  };
  const success = async run => {
    const before=await read(), out=await run(), after=await read();
    assert.equal(out.ok,true,JSON.stringify(out));
    assert.equal(after.revision,before.revision+1);
    assert.equal((await run()).replayed,true);
    assert.deepEqual(await read(),after);
    return after.payload;
  };
  const locks = [await lease('tracking:source')];
  const shared = [await lease('task:distributed'),await lease('meeting:meeting')];
  const command = {mode:'shared',status:'unchanged',newStatusLogs:[],isClosed:true,closedDate:day};
  // Separate existing gates: unassigned with closeTasks on, and a scoped member
  // with closeTasks on but no meeting permission. Use the real settings guard.
  const oldCtx=await context();
  const byScope = () => patch('scope','unassigned',[transition(source,'unassigned','scope')],locks);
  const byMeeting = () => member('meeting-check',oldCtx,shared,command);
  await deny('tracking-vessel-denied',byScope);
  await deny('meeting-permission-denied',byMeeting);
  const changePermissions = async (id,permissions)=>{
    const base=(await read()).payload;
    const value=structuredClone(base.settings);value.rolePermissions.operator=permissions;
    const ops=[{kind:'settings',expected:base.settings,value}];
    const args=[workspace,id,JSON.stringify(ops),JSON.stringify(await guard('owner')),JSON.stringify(base)];
    return ()=>anon(`apply_ship_dynamics_record_patch_v1($1,$2,$3::jsonb,'QA','owner',$4::jsonb,ship_dynamics_authorization_guard($5::jsonb),'[]')`,args);
  };
  const legacy=await changePermissions('old',role);
  await success(legacy);
  if (!baseline) await upgrade(db,read);
  assert.equal((await legacy()).replayed,true);
  const ctx=await context();
  assert.equal(ctx.ok,true);
  const outsider=await guard('unassigned');
  assert.deepEqual(outsider.visibleVesselIds,[]);
  const close = transition(source,'unassigned','source-close');
  const result = await patch('source-close','unassigned',[close],locks,outsider);
  const last = await member('last-close',ctx,shared,command);
  assert.deepEqual([result.ok,last.ok],[true,true],`source: ${result.code}; last member: ${last.code}`);
  console.log('PASS unassigned source and scoped last member');
  const saved=await read();
  assert.deepEqual(saved.payload.trackingItems[0],close.value);
  assert.equal(saved.payload.meetings[0].taskItems[0].closedBy,'assigned');
  assert.equal((await patch('source-close','unassigned',[close],locks,outsider)).replayed,true);
  assert.equal((await member('last-close',ctx,shared,command)).replayed,true);
  assert.deepEqual(await read(),saved);
  await deny('block-conflict',()=>patch('stale','unassigned',[close],locks));
  const correction={...close,expected:close.value,value:{...close.value,closedDate:'2026-12-16'}};
  await deny('tracking-permission-denied',()=>patch('date','assigned',[correction],locks));
  const reopen=transition(close.value,'admin','reopen');
  const opened=await success(()=>patch('reopen','admin',[reopen],locks));
  assert.deepEqual(opened.trackingItems[0],reopen.value);
  const attempt=transition(reopen.value,'unassigned','probe');
  const probe=(ops,guards=locks,actor='unassigned',ag)=>patch('probe',actor,ops,guards,ag);
  await deny('authorization-conflict',()=>probe([attempt],locks,'unassigned',{...outsider,visibleVesselIds:['A']}));
  await deny('authorization-conflict',()=>probe([attempt],locks,'inactive',outsider));
  await deny('tracking-shore-only',()=>probe([transition(reopen.value,'ship','probe')],locks,'ship'));
  await deny('tracking-lock-required',()=>probe([attempt],[]));
  await deny('lock-conflict',()=>probe([attempt],[{...locks[0],locked_by:'other'}]));
  const inactiveLock=await lease('tracking:disabled');
  await deny('tracking-vessel-denied',()=>probe([transition(seed.trackingItems[2],'owner','probe')],[inactiveLock],'owner'));
  const refused='tracking-permission-denied';
  for(const mutate of [n=>n.updatedBy='other',n=>n.closedBy='other',n=>n.description='edit',n=>n.expectedDate=day,
    n=>n.deliveryStatus='delivered',n=>n.statusLogs.push({text:'edit'}),n=>n.events[0].id='changed',n=>n.events.pop(),
    (_,e)=>e.id='other',(_,e)=>e.at='other',(_,e)=>e.byUserId='owner',(_,e)=>e.entry='other',(_,e)=>e.before.isClosed=true,
    (_,e)=>e.after.closedDate='other',(_,e)=>e.extra=true,n=>n.events.push({...n.events.at(-1)})]) {
    const op={...attempt,value:structuredClone(attempt.value)};mutate(op.value,op.value.events.at(-1));
    await deny(refused,()=>probe([op]));
  }
  const invalid=structuredClone(attempt);
  invalid.value.closedDate=invalid.value.events.at(-1).after.closedDate='2026-02-30';
  await deny('tracking-invalid-close-date',()=>probe([invalid]));
  const deleted=await q(`ship_dynamics_tracking_private.apply_deletion_v1($1::jsonb,'delete','reason','unassigned',$2,'probe')`,[JSON.stringify(reopen.value),at]);
  await deny('tracking-vessel-denied',()=>probe([{...attempt,value:deleted}]));
  await deny('tracking-source-delete-forbidden',()=>probe([{...attempt,value:null}]));
  await deny('tracking-vessel-denied',()=>probe([{...attempt,value:{...reopen.value,description:'edit'}}]));
  await deny(refused,()=>probe([{...attempt,entityId:'new',expected:null,value:{...attempt.value,id:'new'}}]));
  for (const [item,action,after] of [[reopen.value,'completion',{completionDate:day}],[linked,'delivery',{deliveryStatus:'delivered',actualDeliveryDate:day}]]) {
    const op=transition(item,'assigned','probe');
    const before=Object.fromEntries(Object.keys(after).map(k=>[k,item[k]]));
    op.value.events.splice(-1,0,{...op.value.events.at(-1),id:`probe:${item.id}:${action}`,action,before,after});
    Object.assign(op.value,after);
    assert.equal(await q(`ship_dynamics_tracking_private.${action}_close_v1($1::jsonb,$2::jsonb,'assigned')`,[JSON.stringify(item),JSON.stringify(op.value)]),true);
    await deny(refused,()=>probe([op],locks,'assigned'));
  }
  console.log('PASS actor, dates, history, exact source, deletion, combined delivery/completion and CAS negatives');

  const bundle=[await lease('internal-control:case'),await lease('task:linked-task'),await lease('tracking:linked')];
  for(const entry of ['task','internal-control','tracking']) {
    const data=(await read()).payload,op=transition(data.trackingItems[1],'unassigned',entry,entry);
    const ops=[op,...['internalControlCases','tasks'].map(collection=>{
      const expected=data[collection].at(-1);
      const value={...expected,isClosed:op.value.isClosed,updatedAt:at,updatedBy:'unassigned',
        trackingLifecycle:[...expected.trackingLifecycle,op.value.events.at(-1)]};
      if (value.isClosed) Object.assign(value,{closedBy:'unassigned',closedDate:day});
      else {delete value.closedBy;delete value.closedDate;value.vesselResponsibilities=[{vesselId:'A',managerUserIds:['assigned']}];}
      return {kind:'entity',collection,entityId:value.id,expected,value};
    })];
    const forged=structuredClone(ops);forged[2].value.expectedDate=day;
    await deny(refused,()=>probe(forged,bundle));
    await deny('lock-conflict',()=>probe(ops,bundle.filter(l=>l.section_key!=='internal-control:case')));
    const after=await success(()=>patch(entry,'unassigned',ops,bundle));
    for (const {collection,value} of ops) assert.deepEqual(after[collection].find(x=>x.id===value.id),value);
  }
  console.log('PASS tracking, task, internal-control entries, exact linked endpoints and reopen handover');

  const active=await context(), reopenCmd={mode:'shared',status:'unchanged',isClosed:false};
  await deny('member-context-conflict',()=>member('stale-context',ctx,shared,reopenCmd));
  for(const actor of ['ship','admin','unassigned','inactive']) {
    const local=await context(actor);
    assert.equal(local.ok,actor==='ship'||actor==='admin');
    await deny('authorization-conflict',()=>member('forbidden',local.ok?local:active,shared,reopenCmd,actor));
  }
  await deny('lock-conflict',()=>member('no-parent',active,[shared[0]],reopenCmd));
  await deny('lock-conflict',()=>member('bad-fence',active,[shared[0],{...shared[1],lease_version:'0'}],reopenCmd));
  await deny('closed-member-readonly',()=>member('closed-date',active,shared,{...command,closedDate:'2026-12-16'}));
  await deny('invalid-member-command',()=>member('extra',active,shared,{...reopenCmd,expectedDate:day}));
  assert.equal(await q(`release_ship_dynamics_edit_lock($1,'task:distributed','session')`,[workspace]),true);
  const leaf=await lease(active.section_key);
  await deny('transition-required',()=>member('promote',active,[leaf],{...reopenCmd,mode:'leaf'}));
  assert.equal(await q(`release_ship_dynamics_task_member_lock_v1($1,$2,'session',$3)`,[workspace,leaf.section_key,leaf.lease_version]),true);
  shared[0]=await lease('task:distributed');
  const reopened=await success(()=>member('last-reopen',active,shared,reopenCmd));
  assert.equal(reopened.meetings[0].taskItems[0].isClosed,false);
  assert.equal(reopened.tasks[0].vesselProgress[0].isClosed,false);
  assert.deepEqual(reopened.tasks[0].vesselProgress[1],progress('B',true));
  assert.equal(reopened.meetings[0].status,'追蹤中');
  // Ordinary PATCH, not the scoped member API, handles a cross-vessel batch.
  const crossTask=structuredClone(reopened.tasks[0]), crossMeeting=structuredClone(reopened.meetings[0]);
  Object.assign(crossTask.vesselProgress[0],{isClosed:true,closedBy:'unassigned',closedDate:day,updatedBy:'unassigned',updatedAt:at});
  Object.assign(crossMeeting.taskItems[0],{isClosed:true,closedBy:'unassigned',closedDate:day});
  const parentOps=[['tasks',crossTask],['meetings',crossMeeting]].map(([collection,value])=>
    ({kind:'entity',entityId:value.id,collection,expected:reopened[collection][0],value}));
  await deny('lock-conflict',()=>patch('parent-missing','unassigned',parentOps,[shared[0]]));
  const batch=await success(()=>patch('batch','unassigned',parentOps,shared));
  assert.deepEqual(batch.tasks[0],crossTask);
  assert.deepEqual(batch.meetings[0],crossMeeting);
  await deny('authorization-conflict',()=>context('unassigned'));
  await success(()=>patch('batch-reopen','unassigned',parentOps.map(op=>({...op,expected:op.value,value:op.expected})),shared));
  await success(await changePermissions('restore',seed.settings.rolePermissions.operator));
  await success(()=>patch('outside-visible','unassigned',[attempt],locks));
  const eligible=await context();
  const complete=await success(()=>member('last-again',eligible,shared,command));
  const meeting=complete.meetings[0];
  await success(()=>patch('complete-meeting','owner',[{kind:'entity',collection:'meetings',entityId:meeting.id,
    expected:meeting,value:{...meeting,status:'已完成'}}],shared));
  await deny('meeting-reopen-required',async()=>member('completed',await context(),shared,reopenCmd));
  console.log('PASS scope, member edit, promotion, fenced leases, sibling preservation, meeting guards and replay');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const db=new PGlite();
  try { await exercise(db,process.argv.includes('--baseline')); }
  finally { await db.close(); }
}
