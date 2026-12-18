import type { AppData, InternalControlCase, TaskItem, UserAccount } from './types';
import type { RecordTarget } from './cloudRecordScopes';
import { taskVesselIds } from './taskVesselScope';
import { taskIsClosedForScope, taskProgressForVessel, usesPerVesselProgress } from './taskVesselProgress';
import { buildTaskNotificationsForVessels } from './taskWorkflow';
import { meetingEditLockKey } from './exclusiveItemEditLock';
import { planUnlinkedMeetingDecisionTransition, meetingDecisionLifecycleIsConsistent, meetingTaskLinkIsValidForMutation, synchronizeLinkedMeetingDecisionLifecycle } from './meetingTaskWorkflow';
import { rebindReopenedVesselResponsibilities } from './vesselManagerHandover';
import { isValidInternalControlDate } from './internalControlWorkflow';
import { internalControlBatchLockKeys } from './batchInternalControlActions';
import { taskRelationLockKeys } from './collaborationLockPlan';
import { resolveTrackingGroup, sourceForCase } from './tracking/trackingLifecycle';
import { runTrackingCommand } from './tracking/trackingWorkflow';
import { isTrackingDeleted } from './tracking/trackingDeletion';

export type ShoreTarget = { kind:'task'|'internal-control'|'tracking'|'decision'; id:string; version:string; member?:string; };
export type ShoreCommand = {
  actorId:string; operationId:string; at:string; close:boolean; date:string;
  targets:ShoreTarget[]; outcome?:'completed'|'cancelled';
};
export const isShoreActor=(actor:UserAccount|null|undefined):actor is UserAccount=>
  !!actor?.isActive && ['owner','admin','operator'].includes(actor.role);

export function shoreReadTargets(targets:ShoreTarget[]):RecordTarget[]{
  return [...new Map(targets.map(({kind,id})=>{
    const collection=kind==='decision'?'meetings':kind==='task'?'tasks':kind==='tracking'?'trackingItems':'internalControlCases';
    return [JSON.stringify([collection,id]),{collection,id} as RecordTarget];
  })).values()];
}
function unique<T extends {id:string}>(items:T[],id:string):T {
  const found=items.filter(row=>row.id===id);
  if(!id||found.length!==1)throw new Error('案件不存在或編號重複，請重新檢查');
  return found[0];
}
function checkSelection(data:AppData,cmd:ShoreCommand){
  const actor=unique(data.users,cmd.actorId);
  if(!isShoreActor(actor))throw new Error('僅限已登入的有效岸端人員');
  if(!cmd.operationId||!Number.isFinite(Date.parse(cmd.at))||typeof cmd.close!=='boolean'||(cmd.close&&!isValidInternalControlDate(cmd.date)))throw new Error('請確認結案日期');
  if(!cmd.targets.length||cmd.targets.length>100)throw new Error('請選擇 1 至 100 筆案件');
  const ids=new Set<string>();
  for(const target of cmd.targets){
    const {kind,id,member,version}=target;
    const key=JSON.stringify([kind,id,member]);
    if(ids.has(key)||!['task','tracking','internal-control','decision'].includes(kind)||(member&&kind!=='task'&&kind!=='decision'))throw new Error('所選項目重複或無效');
    ids.add(key);
    if(kind==='decision'){
      const meeting=unique(data.meetings,id);
      if(!member||!version||meeting.updatedAt!==version)throw new Error('所選會議已變更，請重新核對');
      unique(meeting.taskItems,member);
      const plan=planUnlinkedMeetingDecisionTransition({meetings:data.meetings,tasks:data.tasks,meetingId:id,itemId:member,
        transition:cmd.close?'complete':'reopen',sectionKey:meetingEditLockKey(id),activeItemLeaseKey:'',savedBeforeTransition:false});
      if(plan.ok===false)throw new Error(plan.reason==='meeting-closed'?'請先由會議管理人員重新開啟整場會議':'決議已變更或關聯不一致，請重新核對');
      continue;
    }
    const row=kind==='task'?unique(data.tasks,id):kind==='tracking'?unique(data.trackingItems||[],id):unique(data.internalControlCases,id);
    if(!version||version!==row.updatedAt)throw new Error('所選案件已變更，請重新核對');
    const scope=kind==='task'?taskVesselIds(row as TaskItem):[row.vesselId];
    if(kind==='task' && (usesPerVesselProgress(row as TaskItem)!==!!member || (member&&!scope.includes(member))))throw new Error('分船待辦必須明確選擇單船');
    const affected=member?[member]:scope;
    if(!affected.length||affected.some(vid=>!unique(data.vessels,vid).isActive))throw new Error('所選船舶已停用');
    if((member?taskProgressForVessel(row as TaskItem,member).isClosed:row.isClosed)===cmd.close)throw new Error('所選案件狀態已變更，請重新核對');
  }
  return actor;
}

// Called once before acquisition and once under the complete parent/source locks.
export function shoreLockKeys(data:AppData,cmd:ShoreCommand){
  checkSelection(data,cmd);
  const cases:string[]=[],tasks:string[]=[],keys:string[]=[];
  for(const t of cmd.targets){
    if(t.kind==='decision')keys.push(meetingEditLockKey(t.id));
    else if(t.kind==='task')tasks.push(t.id);
    else if(t.kind==='internal-control')cases.push(t.id);
    else {
      const group=resolveTrackingGroup(data,t.id);
      if(isTrackingDeleted(group.source))throw new Error('已刪除的跟蹤項目無法結案');
      keys.push(`tracking:${t.id}`);
      if(group.item)cases.push(group.item.id);
    }
  }
  return [...new Set([...keys,...taskRelationLockKeys(data,tasks),...internalControlBatchLockKeys(data,cases)])].sort();
}

type State = Pick<TaskItem,'isClosed'|'closedDate'|'closedBy'> & {updatedAt?:string;updatedBy?:string};
function change(row:State,cmd:ShoreCommand){
  if(row.isClosed===cmd.close)throw new Error('關聯案件狀態不一致或重複選取');
  row.isClosed=cmd.close; row.updatedAt=cmd.at; row.updatedBy=cmd.actorId;
  if(cmd.close){row.closedDate=cmd.date;row.closedBy=cmd.actorId;}
  else {delete row.closedDate;delete row.closedBy;}
}

// A closed command surface: no submitted record bodies, business fields, or role overrides.
// Replaying it against the current base must yield the identical patch at authorization.
export function applyShoreCommand(base:AppData,cmd:ShoreCommand):AppData{
  const actor=checkSelection(base,cmd);
  const {at,operationId,actorId,close,date}=cmd;
  let next=structuredClone(base);
  const tracking: Array<{id:string;expectedUpdatedAt:string;entry:Exclude<ShoreTarget['kind'],'decision'>}> = [];
  const notified=new Map<string,Set<string>>();
  const audit=(index:number,entityType:string,entityId:string,detail:string)=>{
    next.auditLogs.unshift({id:`${operationId}:audit:${index}`,at,actorId,actorName:actor.name,actorRole:actor.role,
      action:close?'岸端結案':'岸端重新開啟',entityType,entityId,detail:`${detail}｜${close?date:'重新開啟'}`});
  };
  for(const [index,target] of cmd.targets.entries()){
    const {kind,id,member}=target;
    if(kind==='decision'){
      // No vessel = no standalone task. Change only this stored decision, never the meeting status.
      const meeting=unique(next.meetings,id),decision=unique(meeting.taskItems,member!);
      decision.isClosed=close;
      if(close){decision.closedDate=date;decision.closedBy=actorId;}
      else {delete decision.closedDate;delete decision.closedBy;}
      const text=close?'決議待辦已完成':'決議待辦重新開啟';
      meeting.updatedAt=at;meeting.latestStatus=text;
      meeting.statusLogs=[{id:`${operationId}:decision:${index}`,at,by:actor.name,byUserId:actorId,text},...(meeting.statusLogs||[])];
      audit(index,'meeting',id,`${meeting.subject}｜${decision.id}｜${decision.description}`);
      continue;
    }
    let task:TaskItem|undefined, item:InternalControlCase|undefined;
    if(kind==='task'){
      task=unique(next.tasks,id);
      if(!meetingTaskLinkIsValidForMutation(task,next.meetings))throw new Error('會議決議關聯已變更');
      if(task.internalControlCaseId)item=unique(next.internalControlCases,task.internalControlCaseId);
      else if((task.isInternalControl&&!task.sourceMeetingId)||next.internalControlCases.some(c=>c.linkedTaskId===id))throw new Error('內控關聯不完整');
    }else if(kind==='internal-control'){
      item=unique(next.internalControlCases,id);
      if(item.linkedTaskId)task=unique(next.tasks,item.linkedTaskId);
    }
    if(item){
      internalControlBatchLockKeys(next,[item.id]);
      if(task&&(task.sourceMeetingId||taskVesselIds(task).length!==1||taskVesselIds(task)[0]!==item.vesselId||task.isClosed!==item.isClosed||task.closedDate!==item.closedDate))throw new Error('內控與要事的船舶或結案狀態不一致');
      if(close&&date<item.reportDate)throw new Error('結案日期不得早於內控通報日期');
    }
    const source=kind==='tracking'?unique(next.trackingItems||[],id):item?sourceForCase(next,item):undefined;
    if(source){
      const group=resolveTrackingGroup(next,source.id);
      if(group.task&&(taskVesselIds(group.task).length!==1||taskVesselIds(group.task)[0]!==source.vesselId))throw new Error('跟蹤項目的船舶關聯不一致');
      if(kind==='tracking'&&isTrackingDeleted(source))throw new Error('跟蹤項目已刪除');
      tracking.push({entry:kind,id,expectedUpdatedAt:target.version});
    }else if(task?.sourceMeetingId){
      const meeting=unique(next.meetings,task.sourceMeetingId);
      if(meeting.status==='已完成')throw new Error('請先由會議管理人員重新開啟整場會議');
      if(!meetingDecisionLifecycleIsConsistent(meeting,next.tasks,id))throw new Error('決議狀態不一致，請先核對原會議');
      const scope=taskVesselIds(task),wasClosed=taskIsClosedForScope(task,scope);
      if(member){
        const rows=task.vesselProgress??=[];
        if(rows.filter(p=>p.vesselId===member).length>1)throw new Error('分船進度重複');
        const progress=rows.find(p=>p.vesselId===member)??taskProgressForVessel(task,member);
        change(progress,cmd);
        if(!rows.includes(progress))rows.push(progress);
        task.updatedAt=at;task.updatedBy=actorId;
      }else change(task,cmd);
      if(wasClosed!==taskIsClosedForScope(task,scope)){
        const updated=synchronizeLinkedMeetingDecisionLifecycle(meeting,task,{actorId,actorName:actor.name,at,closedDate:date});
        updated.statusLogs[0].id=`${operationId}:decision:${index}`;
        next.meetings[next.meetings.indexOf(meeting)]=updated;
        if(!meetingDecisionLifecycleIsConsistent(updated,next.tasks,id))throw new Error('會議決議同步失敗');
      }
    }else{
      if(task)change(task,cmd);
      if(item)change(item,cmd);
    }
    if(task){
      const ids=notified.get(task.id)??new Set<string>();
      for(const vid of member?[member]:taskVesselIds(task))ids.add(vid);
      notified.set(task.id,ids);
    }
    const scope=member?[member]:task?taskVesselIds(task):[item?.vesselId??source!.vesselId];
    const ships=scope.map(vid=>unique(next.vessels,vid).name).join('、');
    audit(index,kind,id,`${ships}｜${id}｜${(task?.description??item?.description??source?.description??'').slice(0,100)}`);
  }
  if(tracking.length)next=runTrackingCommand(next,{type:'lifecycle',action:close?'close':'reopen',date:close?date:undefined,outcome:cmd.outcome,targets:tracking},{actorId,at,operationId});
  if(!close)rebindReopenedVesselResponsibilities(base,next);
  const notices=[...notified].flatMap(([id,ids])=>buildTaskNotificationsForVessels(next.users,next.vessels.filter(v=>ids.has(v.id)),actorId,unique(next.tasks,id),'task_updated',actor.name,next.settings.rolePermissions));
  next.notifications=[...notices.map((n,i)=>({...n,id:`${operationId}:notice:${i}`,createdAt:at})),...next.notifications].slice(0,1000);
  next.auditLogs=next.auditLogs.slice(0,500);
  next.revision++;next.updatedAt=at;
  return next;
}
