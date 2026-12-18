import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AppData } from './types';
import { taskVesselIds } from './taskVesselScope';
import { taskProgressForVessel, usesPerVesselProgress } from './taskVesselProgress';
import { vesselSelectionDisplayName } from './vesselDisplay';
import { richTextToPlainText } from './richText';
import { todayDate, nowIso, uid } from './utils';
import { isTrackingDeleted } from './tracking/trackingDeletion';
import type { ShoreCommand, ShoreTarget } from './shoreCaseLifecycle';
import './shoreCases.css';

type Kind=Exclude<ShoreTarget['kind'],'decision'>;
type Props={data:AppData; actorId:string; tab:string; blocked:boolean;
  load:(vessel:string)=>Promise<boolean>; submit:(command:ShoreCommand)=>Promise<boolean>};
type Row={target:ShoreTarget; ships:string[]; description:string; status:string; effect:string; closed:boolean; date?:string; engineering?:boolean};
const keyOf=(row:Row)=>JSON.stringify([row.target.kind,row.target.id,row.target.member,row.target.version]);

// A separate, lifecycle-only projection. Never pass the wider roster to ordinary
// editors, exports, meeting management, or the personal work list.
export default function ShoreCaseActions(props:Props){
  const [open,setOpen]=useState(false);
  return <><button type="button" className="btn small primary" disabled={props.blocked} onClick={()=>setOpen(true)}>全船結案</button>
    {open&&createPortal(<CaseDialog {...props} dismiss={()=>setOpen(false)}/>,document.body)}</>;
}
function CaseDialog({data,actorId,tab,load,submit,dismiss,blocked}:Props & {dismiss:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [kind,setKind]=useState<Kind>(tab==='tracking'?'tracking':tab==='internalControl'?'internal-control':'task');
  const [closed,setClosed]=useState(tab==='closed');
  const [vessel,setVessel]=useState(''), [query,setQuery]=useState('');
  const [date,setDate]=useState(todayDate),[cancelled,setCancelled]=useState(false);
  const [busy,setBusy]=useState(false),[done,setDone]=useState(false),[message,setMessage]=useState('');
  const [selected,setSelected]=useState<string[]>([]);
  const pending=useRef(false);
  useEffect(()=>{const node=dialog.current!;node.showModal();return()=>node.close();},[]);
  const ships=useMemo(()=>data.vessels.filter(v=>v.isActive),[data.vessels]);
  const names=useMemo(()=>new Map(ships.map(v=>[v.id,vesselSelectionDisplayName(v)])),[ships]);
  const shipText=(row:Row)=>row.target.kind==='decision'?'未指定船舶':row.ships.map(id=>names.get(id)).join('、');
  // Keep graph resolution and rich text conversion out of the keystroke path.
  const projected=useMemo(()=>{
    const list:Row[]=[];
    const casesById=new Map<string,AppData['internalControlCases'][number]>();
    if(kind==='task'||(kind==='tracking'&&vessel))for(const item of data.internalControlCases){
      const id=item.id;
      if(!casesById.has(id))casesById.set(id,item); // Preserve first-match display semantics.
    }
    if(kind==='task')for(const task of data.tasks){
      const ids=taskVesselIds(task),split=usesPerVesselProgress(task);
      const ic=task.internalControlCaseId&&casesById.get(task.internalControlCaseId);
      const description=richTextToPlainText(task.description);
      for(const member of split?ids:[undefined]){
        const progress=member?taskProgressForVessel(task,member):task;
        list.push({target:{kind,id:task.id,member,version:task.updatedAt},ships:member?[member]:ids,
          description,status:richTextToPlainText(progress.status),closed:progress.isClosed,date:progress.closedDate,
          effect:split?'本船進度，全部完成時同步決議':task.sourceMeetingId?'要事＋會議決議':ic?ic.trackingItemId?'要事＋內控＋跟蹤':'要事＋內控':ids.length>1?'整案（所有列出船舶）':'要事'});
      }
    }else if(kind==='internal-control')for(const c of data.internalControlCases){
      list.push({target:{kind,id:c.id,version:c.updatedAt},ships:[c.vesselId],description:richTextToPlainText(c.description),status:richTextToPlainText(c.status),
        closed:c.isClosed,date:c.closedDate,effect:`內控${c.linkedTaskId?'＋要事':''}${c.trackingItemId&&c.trackingLinkState!=='invalid'?'＋跟蹤':''}`});
    }else if(vessel)for(const t of data.trackingItems||[]){
      if(isTrackingDeleted(t)||t.vesselId!==vessel)continue;
      const ic=t.linkState==='active'&&t.linkedCaseId&&casesById.get(t.linkedCaseId);
      list.push({target:{kind,id:t.id,version:t.updatedAt},ships:[t.vesselId],description:`${t.referenceNo}｜${t.description}`,status:t.progress,
        closed:t.isClosed,date:t.closedDate,engineering:t.kind==='engineering',effect:`${t.kind==='engineering'?'工程':'配件／物料'}${ic?'＋內控':''}${ic&&ic.linkedTaskId?'＋要事':''}`});
    }
    if(kind==='task'&&!vessel)for(const meeting of data.meetings){
      if(meeting.vessels.length)continue;
      for(const decision of meeting.taskItems){
        list.push({target:{kind:'decision',id:meeting.id,member:decision.id,version:meeting.updatedAt},ships:[],
          description:`${meeting.subject}｜${richTextToPlainText(decision.description)}`,status:meeting.status||'追蹤中',
          closed:decision.isClosed===true,date:decision.closedDate,effect:'僅此決議，不關閉會議'});
      }
    }
    return list.filter(row=>(row.target.kind==='decision'||row.ships.length>0)&&row.ships.every(id=>names.has(id))&&(!vessel||row.ships.includes(vessel)))
      .map(row=>({row,search:[row.description,row.status,row.effect,row.target.id,...row.ships.map(id=>names.get(id))].join(' ').toLowerCase()}));
  },[data,kind,names,vessel]);
  const rows=useMemo(()=>{
    const needle=query.trim().toLowerCase();
    return projected.filter(({row,search})=>row.closed===closed&&search.includes(needle)).map(({row})=>row);
  },[projected,closed,query]);
  const selectedKeys=new Set(selected);
  const chosen=rows.filter(row=>selectedKeys.has(keyOf(row)));
  const stale=chosen.length!==selected.length;
  const reset=()=>{setSelected([]);setDone(false);setMessage('');setCancelled(false);};
  const changeShip=async(id:string)=>{
    reset();setVessel('');
    if(kind==='tracking'&&id){
      setBusy(true);
      try{if(!await load(id)){setMessage('未能讀取跟蹤資料，請重新選船。');return;}}
      catch{setMessage('讀取失敗，請重新選船。');return;}
      finally{setBusy(false);}
    }
    setVessel(id);
  };
  const engineering=chosen.some(row=>row.engineering);
  const execute=async()=>{
    if(pending.current||busy||blocked||stale||!chosen.length||chosen.length>100||(!closed&&!date))return;
    const operation=closed?'重新開啟':`結案（${date}）`;
    const summary=chosen.map(row=>`${shipText(row)}｜${row.description.slice(0,60)}｜${row.effect}`).join('\n');
    if(!confirm(`確認${operation}以下 ${chosen.length} 筆？\n${summary}\n保留建立人、期限、送達或完工日期。${closed?'重開會清除目前結案日期，保留操作歷史，按現任分管接手。':''}${!closed&&engineering?`\n工程結案結果：${cancelled?'取消':'正常完成'}`:''}`))return;
    pending.current=true;setBusy(true);setDone(false);setMessage('正在核對並保存…');
    try{
      const ok=await submit({actorId,operationId:uid('shore'),at:nowIso(),close:!closed,date,targets:chosen.map(r=>r.target),outcome:engineering&&cancelled?'cancelled':'completed'});
      if(ok){reset();setDone(true);setMessage(`已${operation} ${chosen.length} 筆`);}
      else setMessage('未確認完成，請核對保存狀態及最新資料。');
    }catch(e){setMessage(e instanceof Error?e.message:'操作未確認完成');}
    finally{pending.current=false;setBusy(false);}
  };
  return <dialog className="shore-cases no-print" ref={dialog} aria-label="全船結案與重開" onCancel={e=>{e.preventDefault();if(!busy)dismiss();}}>
    <div className="shore-line"><strong>全船結案與重開</strong><small>只改結案狀態，不變更船舶分管或原建立人。</small>
      <button type="button" className="btn small ghost" disabled={busy} onClick={dismiss}>關閉視窗</button></div>
    <div className="shore-line">
      <select disabled={busy} aria-label="案件類型" value={kind} onChange={e=>{reset();setKind(e.target.value as Kind);setQuery('');setVessel('');}}>
        <option value="task">要事／會議待辦</option><option value="internal-control">內控異常</option><option value="tracking">配件／物料／工程</option>
      </select>
      <select disabled={busy} aria-label="案件船舶" value={vessel} onChange={e=>void changeShip(e.target.value)}>
        <option value="">{kind==='tracking'?'請選擇船舶':'全部船舶'}</option>{ships.map(s=><option key={s.id} value={s.id}>{names.get(s.id)}</option>)}
      </select>
      <input type="search" disabled={busy} placeholder="船名、內容、單號" aria-label="搜尋全船案件" value={query} onChange={e=>{reset();setQuery(e.target.value);}}/>
      {[false,true].map(value=><button type="button" key={String(value)} className={`btn small ${closed===value?'primary':'ghost'}`} aria-pressed={closed===value} disabled={busy} onClick={()=>{reset();setClosed(value);}}>{value?'已結案／重開':'未結案'}</button>)}
    </div>
    <div className="shore-scroll"><table><thead><tr><th>選取</th><th>船舶</th><th>內容／單號</th><th>狀態</th><th>影響範圍</th></tr></thead>
      <tbody>{rows.map(row=>{const key=keyOf(row),checked=selectedKeys.has(key);return <tr key={key}>
        <td><input type="checkbox" data-case={row.target.id} data-member={row.target.member||''} aria-label={`${shipText(row)} ${row.description}`} checked={checked} disabled={busy||(!checked&&selected.length>=100)} onChange={()=>{setDone(false);setMessage('');setSelected(checked?selected.filter(k=>k!==key):[...selected,key]);}}/></td>
        <td>{shipText(row)}</td><td>{row.description}</td><td>{row.date||row.status||'—'}</td><td>{row.effect}</td></tr>;})}</tbody></table>
      {!rows.length&&<p>{busy?'讀取中…':kind==='tracking'&&!vessel?'請先選船讀取跟蹤項目。':'沒有符合條件的案件。'}</p>}
    </div>
    <div className="shore-line"><span>{rows.length} 筆｜已選 {chosen.length} / 100</span>
      {!!selected.length&&<button type="button" disabled={busy} className="btn small ghost" onClick={reset}>取消選取</button>}
      {!closed&&<label>結案日期 <input type="date" disabled={busy} value={date} onChange={e=>setDate(e.target.value)}/></label>}
      {!closed&&engineering&&<label><input type="checkbox" checked={cancelled} disabled={busy} onChange={e=>setCancelled(e.target.checked)}/>工程以取消結案</label>}
      <button type="button" className="btn small primary" disabled={busy||blocked||stale||!chosen.length||(!closed&&!date)} onClick={()=>void execute()}>{closed?'確認重開':'確認結案'}</button></div>
    <div role="status" data-done={done}>{message|| (stale?'已選案件有變更，請取消選取後重新核對。':'')}</div>
  </dialog>;
}
