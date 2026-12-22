import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createNativeRecordQa} from './record-storage-native-qa.mjs';
import {createRecordStorageLocalQa} from './record-storage-local-qa.mjs';
import {readSql} from './record-storage-sections-fixture.mjs';
import {installMorningOracle,schedulerSql} from './record-daily-morning-local-fixture.mjs';

// No remote connection parameters. Public workspace name only inside a new disposable cluster.
const root=fs.mkdtempSync(path.join(process.env.QA_EVIDENCE_ROOT,'retention-'));
const receipt={}, native=await createNativeRecordQa(root,receipt);
const {adapter:db,a,b,observer}=native;
const w='ship-dynamics-main', migration='supabase/migrations/20261222223500_record_retention.sql';
const q=async(c,sql,args=[]) => (await c.query(sql,args)).rows[0]?.r;
const read=()=>q(observer,'select read_ship_dynamics_records_v1($1) r',[w]);
const delta=(rev,token)=>q(observer,'select read_ship_dynamics_record_delta_v1($1,$2,$3) r',[w,rev,token]);
const history=rev=>q(observer,'select read_ship_dynamics_record_history_v1($1,$2) r',[w,rev]);
const procInfo=async()=> (await db.query(`select oid::int, proname, md5(replace(prosrc,chr(13),'')) hash,proacl,prosecdef,proowner::int
 from pg_proc where proname in ('ship_dynamics_record_commit_validated_v1','read_ship_dynamics_record_delta_v1') order by proname`)).rows;
let qa;
try {
  qa=await createRecordStorageLocalQa({internalControl:true,hmr:false,databaseFactory:async()=>db});
  await installMorningOracle(db); await db.exec(readSql(schedulerSql));
  for(const file of ['supabase/migrations/20260904161000_appdata_compact_ack_receipts.sql','supabase/migrations/20260817143000_data_management_storage.sql','supabase/migrations/20260818154500_data_management_prune_batch_limit.sql','supabase/normalized-legacy-cutover.sql','supabase/development/20260911_legacy_report_workspace_binding.sql','supabase/development/20260911_business_quiescence.sql','supabase/development/20260911_paused_record_legacy_transfer.sql','supabase/development/20260911_source_authority_publication.sql','supabase/development/20260912_browser_source_authority.sql','supabase/development/20260914_source_authority_roundtrip.sql']) await db.exec(readSql(file));
  const data=(await qa.read()).payload;
  data.agendaReports=[{id:'report',kind:'daily-morning',snapshot:{text:'frozen morning'}}];
  data.tasks.push({id:'report-task',vesselProgress:[{note:'keep'}]});
  data.notifications=Array.from({length:500},(_,i)=>({id:'note-'+i,message:'synthetic'}));
  assert.ok((await q(db,'select import_ship_dynamics_records_v1($1,$2) r',[w,JSON.stringify(data)])).ok);
  await db.exec(`update public.sd_workspaces set legacy_key='ship-dynamics-main' where legacy_key='isolated-record-ui-qa';
    insert into ship_dynamics_quiescence_private.workspaces select legacy_key,id,gen_random_uuid() from sd_workspaces where legacy_key='ship-dynamics-main';
    insert into ship_dynamics_quiescence_private.transitions select workspace_key,transition_id,'resumed','{}' from ship_dynamics_quiescence_private.workspaces;
    insert into ship_dynamics_authority_private.current_v1 select workspace_key,workspace_id,2,'records-v1',gen_random_uuid(),transition_id,'resumed' from ship_dynamics_quiescence_private.workspaces;`);
  const authority=await q(db,'select read_ship_dynamics_browser_authority_v1($1) r',[w]);
  assert.equal(authority.source,'records-v1'); assert.ok(authority.admitted);
  const release=readSql('supabase/release/05_install_record_storage.sql').split('\n').filter(line=>
    /^(ALTER FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION) public\.read_ship_dynamics_record_delta_v1\(/.test(line));
  assert.equal(release.length,4); await db.exec(release.join('\n'));
  const prior=await procInfo();
  const {buildCloudBlockPatch}=await qa.loadModule('/src/cloudBlockPatch.ts');
  const {withAudit}=await qa.loadModule('/src/utils.ts');
  const claim=async(id,actor)=>assert.ok((await q(observer,'select claim_ship_dynamics_edit_lock($1,$2,$3,$4,120) r',[w,'vessel:'+id,'edit-'+actor,actor])).ok);
  await claim('qa-v1','qa-operator'); await claim('qa-v2','qa-owner');
  const make=(base,id,actor,op)=>{
    let next=structuredClone(base.payload); next.vessels.find(v=>v.id===id).note.recentDynamics=op;
    next=withAudit(next,next.users.find(u=>u.id===actor),'快速更新船舶','vessel',id,'retention QA');
    return [w,op,JSON.stringify(buildCloudBlockPatch(base.payload,next)),base.payload.users.find(u=>u.id===actor).name,actor,
      JSON.stringify(base.payload),JSON.stringify([{section_key:'vessel:'+id,locked_by:'edit-'+actor}])];
  };
  const issue=(c,args)=>q(c,`select apply_ship_dynamics_record_patch_v1($1,$2,$3::jsonb,$4,$5,ship_dynamics_actor_guard($6::jsonb,$5),ship_dynamics_authorization_guard($6::jsonb),$7::jsonb) r`,args);
  const initial=await delta(null,null), first=make(initial,'qa-v2','qa-owner','before-install');
  assert.ok((await issue(a,first)).ok);
  const legacyDelta=await delta(1,initial.payload_token);assert.equal(legacyDelta.status,'delta');
  const formalBefore=await qa.itinerarySnapshot();
  const trialRequest=make(await read(),'qa-v2','qa-owner','same-save');
  // Compare the identical full save from the same head, rolled back each time.
  const trial=async()=>{
    const times=[];let bytes;
    for(let i=0;i<7;i++){
      await a.query('begin');
      try {
        const start=performance.now(), ack=await issue(a,trialRequest);
        times.push(performance.now()-start);assert.ok(ack.ok&&!ack.replayed);
        bytes=await q(a,`select pg_column_size(root)+pg_column_size(orders) r from ship_dynamics_record_read_bases where workspace_key=$1 and revision=2`,[w]);
      }finally{await a.query('rollback');}
    }
    return {bytes,medianMs:+times.sort((a,b)=>a-b)[3].toFixed(2)};
  };
  const oldTrial=await trial();
  const readonly=async file=>{
    await db.exec('begin read only');
    try{return (await db.query(readSql('supabase/verification/'+file+'.sql'))).rows;}
    finally{await db.exec('rollback');}
  };
  const preflight=await readonly('record_retention_preflight');
  assert.equal(preflight.length,6); assert.ok(preflight.every(row=>row.passed),JSON.stringify(preflight[0]));
  await db.exec(readSql(migration)); await db.exec(readSql(migration));
  const valid=async()=>(await readonly('record_retention_readback'))[0];
  assert.equal((await valid()).passed,true,JSON.stringify(await valid()));
  for(const role of ['anon','authenticated','service_role']){
    assert.equal(await q(db,`select has_function_privilege($1,'ship_dynamics_authority_private.record_retention_v1(bigint,boolean)','execute') r`,[role]),false);
  }
  assert.deepEqual((await procInfo()).map(({hash,...x})=>x),prior.map(({hash,...x})=>x));
  assert.deepEqual(await delta(1,initial.payload_token),legacyDelta);
  const newTrial=await trial();assert.ok(newTrial.bytes<oldTrial.bytes);console.log('same save (local only)',{oldTrial,newTrial});
  const base=await delta(null,null), ra=make(base,'qa-v1','qa-operator','edit-a'), rb=make(base,'qa-v2','qa-owner','edit-b');
  const [ackA,ackB]=await Promise.all([issue(a,ra),issue(b,rb)]);
  assert.ok(ackA.ok&&ackB.ok,JSON.stringify([ackA,ackB]));
  const bytes=(await db.query(`select revision,pg_column_size(root)+pg_column_size(orders) size,orders='null'::jsonb shared from ship_dynamics_record_read_bases where workspace_key=$1 order by revision`,[w])).rows;
  console.log('same fixture, base storage',bytes);assert.ok(bytes[1].shared && bytes[2].shared,'new saves must share duplicate metadata');
  const live=await read(); assert.equal(live.revision,4);
  assert.equal((await issue(a,make(base,'qa-v1','qa-operator','stale-same-vessel'))).code,'block-conflict');
  assert.deepEqual(await read(),live);
  assert.deepEqual(live.payload.vessels.map(v=>v.note.recentDynamics).sort(),['edit-a','edit-b']);
  const d=await delta(2,base.payload_token); assert.equal(d.status,'delta');
  const restored=structuredClone(base.payload);Object.assign(restored,d.root.set);
  for(const key of d.root.deleted) delete restored[key];
  for(const change of d.collections){
    const map=new Map(restored[change.collection].map(x=>[x.id,x]));
    for(const key of change.deleted) map.delete(key);
    for(const row of change.upserts) map.set(row.id,row);
    restored[change.collection]=(change.order||[...map.keys()]).map(id=>map.get(id));
  }
  assert.deepEqual(restored,live.payload);
  assert.deepEqual((await delta(2,'wrong token')).payload,live.payload);
  const worker=(apply,epoch=2,c=db)=>q(c,'select ship_dynamics_authority_private.record_retention_v1($1,$2) r',[epoch,apply]);
  assert.equal((await worker(true,1)).state,'inactive');
  assert.equal((await worker(false)).versions,0);
  const tables=['ship_dynamics_record_workspaces','ship_dynamics_record_collections','ship_dynamics_records',
    'ship_dynamics_record_history','ship_dynamics_record_receipts','ship_dynamics_record_task_progress',
    'ship_dynamics_record_task_progress_history','ship_dynamics_app_state','ship_dynamics_app_revisions'];
  const frozen=async()=>{
    const out=[];
    for(const t of tables) out.push(await q(observer,`select jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text) r from public.${t} x`));
    return out;
  };
  const ledger=()=>q(observer,`select jsonb_build_array((select jsonb_agg(t order by workspace_key,revision) from ship_dynamics_record_versions t),
    (select jsonb_agg(t order by workspace_key,revision) from ship_dynamics_record_read_bases t)) r`);
  await db.exec(`update public.ship_dynamics_record_versions set updated_at=now()-interval '96 hours' where workspace_key='ship-dynamics-main' and revision<4`);
  const before=await frozen(), keep=await history(3), current=await history(4), technical=await ledger();
  assert.equal(keep.status,'snapshot'); assert.deepEqual(current.payload,live.payload);
  const preview=await worker(false);
  assert.deepEqual(preview,{state:'preview',head:4,keepFrom:3,versions:2,bases:2});
  assert.deepEqual(await ledger(),technical);
  await a.query('begin');
  try {
    const concurrent=make(live,'qa-v2','qa-owner','in-flight');assert.ok((await issue(a,concurrent)).ok);
    assert.equal((await worker(true)).state,'busy'); assert.deepEqual(await read(),live);
  } finally {await a.query('rollback');}
  await b.query('begin');
  try {
    await b.query(`select pg_advisory_xact_lock(hashtext('record-maintenance-v1'),0)`);
    assert.equal((await worker(true)).state,'busy');
  } finally {await b.query('rollback');}
  await db.exec('begin');
  try {
    await db.exec("update ship_dynamics_quiescence_private.transitions set state='paused'");
    assert.equal((await worker(true)).state,'inactive');
  } finally {await db.exec('rollback');}
  await db.exec(`create function public.qa_late_failure() returns trigger language plpgsql as $$ begin raise exception 'qa-retention-late'; end $$;
    create trigger qa_late before delete on public.ship_dynamics_record_versions for each row execute function public.qa_late_failure()`);
  await assert.rejects(worker(true),/qa-retention-late/);assert.deepEqual(await ledger(),technical);
  await db.exec('drop trigger qa_late on public.ship_dynamics_record_versions');
  const ownerDelete=()=>q(observer,`select prune_ship_dynamics_record_revision_history_v1($1,'qa-owner','10000000-0000-0000-0000-000000000021','[1,2,3,4]','[2]') r`,[w]);
  const pruned=await ownerDelete(); assert.ok(pruned.ok,JSON.stringify(pruned));
  assert.deepEqual((await delta(2,base.payload_token)).payload,live.payload,'manual prune before base expires');
  assert.equal((await worker(false)).bases,2);
  await db.exec('begin');
  try {
    assert.deepEqual(await worker(true),{...preview,state:'applied',versions:1});
    assert.equal((await worker(true,2,b)).state,'busy');
    await a.query(`begin; set local lock_timeout='350ms'`);
    try { assert.ok((await issue(a,make(live,'qa-v1','qa-operator','while-pruning'))).ok); }
    finally { await a.query('rollback'); }
    await db.exec('commit');
  } catch(e) {await db.exec('rollback');throw e;}
  const stale=await q(db,`select prune_ship_dynamics_record_revision_history_v1($1,'qa-owner','10000000-0000-0000-0000-000000000022','[1,3,4]','[3]') r`,[w]);
  assert.equal(stale.error,'REVISION_SET_CHANGED');
  assert.equal((await worker(true)).bases,0); assert.equal((await history(1)).status,'missing');
  assert.deepEqual(await history(3),keep);assert.deepEqual(await history(4),current);
  assert.deepEqual((await delta(1,initial.payload_token)).payload,live.payload);assert.deepEqual(await ownerDelete(),pruned);
  assert.deepEqual(await read(),live);assert.deepEqual(await qa.itinerarySnapshot(),formalBefore);
  assert.equal((await issue(b,rb)).replayed,true);assert.equal((await issue(a,first)).replayed,true);
  const clash=[...ra];clash[3]='different';assert.equal((await issue(a,clash)).code,'operation-id-mismatch');
  assert.deepEqual(await frozen(),before);
  assert.deepEqual((await ledger()).map(rows=>rows.filter(x=>x.workspace_key!==w)),technical.map(rows=>rows.filter(x=>x.workspace_key!==w)));
  console.log('PASS: parallel ACKs, shared delta reconstruction, manual prune, cold recovery, replay, conflict, pause, concurrent writes, late rollback and frozen business ledgers');
  const script=name=>readSql('supabase/deployment/'+name+'.sql');
  await db.exec('begin');
  try {
    // More than one batch. Only synthetic versions inside this rollback scope.
    await db.exec(`insert into ship_dynamics_record_versions select workspace_key,i,root,orders,now()-interval '120 hours'
      from ship_dynamics_record_versions cross join generate_series(5,64)i where workspace_key='ship-dynamics-main' and revision=4;
      update ship_dynamics_record_versions set updated_at=now()-interval '120 hours' where workspace_key='ship-dynamics-main' and revision=4;
      update ship_dynamics_record_workspaces set revision=64 where workspace_key='ship-dynamics-main'`);
    assert.deepEqual((await runBatches()).map(x=>x.versions),[25,25,11,0]);
  } finally {await db.exec('rollback');}
  async function runBatches(){return [await worker(true),await worker(true),await worker(true),await worker(true)];}
  assert.deepEqual(await read(),live);
  await db.exec('begin read only');
  try {
    const compression=(await db.query(script('record-receipt-compression'))).rows;
    assert.ok(compression.some(row=>row.kind==='save'));assert.ok(compression.some(row=>row.kind==='manual_prune'));
  }finally{await db.exec('rollback');}
  console.log('PASS bounded batches, repeat + receipt measurement');
  // Windows QA has no pg_cron. The real installer must reject it, then exercise ONLY
  // the catalog/command contract against local SQL tables, never claim a scheduler ran.
  const enable=script('record-retention-enable'),stop=script('record-retention-stop');
  await assert.rejects(db.exec(enable),/retention-no-existing-cron/);await db.exec('rollback');
  await db.exec(`create schema cron;set cron.timezone='GMT';
    create table cron.job(jobid bigserial primary key,jobname text unique,schedule text,command text,username text default current_user,
      database text default current_database(),active boolean default true);
    create function cron.schedule(text,text,text) returns bigint language sql as $$ insert into cron.job(jobname,schedule,command) values($1,$2,$3) returning jobid $$;
    create function cron.unschedule(bigint) returns boolean language sql as $$ delete from cron.job where jobid=$1 returning true $$;
    select cron.schedule('untouched','0 2 * * *','select 1;');`);
  const catalogOnly=sql=>sql.replace("not exists(select 1 from pg_extension where extname='pg_cron')",'false');
  const jobs=async()=>Number((await readonly('record_retention_cron_readback'))[0].verified_active);
  await db.exec(catalogOnly(enable));await db.exec(catalogOnly(enable));assert.equal(await jobs(),1);
  const command=await q(db,`select command r from cron.job where jobname<>'untouched'`);
  assert.equal((await observer.query(command))[1].rows[0].record_retention_v1.versions,0);
  await assert.rejects(db.exec(script('record-retention-revert')),/retention-stop-job-first/);await db.exec('rollback');
  await db.exec(catalogOnly(stop));await db.exec(catalogOnly(stop));assert.equal(await jobs(),0);
  assert.deepEqual((await db.query('select jobname from cron.job')).rows,[{jobname:'untouched'}]);
  await db.exec(script('record-retention-revert'));assert.equal((await procInfo())[1].hash,prior[1].hash);
  assert.equal((await delta(3,await q(db,'select token r from ship_dynamics_record_read_bases where workspace_key=$1 and revision=3',[w]))).status,'delta');
  assert.ok((await issue(a,make(live,'qa-v2','qa-owner','reverted-writer'))).ok);
  assert.equal(await q(db,`select jsonb_typeof(orders) r from ship_dynamics_record_read_bases where workspace_key=$1 and revision=4`,[w]),'object');
  await db.exec(readSql(migration));assert.ok((await valid()).passed);
  console.log('PASS preflight, private ACLs, readback, install + revert + reapply, local cron catalog contract only; NOT hosted cron');
} finally {
  await qa?.close(); await native.close();
  console.log('private PG stopped',receipt.stopped,'port closed',receipt.portClosed);
}
