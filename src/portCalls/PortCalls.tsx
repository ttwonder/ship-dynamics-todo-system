import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { vesselHistoryDisplayName, vesselSelectionDisplayName } from '../vesselDisplay';
import type { CallProps } from './PortCallButton';
import { dateMatch, levelNames, local, reviewLabel, unique, type DateMode, type PortCall } from './portHistory';
import { PORT_HISTORY_REFRESH_MINUTES, usePortHistory } from './usePortHistory';
import { sortShipItineraryVesselsByEnglishName, type ItineraryVesselNameSource } from '../itinerary/itineraryVesselDisplay';
import { clean, portAlias } from './ports';
import './portCalls.css';

const levels={AB:'A+B',...levelNames,ABCD:'全部'};
const pageSize=100;
const stamp=(v:string)=>v.slice(0,10).replace(/-/g,'/');
const clock=(d:Date)=>d.toLocaleTimeString('zh-TW',{hour12:false});
const initial={area:'',country:'',port:'',from:'',to:'',kw:'',mode:'overlap' as DateMode};
const distinct=(rows:PortCall[],key:'name'|'area'|'country')=>unique(rows.map(c=>c.port[key])).sort((a,b)=>a.localeCompare(b,'zh-TW'));
const label=(x:PortCall)=>x.level==='C'?reviewLabel(x):x.basis==='港名相符'?'':x.basis==='港名推定'?'推定':x.basis;
function range(x:PortCall) {
  if(!x.start) return '日期待核';
  if(x.start===x.end) return stamp(x.start);
  return stamp(x.start)+' – '+stamp(x.end).slice(x.start.slice(0,4)===x.end.slice(0,4)?5:0);
}
function Evidence({call:c}:{call:PortCall}) {
  return <div className="pc-trace">
    <strong>{c.level} · {levels[c.level]}　{c.port.name} {c.port.zh} · {c.port.country} · {c.port.area}　{c.voy}</strong>
    <div>{c.reason} {c.warnings.join('；')}</div>
    <div>以下按保存版本排列。時間按港口 LT 換算，時區不明時保留 UTC。ETA／ETB／ETD 都是預計，並非實際抵靠離。</div>
    <ol>{c.points.map(({version:v,leg:l,state:s,source,direct})=>{
      const when=(at?:string)=>local(at,l.portZone) || (at?new Date(at).toUTCString():'—');
      return <li key={v.revision}>
        <b>v{v.revision}　{when(v.at)} {l.portZone}　{c.plan?'計畫':c.level==='C'?'待核':direct?'港名相符':'依行程推定'}</b>　
        位置 {s.position||'—'} · {s.navigation||'—'} · {s.loadState||'—'} · {s.status?.join(' / ')||'—'}　上一港 {s.prev||'—'}
        <div>行程 v{source} · {l.voy} {l.port} · {l.purpose||'—'} · {l.cargo||'—'} {l.planMt!=null?`（計畫 ${l.planMt} MT）`:''}　抵 {l.draftIn||'—'}　離 {l.draftOut||'—'}</div>
        <div>ETA {when(l.eta)}　ETB {when(l.etb)}　ETD {when(l.etd)}　原欄時區 {(['etaZone','etbZone','etdZone'] as const).map(k=>l[k]||'—').join(' / ')}</div>
      </li>;
    })}</ol>
    {c.transition && <div>後續 v{c.transition.revision} · {local(c.transition.at,c.zone)||c.transition.at} · 上一港 {c.transition.rows[0]?.prev} · {c.transition.rows[0]?.loadState} · {c.transition.rows[0]?.navigation}。僅作旁證。</div>}
  </div>;
}

export default function PortCalls({actor,vessels,initialShip,canExport,close}:CallProps){
  const [ship,setShip]=useState(initialShip||'');
  const [filters,setFilters]=useState(initial);
  const [level,setLevel]=useState<keyof typeof levels>('AB');
  const [expanded,setExpanded]=useState('');
  const [more,setMore]=useState(false);
  const [rules,setRules]=useState(false);
  const [limit,setLimit]=useState(pageSize);
  const [exporting,setExporting]=useState(false);
  const [exportError,setExportError]=useState('');
  const screen=useRef<HTMLDivElement>(null);
  const {result,progress,error,names,refresh}=usePortHistory(actor,ship);
  const shipNames=useMemo(()=>{
    const options=new Map<string,ItineraryVesselNameSource>(vessels
      .filter(v=>v.isActive || names.has(v.id) || v.id===ship).map(v=>[v.id,v]));
    for(const [id,name] of names) if(!options.has(id)) options.set(id,{id,name});
    const ordered=sortShipItineraryVesselsByEnglishName([...options.values()]);
    return new Map(ordered.map(v=>[v.id,names.has(v.id)
      ? vesselHistoryDisplayName(v.id,names.get(v.id)!,vessels) : vesselSelectionDisplayName(v)]));
  },[vessels,names,ship]);
  const {from,to,mode,area,country,port,kw}=filters;
  const invalid=!!(from && to && to<from);
  const calls=result?.calls || [];
  const matches=useMemo(()=>{
    const term=clean(kw), alias=portAlias(term);
    return invalid?[]:calls.filter(x=>(!area||x.port.area===area) && (!country||x.port.country===country) && (!port||x.port.name===port)
      && dateMatch(x,from,to,mode) && (!term || alias===x.port.name || clean([shipNames.get(x.vesselId),x.port.name,x.port.zh,x.port.country,x.voy,x.activity,x.cargo,
        ...x.evidence.map(p=>p.leg.port)].join(' ')).includes(term)));
  },[calls,shipNames,filters]);
  const shown=matches.filter(x=>level.includes(x.level));
  const reviewCounts=new Map<string,number>();
  if(level==='C') for(const c of shown) {
    const key=reviewLabel(c);
    reviewCounts.set(key,(reviewCounts.get(key)||0)+1);
  }
  const matchedShipIds=new Set(shown.map(x=>x.vesselId));
  const ships=[...shipNames.keys()].filter(id=>matchedShipIds.has(id));
  const gap=!!(from||to) && mode==='overlap' && shown.some(c=>!c.plan && !dateMatch(c,from,to,'exact'));
  const change=(patch:Partial<typeof initial>)=>setFilters(cur=>({...cur,...patch}));
  const reset=()=>{setFilters(initial);setLevel('AB');setShip('');setMore(false);};
  const guard=useRef(0);
  useLayoutEffect(()=>{
    setLimit(pageSize);setExpanded('');setExportError('');if(screen.current)screen.current.scrollTop=0;
  },[filters,level,ship]);
  useLayoutEffect(()=>{guard.current++;setExporting(false);return ()=>{guard.current++;};},[filters,level,result,ship,canExport,error]);
  const canDownload=canExport && result && !progress && !error && shown.length && !exporting;
  async function download(){
    if(!canDownload || !result) return;
    const ticket=guard.current;
    setExporting(true);setExportError('');
    try{
      const {workbook}=await import('./portExcel');
      const file=await workbook(shown,shipNames,result.at);
      if(ticket!==guard.current) return;
      const a=document.createElement('a');a.href=URL.createObjectURL(file);a.download=`到港歷史-${result.at.toISOString().slice(0,10)}.xlsx`;a.click();
      window.setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    }catch{if(ticket===guard.current)setExportError('Excel 匯出失敗，請重試。');}
    finally{if(ticket===guard.current)setExporting(false);}
  }
  const choices=calls.filter(c=>(!area||c.port.area===area) && (!country||c.port.country===country));
  const options=(key:'area'|'country'|'name',current:string)=>unique([...distinct(key==='name'?choices:key==='country'&&area?calls.filter(c=>c.port.area===area):calls,key),current]).filter(Boolean).map(x=><option key={x}>{x}</option>);
  return <div className="pc-shell">
    <header><h2>到港歷史</h2><span className="pc-muted">{result?`${error?'上次成功':'已核對'} ${clock(result.at)}`:'正式行程'}<span className="pc-wide"> · 開啟時每 {PORT_HISTORY_REFRESH_MINUTES} 分鐘檢查</span></span>
      <div><button onClick={()=>setRules(!rules)} aria-expanded={rules}>判讀說明</button><button disabled={!!progress} onClick={refresh}>{error?'重試':'更新'}</button>
      {canExport&&<button disabled={!canDownload} onClick={download}>{exporting?'產生中…':'匯出 Excel'}</button>}
      <button className="pc-close" onClick={close} aria-label="關閉到港歷史">關閉</button></div>
    </header>
    {rules&&<section className="pc-help">
      <b>A 高可信</b>：拋錨／停泊時港名相符，或多日船報、錨泊轉靠泊、作業與載況等線索之一獲後續航行及上一港佐證。<br/>
      <b>B 高度可能</b>：按海域、在港狀態與行程時間推定；位置空白須同航次連續在港及後續離港佐證。<b>C 待核</b>：有狀態但港口不明或資料矛盾。<b>D 計畫</b>：無對應在港船報。<br/>
      預設 A+B。新船報可補強同段早期紀錄；「含推定」表示部分船報未寫明港名，點列可查各版依據。<br/>
      比對各版正式前兩列及相鄰版本，連續同港換碼頭合併。刪列連帶更新上一港只算一項線索；ETA 過期不算到港。拋錨不一定等泊，待令、加油另列。<br/>
      日期是保存時刻換算港口當地時間（LT），計畫列採預計日期。期間重疊不等於每天有船報；「僅有船報日」排除計畫與空檔。未查到不等於沒去過。<br/>
      貨物與吃水取對應航段填報值，不加總。計畫期間採 ETA 至 ETD（缺 ETD 只列 ETA）。港名依已知別名及國別判別，未分類可搜尋原港名。波斯灣組含富加拉、阿曼與紅海港口，不含途經海域。
    </section>}
    <section className="pc-tools" aria-label="篩選到港歷史">
      <select className="pc-ship" aria-label="船舶" value={ship} onChange={e=>setShip(e.target.value)}><option value="">全部船舶 · 反查</option>
        {[...shipNames].map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>
      <select aria-label="區域" value={area} onChange={e=>change({area:e.target.value,port:'',country:''})}><option value="">全部區域</option>{options('area',area)}</select>
      <select aria-label="港口" value={port} onChange={e=>change({port:e.target.value})}><option value="">全部港口</option>{options('name',port)}</select>
      <label>起<input aria-label="起日（港口 LT）" type="date" value={from} onChange={e=>change({from:e.target.value})}/></label>
      <label>迄<input aria-label="迄日（含當日）" type="date" value={to} onChange={e=>change({to:e.target.value})}/></label>
      <input type="search" aria-label="搜尋港名、航次、作業或貨物" placeholder="港名、航次、作業、貨物…" value={kw} onChange={e=>change({kw:e.target.value})}/>
      <button aria-expanded={more} onClick={()=>setMore(!more)}>篩選{country||mode!=='overlap'?' •':''}</button><button onClick={reset}>重設</button>
    </section>
    {more&&<section className="pc-extra">
      <select aria-label="國家／地區" value={country} onChange={e=>change({country:e.target.value,port:''})}><option value="">全部國家／地區</option>{options('country',country)}</select>
      <select aria-label="日期比對" value={mode} onChange={e=>{const mode=e.target.value as DateMode;change({mode});if(mode==='first'||(mode==='exact'&&level==='D'))setLevel('AB');}}>
        <option value="overlap">期間重疊</option><option value="exact">僅有船報日</option><option value="first">首次在港船報（A+B）</option>
      </select>
      {!ship&&ships.map(id=><button key={id} onClick={()=>setShip(id)}>{shipNames.get(id)}</button>)}
    </section>}
    <section className="pc-tally" aria-label="到港證據分級">
      {(Object.keys(levels) as (keyof typeof levels)[]).map(k=><button key={k} aria-pressed={level===k} disabled={(mode==='first'&&(k==='C'||k==='D'))||(mode==='exact'&&k==='D')} data-level={k} onClick={()=>setLevel(k)}>
        {k.length===1?k+' ':''}{levels[k]} <b>{result?matches.filter(x=>k.includes(x.level)).length:'–'}</b></button>)}
      {result&&!invalid&&<strong>{ships.length} 艘 · {distinct(shown,'name').filter(p=>p!=='港名未定').length} 港 · {shown.length} 筆</strong>}
    </section>
    <div className="pc-status" role="status" aria-live="polite" aria-atomic="true">
      {progress&&<><progress aria-label={progress.label} value={progress.value} max={progress.total}/>{progress.label}{result?' · 暫顯上次結果':''}</>}
      {!progress&&!error&&result&&<>{result.added?`已讀取 ${result.added} 版`:'已核對，無新增版本'} · 點選列查看船報與修正依據</>}
      {error&&<span role="alert">{error}{result?' 暫顯上次結果，並非最新。':''}</span>}
      {invalid&&<span role="alert">起日不能晚於迄日。</span>}{exportError&&<span role="alert">{exportError}</span>}
      {reviewCounts.size>0&&<span aria-label="待核原因">{[...reviewCounts].sort((a,b)=>b[1]-a[1]).map(([key,count])=>`${key} ${count}`).join(' · ')}</span>}
      {gap&&<span>部分日期為船報間隔，請用「僅有船報日」核實。</span>}
    </div>
    <div ref={screen} className="pc-screen" aria-busy={!!progress}>
      <table className={ship?'pc-solo':''} aria-label="到港歷史清單"><thead><tr>
        <th>日期 LT{!ship&&<span className="pc-narrow">／船舶</span>}</th>{!ship&&<th className="pc-vessel">船舶</th>}
        <th className="pc-voy">航次</th><th>港口</th><th className="pc-zone">港口時區</th><th>作業<span className="pc-narrow">／貨量</span></th><th className="pc-cargo">貨物／貨量（填報）</th>
        <th>抵<span className="pc-narrow">離</span>吃水 A/F</th><th className="pc-out">離吃水 A/F</th><th aria-label="明細"/>
      </tr></thead><tbody>
      {shown.slice(0,limit).map(c=>{
        const open=expanded===c.id, toggle=()=>setExpanded(open?'':c.id);
        return <Fragment key={c.id}><tr data-level={c.level} onClick={toggle} className={open?'pc-open':''}>
          <td><b className="pc-code" title={levels[c.level]}>{c.level}</b> {range(c)}{label(c)&&<small> {label(c)}</small>}
            {!ship&&<small className="pc-narrow">{shipNames.get(c.vesselId)}</small>}</td>
          {!ship&&<td className="pc-vessel">{shipNames.get(c.vesselId)}</td>}
          <td className="pc-voy">{c.voy||'—'}</td><td><strong>{c.port.name}</strong><small className="pc-narrow">{c.zone||'時區待核'}{c.zoneWarning?' ⚠':''}</small></td>
          <td className="pc-zone">{c.zone||'待核'}{c.zoneWarning?' ⚠':''}</td><td>{c.activity}<small className="pc-narrow">{c.cargo}</small></td>
          <td className="pc-cargo" title={c.cargo}>{c.cargo||'—'}</td><td>{c.din||'—'}<small className="pc-narrow">{c.dout||'—'}</small></td><td className="pc-out">{c.dout||'—'}</td>
          <td><button aria-label={`船報明細 ${c.port.name} ${c.start}`} aria-expanded={open} onClick={e=>{e.stopPropagation();toggle();}}>{open?'▾':'›'}</button></td>
        </tr>{open&&<tr><td className="pc-detail" colSpan={ship?9:10}><Evidence call={c}/></td></tr>}</Fragment>;
      })}</tbody></table>
      {result&&!shown.length&&!invalid&&<div className="pc-empty">此條件沒有{level==='ABCD'?'紀錄':levels[level]+'紀錄'}。{matches.length>0&&<button onClick={()=>setLevel('ABCD')}>查看其他分級</button>}</div>}
      {shown.length>limit&&<button onClick={()=>setLimit(limit+pageSize)}>顯示更多（已列 {limit} / {shown.length}）</button>}
    </div>
    <footer>港口 LT，非實際抵離時間。吃水 A/F：艉／艏。貨量與吃水為填報值。<span className="pc-wide">　預設 A+B。港名可由行程推定，D 僅為計畫。</span></footer>
  </div>;
}