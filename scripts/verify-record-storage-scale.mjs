import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createNativeRecordQa } from './record-storage-native-qa.mjs';
import { publishOriginalStats, readSql, statsPatch } from './record-storage-sections-fixture.mjs';

// Real, disposable local PG only. Independent of the workstation's PG variables.
const install = 'supabase/migrations/20261222205500_record_storage_light_reads.sql';
const check = 'supabase/verification/record_storage_light_reads_readback.sql';
const receipt = {}, root = fs.mkdtempSync(path.join(process.env.QA_EVIDENCE_ROOT,'stats-scale-'));
const native = await createNativeRecordQa(root, receipt);
const db = native.adapter, workspace = 'qa-stats', owner = 'qa-owner';
const query = async (sql, args=[]) => (await db.query(sql, args)).rows;
const one = async (sql, args) => (await query(sql, args))[0];
const part = async (section, actor=owner, key=workspace) => (await one(
  'select get_ship_dynamics_record_storage_stats_part_v1($1,$2,$3) data',[key,actor,section])).data;
const measured = async fn => { const start=performance.now(), data=await fn(); return {data,ms:Math.round(performance.now()-start)}; };
const body = async name => (await one(`select md5(replace(prosrc,chr(13),'')) digest from pg_proc where oid=to_regprocedure($1)`,[name])).digest;
const prune = 'public.prune_ship_dynamics_record_revision_history_v1(text,text,uuid,jsonb,jsonb)';
const verify = async () => {
  await db.exec('begin read only');
  try { return (await one(readSql(check))).passed; } finally { await db.exec('rollback'); }
};
const sample = async (s,budget) => {
  await db.exec(`begin read only; set local role anon; set local statement_timeout=${budget}`);
  try { return await measured(()=>part(s)); } finally { await db.exec('rollback'); }
};
try {
  await db.exec('create role anon nologin; create role authenticated nologin;');
  for (const file of ['schema.sql','development/20260906_appdata_record_store.sql','development/20260906_appdata_record_delta.sql',
    'migrations/20260817143000_data_management_storage.sql','migrations/20260818003000_data_management_storage_timeout_fix.sql',
    'migrations/20260818154500_data_management_prune_batch_limit.sql','development/20260906_appdata_record_data_management.sql']) {
    await db.exec(readSql('supabase/'+file));
  }
  await publishOriginalStats(db);
  await db.exec(readSql(statsPatch));
  const originalPrune = await body(prune);
  const payload={revision:1,updatedAt:'2026-12-22T00:00:00Z',users:[{id:owner,name:'local only',role:'owner',isActive:true}],
   settings:{tz:'UTC+8', daily:true}, unknownRoot:'短', meetings:[], notifications:[{id:'n',message:'msg'}],
   auditLogs:[],tasks:Array.from({length:225},(_,i)=>({id:'t'+i,description:'測試'+i, vesselProgress:[{m:1},{m:2},{m:3}]})),agendaReports:[]};
  assert.ok((await one('select import_ship_dynamics_records_v1($1,$2) x',[workspace,JSON.stringify(payload)])).x.ok);
  await db.exec(`insert into ship_dynamics_records(workspace_key,collection,entity_id,value,revision)
    select 'qa-stats','auditLogs','log'||n,jsonb_build_object('id','log'||n,'action','保存'||n,'detail',repeat('qa',180)),1 from generate_series(1,12000)n
    union all select 'qa-stats','agendaReports','rep'||n,jsonb_build_object('id','rep'||n,'kind','daily-morning','title','早會'||n,'snapshot',jsonb_build_object('nested',repeat('測試',45000))),1 from generate_series(1,85)n;
    update ship_dynamics_record_collections c set ids=(select jsonb_agg(entity_id order by entity_id) from ship_dynamics_records r where r.workspace_key=c.workspace_key and r.collection=c.collection) where c.collection in ('auditLogs','agendaReports');
    update ship_dynamics_record_versions set orders=(select jsonb_object_agg(collection,ids) from ship_dynamics_record_collections);
    insert into ship_dynamics_record_versions select workspace_key,n,jsonb_set(root,'{revision}',to_jsonb(n)),orders,updated_at+n*interval '1 minute' from ship_dynamics_record_versions cross join generate_series(2,1200)n;
    update ship_dynamics_record_workspaces set revision=1200, root=jsonb_set(root,'{revision}','1200');
    insert into ship_dynamics_record_history(workspace_key,collection,entity_id,valid_from_revision,valid_to_revision,value)
    select 'qa-stats','auditLogs','log'||n,k,k+1,jsonb_build_object('id','log'||n,'action','修改'||n,'detail',repeat('old',100)) from generate_series(1,12000)n cross join generate_series(1,3)k;
    update ship_dynamics_records set revision=4 where collection='auditLogs';
    insert into ship_dynamics_record_task_progress_history
      select workspace_key,task_id,entry_id,'{"x":"different previous body"}',1,12
      from ship_dynamics_record_task_progress where task_id='t1';
    update ship_dynamics_record_task_progress set revision=12 where task_id='t1';
    insert into ship_dynamics_record_history(workspace_key,collection,entity_id,valid_from_revision,valid_to_revision,value,task_progress_meta)
      values ('qa-stats','tasks','gap',32,34,'{"id":"gap"}','{"kind":"array","ids":["missing"]}');
    delete from ship_dynamics_record_versions where revision in (32,33);
    analyze;`);
  const original={}, budgets={};
  for (const s of ['items','history']) {
    original[s]=await sample(s,8000);
    budgets[s]=Math.floor(original[s].ms*0.60);
    await assert.rejects(sample(s,budgets[s]),e=>e.code==='57014' && /statement timeout/.test(e.message));
    console.log('predecessor',s,original[s].ms,'ms; SQLSTATE 57014 at',budgets[s],'ms');
  }
  assert.equal((await sample('overview',Math.min(...Object.values(budgets)))).data.ok,true);
  assert.equal(original.items.data.items.length,12312);assert.equal(original.history.data.revisions.length,1198);
  if(fs.existsSync(install)) {
    assert.equal(await verify(),false);
    await db.exec(readSql(install));
    assert.equal(await verify(),true);
    await db.exec(readSql(install).replaceAll('\n','\r\n'));
    assert.equal(await verify(),true);
  }
  for (const s of ['items','history']) {
    const {data,ms}=await sample(s,budgets[s]);
    console.log('candidate',s,ms,'ms',data.items?.length??data.revisions.length,'rows');
    delete data.generatedAt;delete original[s].data.generatedAt;
    const {isDeepStrictEqual}=await import('node:util');
    for(const k of new Set([...Object.keys(data),...Object.keys(original[s].data)])) {
      const old=original[s].data[k], current=data[k];
      if(Array.isArray(old)) {assert.equal(current.length,old.length,k);const changed=old.findIndex((x,i)=>!isDeepStrictEqual(x,current[i]));
        if(changed>=0)assert.deepEqual(current[changed],old[changed],k+' '+changed);
      }else assert.deepEqual(current,old,k);
    }
  }
  assert.equal(await body(prune),originalPrune);
  const overview=await part('overview');
  assert.equal(overview.physicalGroups.reduce((s,r)=>s+r.bytes,0),overview.appDatabasePhysicalBytes);
  assert.ok(overview.physicalGroups.find(x=>x.key==='versions').bytes>0);
  for (const s of ['overview','items','history']) assert.equal((await part(s,'unknown')).error,'FORBIDDEN');
  await db.exec(`begin; update ship_dynamics_record_task_progress_history set valid_to_revision=11`);
  assert.equal((await part('items')).ok,true);
  await assert.rejects(part('history'),/record-progress-incomplete/);await db.exec('rollback');
  // Compare the original full read for actual short, toasted, nested and variable-tail JSONB.
  const key='qa-reports';
  const report={id:'report-a',kind:'daily-morning',title:'早會',snapshot:{vessels:[{id:'ship'}],opaque:'x'.repeat(12000)}};
  const input={revision:1,updatedAt:payload.updatedAt,users:payload.users,settings:{mode:'QA'},agendaReports:[report],tasks:[
    {id:'1'}, {id:'2',vesselProgress:[]}, {id:'3',vesselProgress:null}, {id:'4',vesselProgress:[{x:2},null]}],
    notifications:Array.from({length:32},(_,i)=>({id:'n'+i,title:'x'.repeat(72+i)})),meetings:[{id:'m'}],internalControlCases:[{id:'a'}],taskDismissals:[{id:'d'}],vessels:[{id:'v'}]};
  assert.ok((await one('select import_ship_dynamics_records_v1($1,$2) x',[key,JSON.stringify(input)])).x.ok);
  for(let i=0;i<8;i++){
    await db.query(`update ship_dynamics_record_workspaces set root=root||jsonb_build_object('otherTailKey123',repeat('u',$2)) where workspace_key=$1`,[key,i]);
    await db.query(`update ship_dynamics_records set value=value||jsonb_build_object('vary',repeat('a',$2)) where workspace_key=$1 and collection='meetings'`,[key,i]);
    const old=(await one('select get_ship_dynamics_record_storage_stats_v1($1,$2) x',[key,owner])).x;
    const data=await part('items',owner,key);
    for(const k of ['currentStateBytes','collections','items'])assert.deepEqual(data[k],old[k],k+' tail '+i);
  }
  await db.exec(`update ship_dynamics_record_workspaces set revision=2,root=jsonb_set(root,'{revision}','2') where workspace_key='qa-reports';
    insert into ship_dynamics_record_versions select workspace_key,2,jsonb_set(root,'{revision}','2'),orders,updated_at from ship_dynamics_record_versions where workspace_key='qa-reports'`);
  const current=async()=> (await one(`select read_ship_dynamics_records_v1($1)->'payload' x`,[key])).x;
  const history=async n=> (await one('select read_ship_dynamics_record_history_v1($1,$2) x',[key,n])).x;
  const before=await current(),latest=await history(2);
  assert.deepEqual(before.agendaReports,[report]);assert.equal((await history(1)).status,'snapshot');
  const revisions=(await part('history',owner,key)).revisions;
  const ack=(await one(`select prune_ship_dynamics_record_revision_history_v1($1,$2,gen_random_uuid(),'[2,1]','[1]') x`,[key,owner])).x;
  assert.equal(ack.ok,true);assert.equal(ack.deletedBytes,revisions[1].logicalBytes);
  assert.deepEqual(await current(),before);assert.deepEqual(await history(2),latest);assert.equal((await history(1)).status,'missing');
  console.log('PASS parity, frozen report intact, retained revision intact, deleted revision missing');
  await db.exec('alter function public.ship_dynamics_record_version_sizes_v1(text) volatile');
  assert.equal(await verify(),false);await assert.rejects(db.exec(readSql(install)),/unexpected storage/);await db.exec('rollback');
} finally {
  await native.close();
  console.log('private database stopped:',receipt.stopped,'port closed:',receipt.portClosed);
}
