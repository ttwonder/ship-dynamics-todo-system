import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({ configFile:false, server:{ middlewareMode:true, hmr:false },
  optimizeDeps:{noDiscovery:true}, cacheDir:process.env.QA_VITE_CACHE_DIR });
try {
  const { deriveCalls, dateMatch } = await vite.ssrLoadModule('/src/portCalls/portHistory.ts');
  const leg = { token:'m', port:'MAILIAO, TW', portZone:'UTC+8', voy:'001', purpose:'To Load',
    cargo:'PX 120 MT', draftIn:'A:7.7M\nF:5.7M', eta:'2026-01-05T16:00:00Z', etb:'2026-01-08T01:00:00Z', etd:'2026-01-08T16:00:00Z' };
  const voyage = (revision, fields={}, second) => ({revision,at:`2026-01-${String(revision+5).padStart(2,'0')}T17:00:00Z`,
    rows:[{...leg,position:'TAIWAN STRAIT',navigation:'航行',status:['to load'],loadState:'空載',...fields},...(second?[second]:[])]});
  const anchor = {position:'麥寮錨地',navigation:'拋錨'};
  const berth = {position:'MAILIAO W-3',navigation:'停泊',status:['loading']};
  const next = {token:'q',prev:'MAILIAO',port:'QINGDAO',position:'EAST CHINA SEA',loadState:'滿載',status:['to unload'],purpose:'To Unload',eta:'2026-02-01T00:00:00Z'};
  const derive = rows=>deriveCalls('qa',rows);
  assert.deepEqual(derive([voyage(1),voyage(2)]),[],'overdue plans are not calls');
  const visits = derive([voyage(1),voyage(2,anchor),voyage(3,berth),voyage(4,{...berth,cargo:'PX 122 MT'}),voyage(5,next),voyage(6,{...anchor,voy:'002'})]);
  assert.equal(visits.length,2,'departure then return');
  const call=visits.find(v=>v.start==='2026-01-08');
  assert.equal(call.level,'A');assert.equal(call.end,'2026-01-10');
  assert.match(call.activity,/拋錨.*裝貨/);assert.doesNotMatch(call.activity,/裝貨中/);
  assert.equal(call.cargo,'PX 122 MT');assert.equal(call.evidence.length,3);
  assert.equal(dateMatch(call,'2026-01-09','2026-01-09','first'),false);
  assert.equal(dateMatch(call,'2026-01-09','2026-01-09','exact'),true);
  const gap = derive([voyage(2,anchor),{...voyage(4,berth),revision:3}])[0];
  assert.equal(dateMatch(gap,'2026-01-09','2026-01-09','exact'),false);
  assert.equal(dateMatch(gap,'2026-01-09','2026-01-09','overlap'),true);
  const oil = {token:'sg',port:'SGP',portZone:'UTC+8',purpose:'bunker',cargo:'PX 120 MT'};
  const short = {position:'SINGAPORE ANCHORAGE',navigation:'拋錨',status:['bunker']};
  for (const visits of [[voyage(1,short,oil)],[voyage(1,oil),voyage(2,short),voyage(3,{prev:'SINGAPORE'})]]) {
    const bunk = derive(visits).find(v=>v.level==='A');
    assert.equal(bunk.port.name,'SINGAPORE');assert.match(bunk.activity,/加油/);assert.match(bunk.cargo,/非油量/);
  }
  assert.equal(derive([voyage(1,{...anchor,position:'海上'})])[0].level,'C');
  assert.equal(derive([voyage(1,{...anchor,position:'BOUND FOR MAILIAO'})]).some(c=>c.level==='A'),false);
  assert.equal(derive([voyage(1,{...anchor,port:'MAILIAO/QINGDAO'})]).length,0);
  assert.equal(derive([voyage(1),voyage(2,{...next,loadState:'空載'})])[0].level,'C');
  assert.equal(derive([voyage(1),voyage(2,next)])[0].level,'B');
  assert.equal(derive([voyage(1,{...berth,portZone:''})])[0].start,'');
  const one=derive([voyage(1,{...berth,status:['unloading'],purpose:'To Unload',position:'MAILIAO',portZone:'UTC-8'})])[0];
  assert.match(one.activity,/卸貨/);assert.doesNotMatch(one.activity,/卸貨中/);assert.equal(one.start,'2026-01-06');
  console.log('PASS: revised evidence, LT boundaries, return, plan-only, retained/deleted leg, bunker and conflicts');
} finally { await vite.close(); }
