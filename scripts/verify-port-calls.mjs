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
  const atSea={position:'TAIWAN STRAIT',navigation:'拋錨',status:[]};
  assert.equal(derive([voyage(1,atSea)])[0].level,'B','area-only anchor at the current, plausible leg needs no cargo or departure');
  assert.equal(derive([voyage(1,{...atSea,navigation:'停泊'})])[0].level,'B');
  assert.equal(derive([voyage(1,{...anchor,position:'海上'})])[0].level,'B');
  const coast={port:'NINGBO',navigation:'拋錨',position:'東海',status:['waiting order']};
  const dock={...coast,navigation:'停泊',status:[]};
  const clearDock={...dock,position:'寧波'};
  const leave={...next,prev:'NINGBO',loadState:'空載'};
  const rolling=[voyage(1,{...coast,navigation:'航行'}),voyage(2,coast),voyage(3,coast),voyage(4,clearDock),voyage(5,clearDock),voyage(6,leave)];
  const before=JSON.stringify(rolling);
  assert.equal(derive(rolling.slice(0,3))[0].level,'B','saving repeatedly is not confirmation');
  const [combined,...rest]=derive(rolling);
  assert.deepEqual(rest,[]);assert.equal(combined.level,'A');
  assert.equal(combined.start,'2026-01-08','later named berth corroborates the earlier anchor');
  assert.equal(combined.end,'2026-01-11');assert.deepEqual(combined.dates,['2026-01-08','2026-01-09','2026-01-10','2026-01-11']);
  assert.deepEqual(combined.directDates,['2026-01-10','2026-01-11']);assert.deepEqual(combined.inferredDates,['2026-01-08','2026-01-09']);
  assert.match(combined.activity,/拋錨.*停泊.*待令/);assert.ok(!combined.activity.includes('等泊'));
  assert.equal(combined.transition.revision,6);assert.ok(dateMatch(combined,'2026-01-08','2026-01-08','exact'));
  assert.equal(JSON.stringify(rolling),before,'no rewrite of any source');
  const blind=[voyage(1,coast),voyage(2,dock)];
  assert.equal(derive(blind)[0].level,'B');
  assert.equal(derive([...blind,voyage(3,leave)])[0].level,'A','anchor to berth then previous port without cargo');
  assert.equal(derive([voyage(1,coast),voyage(2,leave)])[0].level,'B','one anchor plus auto-previous alone is not A');
  assert.equal(derive([voyage(1,coast),voyage(2,coast),voyage(3,leave)])[0].level,'A','multi-day stay and subsequent sailing confirm');
  const sameDay={...voyage(2,coast),at:'2026-01-06T17:30:00Z'};
  assert.equal(derive([voyage(1,coast),sameDay,voyage(3,leave)])[0].level,'B');
  // A declared stop at a named facility is evidence, unlike a destination alone.
  for(const [port,position] of [['GUANGZHOU,CN','COSCO GUANGZHOU SHIPYARD'],['Guangzhou COSCO shipyard','廣州中遠船廠'],
      ['GUANGZHOU','广州港锚地'],['SHENZHEN CN','深圳碼頭'],['ZHANGJIAGANG','CNZJG'],['JIANGYIN','江陰錨地'],
      ['TWMAL','MAILIAO ANCHORAGE'],['MAILIAO','AT MAILIAO / TW'],['SINGAPORE','SINGAPORE / SGP'],
      ['NANTONG','南通港'],['VANCOUVER, CA','VANCOUVER ANCHORAGE'],['SHANGHAI, CN','上海港外錨地'],
      ['BUNBURY AU','AT BUNBURY NO. 3 BERTH'],['NEWCASTLE K9','NEWCASTLE ANCHORAGE'],['LANSHAN','嵐山港錨地']]){
    const x=derive([voyage(1,{port,position,navigation:'停泊'})])[0];
    assert.equal(x.level,'A',port+' / '+position);assert.deepEqual(x.inferredDates,[]);
  }
  for(const [port,position] of [['GUANGZHOU','COSCO SHANGHAI SHIPYARD'],['GUANGZHOU','廣州或上海'],['GUANGZHOU','GUANGZHOU / SHENZHEN'],
      ['GUANGZHOU','GUANGZHOU JP'],['MAILIAO','AT SEA BOUND FOR MAILIAO'],['SHANGHAI','上海往寧波'],['LOME','波斯灣'],
      ['NEWCASTLE AU','NEWCASTLE UK'],['SINGAPORE','PORT KLANG / SINGAPORE'],['LOME','上個港口洛梅'],['JIANGYIN','江陰開往南通']]){
    assert.equal(derive([voyage(1,{port,position,navigation:'停泊'})])[0].level,'C',port+' / '+position);
  }
  // A destination is not a position. Estuaries are more specific than countries.
  const estuaryCases=[
    ['GUANGZHOU','NEXT PORT: GUANGZHOU','停泊','C'],['GUANGZHOU','下一港：廣州','停泊','C'],
    ['GUANGZHOU','DESTINATION GUANGZHOU','停泊','C'],['SHANGHAI','珠江口','拋錨','C'],
    ['GUANGZHOU','長江口','拋錨','C'],['HONG KONG','长江口','停泊','C'],
    ['SHANGHAI','長江口 珠江口','拋錨','C'],['QINGDAO','長江口','拋錨','C'],
    ['SHANGHAI','長江口','拋錨','B'],['GUANGZHOU','珠江口','拋錨','B']
  ];
  const positions=estuaryCases.map(([port,position,navigation])=>derive([voyage(1,{port,position,navigation})])[0]);
  assert.deepEqual(positions.map(c=>[c.port.name,c.evidence[0].state.position,c.level]),
    estuaryCases.map(([port,position,,level])=>[port,position,level]));
  for(const c of positions) assert.deepEqual(c.directDates,[]);
  const guinea=derive([voyage(1,{...atSea,port:'LOME, TOGO',position:'幾內亞灣'})])[0];
  assert.equal(guinea.level,'B');assert.deepEqual(guinea.directDates,[]);
  assert.equal(derive([voyage(1,{...atSea,port:'SHENZHEN',position:'幾內亞灣'})])[0].level,'C');
  // Empty position cannot use a plan alone; require a sustained, unique
  // stay, same leg and explicit subsequent departure with the matching previous port.
  const unlocated={...coast,position:'',prev:'KEELUNG'};
  const reports=[voyage(1,unlocated),voyage(2,unlocated),voyage(3,leave)];
  assert.deepEqual(derive(reports).map(x=>x.level),['B']);
  assert.match(derive(reports)[0].reason,/位置未填/);
  for(const rows of [reports.slice(0,2),[reports[0],reports[2]],
      [reports[0],voyage(2,{...unlocated,token:'other'}),reports[2]],
      [reports[0],voyage(2,{...unlocated,position:'青島'}),reports[2]],
      [reports[0],reports[1],voyage(3,{...leave,prev:'SHANGHAI'})]]) assert.equal(derive(rows)[0].level,'C');
  // A ship that postpones ETA in the very report of an anchorage: accept
  // continuity only after subsequent independent same-leg stop evidence.
  const later='2026-01-07T06:00:00Z';
  const delayed=[{...voyage(1,{prev:'NINGBO'}),at:'2026-01-06T01:00:00Z'},
    {...voyage(2,{...atSea,prev:'NINGBO',eta:later}),at:'2026-01-06T17:00:00Z'},
    {...voyage(3,{navigation:'進港中',prev:'NINGBO',eta:later}),at:'2026-01-06T22:00:00Z'},
    {...voyage(4,{...atSea,prev:'NINGBO',eta:later}),at:'2026-01-07T08:00:00Z'}];
  const linked=derive(delayed);
  assert.deepEqual(linked.map(x=>x.level),['B']);assert.deepEqual(linked[0].evidence.map(x=>x.version.revision),[2,4]);
  assert.match(linked[0].reason,/ETA/);assert.deepEqual(linked[0].directDates,[]);
  assert.deepEqual(derive(delayed.slice(0,3)).map(x=>x.level),['C']);
  for(const [index,changes] of [[0,{eta:later}],[0,{navigation:'停泊'}],[1,{voy:''}],[1,{position:'QINGDAO'}],
      [1,{eta:'2026-01-09T06:00:00Z'}],[2,{navigation:'航行'}],[2,{position:'QINGDAO'}],[3,{voy:'002'}],[3,{token:'other'}],
      [3,{prev:'QINGDAO'}],[3,{position:'青島'}],[3,{navigation:'出港中'}]]){
    const modified=structuredClone(delayed); Object.assign(modified[index].rows[0],changes);
    assert.ok(derive(modified).some(x=>x.level==='C' && x.evidence.some(p=>p.version.revision===2)),JSON.stringify(changes));
  }
  const disputed=structuredClone(delayed);disputed[1].rows.push({...leg,port:'QINGDAO'});
  assert.equal(derive(disputed)[0].level,'C');
  const unresolved=fields=>{
    const [c]=derive([voyage(1,{...atSea,...fields})]);
    assert.equal(c?.level,'C',JSON.stringify(fields));assert.deepEqual(c.inferredDates,[]);assert.ok(c.reason);
    return c;
  };
  for(const position of ['BOUND FOR MAILIAO','QINGDAO','青島','NINGBO ANCHORAGE MAILIAO','QINGDAO / MAILIAO','TBC','東海 前往麥寮','QINGDAO, YELLOW SEA','']) unresolved({position});
  for(const port of ['TBC','MAILIAO/QINGDAO','MAILIAO OR QINGDAO','MAILIAO, CN']) assert.equal(unresolved({port}).port.name,'港名未定');
  for(const eta of ['',next.eta,'2025-11-01T00:00:00Z']) unresolved({eta,etd:''});
  unresolved({port:'ROTTERDAM',position:'東海'});
  assert.equal(derive([voyage(1,atSea,{...leg,port:'QINGDAO'})])[0].level,'C','two plausible ports');
  const other={...leg,token:'n',port:'NINGBO',cargo:'n only'};
  const [retained]=derive([voyage(1,{...atSea,prev:'MAILIAO',position:'東海'},other)]);
  assert.equal(retained.level,'B');assert.equal(retained.port.name,'NINGBO');assert.equal(retained.cargo,'n only');
  const oldLeg={...atSea,position:'東海',portZone:'UTC+7',eta:'2026-01-01T00:00:00Z',etb:'',etd:'2026-01-02T00:00:00Z'};
  const due={...other,voy:'N2',eta:'2026-01-16T00:00:00Z',etb:'',etd:'2026-01-17T00:00:00Z'};
  const report={...voyage(1,oldLeg,due),at:'2026-01-16T04:00:00Z'};
  const uniqueDue=derive([report]);
  assert.deepEqual(uniqueDue.map(c=>[c.level,c.port.name,c.voy,c.cargo,c.zone]),[['B','NINGBO','N2','n only','UTC+8']],
    'only the second leg fits; an expired first row is not a second candidate');
  const unkeyed={...report,rows:[report.rows[0],{...due,token:undefined}]};
  assert.deepEqual(derive([unkeyed,{...unkeyed,revision:2,at:'2026-01-16T04:30:00Z'}]).map(c=>c.level),['B'],
    'two blank previous ports do not indicate a switch on an unchanged itinerary');
  const priorStop={...voyage(1,{...oldLeg,position:'麥寮錨地'}),at:'2026-01-15T04:00:00Z'};
  assert.deepEqual(derive([priorStop,{...report,revision:2}]).map(c=>c.level),['A','C'],'a continuing first port still competes');
  for(const eta of ['',next.eta]) assert.equal(derive([{...report,rows:[{...report.rows[0],eta},due]}])[0].level,'C',
    'no evidence the first leg expired');
  const anchored={...atSea,position:'東海',prev:'MAILIAO'};
  const held={...voyage(1,anchored,other),at:'2026-01-06T15:50:00Z'};
  const promoted={...voyage(2,{...other,...anchored}),at:'2026-01-06T16:10:00Z'};
  const named={...voyage(3,{...other,...clearDock,prev:'MAILIAO'}),at:'2026-01-07T16:30:00Z'};
  assert.deepEqual(derive([held,promoted]).map(c=>c.level),['B'],'removing a completed first row does not change the active port');
  const merged=derive([held,promoted,named]);
  assert.deepEqual(merged.map(c=>[c.level,c.port.name,c.cargo,c.basis]),[['A','NINGBO','n only','含推定']]);
  assert.deepEqual(merged[0].inferredDates,['2026-01-06','2026-01-07']);assert.deepEqual(merged[0].directDates,['2026-01-08']);
  assert.deepEqual(merged[0].evidence.map(p=>p.version.revision),[1,2,3]);
  for(const change of [{voy:'002'},{token:'replaced'}]) assert.deepEqual(derive([held,{...promoted,rows:[{...promoted.rows[0],...change}]}]).map(c=>c.level),['B','C']);
  assert.equal(derive([voyage(1,atSea,{...other,eta:next.eta})])[0].level,'B');
  const afterETD=derive([voyage(4,atSea)])[0];assert.equal(afterETD.level,'B');assert.match(afterETD.warnings.join(''),/ETD 後/);
  const shift={...voyage(2,{...atSea,prev:'MAILIAO',port:'KAOHSIUNG'}),at:'2026-01-06T17:12:00Z'};
  const shifted=derive([voyage(1,atSea),shift,{...shift,revision:3,at:'2026-01-06T17:29:00Z'}]);
  assert.deepEqual(shifted.map(x=>x.level),['B','C'],'carried state is not a second call');
  const copiedName={...shift,rows:[{...shift.rows[0],position:'麥寮錨地'}]};
  const oldPort=derive([voyage(1,anchor),copiedName]);
  assert.deepEqual(oldPort.filter(c=>c.level==='A').flatMap(c=>c.dates),['2026-01-07']);
  assert.deepEqual(oldPort.map(c=>c.level),['A','C'],'carried previous position is not a second confirmed report');
  const retainedCopy={...shift,rows:[{...voyage(1,atSea).rows[0],prev:'MAILIAO'},other]};
  assert.deepEqual(derive([voyage(1,atSea),retainedCopy]).map(c=>c.level),['B','C']);
  const changePort={...voyage(2,clearDock),at:'2026-01-06T17:04:00Z'};
  assert.deepEqual(derive([voyage(1,atSea),changePort]).map(c=>c.level),['C','A'],'corrected destination within minutes on same leg');
  const disjoint=derive([voyage(1,coast),voyage(2,coast),voyage(3,berth),voyage(4,leave)]);
  assert.equal(disjoint[0].level,'B','do not use a previous port across an intervening stop');
  const inferredAndNamed=derive([voyage(1,coast),{...voyage(2,clearDock),at:sameDay.at}])[0];
  assert.deepEqual(inferredAndNamed.directDates,inferredAndNamed.inferredDates);
  assert.equal(inferredAndNamed.dates.length,1);assert.equal(inferredAndNamed.basis,'含推定');
  assert.equal(derive([voyage(1,{...berth,portZone:''})])[0].basis,'港名相符');
  assert.equal(derive([voyage(1,{...atSea,position:'TAIWAN STRAITS'})])[0].level,'B');
  assert.equal(derive([voyage(1,{...atSea,position:'TBC SEA'})])[0].level,'C');
  const quick={...voyage(2),at:'2026-01-06T17:04:00Z'};
  assert.equal(derive([voyage(1,atSea),quick])[0].level,'C','immediate correction without a departure');
  assert.deepEqual(derive([voyage(1,coast),voyage(2,{...dock,position:'青島'}),voyage(3,clearDock)]).map(x=>x.level),['B','C','A']);
  assert.deepEqual(derive([voyage(1,coast),voyage(2,{...coast,navigation:'航行'}),voyage(3,clearDock)]).map(x=>x.level),['B','A']);
  assert.deepEqual(derive([voyage(1,coast),voyage(2,{...clearDock,voy:'002'})]).map(x=>x.level),['B','A']);
  const bridge=derive([voyage(1,coast),voyage(2,{...coast,navigation:'進港中'}),voyage(3,clearDock)]);
  assert.equal(bridge.length,1);assert.deepEqual(bridge[0].dates,['2026-01-07','2026-01-09']);
  for(const row of [voyage(2,{...next,loadState:'空載'}),voyage(2,next)]) {
    const [plan]=derive([voyage(1),row]);assert.equal(plan.level,'D');assert.ok(plan.plan);
    assert.deepEqual(plan.dates,[]);assert.ok(!dateMatch(plan,'','','exact'));assert.equal(plan.activity,'擬裝貨');
  }
  const conflict=derive([voyage(1,{...atSea,status:['loading','unloading']})])[0];
  assert.equal(conflict.level,'B');assert.match(conflict.activity,/裝卸待核/);
  assert.equal(derive([voyage(1,{...atSea,navigation:'停泊',status:['loading']}),voyage(2,next)])[0].level,'A');
  for(const [port,position] of [['MAILIAO','TWMLI'],['TWTXG','臺中港'],['CN NBG','寧波港錨地'],['NINGBO','宁波港'],['JIAXING','嘉興'],['LANSHAN','岚山'],['LOME TOGO','LOMÉ'],['HAIPHONG','HAI PHONG'],['YEOSU','YOSU']]) {
    assert.equal(derive([voyage(1,{...atSea,port,position})])[0]?.level,'A',port);
  }
  assert.equal(derive([voyage(1,{...berth,portZone:''})])[0].start,'');
  const one=derive([voyage(1,{...berth,status:['unloading'],purpose:'To Unload',position:'MAILIAO',portZone:'UTC-8'})])[0];
  assert.match(one.activity,/卸貨/);assert.doesNotMatch(one.activity,/卸貨中/);assert.equal(one.start,'2026-01-06');
  console.log('PASS: revised evidence, LT boundaries, return, plan-only, retained/deleted leg, bunker and conflicts');
} finally { await vite.close(); }