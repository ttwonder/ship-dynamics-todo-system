import { useLayoutEffect, useRef, useState } from 'react';
import { HistoryUnavailable, readCalls, type PortCache, type Progress } from './portCloud';
import type { PortCall } from './portHistory';

interface Result { ship:string; at:Date; added:number; calls:PortCall[] }
export const PORT_HISTORY_REFRESH_MINUTES=2;
const checking={label:'正在核對雲端版本…'};
export function usePortHistory(actor:string,ship:string) {
  const cache=useRef<PortCache|undefined>(undefined);
  const [result,setResult]=useState<Result>();
  const [progress,setProgress]=useState<Progress|undefined>(checking);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const [names,setNames]=useState(new Map<string,string>());
  useLayoutEffect(()=>{
    let active=true, running=false, controller:AbortController|undefined, next=0, timeout=0;
    const cancel=()=>{active=false;window.clearTimeout(next);window.clearTimeout(timeout);controller?.abort();};
    const run=async()=>{
      if(!active || running) return;
      running=true;
      window.clearTimeout(next);
      controller=new AbortController();
      const {signal}=controller;
      const report=(step:Progress)=>{
        if(!active || signal.aborted) return;
        setProgress(step);
        window.clearTimeout(timeout);
        timeout=window.setTimeout(()=>controller?.abort(),25000);
      };
      setError('');report(checking);
      let schedule=true;
      try {
        const response=await readCalls(actor,ship,cache.current,signal,report);
        if(!active) return;
        cache.current=response.cache;
        const known=new Map([...response.cache.ships].map(([id,v])=>[id,v.name]));
        setNames(known);
        setResult({ship,at:new Date(),added:response.added,calls:response.calls});
      } catch(e) {
        if(!active) return;
        schedule=false;
        const blocked=e instanceof HistoryUnavailable || (e as Error)?.name==='BrowserAuthorityError';
        if(blocked){cache.current=undefined;setResult(undefined);setNames(new Map());}
        setError(signal.aborted?'查詢逾時，請重試。':e instanceof HistoryUnavailable?e.message:
          blocked?'目前無法確認資料來源，請重新同步。':'讀取失敗或版本不完整，請重試。');
      } finally {
        running=false;
        if(active){
          window.clearTimeout(timeout);setProgress(undefined);
          if(schedule) next=window.setTimeout(()=>{if(document.visibilityState==='visible') void run();},PORT_HISTORY_REFRESH_MINUTES*60_000);
        }
      }
    };
    const resume=()=>{if(document.visibilityState==='visible') void run();};
    const start=window.setTimeout(run,0);
    setProgress(checking);setError('');
    document.addEventListener('visibilitychange',resume);window.addEventListener('focus',resume);
    return ()=>{
      cancel();window.clearTimeout(start);
      document.removeEventListener('visibilitychange',resume);window.removeEventListener('focus',resume);
    };
  },[actor,ship,retry]);
  return {result:result?.ship===ship?result:undefined,progress,error,names,refresh:()=>setRetry(v=>v+1)};
}