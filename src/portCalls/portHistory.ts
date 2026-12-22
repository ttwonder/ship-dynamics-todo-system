import { instantToWallTime, parseUtcOffsetMinutes } from '../itinerary/itineraryTime';
import { normalizeItineraryOperation } from '../itinerary/itineraryTypes';
import { areaConflict, areaOnly, identify, samePort, type Port } from './ports';

export interface Leg {
  token?:string; port?:string; portZone?:string; voy?:string; purpose?:string; cargo?:string; planMt?:number;
  draftIn?:string; draftOut?:string; eta?:string; etb?:string; etd?:string; etaZone?:string; etbZone?:string; etdZone?:string;
  prev?:string; position?:string; navigation?:string; loadState?:string; status?:string[];
}
export interface Version { revision:number; at:string; rows:Leg[] }
export const levelNames={A:'高可信',B:'高度可能',C:'待核',D:'計畫'} as const;
export type Level=keyof typeof levelNames;
export type DateMode='overlap'|'exact'|'first';
export const unique = <T,>(values:T[]) => [...new Set(values)];
const joined = (values:(string|undefined)[],sep='、') => unique(values.filter(Boolean)).join(sep);
export function local(at?:string, zone?:string) {
  if(!at || !zone) return '';
  const minutes=parseUtcOffsetMinutes(zone);
  if(minutes!==null) {
    const ms=Date.parse(at);
    return Number.isFinite(ms)?new Date(ms+minutes*60000).toISOString().slice(0,16).replace('T',' '):'';
  }
  const time=instantToWallTime(at,zone);
  return time.ok?`${time.date} ${time.time}`:'';
}
export function draft(s='') {
  if (!s.replace(/[AF:\s]/gi,'')) return '';
  const match=s.trim().match(/^A:\s*(\d+(?:\.\d+)?)\s*M?\s*F:\s*(\d+(?:\.\d+)?)\s*M?$/i);
  return match?`${match[1]} / ${match[2]}`:`⚠ ${s.replace(/\s+/g,' ')}`;
}
export function cargo(leg:Leg) {
  return leg.cargo?.trim().replace(/\s+/g,' ') || (leg.planMt!=null?`計畫 ${leg.planMt} MT`:'');
}
interface Point {
  version:Version; state:Leg; leg:Leg; port:Port; source:number; direct:boolean;
}
interface Group { points:Point[]; startIndex:number; endIndex:number; transition?:Version; plan?:boolean; issue?:string }
const stop=(state:Leg)=>['拋錨','停泊','錨泊','靠泊','等泊'].includes(state.navigation || '');
const present=(leg:Leg,at:string)=>!leg.eta || Date.parse(leg.eta)<=Date.parse(at);
const hour=3600000;
const ms=(s?:string)=>Date.parse(s || '');
// A plan limits a weak attribution; it never creates a visit by itself.
function timely(leg:Leg,at:string) {
  const t=ms(at), arrival=ms(leg.eta), departure=ms(leg.etd);
  return Number.isFinite(arrival) && arrival<=t &&
    (t-arrival<=72*hour || (departure>=arrival && t-departure<=72*hour));
}
const direction=(a?:Leg,b?:Leg)=>{
  const before=a?.loadState, after=b?.loadState;
  if(!before || !after || before===after) return '';
  return before==='空載'&&['滿載','非空載'].includes(after)?'裝貨':after==='空載'&&['滿載','非空載'].includes(before)?'卸貨':'';
};
const tasks:Record<string,string>={loading:'裝貨',unloading:'卸貨',bunker:'加油','waiting order':'待令','drydock/repiar':'塢修','drydock/repair':'塢修',repair:'修理',inspection:'檢查',docking:'進塢','waiting berth':'等泊','waiting for berth':'等泊','裝貨中':'裝貨','卸貨中':'卸貨'};
function planned(s='') {
  return (normalizeItineraryOperation(s) || s).split(/\s*[,/、;]+\s*/).map(x=>x.trim().toLowerCase()).filter(Boolean)
    .map(k=>({'to load':'裝貨','to unload':'卸貨'} as Record<string,string>)[k] || tasks[k] || k);
}
function describe(group:Group, vesselId:string, total:number) {
  const evidence=group.points;
  const first=evidence[0], last=evidence[evidence.length-1];
  const port=last.port, zone=last.leg.portZone || '';
  const legs=[...new Map(evidence.map(p=>[p.leg.token || p.leg.port,p.leg])).values()];
  const movement=direction(first.state,group.transition?.rows[0] || last.state) || direction(first.state,last.state);
  const plans=unique(legs.flatMap(l=>planned(l.purpose)));
  const actions=unique(evidence.flatMap(p=>p.state.status || []).map(s=>tasks[s.trim().toLowerCase()]).filter(Boolean));
  const work=group.plan?[]:actions.filter(a=>a==='裝貨'||a==='卸貨');
  const consistent=!group.plan && !!movement && plans.includes(movement) && (!work.length || work.includes(movement));
  const anchored=(p:Point)=>['拋錨','錨泊','等泊'].includes(p.state.navigation || '');
  const anchorOnly=!group.plan && evidence.every(anchored);
  const day=(p:Point)=>local(p.version.at,p.leg.portZone).slice(0,10);
  const days=(points:Point[])=>unique(points.map(day).filter(Boolean)).sort();
  const dates=group.plan?[]:days(evidence);
  const directDates=group.issue?[]:days(evidence.filter(p=>p.direct));
  const inferredDates=group.issue||group.plan?[]:days(evidence.filter(p=>!p.direct));
  const destination=group.transition?.rows[0];
  const sailed=destination && ['航行','出港中'].includes(destination.navigation || '') &&
    ms(group.transition?.at)-ms(last.version.at)<=72*hour;
  const stayed=dates.length>1 && ms(last.version.at)-ms(first.version.at)>=6*hour;
  const berthed=anchored(first) && evidence.some(p=>!anchored(p));
  const worked=!anchorOnly && consistent && work.length===1;
  const corroborated=sailed && (stayed || berthed || worked);
  const named=evidence.some(p=>p.direct), inferred=evidence.some(p=>!p.direct);
  const level:Level=group.plan?'D':group.issue?'C':named||corroborated?'A':'B';
  const basis=group.plan?'計畫':group.issue?'待核':!named?'港名推定':inferred?'含推定':'港名相符';
  const reason=group.plan?'上一港與舊行程相符，沒有對應的在港船報。刪列可自帶上一港。':
    group.issue || (named?'拋錨／停泊位置與行程港名相符。'+(inferred?'同段另含依行程推定的船報。':''):
    corroborated?`${berthed?'由拋錨轉為停泊':stayed?'跨日拋錨／停泊':'停泊作業和載況變化相符'}，後續離港或航行填報的上一港相符。港名為推定。`:
    '拋錨／停泊時只報概略位置，依當期唯一相符的行程港及時間推定。');
  const observed=group.plan?[]:actions;
  const bunker=observed.includes('加油') || plans.includes('加油');
  const conflict=work.length>1 || (!!movement && work.length>0 && !work.includes(movement));
  const labels=observed.filter(k=>k!=='裝貨'&&k!=='卸貨').map(k=>k==='加油'?'申報加油':k);
  if(conflict) labels.push(consistent?movement+'較可能':'裝卸待核');
  else if(!group.plan && work.length) labels.push(...work.map(w=>anchorOnly?w+'待核':w));
  else if(consistent) labels.push('疑似'+movement);
  for (const p of plans) if (!observed.includes(p) && !(consistent && movement===p) && !(conflict && /裝貨|卸貨/.test(p))) labels.push('擬'+p);
  if(legs.length>1 && unique(legs.map(l=>l.port)).length>1) labels.push('同港換碼頭');
  const nav=group.plan?'':joined(evidence.map(p=>p.state.navigation),' → ');
  const activity=joined([nav,joined(labels)],'｜') || (group.plan?'計畫':'待核');
  const start=group.plan?local(first.leg.eta,zone).slice(0,10):dates[0] || '';
  const planEnd=group.plan?local(last.leg.etd,zone).slice(0,10):'';
  const end=start && planEnd>start?planEnd:dates[dates.length-1] || start;
  const fixedZone:Record<string,number>={'印度':330,'台灣':480,'中國大陸':480,'香港':480,'新加坡':480,'越南':420,'阿曼':240,'南非':120};
  const zoneWarning=!!zone && fixedZone[port.country]!=null && parseUtcOffsetMinutes(zone)!==null && parseUtcOffsetMinutes(zone)!==fixedZone[port.country];
  const changes=legs.some(l=>new Set(evidence.filter(p=>p.leg.token===l.token).map(p=>JSON.stringify(p.leg))).size>1);
  const warnings=[
    zoneWarning && '時區與港口常用時差不符，按原填報顯示',
    evidence.some(({leg:l})=>l.etb && l.eta && Date.parse(l.etb)<Date.parse(l.eta)) && 'ETB 早於 ETA',
    evidence.some(({leg:l})=>l.etd && l.eta && Date.parse(l.etd)<Date.parse(l.eta)) && 'ETD 早於 ETA',
    anchorOnly && work.length>0 && '只有錨泊船報，未確認裝卸',
    !start && '港口時區或時間不明，不納入日期篩選',
    unique(evidence.map(p=>p.leg.portZone)).length>1 && '港口時區有變更',
    evidence.some(p=>!present(p.leg,p.version.at)) && !group.plan && '船報早於 ETA',
    !group.plan && last.leg.etd && Date.parse(last.version.at)>Date.parse(last.leg.etd) && 'ETD 後仍有在港船報',
    evidence.some(p=>p.source!==p.version.revision) && '港名或作業比對相鄰版本',
    changes && '同港內容有更新，以各段最後一版相符填報為準',
    conflict && '裝卸狀態有衝突，請核對載況及原始船報',
    group.startIndex===0 && !group.plan && '首份可查船報已有在港線索',
    group.endIndex===total-1 && !group.plan && '尚無後續離港證據',
    bunker && '貨物欄不是加油量',
  ].filter((x):x is string=>!!x);
  const quantity=joined(legs.map(cargo),'；');
  return {id:JSON.stringify([vesselId,port.name,first.version.revision]),vesselId,level,port,zone,zoneWarning,activity,reason,warnings,
    start,end,dates,basis,directDates,inferredDates,plan:!!group.plan,firstAt:first.version.at,lastAt:last.version.at,voy:joined(legs.map(l=>l.voy)),
    cargo:bunker && quantity?'貨欄，非油量：'+quantity:quantity, din:draft(legs[0].draftIn),dout:draft(legs[legs.length-1].draftOut),
    evidence,points:group.points,transition:group.transition};
}
export type PortCall=ReturnType<typeof describe>;
export function dateMatch(c:PortCall,from:string,to:string,mode:DateMode) {
  const inRange=(d:string)=>!!d && (!from || d>=from) && (!to || d<=to);
  if(mode==='first') return (c.level==='A'||c.level==='B') && inRange(c.start);
  if(mode==='exact') return c.dates.some(inRange);
  return (!from&&!to) || (!!c.start && (!from||c.end>=from) && (!to||c.start<=to));
}

const unknownPort:Port={name:'港名未定',zh:'',area:'未分類',country:'未分類'};
const sameVoyage=(a:Leg,b:Leg)=>!a.voy || !b.voy || a.voy.trim()===b.voy.trim();
const carried='換港後仍沿用上一筆位置及停泊狀態，未能確認新港。';
function classifyStop(point:Point,ambiguous:boolean,copied:boolean,continuing:boolean) {
  const {state,leg,port,version}=point;
  if(port===unknownPort) return '行程港名未定、多港並列或國別衝突，無法指定單一港口。';
  if(point.direct) return '';
  if(copied) return carried;
  if(ambiguous) return '同期有多個可能的行程港，位置不足以區分。';
  if(!areaOnly(state.position)) return '位置未填、與行程港不符或含航行／多港字樣。';
  if(areaConflict(state.position,port)) return '填報海域與行程港所在區域不符。';
  if(!timely(leg,version.at) && !(continuing && present(leg,version.at))) return '缺少相符的行程時間，無法只依海域指定港口。';
  return '';
}

/** Ascending, server-committed versions only. No wall-clock advancement of a plan. */
export function deriveCalls(vesselId:string,versions:Version[]) {
  const frames=versions.map(version=>({version,state:version.rows[0] || {},
    legs:version.rows.map(leg=>({leg,port:identify(leg.port),source:version.revision}))}));
  const groups:Group[]=[];
  const latest=new Map<string,Group>();
  const recent=new Map<string,number>();
  for (const [i,{version,state,legs}] of frames.entries()) {
    const prior=frames[i-1];
    const previous=identify(state.prev);
    // An automatically carried previous port and a removed row are ONE signal.
    if(prior && previous && !samePort(previous,identify(prior.state.prev)) && !(stop(state) && samePort(previous,identify(state.position)))) {
      const j=recent.get(previous.name);
      const g=latest.get(previous.name);
      if(g && !g.transition && i-g.endIndex<=8 && samePort(previous,g.points[0].port) &&
          !frames.slice(g.endIndex+1,i).some(f=>stop(f.state))) g.transition=version;
      else if(j!=null && i-j<=6 && (!g || j>g.endIndex) && !samePort(previous,identify(frames[j].state.prev))) {
        const prev=frames[j], l=prev.legs[0];
        if(l?.port && samePort(previous,l.port) && l.leg.eta && present(l.leg,version.at)) {
          const point={...l,port:l.port,state:prev.state,version:prev.version,direct:false};
          // Some vessels retain the completed first leg and revise its ETD/draft.
          const retained=legs[0];
          const points=[point];
          if(retained?.port && samePort(previous,retained.port) && l.leg.token && retained.leg.token===l.leg.token &&
             retained.leg.voy===l.leg.voy && present(retained.leg,version.at)) {
            points.push({...retained,port:retained.port,state,version,direct:false});
          }
          const plan={points,startIndex:j,endIndex:points.length>1?i:j,transition:version,plan:true};
          groups.push(plan); latest.set(previous.name,plan);
        }
      }
    }
    if (legs[0]?.port) recent.set(legs[0].port.name,i);
    if (!stop(state)) continue;
    const position=identify(state.position);
    const [first,second]=legs;
    if(!first) continue;
    const sincePrior=ms(version.at)-ms(prior?.version.at);
    const sameState=prior && stop(prior.state) && prior.state.navigation===state.navigation && prior.state.position===state.position;
    const switched=sameState && sincePrior<=6*hour && !samePort(first.port,prior.legs[0]?.port);
    const match=legs.find(l=>samePort(position,l.port)) ||
      (!switched && sincePrior<=72*hour ? prior?.legs.find(l=>samePort(position,l.port)) : undefined);
    const adjacentGroup=(leg:Leg,port:Port)=>{
      const group=latest.get(port.name);
      if(!group || group.plan || (group.transition && group.transition!==version)) return;
      const last=group.points[group.points.length-1];
      const entering=prior?.state.navigation==='進港中' && samePort(prior.legs[0]?.port,port) && sameVoyage(prior.state,leg);
      if((group.endIndex===i-1 || (entering && group.endIndex===i-2)) && ms(version.at)-ms(last.version.at)<=72*hour &&
          samePort(port,last.port) && sameVoyage(leg,last.leg) && (port!==unknownPort || leg.port===last.leg.port)) return group;
    };
    // Apply the same continuity rule to both candidates before choosing a leg.
    const eligible=({leg,port}:typeof first)=>{
      if(timely(leg,version.at)) return true;
      const ongoing=port && adjacentGroup(leg,port);
      return !!ongoing && !ongoing.issue && present(leg,version.at);
    };
    const secondDue=!!second && !samePort(first.port,second.port) && eligible(second);
    // Missing, future or contradictory dates do not prove that row one expired.
    const expiredFirst=secondDue && !!first.port && !!second.port && !samePort(previous,second.port) &&
      ms(first.leg.eta)<ms(second.leg.eta) && (!first.leg.etd || ms(first.leg.etd)>=ms(first.leg.eta)) && !eligible(first);
    const retained=secondDue && (samePort(previous,first.port) || expiredFirst);
    const chosen=match || (retained ? second : first);
    const point:Point={...chosen,port:chosen.port || unknownPort,version,state,direct:!!match};
    const g=adjacentGroup(point.leg,point.port);
    // Deleting a completed row moves the active leg up, not the vessel to another port.
    const sameActiveLeg=g && !g.issue && !!point.leg.token && point.leg.token===g.points[g.points.length-1].leg.token;
    const changedPrevious=retained && sincePrior<=6*hour && !!previous && !samePort(previous,identify(prior?.state.prev));
    const copied=sameState && (g?.issue===carried || (!sameActiveLeg && (switched || changedPrevious)));
    const issue=classifyStop(point,secondDue && !retained,copied,!!g && !g.issue);
    if(g && (g.issue || '')===issue) {
      g.points.push(point);g.endIndex=i;
      // A same-port shift is not a departure.
      if(g.transition===version) g.transition=undefined;
    } else {
      const group={points:[point],startIndex:i,endIndex:i,issue};
      groups.push(group);latest.set(point.port.name,group);
    }
  }
  // A quick correction on the same leg without departure is not a second call.
  for(const g of groups) {
    const next=frames[g.endIndex+1], first=g.points[0];
    if(g.plan || g.issue || g.transition || !next || ms(next.version.at)-ms(first.version.at)>hour/4 ||
        !sameVoyage(first.leg,next.state) || next.state.prev!==first.state.prev) continue;
    const same=samePort(first.port,next.legs[0]?.port);
    const rerouted=!same && first.leg.token && first.leg.token===next.state.token && stop(next.state) &&
      samePort(identify(next.state.position),next.legs[0]?.port);
    if((same && next.state.navigation==='航行') || rerouted)
      g.issue=`短時間內同一行程已改${rerouted?'港':'為航行'}（v${next.version.revision}），可能為填報更正。`;
  }
  return groups.map(g=>describe(g,vesselId,versions.length));
}