import fs from 'node:fs';
import assert from 'node:assert/strict';
import { itineraryWorkspaceId } from './record-itinerary-local-fixture.mjs';
export const rpc='sd_itinerary_record_port_calls_v1';
export const installation='supabase/migrations/20261222090000_itinerary_port_calls.sql';
export const verification='supabase/verification/itinerary_port_calls_readback.sql';
const row={rowId:'test-port',sortOrder:0,voyageNumber:'QA-03',portDockName:'KAOHSIUNG, TW',portTimeZone:'UTC+8',
  operation:'To Load',cargoQuantityText:'Test cargo 120 MT',etaUtc:'2026-01-31T12:00:00Z',etbUtc:'2026-02-02T01:00:00Z',
  etdUtc:'2026-02-03T08:00:00Z',arrivalDraftText:'A:7.8M\nF:6.2M',departureDraftText:'A:9.8M\nF:9.2M',
  notesText:'OMIT-NOTES',currentVesselState:{location:'KAOHSIUNG PIER 2',navigationStatus:'停泊',loadStatus:'非空載',statusList:['loading']}};
export async function correction(db) {
  await insert(db,'qa-v1',139,'2026-02-02T01:00:00Z',{...row,cargoQuantityText:'Revised 140 MT'});
}
async function insert(db,vessel,n,at,first) {
  await db.query(`insert into sd_itinerary_history(workspace_id,vessel_id,revision,schema_version,rows_payload,actor_kind,actor_label,operation_id,created_at)
    values($1,$2,$3,1,$4::jsonb,'office','OMIT-AUTHOR',gen_random_uuid(),$5::timestamptz)`,[itineraryWorkspaceId,vessel,n,JSON.stringify([first]),at]);
}
export async function installAndSeed(qa) {
  const {db,workspace}=qa;
  for (const [id,name,fullName] of [['qa-v1','測試二號','QA 2'],['qa-v2','測試一號','QA 10']]) {
    await db.query("update ship_dynamics_records set value=value||$1::jsonb where workspace_key=$2 and collection='vessels' and entity_id=$3",[JSON.stringify({name,fullName,shortName:id}),workspace,id]);
  }
  await db.exec(fs.readFileSync(installation,'utf8'));
  const check=(await db.query(fs.readFileSync(verification,'utf8'))).rows[0];
  const wrong=(await db.query(fs.readFileSync(verification,'utf8').replace(/'[0-9a-f]{32}'/,"'wrong'"))).rows[0];
  assert.equal(wrong.expected_body,false);
  assert.ok(Object.values(check).every(x=>x===true),JSON.stringify(check));
  await db.query(`insert into sd_itinerary_history(workspace_id,vessel_id,revision,schema_version,rows_payload,actor_kind,actor_label,operation_id,created_at)
    select $1,'qa-v1',i,1,$2::jsonb,'office','OMIT-AUTHOR',gen_random_uuid(),timestamptz '2026-01-20 12:00Z'+ i*interval '1 min' from generate_series(8,133) i`,
    [itineraryWorkspaceId,JSON.stringify([{...row,currentVesselState:{location:'OPEN SEA',navigationStatus:'航行'}}])]);
  const sea={location:'TAIWAN STRAIT',navigationStatus:'航行'};
  await insert(db,'qa-v1',134,'2026-01-28T12:00:00Z',{...row,portDockName:'NINGBO',etaUtc:'2026-01-27T09:00:00Z',etbUtc:'2026-01-27T13:00:00Z',etdUtc:'2026-01-28T03:00:00Z',currentVesselState:sea});
  await insert(db,'qa-v1',135,'2026-01-29T12:00:00Z',{...row,previousPortName:'NINGBO',currentVesselState:sea});
  await insert(db,'qa-v1',136,'2026-01-30T12:00:00Z',{...row,previousPortName:'NINGBO',portDockName:'JIAXING',etaUtc:'2026-01-30T09:00:00Z',currentVesselState:{location:'QINGDAO',navigationStatus:'停泊'}});
  await insert(db,'qa-v1',137,'2026-01-31T17:00:00Z',{...row,currentVesselState:{...sea,navigationStatus:'拋錨',statusList:['to load']}});
  await insert(db,'qa-v1',138,'2026-02-01T02:00:00Z',{...row,currentVesselState:{...row.currentVesselState,location:sea.location}});
  await insert(db,'qa-v2',1,'2026-02-03T05:00:00Z',{...row,portDockName:'SINGAPORE',operation:'bunker',currentVesselState:{location:'SGP ANCHORAGE',navigationStatus:'拋錨',statusList:['bunker']}});
  const read=async(id=null,ranges=null,user='qa-owner')=>(await db.query(`select public.${rpc}($1,$2,$3,$4::jsonb) as r`,[workspace,user,id,ranges&&JSON.stringify(ranges)])).rows[0].r;
  for(const role of ['anon','authenticated']) {
    await db.exec(`begin read only;set local role ${role}`);
    try {
      const {heads}=await read();
      assert.deepEqual(heads.map(h=>[h.id,h.latest,h.count]),[['qa-v1',138,132],['qa-v2',1,1]]);
      const page=await read('qa-v1',[{id:'qa-v1',lo:0,hi:138},{id:'qa-v2',lo:0,hi:1}]);
      assert.equal(page.versions.length,128);assert.ok(page.versions.every(v=>v.id==='qa-v1'));
      assert.doesNotMatch(JSON.stringify(page),/OMIT-|ALTERNATIVE|Formal author|operation_id/);
      const last=await read(null,[{id:'qa-v1',lo:134,hi:137}]);assert.deepEqual(last.versions.map(v=>v.revision),[135,136,137]);
      assert.equal(last.versions[2].rows[0].navigation,'拋錨');
    } finally { await db.exec('rollback'); }
  }
  await assert.rejects(()=>read(null,null,'unknown-user'),/not-authorized/);
  return check;
}