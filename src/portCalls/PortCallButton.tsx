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
  return <><button type="button" className="btn small port-call-entry" aria-haspopup="dialog" onClick={()=>{setError(false);setOpen(true);}}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="5" r="3"/><path d="M12 8v13M8 11h8M3 14q1 6 9 8 8-2 9-8M3 17v-3h3m12 0h3v3"/>
      </svg>到港歷史
    </button>
    {open && <dialog ref={dialog} className="port-history no-print" aria-label="到港歷史" onCancel={close}>
      {List?<List {...props} close={close}/>:<div role="status">{error?'無法開啟到港歷史，請關閉後重試。':'正在載入到港歷史…'} <button type="button" onClick={close}>關閉</button></div>}
    </dialog>}
  </>;
}
