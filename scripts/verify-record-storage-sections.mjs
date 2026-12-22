import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createNativeRecordQa } from './record-storage-native-qa.mjs';
import { PGlite } from '@electric-sql/pglite';
import { publishOriginalStats, readSql, statsPatch, statsCheck } from './record-storage-sections-fixture.mjs';

// Disposable local rows only. The oracle is the released SQL, not a second JS formula.
const receipt = {}, useNative = process.argv.includes('--native');
const native = useNative ? await createNativeRecordQa(
  fs.mkdtempSync(path.join(process.env.QA_EVIDENCE_ROOT, 'stats-pg-')), receipt) : null;
const db = native?.adapter ?? new PGlite(), workspace = 'qa-stats', owner = 'qa-owner';
const query = async (sql, args=[]) => (await db.query(sql, args)).rows;
const one = async (sql, args) => (await query(sql, args))[0];
const full = async () => (await one('select get_ship_dynamics_record_storage_stats_v1($1,$2) data',[workspace,owner])).data;
const part = async (section, actor=owner, key=workspace) => (await one(
  'select get_ship_dynamics_record_storage_stats_part_v1($1,$2,$3) data',[key,actor,section])).data;
const measured = async fn => { const start=performance.now(), data=await fn(); return {data,ms:Math.round(performance.now()-start)}; };
const body = async name => (await one(`select md5(replace(prosrc,chr(13),'')) digest from pg_proc where oid=to_regprocedure($1)`,[name])).digest;
const sizes = 'public.ship_dynamics_record_version_sizes_v1(text)';
const stats = 'public.get_ship_dynamics_record_storage_stats_v1(text,text)';
const prune = 'public.prune_ship_dynamics_record_revision_history_v1(text,text,uuid,jsonb,jsonb)';
const runCheck = async (source=readSql(statsCheck)) => {
  await db.exec('begin read only');
  try { return await one(source); } finally { await db.exec('rollback'); }
};
const sectionFields = {
  overview: ['databaseTotalBytes','appDatabasePhysicalBytes','storageObjectCount','storageObjectBytes','staticSiteHost','staticSiteInSupabase'],
  items: ['currentStateBytes','items','collections'],
  history: ['revisions','revisionHistoryCount','revisionHistoryBytes'],
};
let failed = false;
try {
  await db.exec('create role anon nologin; create role authenticated nologin;');
  for (const file of ['schema.sql','development/20260906_appdata_record_store.sql','development/20260906_appdata_record_delta.sql',
    'migrations/20260817143000_data_management_storage.sql','migrations/20260818003000_data_management_storage_timeout_fix.sql',
    'migrations/20260818154500_data_management_prune_batch_limit.sql','development/20260906_appdata_record_data_management.sql']) {
    await db.exec(readSql('supabase/'+file));
  }
  await publishOriginalStats(db);
  const n = 500;
  const payload = {revision:1, updatedAt:'2026-12-22T00:00:00Z',
    users:[owner,'admin','operator','inactive'].map((id,i)=>({id,role:['owner','admin','operator','owner'][i],name:id,isActive:i<3})),
    vessels:Array.from({length:36},(_,i)=>({id:'s'+i,fullName:'TEST '+i})),
    tasks:Array.from({length:200},(_,i)=>({id:'t'+i,description:'fixture '+i+' '.repeat(i===15?20000:180),
      ...[ {vesselProgress:[{x:'kept'},null]}, {vesselProgress:[]}, {vesselProgress:null} ][i]})),
    auditLogs:Array.from({length:160},(_,i)=>({id:'log'+i, action:'log '+i}))};
  for (const key of [workspace,'qa-other']) assert.equal((await one('select import_ship_dynamics_records_v1($1,$2::jsonb) data',[key,JSON.stringify(payload)])).data.ok,true);
  await db.query(`insert into ship_dynamics_record_versions(workspace_key,revision,root,orders,updated_at)
    select workspace_key,s,jsonb_set(root,'{revision}',to_jsonb(s)),orders,updated_at+interval '1 minute'*s
    from ship_dynamics_record_versions,generate_series(2,$2::int) s where workspace_key=$1 and revision=1`,[workspace,n]);
  await db.query(`update ship_dynamics_record_workspaces set revision=$2,root=jsonb_set(root,'{revision}',to_jsonb($2::int)) where workspace_key=$1`,[workspace,n]);
  // A changed progress child without a changed parent; a removed/recreated ID;
  // an invalid archived task entirely inside a gap in retained roots.
  await db.exec(`insert into ship_dynamics_record_task_progress_history
      select workspace_key,task_id,entry_id,'{"x":"old and longer"}',1,21 from ship_dynamics_record_task_progress
      where workspace_key='qa-stats' and task_id='t0' and value ? 'x';
    update ship_dynamics_record_task_progress set revision=21 where workspace_key='qa-stats' and task_id='t0' and value ? 'x';
    insert into ship_dynamics_record_history(workspace_key,collection,entity_id,valid_from_revision,valid_to_revision,value,task_progress_meta)
      values ('qa-stats','tasks','t4',1,10,'{"id":"t4"}','{"kind":"absent"}'),
      ('qa-stats','tasks','gap',32,34,'{"id":"gap"}','{"kind":"array","ids":["no-such-child"]}');
    update ship_dynamics_records set revision=15 where workspace_key='qa-stats' and collection='tasks' and entity_id='t4';
    delete from ship_dynamics_record_versions where workspace_key='qa-stats' and revision in (32,33);
    create schema storage; create table storage.objects(metadata jsonb);
    insert into storage.objects values ('{"size":"123"}'), ('{"size":"n/a"}');`);
  const old = await measured(full), original = await body(stats), originalPrune = await body(prune);
  assert.equal(old.data.revisionHistoryCount,n-2);assert.equal(old.data.items.length,400);
  console.log(useNative?'local native PG baseline':'local PGlite baseline', {items:old.data.items.length,roots:old.data.revisionHistoryCount,ms:old.ms,
    helper:await body(sizes), stats:original, hydrate:await body('public.ship_dynamics_record_hydrate_v1(text,text,text,jsonb,jsonb,integer)')});
  // Reproduce a real query cancellation and require the same query, same rows,
  // same budget to complete after installation. No change to hosted timeouts.
  const budget = Math.max(50, Math.floor(old.ms * 0.55));
  if (useNative) {
    await db.exec(`set statement_timeout = ${budget}`);
    await assert.rejects(full, error => error.code === '57014' && /statement timeout/.test(error.message));
    console.log('native original: 57014 at',budget,'ms');
    await db.exec('reset statement_timeout');
  }
  if (fs.existsSync(statsPatch)) {
    assert.equal((await runCheck()).passed,false);
    await db.exec(readSql(statsPatch));
  }
  if (useNative) await db.exec(`set statement_timeout = ${budget}`);
  const fast = await measured(full);
  if (useNative) await db.exec('reset statement_timeout');
  assert.deepEqual(fast.data.revisions,old.data.revisions);
  for (const k of ['items','collections','currentStateBytes','revisionHistoryBytes','revisionHistoryCount','currentRevision']) assert.deepEqual(fast.data[k],old.data[k],k);
  console.log('same released RPC, exact historical bytes', {oldMs:old.ms,newMs:fast.ms,bytes:fast.data.revisionHistoryBytes});
  assert.ok(fast.ms*3 < old.ms,'unchanged rows are still repeatedly reconstructed for each retained root');
  assert.equal(await body(stats),original);assert.equal(await body(prune),originalPrune);
  const check=await runCheck();console.log('readback',check);assert.equal(check.passed,true);
  await db.exec(readSql(statsPatch).replaceAll('\n','\r\n'));
  assert.equal((await runCheck(readSql(statsCheck).replaceAll('\n','\r\n'))).passed,true);
  const legacy=await full();
  for(const role of ['anon','authenticated']){
    await db.exec(`begin read only; set local role ${role}`);
    try {
      for(const [name,fields] of Object.entries(sectionFields)){
        const {data,ms}=await measured(()=>part(name));
        console.log(role,name,ms+'ms');assert.equal(data.ok,true);assert.equal(data.section,name);assert.equal(data.currentRevision,n);
        assert.deepEqual(Object.keys(data).sort(),['ok','section','currentRevision','generatedAt',...fields].sort());
        for(const field of fields)assert.deepEqual(data[field],legacy[field],field);
        assert.equal((await part(name,'admin')).ok,true);
        for(const id of ['inactive','operator','unknown'])assert.equal((await part(name,id)).error,'FORBIDDEN');
      }
      assert.equal((await part('other')).error,'INVALID_SECTION');assert.equal((await part(null)).error,'INVALID_SECTION');
      assert.equal((await part('history',owner,'qa-other')).revisionHistoryCount,1);
      assert.equal((await part('overview',owner,'missing')).error,'WORKSPACE_NOT_FOUND');
      await assert.rejects(query('select * from ship_dynamics_record_version_sizes_v1($1)',[workspace]),/permission denied/);
    } finally { await db.exec('rollback'); }
  }
  // Removing a still-referenced child for a retained root must still fail.
  await db.exec(`begin; update ship_dynamics_record_task_progress_history set valid_to_revision=19 where workspace_key='qa-stats'`);
  assert.equal((await part('overview')).ok,true);assert.equal((await part('items')).ok,true);
  await assert.rejects(part('history'),/record-progress-incomplete/);await db.exec('rollback');
  const ack=(await one(`select prune_ship_dynamics_record_revision_history_v1($1,$2,gen_random_uuid(),'${JSON.stringify(old.data.revisions.map(r=>r.revision))}'::jsonb,'[1,21]'::jsonb) data`,[workspace,owner])).data;
  assert.equal(ack.ok,true);assert.equal(ack.deletedBytes,old.data.revisions.filter(r=>[1,21].includes(r.revision)).reduce((s,r)=>s+r.logicalBytes,0));
  assert.deepEqual((await part('history')).revisions,old.data.revisions.filter(r=>![1,21].includes(r.revision)));
  await db.exec(`alter function public.ship_dynamics_record_version_sizes_v1(text) volatile`);
  assert.equal((await runCheck()).passed,false);
  await assert.rejects(db.exec(readSql(statsPatch)),/unexpected storage/);
  await db.exec('rollback');
  console.log('PASS sections, isolation, roles, retained gaps, pruning receipts, rerun and wrong predecessor');
} catch(e) { console.error(e.code,e.message.slice(0,680),e.where||'',e.stack?.split('\n').filter(l=>l.includes('verify-record-storage-sections')).join('\n'));failed=true; }
finally {
  if (native) {
    await native.close();
    console.log('private database stopped:',receipt.stopped,'port closed:',receipt.portClosed);
  } else await db.close();
}
if (failed) process.exitCode=1;
