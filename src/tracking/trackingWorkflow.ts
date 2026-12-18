import type { AppData, InternalControlCase, PermissionKey, UserAccount } from '../types';
import type { TrackingItem, TrackingDeliveryStatus } from './trackingTypes';
import { TRACKING_REQUEST_TYPES, trackingRequestKind, trackingRequestTypeLabel, type TrackingRequestType } from './trackingRequestTypes';
import { trackingClassificationValue, synchronizeTrackingClassification } from './trackingReclassification';
import { applyTrackingDeletion, isTrackingDeleted } from './trackingDeletion';
import { createInternalControlCases, type InternalControlTaskProjection } from '../internalControlData';
import { isValidInternalControlDate } from '../internalControlWorkflow';
import { hasPermission, canAccessAllVessels } from '../permissions';
import { appendTrackingEvent, closureValue, resolveTrackingGroup, sourceForCase, validateTrackingClosureDate, type TrackingEntry, type TrackingLifecycleAction } from './trackingLifecycle';

export interface TrackingContext {actorId:string;at:string;operationId:string}
export interface TrackingVersion {id:string;expectedUpdatedAt:string}
export const TRACKING_LEGACY_EDIT_FIELDS=['referenceNo','description','applicationDate','originalItemNo','subitemNo','urgency','urgentSubtypes','purchaseNos','materialCategory','preparationDate','supplier','estimatedSupplyDatePlace','countersignDate','contractor','constructionPort','completionDate','originalRemarks','supplementalNotes','expectedDate'] as const;
export const TRACKING_EDIT_FIELDS=[...TRACKING_LEGACY_EDIT_FIELDS,'requestType','actualDeliveryDate','progress'] as const;
// Freeze legacy create serialization order: old pending payload/signatures must survive upgrades.
export const TRACKING_CREATE_FIELDS=[...TRACKING_LEGACY_EDIT_FIELDS,'id','kind','vesselId','progress','deliveryStatus','actualDeliveryDate','source','requestType'] as const;
export type TrackingEdit = Partial<Pick<TrackingItem,typeof TRACKING_EDIT_FIELDS[number]>>;
export type TrackingCommand =
 | {type:'create';items:TrackingItem[]}
 | {type:'delete';items:(TrackingVersion & {reason:string})[]}
 | {type:'restore';items:(TrackingVersion & {reason:string})[]}
 | {type:'request-delete';items:(TrackingVersion & {reason:string})[]}
 | {type:'reject-delete';items:(TrackingVersion & {reason:string})[]}
 | {type:'progress';items:(TrackingVersion & {text:string})[]}
 | {type:'edit';items:(TrackingVersion & {changes:TrackingEdit;closeOnCompletion?:boolean})[]}
 | {type:'reclassify';items:(TrackingVersion & {requestType:TrackingRequestType;actualDate:string;deliveryStatus:TrackingDeliveryStatus})[]}
 | {type:'delivery';items:(TrackingVersion & {status:TrackingDeliveryStatus;date:string;note?:string;closeOnDelivery?:boolean})[]}
 | {type:'sync';items:(TrackingVersion & {item:InternalControlCase;projection?:InternalControlTaskProjection})[]}
 | {type:'lifecycle';action:TrackingLifecycleAction;date?:string;outcome?:'completed'|'cancelled';targets:(TrackingVersion & {entry:TrackingEntry})[]};

const fail=(message:string):never=>{throw new Error(message);};
/** Append only the newly entered delivery detail; the existing progress is not a draft replacement. */
export function trackingDeliveryProgress(progress:string,note:unknown):string {
 if(note===undefined)return progress;
 if(typeof note!=='string')return fail('tracking-delivery-note-invalid');
 const text=note.trim();
 if([...text].length>2000)return fail('tracking-delivery-note-invalid');
 if(!text)return progress;
 const merged=[progress,`送船備註：${text}`].filter(Boolean).join('\n');
 if([...merged].length>10000)return fail('tracking-progress-too-long');
 return merged;
}
const selection=(ids:string[])=>{if(!ids.length||ids.length>100||new Set(ids).size!==ids.length)fail('tracking-selection-invalid');};
function authorize(data:AppData,actor:UserAccount,vesselId:string,permission:PermissionKey) {
 if(actor.role==='vessel')fail('tracking-shore-only');
 if(!hasPermission(data.settings.rolePermissions,actor,permission))fail('tracking-permission-denied');
 const vessel=data.vessels.find(v=>v.id===vesselId&&v.isActive);
 if(!vessel||!canAccessAllVessels(data.settings.rolePermissions,actor,[vessel]))fail('tracking-vessel-denied');
}
export function validateTrackingItem(item:TrackingItem):void {
 if(!item.id||!item.vesselId||!['supply','engineering'].includes(item.kind)||!item.referenceNo?.trim()||!item.description?.trim())fail('tracking-required-fields');
 for(const field of ['applicationDate','expectedDate','preparationDate','countersignDate','completionDate','actualDeliveryDate'] as const){
  const value=item[field];if((field==='applicationDate'||value)&&!isValidInternalControlDate(value))fail(`tracking-invalid-date:${field}`);
 }
 if(item.requestType!==undefined){if(!TRACKING_REQUEST_TYPES.some(option=>option.value===item.requestType))fail('tracking-request-type');if(trackingRequestKind(item.requestType)!==item.kind)fail('tracking-request-type-kind');}
 if(!['normal','urgent'].includes(item.urgency)||!['not-delivered','partially-delivered','delivered'].includes(item.deliveryStatus))fail('tracking-invalid-enum');
 if(item.deliveryStatus==='delivered'&&!item.actualDeliveryDate)fail('tracking-delivery-date-required');
 if(item.isClosed)validateTrackingClosureDate(item,item.closedDate || '');
}
export function trackingBucket(item:TrackingItem) {
 if(item.kind==='engineering')return isValidInternalControlDate(item.completionDate)?'engineering-completed':item.isClosed&&item.closureOutcome==='cancelled'?'engineering-cancelled':'engineering-open';
 return item.deliveryStatus==='delivered'?'delivered':item.isClosed?'supply-closed':'undelivered';
}
export function prefillTrackingCase(data:AppData,source:TrackingItem,id:string):{item:InternalControlCase;missingDepartments:string[]} {
 const requested=source.kind==='supply'?['資材組','督導']:['船工處','督導'];
 const actualDate=source.kind==='supply'?source.actualDeliveryDate:source.completionDate;
 const description=[`申請單號(材料或工程)：${source.referenceNo}`,source.purchaseNos&&`請購案號：${source.purchaseNos}`,source.originalItemNo&&`原項次：${source.originalItemNo}`,source.requestType&&`類型：${trackingRequestTypeLabel(source.requestType)}`,source.description,actualDate&&`實際送達/完工日期：${actualDate}`,source.supplementalNotes];
 return {missingDepartments:requested.filter(d=>!data.settings.departments.includes(d)),item:{
  id,vesselId:source.vesselId,trackingItemId:source.id,reportDate:source.applicationDate,expectedDate:source.expectedDate,
  reportSource:'日常',description:description.filter(Boolean).join('\n'),priority:source.urgency==='urgent'?'急':'低',category:'其他',isAware:false,
  status:source.progress || '待處理',departments:requested.filter(d=>data.settings.departments.includes(d)),syncToTask:false,origin:'internal-control',isClosed:false,
  createdBy:'',updatedBy:'',createdAt:'',updatedAt:'',statusLogs:[],
 }};
}
/** Pure all-or-none planner. Persist the returned entire delta once with the existing
 * durable records coordinator, never save its source/case/task parts separately. */
export function runTrackingCommand(data:AppData,command:TrackingCommand,context:TrackingContext):AppData {
 if(!context.operationId||!Number.isFinite(Date.parse(context.at)))fail('tracking-context-invalid');
 const next=structuredClone(data),actor=next.users.find(u=>u.id===context.actorId&&u.isActive);
 if(!actor||actor.role==='vessel')fail('tracking-shore-only');
 const user=actor!;const {at,operationId}=context;
 next.trackingItems ||= [];
 const find=(id:string,version:string)=>{
  const group=resolveTrackingGroup(next,id);
  if(group.source.updatedAt!==version)fail('tracking-stale-source');
  return group;
 };
 const applyLifecycle=(sourceId:string,action:TrackingLifecycleAction,date:string|undefined,outcome:'completed'|'cancelled'|undefined,entry:TrackingEntry)=>{
  const group=resolveTrackingGroup(next,sourceId),members=[group.source,...(group.item?[group.item]:[]),...(group.task?[group.task]:[])];
  // Only an explicit close/reopen of an existing source can cross vessel scope.
  // Delivery, completion, corrections and other edits retain both old checks.
  if(command.type==='lifecycle' && (action==='close'||action==='reopen')){
   if(!['owner','admin','operator'].includes(user.role)||!next.vessels.some(v=>v.id===group.source.vesselId&&v.isActive))fail('tracking-vessel-denied');
  }else authorize(next,user,group.source.vesselId,'closeTasks');
  if(members.some(m=>m.isClosed!==group.source.isClosed||(m.isClosed&&m.closedDate!==group.source.closedDate)))fail('tracking-lifecycle-inconsistent');
  if(action==='close'&&group.source.isClosed||action!=='close'&&!group.source.isClosed)fail('tracking-lifecycle-state');
  if(action!=='reopen')validateTrackingClosureDate(group.source,date || '',group.item?.reportDate);
  const before=closureValue(group.source);
  for(const member of members){
   member.isClosed=action!=='reopen';member.updatedBy=user.id;member.updatedAt=at;
   if(member.isClosed){member.closedDate=date;member.closedBy=action==='close'?user.id:member.closedBy;}
   else {delete member.closedDate;delete member.closedBy;}
  }
  if(group.source.kind==='engineering'&&action==='close')group.source.closureOutcome=outcome || 'completed';
  const event=appendTrackingEvent(group.source,action,before,closureValue(group.source),user,at,entry,operationId);
  for(const member of [group.item,group.task])if(member)member.trackingLifecycle=[...(member.trackingLifecycle || []),structuredClone(event)];
 };
 if(command.type==='create'){
  selection(command.items.map(i=>i.id));
  for(const input of command.items){
   authorize(next,user,input.vesselId,'createTasks');
   if(next.trackingItems.some(i=>i.id===input.id))fail('tracking-id-exists');
   const item:TrackingItem={...structuredClone(input),urgency:input.urgency || 'normal',expectedDate:input.expectedDate || '',supplementalNotes:input.supplementalNotes || '',progress:input.progress || '',deliveryStatus:input.deliveryStatus || 'not-delivered',isClosed:false,createdBy:user.id,updatedBy:user.id,createdAt:at,updatedAt:at,statusLogs:[],events:[]};
   delete item.closedDate;delete item.closedBy;delete item.closureOutcome;delete item.linkedCaseId;delete item.linkState;delete item.deletion;delete item.deletionRequest;
   if(item.progress)item.statusLogs=[{id:`${operationId}:${item.id}:initial`,at,by:user.name,byUserId:user.id,text:item.progress}];
   validateTrackingItem(item);next.trackingItems.push(item);
  }
 } else if(command.type==='delete'||command.type==='restore'||command.type==='request-delete'||command.type==='reject-delete'){
  if(command.type==='request-delete')fail('tracking-ship-request-only');
  selection(command.items.map(i=>i.id));
  for(const input of command.items){
   if(Object.keys(input).some(key=>!['id','expectedUpdatedAt','reason'].includes(key)))fail('tracking-deletion-field-forbidden');
   const {source}=find(input.id,input.expectedUpdatedAt);
   authorize(next,user,source.vesselId,'editBusinessContent');
   applyTrackingDeletion(source,command.type,input.reason,user,at,operationId);
  }
 } else if(command.type==='lifecycle'){
  selection(command.targets.map(t=>`${t.entry}:${t.id}`));
  const seen=new Set<string>();
  for(const target of command.targets){
   const endpoint=target.entry==='tracking'?next.trackingItems.find(s=>s.id===target.id):target.entry==='internal-control'?next.internalControlCases.find(c=>c.id===target.id):next.tasks.find(t=>t.id===target.id);
   if(!endpoint||endpoint.updatedAt!==target.expectedUpdatedAt)fail('tracking-stale-endpoint');
   const item=target.entry==='internal-control'?next.internalControlCases.find(c=>c.id===target.id):target.entry==='task'?next.internalControlCases.find(c=>c.linkedTaskId===target.id):undefined;
   const source=target.entry==='tracking'?next.trackingItems.find(s=>s.id===target.id):item?sourceForCase(next,item):undefined;
   if(!source)fail('tracking-source-missing');
   if(target.entry==='tracking'&&isTrackingDeleted(source!))fail('tracking-source-deleted');
   if(seen.has(source!.id))continue;seen.add(source!.id);
   applyLifecycle(source!.id,command.action,command.date,command.outcome,target.entry);
  }
 } else {
  selection(command.items.map(i=>i.id));
  for(const input of command.items){
   const {source,item,task}=find(input.id,input.expectedUpdatedAt);
   if(isTrackingDeleted(source))fail('tracking-source-deleted');
   authorize(next,user,source.vesselId,command.type==='sync'?'createTasks':'editBusinessContent');
   const updateProgress=(value:string)=>{
    const text=value.trim();
    if(text===source.progress)return;
    if(source.isClosed||item?.isClosed||task?.isClosed)fail('tracking-closed-progress');
    if(!text)fail('tracking-empty-progress');
    const log={id:`${operationId}:${source.id}:progress`,at,by:user.name,byUserId:user.id,text};
    source.progress=text;source.statusLogs=[log,...source.statusLogs];
    if(item){item.status=text;item.statusLogs=[structuredClone(log),...item.statusLogs];item.updatedAt=at;item.updatedBy=user.id;}
    if(task){task.status=text;task.statusLogs=structuredClone(item!.statusLogs);task.updatedAt=at;task.updatedBy=user.id;}
   };
   if(command.type==='edit'){
    if(source.isClosed)fail('tracking-closed-edit');
    const edit=input as Extract<TrackingCommand,{type:'edit'}>['items'][number],changes=edit.changes;
    if(edit.closeOnCompletion!==undefined&&typeof edit.closeOnCompletion!=='boolean')fail('tracking-completion-close-invalid');
    if(edit.closeOnCompletion&&(source.kind!=='engineering'||!changes||Object.keys(changes).length!==1||typeof changes.completionDate!=='string'||!isValidInternalControlDate(changes.completionDate)))fail('tracking-completion-close-invalid');
    if(!changes||Object.keys(changes).some(k=>!(TRACKING_EDIT_FIELDS as readonly string[]).includes(k)))fail('tracking-edit-field-forbidden');
    const beforeClassification=structuredClone(source);
    if(changes.requestType!==undefined&&changes.requestType!==source.requestType&&(item?.isClosed||task?.isClosed))fail('tracking-closed-edit');
    const beforeDelivery={deliveryStatus:source.deliveryStatus,actualDeliveryDate:source.actualDeliveryDate || ''};
    const beforeCompletion=source.completionDate || '';
    Object.assign(source,structuredClone(Object.fromEntries(Object.entries(changes).filter(([key,value])=>key!=='progress'&&value!==undefined&&(key!=='actualDeliveryDate'||(value||'')!==beforeDelivery.actualDeliveryDate)))));
    if(changes.progress!==undefined)updateProgress(changes.progress);
    if(source.kind==='supply'&&(source.actualDeliveryDate || '')!==beforeDelivery.actualDeliveryDate){
     source.deliveryStatus=source.actualDeliveryDate?'delivered':'not-delivered';
     appendTrackingEvent(source,'delivery',beforeDelivery,{deliveryStatus:source.deliveryStatus,actualDeliveryDate:source.actualDeliveryDate || ''},user,at,'tracking',operationId);
    }
    if(source.kind==='engineering'&&(edit.closeOnCompletion||(source.completionDate || '')!==beforeCompletion))appendTrackingEvent(source,'completion',{completionDate:beforeCompletion},{completionDate:source.completionDate || ''},user,at,'tracking',operationId);
    validateTrackingItem(source);
    if(edit.closeOnCompletion)applyLifecycle(source.id,'close',changes.completionDate,'completed','tracking');
    if(source.requestType!==beforeClassification.requestType){
     const event=appendTrackingEvent(source,'reclassify',trackingClassificationValue(beforeClassification),trackingClassificationValue(source),user,at,'tracking',operationId);
     synchronizeTrackingClassification(beforeClassification,source,item,task,event);
    }
   } else if(command.type==='reclassify'){
    if(source.isClosed||item?.isClosed||task?.isClosed)fail('tracking-closed-edit');
    const correction=input as Extract<TrackingCommand,{type:'reclassify'}>['items'][number];
    if(Object.keys(correction).some(key=>!['id','expectedUpdatedAt','requestType','actualDate','deliveryStatus'].includes(key))
     ||!TRACKING_REQUEST_TYPES.some(option=>option.value===correction.requestType)||typeof correction.actualDate!=='string'
     ||!['not-delivered','partially-delivered','delivered'].includes(correction.deliveryStatus))fail('tracking-reclassification-invalid');
    const before=structuredClone(source);
    source.kind=trackingRequestKind(correction.requestType);source.requestType=correction.requestType;
    if(source.kind==='supply'){
     if((correction.deliveryStatus==='delivered')!==Boolean(correction.actualDate))fail('tracking-reclassification-delivery-date');
     source.actualDeliveryDate=correction.actualDate;source.deliveryStatus=correction.deliveryStatus;
    } else {
     if(correction.deliveryStatus!==before.deliveryStatus)fail('tracking-reclassification-inactive-fact');
     source.completionDate=correction.actualDate;
    }
    validateTrackingItem(source);
    const event=appendTrackingEvent(source,'reclassify',trackingClassificationValue(before),trackingClassificationValue(source),user,at,'tracking',operationId);
    synchronizeTrackingClassification(before,source,item,task,event);
   } else if(command.type==='progress'){
    const text=(input as Extract<TrackingCommand,{type:'progress'}>['items'][number]).text.trim();
    if(source.isClosed||item?.isClosed||task?.isClosed)fail('tracking-closed-progress');
    if(!text)fail('tracking-empty-progress');
    if(text===source.progress)continue;
    updateProgress(text);
   } else if(command.type==='delivery'){
    const delivery=input as Extract<TrackingCommand,{type:'delivery'}>['items'][number];
    if(source.kind!=='supply')fail('tracking-not-supply');
    if(delivery.closeOnDelivery!==undefined&&typeof delivery.closeOnDelivery!=='boolean')fail('tracking-delivery-close-invalid');
    if(delivery.closeOnDelivery&&delivery.status!=='delivered')fail('tracking-delivery-close-requires-delivered');
    updateProgress(trackingDeliveryProgress(source.progress,delivery.note));
    const before={deliveryStatus:source.deliveryStatus,actualDeliveryDate:source.actualDeliveryDate || ''};
    source.deliveryStatus=delivery.status;
    if(delivery.status==='delivered')source.actualDeliveryDate=delivery.date;
    else delete source.actualDeliveryDate;
    validateTrackingItem(source);
    appendTrackingEvent(source,'delivery',before,{deliveryStatus:source.deliveryStatus,actualDeliveryDate:source.actualDeliveryDate || ''},user,at,'tracking',operationId);
    if(delivery.closeOnDelivery)applyLifecycle(source.id,'close',delivery.date,undefined,'tracking');
   } else {
    const sync=input as Extract<TrackingCommand,{type:'sync'}>['items'][number];
    if(item||source.linkState==='active')fail('tracking-already-linked');
    if(source.isClosed)fail('tracking-closed-sync');
    if(sync.item.vesselId!==source.vesselId||sync.item.isClosed)fail('tracking-sync-scope');
    const candidate={...structuredClone(sync.item),trackingItemId:source.id};
    createInternalControlCases(next,[candidate],user,at,sync.projection?{[candidate.id]:sync.projection}:{});
    appendTrackingEvent(source,'link',{caseId:source.linkedCaseId || '',linkState:source.linkState || ''},{caseId:candidate.id,linkState:'active'},user,at,'tracking',operationId);
    source.linkedCaseId=candidate.id;source.linkState='active';
   }
   source.updatedAt=at;source.updatedBy=user.id;
  }
 }
 return next;
}
