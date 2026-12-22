import { getSupabaseClient, getSupabaseConfig } from '../cloud';
import { cloudConfigIdentity } from '../cloudRecovery';
import { authorityConfig, readBrowserAuthority, sameAuthority, type BrowserAuthority } from '../cloudSourceAuthority';
import { deriveCalls, type PortCall, type Version } from './portHistory';

interface Head { id:string; name:string; count:number; latest:number }
interface Loaded extends Head { versions:Version[]; calls:PortCall[] }
export interface PortCache { identity:string; binding:BrowserAuthority; ships:Map<string,Loaded> }
export type Progress={ label:string; value?:number; total?:number };
export class HistoryUnavailable extends Error {}
const rpcName='sd_itinerary_record_port_calls_v1';
const invalid=()=>new Error('船報版本不完整，未套用這次結果。');
const changed=()=>new HistoryUnavailable('資料來源或存取權限已變更，請關閉並同步最新資料。');
const positive=(n:number)=>Number.isSafeInteger(n) && n>0;

// Cache lives only in one open main-site dialog, never in localStorage. Publish
// atomically after all pinned pages and a second authority check have passed.
export async function readCalls(actor:string,ship:string,cache:PortCache|undefined,signal:AbortSignal,report:(s:Progress)=>void) {
  const config=getSupabaseConfig();
  if (!config) throw new HistoryUnavailable('到港歷史需要雲端連線。');
  const identity=cloudConfigIdentity(config);
  if(cache && identity!==cache.identity) throw changed();
  const binding=await readBrowserAuthority(config,signal);
  if (!binding.admitted || binding.source!=='records-v1' || (cache && !sameAuthority(binding,cache.binding))) throw changed();
  const client=getSupabaseClient(authorityConfig(config,binding));
  if (!client) throw changed();
  const read=async (ranges:{id:string;lo:number;hi:number}[]|null)=>{
    signal.throwIfAborted();
    const {data,error}=await client.rpc(rpcName,{p_workspace_key:config.workspaceKey,p_actor_user_id:actor,p_vessel_id:ship||null,p_ranges:ranges}).abortSignal(signal);
    signal.throwIfAborted();
    if(error){
      if(['42883','PGRST202'].includes(error.code)) throw new HistoryUnavailable('到港歷史查詢尚未安裝，請聯絡管理員。');
      if(['P0001','42501','PGRST301','PGRST302'].includes(error.code)) throw changed();
      throw new Error('讀取失敗，請確認網路後重試。');
    }
    if(data?.ok!==true) throw changed();
    return data;
  };
  const {heads}:{heads:Head[]}=await read(null);
  if (!Array.isArray(heads) || heads.some(h=>!h || !h.id || typeof h.id!=='string' || (ship && h.id!==ship) ||
    !positive(h.latest)||!positive(h.count)||h.count>h.latest || (h.name!=null && typeof h.name!=='string')) ||
    new Set(heads.map(h=>h.id)).size!==heads.length) throw invalid();
  const ships=new Map(ship?cache?.ships:undefined);
  if(ship) ships.delete(ship);
  const pending=new Map<string,Loaded>();
  let total=0,done=0;
  for(const head of heads){
    const old=cache?.ships.get(head.id);
    if(old && old.latest===head.latest && old.count===head.count) {ships.set(head.id,{...old,...head});continue;}
    // Append-only ledger. Reload this ship if the manifest no longer looks like an append.
    const append=old && head.latest>old.latest && head.count-old.count===head.latest-old.latest;
    const versions=append?old.versions.slice():[];
    pending.set(head.id,{...head,versions,calls:[]});
    total+=head.count-versions.length;
  }
  const reading=()=>report({label:`讀取正式船報 ${done} / ${total} 版`,value:done,total});
  if(total) reading();
  while(done<total) {
    const ranges=[...pending.values()].filter(x=>x.versions.length<x.count).slice(0,100)
      .map(x=>({id:x.id,lo:x.versions[x.versions.length-1]?.revision||0,hi:x.latest}));
    const {versions}=await read(ranges);
    if (!Array.isArray(versions) || !versions.length || versions.length>128) throw invalid();
    for(const v of versions) {
      const target=pending.get(v?.id);
      if(!target || !positive(v.revision) || v.revision<= (target.versions[target.versions.length-1]?.revision||0) ||
        v.revision>target.latest || target.versions.length>=target.count || typeof v.at!=='string' || !Number.isFinite(Date.parse(v.at)) ||
        !Array.isArray(v.rows) || v.rows.length>2 || v.rows.some((r:Version['rows'][number])=>!r || typeof r!=='object' ||
          Array.isArray(r) || Object.entries(r).some(([k,t])=>k==='status'? !Array.isArray(t) || t.some(x=>typeof x!=='string') :
          k==='planMt'? !Number.isFinite(t): typeof t!=='string'))) throw invalid();
      target.versions.push(v); done++;
    }
    reading();
  }
  let processed=0;
  for(const item of pending.values()) {
    if(item.versions[item.count-1]?.revision!==item.latest) throw invalid();
    report({label:`比對到港紀錄 ${processed} / ${pending.size} 艘`,value:processed,total:pending.size});
    // Give the browser a chance to paint and accept cancellation between vessels.
    await new Promise(resolve=>setTimeout(resolve,0));
    signal.throwIfAborted();
    item.calls=deriveCalls(item.id,item.versions);
    ships.set(item.id,item);processed++;
  }
  if(processed) report({label:`完成比對 ${processed} 艘，核對資料來源…`,value:processed,total:processed});
  const latest=await readBrowserAuthority(config,signal);
  signal.throwIfAborted();
  if(!latest.admitted || !sameAuthority(binding,latest) || identity!==cloudConfigIdentity(getSupabaseConfig())) throw changed();
  return {cache:{identity,binding,ships},calls:heads.flatMap(h=>ships.get(h.id)!.calls)
    .sort((a,b)=>b.start.localeCompare(a.start)||Date.parse(b.lastAt)-Date.parse(a.lastAt)),added:done};
}
