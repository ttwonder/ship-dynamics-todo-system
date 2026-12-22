import { lazy, memo, Suspense, useEffect, useMemo, useState } from 'react';
import type { InternalControlCase, ScheduleKind, TaskItem, UserAccount, Vessel, VesselAttentionLevel, WeeklyAttentionKey } from './types';
import { todayDate } from './runtimeUtils';
import { taipeiDateKey, taipeiDaysDiff } from './taipeiTime';
import { dashboardVesselDisplayName } from './vesselDisplay';
import { taskVesselIds } from './taskVesselScope';
import { deriveVesselAttention, manualVesselAttentionAllowed, VESSEL_ATTENTION_LEVELS, vesselAttentionClass, vesselAttentionPriorityCount } from './vesselAttention';
import QuickMorningPicker from './QuickMorningPicker';
import FleetBriefButton from './FleetBriefButton';
import PortCallButton from './portCalls/PortCallButton';
import type {FleetBriefCapture} from './fleetBriefTypes';
import FleetRiskEntry from './fleetRisk/FleetRiskEntry';
import {useFleetRisk,type FleetRiskController} from './fleetRisk/useFleetRisk';
import {fleetRiskRowsByVessel,fleetRiskCardNotice,fleetRiskCardDescription} from './fleetRisk/cardRisk';
import { vesselAttentionTasks } from './taskAttention';
import { taskIsClosedForScope, taskIsClosedForVessel } from './taskVesselProgress';
import { automaticScheduleKind, formatCompleteScheduleDisplay, nextScheduleKind } from './scheduleTime';
import { userCanManageVesselByAssignmentOrDelegation } from './vesselDelegation';
import { meetingCreatesVesselAbnormalAlert, type DashboardMeetingAlert } from './meetingVesselAttention';
import VesselFilterControls from './VesselFilterControls';
import ImportantSummary from './VesselImportantSummary';
import { attentionFilterGroup, effectiveVesselManagerNames, emptyVesselFilterState, matchesVesselFilterGroups, shipTypeFilterOptions, supervisorIdsForVessel, vesselSupervisorOptions } from './vesselDashboardFilters';
import { WEEKLY_ATTENTION_OPTIONS } from './weeklyAttention';
import type { VesselAttentionSaveState } from './vesselAttentionSaveQueue';
import { dashboardVesselCardId } from './dashboardVesselReturn';
import type { ItineraryMainActor } from './itinerary/itineraryCloud';

import { itineraryOperationalSourceLabel, type ItineraryOperationalFeedRecord } from './itinerary/itineraryOperationalProjection';
import type { ItineraryOperationalFeed } from './itinerary/useItineraryOperationalProjection';

const ItineraryDashboard = lazy(() => import('./itinerary/ItineraryDashboard'));
const VesselImportantSummary = memo(ImportantSummary);

const attentionLevelLabel = (level: VesselAttentionLevel) => level === '特別關注' ? level : `${level}關注`;
const automaticAttentionLevelLabel = (level: VesselAttentionLevel, hasPscWindow: boolean) =>
  `${attentionLevelLabel(level)}${level === '高' && hasPscWindow ? '-PSC' : ''}`;

interface DashboardProps {
  fleetRisk?: FleetRiskController;
  user: UserAccount;
  itineraryActor: ItineraryMainActor;
  itineraryOperationalFeed?: ItineraryOperationalFeed;
  users: UserAccount[];
  supervisorOrder?: string[];
  onSaveSupervisorOrder?: (ids: string[], expected: string[] | undefined) => Promise<boolean>;
  vessels: Vessel[];
  tasks: TaskItem[];
  calendarTasks: TaskItem[];
  internalControlCases: InternalControlCase[];
  meetings: DashboardMeetingAlert[];
  selected: string[];
  setSelected: (ids: string[]) => void;
  batchSelected: string[];
  setBatchSelected: (ids: string[]) => void;
  onOpenVessel: (id: string) => void;
  onEdit: (id: string) => void;
  onAddTask: (id: string) => void;
  onToggleAttention: (vesselId: string, key: WeeklyAttentionKey) => void;
  attentionSaveStates?: Record<string, VesselAttentionSaveState>;
  onRetryAttentionSave?: (vesselId: string) => void;
  onAdjustAttention: (vesselId: string, manualAttentionLevel: VesselAttentionLevel | '') => void;
  onStartMeeting: (requestedIds?: string[]) => void;
  onPrepareFleetBrief: (stillOpen:()=>boolean, readRisk:FleetRiskController['readSnapshot'])=>Promise<FleetBriefCapture>;
  briefScopeKey?: string;
  onOpenReport: () => void;
  onTaskMetric: (mode: 'open' | 'high' | 'overdue') => void;
  onOpenBatchManagedVessels: () => void;
  canEdit: boolean;
  canCreateTasks: boolean;
  canUseMeetings: boolean;
  canUseReports: boolean;
  historyVessels?: Vessel[];
}

export default function Dashboard({ fleetRisk, user, itineraryActor, itineraryOperationalFeed, users, supervisorOrder, onSaveSupervisorOrder, vessels, tasks, calendarTasks, internalControlCases, meetings, selected, setSelected, batchSelected, setBatchSelected, onOpenVessel, onEdit, onAddTask, onToggleAttention, attentionSaveStates = {}, onRetryAttentionSave = () => undefined, onAdjustAttention, onStartMeeting, onPrepareFleetBrief, briefScopeKey, onOpenReport, onTaskMetric, onOpenBatchManagedVessels, canEdit, canCreateTasks, canUseMeetings, canUseReports, historyVessels }: DashboardProps) {
  const [vesselFilters, setVesselFilters] = useState(emptyVesselFilterState);
  const [keyword, setKeyword] = useState('');
  const localRisk=useFleetRisk({enabled:!fleetRisk});
  const risk=fleetRisk||localRisk;
  const [riskOpen,setRiskOpen]=useState(false);
  const riskRows=useMemo(()=>fleetRiskRowsByVessel(vessels,risk.state?.snapshot||null),[vessels,risk.state?.snapshot]);
  const riskNotice=fleetRiskCardNotice(risk.state,risk.error,risk.loading);
  const [scheduleByVessel, setScheduleByVessel] = useState<Record<string, ScheduleKind>>({});
  const [scheduleNow, setScheduleNow] = useState(() => new Date());
  const [dashboardMode, setDashboardMode] = useState<'cards' | 'itinerary' | 'calendar'>('cards');
  const [itinerarySelected, setItinerarySelected] = useState<string[]>([]);
  const [calendarSelection, setCalendarSelection] = useState<{ scope: string; ids: string[] }>({ scope: '', ids: [] });
  const scheduleField = { ETA: 'eta', ETB: 'etb', ETD: 'etd' } as const;

  useEffect(() => {
    const timer = window.setInterval(() => setScheduleNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);


  useEffect(() => {
    const allowed = new Set(vessels.map(vessel => vessel.id));
    setItinerarySelected(previous => previous.filter(id => allowed.has(id)));
  }, [vessels]);

  // Index the authorized card inputs, never the broader calendar feed. Keep source order
  // and membership intact: delegated decisions can be shown without raising attention.
  const recordsByVessel = useMemo(() => {
    const groups = new Map<string, Pick<DashboardProps, 'tasks' | 'internalControlCases' | 'meetings'>>();
    for (const vessel of vessels) groups.set(vessel.id, { tasks: [], internalControlCases: [], meetings: [] });
    for (const task of tasks) {
      for (const id of taskVesselIds(task)) groups.get(id)?.tasks.push(task);
    }
    for (const item of internalControlCases) groups.get(item.vesselId)?.internalControlCases.push(item);
    for (const meeting of meetings) {
      for (const id of new Set(meeting.vessels)) groups.get(id)?.meetings.push(meeting);
    }
    return groups;
  }, [vessels, tasks, internalControlCases, meetings]);

  const filterFactsByVessel = useMemo(() => new Map(vessels.map(vessel => {
    const records = recordsByVessel.get(vessel.id)!;
    const vesselTasks = records.tasks.filter(task => !taskIsClosedForVessel(task, vessel.id));
    const attentionTasks = vesselAttentionTasks(vesselTasks);
    const hasAbnormalMeeting = records.meetings.some(meeting => meetingCreatesVesselAbnormalAlert(meeting, vessel.id));
    const attentionResult = deriveVesselAttention(vessel, attentionTasks, hasAbnormalMeeting, records.internalControlCases);
    const attention = attentionResult.effective;
    return [vessel.id, {
      id: vessel.id,
      attentionTasks, attentionResult,
      selfManaged: userCanManageVesselByAssignmentOrDelegation(vessel, user),
      shipType: vessel.shipType.trim(),
      attentionGroup: attentionFilterGroup(attention),
      selectedForMeeting: selected.includes(vessel.id),
      tokyoRisk: riskRows.get(vessel.id)?.risk || null,
      supervisorIds: supervisorIdsForVessel(vessel, users),
    }] as const;
  })), [vessels, recordsByVessel, user, selected, riskRows, users]);
  const shipTypes = shipTypeFilterOptions(vessels);
  const supervisors = vesselSupervisorOptions(vessels, users, supervisorOrder);

  const visible = vessels.filter(vessel => {
    const filterFacts = filterFactsByVessel.get(vessel.id);
    if (!filterFacts || !matchesVesselFilterGroups(filterFacts, vesselFilters)) return false;
    const query = keyword.trim().toLowerCase();
    return !query || [
      vessel.shortName,
      vessel.fullName,
      vessel.name,
      vessel.position.location,
      vessel.position.lastPort,
      vessel.position.nextPort,
      ...vessel.cargo.items.flatMap(item => [item.name, item.quantity]),
      vessel.position.manualRemark,
      vessel.note.recentDynamics,
    ].join(' ').toLowerCase().includes(query);
  });

  const calendarScope = JSON.stringify([vesselFilters, keyword.trim(), visible.map(vessel => vessel.id).sort()]);
  const calendarVisibleIds = visible.map(vessel => vessel.id);
  const calendarSelected = calendarSelection.scope === calendarScope
    ? calendarSelection.ids.filter(id => calendarVisibleIds.includes(id)) : calendarVisibleIds;
  const setCalendarSelected = (ids: string[]) => setCalendarSelection({ scope: calendarScope, ids });
  useEffect(() => {
    setCalendarSelection(previous => previous.scope === calendarScope ? previous : { scope: calendarScope, ids: calendarVisibleIds });
  }, [calendarScope]);
  const changeItineraryView = (mode: 'table' | 'calendar') => {
    if (mode === 'calendar') setCalendarSelected(calendarVisibleIds);
    setDashboardMode(mode === 'calendar' ? 'calendar' : 'itinerary');
  };

  const { openTasks, urgentHighCount } = useMemo(() => {
    const visibleVesselIds = new Set(vessels.map(vessel => vessel.id));
    const scope = [...visibleVesselIds];
    const openTasks = tasks.filter(task => taskVesselIds(task).some(id => visibleVesselIds.has(id)) && !taskIsClosedForScope(task, scope));
    const urgentHighCount = openTasks.filter(task => task.priority === '急' || task.priority === '高').length;
    return { openTasks, urgentHighCount };
  }, [tasks, vessels]);
  const today = todayDate();
  const overdueCount = useMemo(() => openTasks.filter(task => (taipeiDaysDiff(task.expectedDate, today) ?? 0) < 0).length, [openTasks, today]);
  const updatedToday = useMemo(() => vessels.filter(vessel => {
    const sourceUpdatedAt=itineraryOperationalFeed?.records[vessel.id]?.document?.updatedAt||vessel.updatedAt||vessel.position.updatedAt;
    return taipeiDateKey(sourceUpdatedAt) === today;
  }).length, [vessels, itineraryOperationalFeed?.records, today]);
  const toggleMeeting = (id: string) => setSelected(selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]);
  const cycleSchedule = (vesselId: string, automaticKind: ScheduleKind) => setScheduleByVessel(previous => {
    const current = previous[vesselId] ?? automaticKind;
    return { ...previous, [vesselId]: nextScheduleKind(current) };
  });

  return <section className="dashboard-view">
    <div className="page-heading">
      <div><h1>船舶看板</h1><p>集中查看上下港、位置、載況、時間、貨物、未來一週關注與重要要事。</p></div>
      <div className="heading-actions no-print"><FleetRiskEntry vessels={vessels} risk={risk} open={riskOpen} onOpen={()=>setRiskOpen(true)} close={()=>setRiskOpen(false)}/><button type="button" className="btn itinerary-view-toggle" aria-pressed={dashboardMode==='calendar'} onClick={()=>{if(dashboardMode==='calendar')setDashboardMode('cards');else changeItineraryView('calendar');}}>{dashboardMode==='calendar'?'返回船舶卡片':'顯示行事曆'}</button><button type="button" className="btn itinerary-view-toggle" aria-pressed={dashboardMode==='itinerary'} onClick={()=>setDashboardMode(mode=>mode==='itinerary'?'cards':'itinerary')}>{dashboardMode==='itinerary'?'返回船舶卡片':'顯示Itinerary'}</button>{canEdit&&<button className="btn green" onClick={onOpenBatchManagedVessels}>批量更新（已選 {batchSelected.length}）</button>}{canUseMeetings&&<QuickMorningPicker vessels={vessels} selectedIds={selected} onChange={setSelected} onEnter={onStartMeeting}/>} {canUseReports&&<FleetBriefButton key={briefScopeKey||user.id} prepare={stillOpen=>onPrepareFleetBrief(stillOpen,risk.readSnapshot)}/>}{canUseReports&&<button className="btn primary" onClick={onOpenReport}>建立 PDF 報告</button>}</div>
    </div>
    <div className="metric-grid">
      <div className="metric-card blue"><small>今日船舶</small><b>{vessels.length}</b><span>艘</span></div>
      <button type="button" className="metric-card metric-link pink" onClick={() => onTaskMetric('open')}><small>未結要事</small><b>{openTasks.length}</b><span>件</span></button>
      <button type="button" className="metric-card metric-link purple" onClick={() => onTaskMetric('high')}><small>急／高關注</small><b>{urgentHighCount}</b><span>件</span></button>
      <button type="button" className="metric-card metric-link yellow" onClick={() => onTaskMetric('overdue')}><small>已逾期</small><b>{overdueCount}</b><span>件</span></button>
      <div className="metric-card mint"><small>今日已更新</small><b>{updatedToday}</b><span>艘</span></div>
      {canUseMeetings&&<div className="metric-card"><small>選入會議</small><b>{selected.length}</b><span>艘</span></div>}
    </div>
    <div className="dashboard-toolbar no-print">
      <input className="dashboard-search" value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="搜尋船名、港口、貨物、動態..." />
      <VesselFilterControls showTokyoRisk key={user.id} filters={vesselFilters} shipTypes={shipTypes} supervisors={supervisors} onChange={setVesselFilters} showMeeting={canUseMeetings} supervisorOrder={supervisorOrder} onSaveSupervisorOrder={user.isActive && (user.role==='owner'||user.role==='admin') ? onSaveSupervisorOrder : undefined}/>
    </div>
    {dashboardMode!=='cards'?<Suspense fallback={<div className="itinerary-empty">正在載入 Itinerary 視圖…</div>}><ItineraryDashboard user={user} actor={itineraryActor} portHistory={<PortCallButton key={briefScopeKey||user.id} actor={user.id} vessels={historyVessels||vessels} initialShip={itinerarySelected.length===1?itinerarySelected[0]:undefined} canExport={canUseReports}/>} operationalFeed={itineraryOperationalFeed} vessels={visible} calendarTaskVessels={vessels} calendarTasks={calendarTasks} displayMode={dashboardMode==='calendar'?'calendar':'table'} onDisplayModeChange={changeItineraryView} selectedVesselIds={dashboardMode==='calendar'?calendarSelected:itinerarySelected} setSelectedVesselIds={dashboardMode==='calendar'?setCalendarSelected:setItinerarySelected}/></Suspense>:<div className="fleet-card-grid">{visible.map(vessel => {
      const { attentionTasks, attentionResult } = filterFactsByVessel.get(vessel.id)!;
      const urgent = vesselAttentionPriorityCount(attentionResult, attentionTasks, '急');
      const high = vesselAttentionPriorityCount(attentionResult, attentionTasks, '高');
      const mid = vesselAttentionPriorityCount(attentionResult, attentionTasks, '中');
      const low = vesselAttentionPriorityCount(attentionResult, attentionTasks, '低');
      const abnormal = attentionResult.hasAbnormal;
      const attention = attentionResult.effective;
      const level = vesselAttentionClass(attention);
      const automaticKind = automaticScheduleKind(vessel.position, scheduleNow);
      const scheduleKind = scheduleByVessel[vessel.id] ?? automaticKind;
      const scheduleValue = formatCompleteScheduleDisplay(vessel.position[scheduleField[scheduleKind]])||'TBA';
      const selectedManualAttention = manualVesselAttentionAllowed(attentionResult.manual, attentionResult.automatic) ? attentionResult.manual : '';
      const selectedForMeeting = selected.includes(vessel.id);
      const attentionSaveState = attentionSaveStates[vessel.id];
      const managerNames = effectiveVesselManagerNames(vessel, users);
      const itineraryFeedRecord=itineraryOperationalFeed?.records[vessel.id];
      const riskRow=riskRows.get(vessel.id);
      const riskDescription=fleetRiskCardDescription(riskRow,riskNotice);
      const statusSupplement = [
        vessel.note.statusList.map(status => status === 'drydock/repiar' ? 'drydock/repair' : status).join('、'),
        vessel.note.statusSupplement.trim(),
      ].filter(Boolean).join('｜') || '未設定';
      return <article key={vessel.id} id={dashboardVesselCardId(vessel.id)} data-dashboard-vessel-id={vessel.id} className={`ship-card ${selectedForMeeting ? 'selected' : ''} level-${level}`}>
        <div className="ship-card-head">
          <div className="ship-identity"><button type="button" className="ship-name-link" onClick={() => onOpenVessel(vessel.id)} aria-label={`查看 ${dashboardVesselDisplayName(vessel)} 單船詳情`}>{dashboardVesselDisplayName(vessel)}</button></div>
          <div className="ship-head-badges">{abnormal && <span className="abnormal-badge"><i />異常存在</span>}{itineraryOperationalFeed&&itineraryFeedRecord?.status!=='ready'&&<span className={`itinerary-source-badge ${itineraryFeedRecord?.status||'loading'}`} title="上一港、下一港、ETA／ETB／ETD 與貨名貨量的資料來源">{itineraryOperationalSourceLabel(itineraryFeedRecord)}</span>}<select disabled={!canEdit} className={`priority-pill attention-adjust attention-adjust-select ${level}`} aria-label={`${dashboardVesselDisplayName(vessel)} 關注程度`} title={canEdit?'直接選擇自動或不低於目前自動下限的手動關注度':'目前關注度'} value={selectedManualAttention} onChange={event=>onAdjustAttention(vessel.id,event.target.value as VesselAttentionLevel|'')}><option className={`attention-option ${vesselAttentionClass(attentionResult.automatic)}`} value="">自動：{automaticAttentionLevelLabel(attentionResult.automatic, attentionResult.hasPscWindow)}</option>{VESSEL_ATTENTION_LEVELS.map(option=><option className={`attention-option ${vesselAttentionClass(option)}`} key={option} value={option} disabled={!manualVesselAttentionAllowed(option,attentionResult.automatic)}>手動：{attentionLevelLabel(option)}</option>)}</select></div>
          <div className="ship-type-supervisor"><div className="ship-psc-risk"><button type="button" className={`fleet-risk-card-badge fr-${riskRow?.risk||'unknown'}`} data-risk={riskRow?.risk||'unknown'} data-imo={riskRow?.imo} data-snapshot-id={risk.state?.snapshot?.id} title={riskDescription} aria-label={`${dashboardVesselDisplayName(vessel)}：${riskDescription}`} onClick={()=>setRiskOpen(true)}>{riskRow?.risk||'—'}</button>{riskNotice&&<small className="fleet-risk-card-notice">{riskNotice}</small>}</div><span>{vessel.shipType || '-'}</span><i aria-hidden="true">｜</i><span className="ship-manager-label">分管：</span><span className="ship-manager-names">{managerNames.length ? managerNames.map((name,index)=><span className="ship-manager-name" key={`${name}-${index}`}>{index>0&&<>、<wbr/></>}{name}</span>) : '-'}</span></div>
        </div>
        <div className="ship-operation-grid">
          <div className="ship-route"><b>{vessel.position.lastPort || '未設定'}</b><span>→</span><b>{vessel.position.nextPort || '未設定'}</b></div>
          <div className="ship-position"><small>位置</small><b>{vessel.position.location || '未設定'}</b></div>
          <div className="ship-navigation"><small className="ship-data-label">航行狀態</small><b className="ship-data-value">{vessel.position.navigationStatus}</b></div>
          <button type="button" className="ship-schedule" onClick={() => cycleSchedule(vessel.id, automaticKind)} title="點擊循環顯示 ETA／ETB／ETD"><b className="ship-data-label">{scheduleKind}</b><span className="ship-data-value">{scheduleValue}</span></button>
          <div className="ship-status"><small className="ship-data-label">狀態補充</small><b className="ship-data-value">{statusSupplement}</b></div>
          <div className="ship-load"><small>載況</small><b>{vessel.cargo.loadStatus}</b></div>
          <div className="ship-cargo"><small className="ship-data-label">貨名貨量：</small><div className="ship-cargo-items ship-data-value">{vessel.cargo.items.length ? vessel.cargo.items.map((item, index) => <span key={`${item.name}-${index}`}><span className="ship-cargo-name">{item.name || '未填貨名'}</span>{item.quantity && <em>{item.quantity}</em>}</span>) : <span>TBA</span>}</div></div>
        </div>
        <div className="weekly-attention no-print" aria-label="未來一週關注事項">{WEEKLY_ATTENTION_OPTIONS.map(option => {
          const active = vessel.weeklyAttention.includes(option.key);
          return <button type="button" key={option.key} disabled={!canEdit} className={`${active ? 'active' : ''} ${option.key === 'psc-window' ? 'psc' : ''}`} aria-pressed={active} onClick={() => onToggleAttention(vessel.id, option.key)}><i />{option.label}</button>;
        })}{attentionSaveState&&<div className={`weekly-attention-sync ${attentionSaveState.phase}`} role="status" title={attentionSaveState.message||''}>{attentionSaveState.phase==='error'?<button type="button" disabled={!canEdit} onClick={()=>onRetryAttentionSave(vessel.id)}>同步失敗，重試</button>:<span>{attentionSaveState.phase==='saving'?'同步中…':'待同步'}</span>}</div>}</div>
        <VesselImportantSummary vessel={vessel} {...recordsByVessel.get(vessel.id)!} canDiscloseMeetingSubjects={canUseMeetings}/>
        <div className="ship-card-foot"><span className="task-mini"><i className="urgent">急 {urgent}</i><i className="high">高 {high}</i><i className="mid">中 {mid}</i><i className="low">低 {low}</i></span><div className="card-buttons no-print">{canEdit&&<button type="button" className={`btn small ${batchSelected.includes(vessel.id)?'green':'ghost'}`} aria-pressed={batchSelected.includes(vessel.id)} onClick={()=>setBatchSelected(batchSelected.includes(vessel.id)?batchSelected.filter(id=>id!==vessel.id):[...batchSelected,vessel.id])}>{batchSelected.includes(vessel.id)?'取消批量選取':'批量選取'}</button>}{canEdit && <button className="btn small" onClick={() => onEdit(vessel.id)}>快速更新</button>}{canCreateTasks && <button className="btn small ghost" onClick={() => onAddTask(vessel.id)}>新增要事</button>}{canUseMeetings&&<button className={`btn small ${selectedForMeeting ? 'pink' : 'ghost'}`} onClick={() => toggleMeeting(vessel.id)}>{selectedForMeeting ? '已選入會議' : '選入會議'}</button>}</div></div>
      </article>;
    })}</div>}
    {dashboardMode==='cards'&&!visible.length && <div className="empty-state">{vesselFilters.tokyoHrsOnly?(risk.loading&&!risk.state?.snapshot?'正在讀取 Tokyo MOU 風險清單…':'沒有符合條件且已確認為 HRS 的船舶；未取得等級不代表低風險。'):'沒有符合條件的船舶'}</div>}
  </section>;
}
