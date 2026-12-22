import { useEffect, useRef, useState, type ComponentType } from 'react';
import type { Vessel } from '../types';

export interface CallProps { actor:string; vessels:Vessel[]; initialShip?:string; canExport:boolean; close:()=>void }

export default function PortCallButton(props:Omit<CallProps,'close'>) {
  const [open,setOpen]=useState(false);
  const [List,setList]=useState<ComponentType<CallProps>|null>(null);
  const [error,setError]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    if(!open) return;
    let alive=true;
    const el=dialog.current!;
    el.showModal();
    if(!List) void import('./PortCalls').then(m=>{if(alive) setList(()=>m.default);},()=>{if(alive) setError(true);});
    return ()=>{alive=false;el.close();};
  },[open]);
  const close=()=>setOpen(false);
  return <><button type="button" className="btn small ghost" onClick={()=>{setError(false);setOpen(true);}}>到港歷史</button>
    {open && <dialog ref={dialog} className="port-history no-print" aria-label="到港歷史" onCancel={close}>
      {List?<List {...props} close={close}/>:<div role="status">{error?'無法開啟到港歷史，請關閉後重試。':'正在載入到港歷史…'} <button type="button" onClick={close}>關閉</button></div>}
    </dialog>}
  </>;
}
