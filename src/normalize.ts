import { retainedVesselResponsibilities } from './vesselManagerHandover';
import { readTrackingItems } from './tracking/trackingTypes';
import type {
  AgendaReport,
  AppData,
  AuditLog,
  InternalControlCase,
  InternalControlReportSource,
  LoadStatus,
  MeetingVesselScopeMode,
  NavigationStatus,
  ShipStatus,
  StatusLog,
  TaskVesselProgress,
  TaskPriority,
  TemporaryMeeting,
  TemporaryMeetingStatus,
  TaskDismissal,
  UserNotification,
  UserRole,
  VesselAttentionLevel,
  VesselPosition,
  WeeklyAttentionKey,
} from './types';
import { nowIso } from './utils';
import { isEligibleTaskOwner, normalizeRolePermissions } from './permissions';
import { isMeetingTaskSource, normalizeConfiguredMeetingTaskCategories, normalizeConfiguredTaskCategories, normalizeMeetingTaskCategoryList, normalizeTaskCategoryList, sanitizeEditableMeetingTaskCategories, sanitizeEditableTaskCategories } from './taskCategories';
import { normalizeVesselDelegateManagers } from './vesselDelegation';
import { canonicalizeMeetingTaskItemIds } from './meetingTaskItemIds';

import { DEFAULT_EQUIPMENT_FAILURE_SUBCATEGORIES, isValidInternalControlDate, sanitizeEquipmentFailureSubcategories, taskToInternalControlCase, validateInternalControlCase } from './internalControlWorkflow';
import { taipeiDateKey } from './taipeiTime';
import { normalizePlannedDurationDays, normalizePlannedStartDate } from './taskPlannedSchedule';

const roles: UserRole[] = ['owner', 'admin', 'operator', 'vessel'];
const INVALID_PASSWORD_HASH = '0'.repeat(64);
const OPERATOR_PASSWORD_RESET_VERSION = 2;
const auditRoles: Array<UserRole | 'system'> = [...roles, 'system'];
const priorities: TaskPriority[] = ['急', '高', '中', '低'];
const internalControlReportSources: InternalControlReportSource[] = ['日常', '訪船', '隨船', '外部'];
const vesselAttentionLevels: VesselAttentionLevel[] = [...priorities, '特別關注'];
const shipStatuses: ShipStatus[] = ['loading', 'unloading', 'to load', 'to unload', 'waiting order', 'drydock/repiar', 'bunker'];
const legacyShipStatusMap: Record<string, ShipStatus> = {
  '裝載': 'loading',
  '空載': 'unloading',
  '去裝貨': 'to load',
  '去卸貨': 'to unload',
  '等待order': 'waiting order',
  '塢修/航修': 'drydock/repiar',
};
const normalizeShipStatus = (value: unknown): ShipStatus | undefined => {
  const normalized = text(value);
  return legacyShipStatusMap[normalized] || shipStatuses.find(status => status === normalized);
};
const navigationStatuses: NavigationStatus[] = ['航行', '拋錨', '進港中', '出港中', '停泊', '漂航'];
const loadStatuses: LoadStatus[] = ['空載', '非空載', '滿載'];
const weeklyAttentionKeys: WeeklyAttentionKey[] = ['crew-operation', 'bunkering-water', 'materials-parts', 'maintenance', 'survey', 'audit-inspection', 'psc-window'];
const meetingStatuses: TemporaryMeetingStatus[] = ['待召開', '追蹤中', '已完成'];
const normalizeMeetingStatus = (value: unknown): TemporaryMeetingStatus =>
  value === '待開會' ? '待召開' : value === '進行中' ? '追蹤中' : oneOf(value, meetingStatuses, '待召開');
const scopeModes: MeetingVesselScopeMode[] = ['all', 'types', 'vessels'];
const positionSources: VesselPosition['source'][] = ['mock-smart-ship-api', 'manual', 'smart-ship-api'];

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const objects = (value: unknown): Record<string, unknown>[] => list(value).map(object).filter((item): item is Record<string, unknown> => item !== null);
const strings = (value: unknown): string[] => list(value).filter((item): item is string => typeof item === 'string');
const text = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
const normalizeDateText = (value: unknown) => isValidInternalControlDate(text(value)) ? text(value) : '';
const bool = (value: unknown, fallback = false) => typeof value === 'boolean' ? value : fallback;
const finite = (value: unknown, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => typeof value === 'string' && allowed.includes(value as T) ? value as T : fallback;
const idsAreUnique=(items:Array<{id:string}>):boolean=>{
  const seen=new Set<string>();
  for(const item of items){
    if(!item.id||seen.has(item.id))return false;
    seen.add(item.id);
  }
  return true;
};


function normalizeStatusLogs(value: unknown): StatusLog[] {
  return objects(value).map(item => ({
    id: text(item.id),
    at: text(item.at),
    by: text(item.by),
    byUserId: text(item.byUserId) || undefined,
    text: text(item.text),
  })).filter(item => item.id && item.text);
}

const statusHistoriesEqual = (left: StatusLog[], right: StatusLog[]): boolean =>
  left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return item.id === other.id
      && item.at === other.at
      && item.by === other.by
      && item.byUserId === other.byUserId
      && item.text === other.text;
  });

function normalizeTaskVesselProgress(value: unknown): TaskVesselProgress[] {
  const seen=new Set<string>();
  return objects(value).map(item=>({
    vesselId:text(item.vesselId),
    status:text(item.status),
    isClosed:bool(item.isClosed),
    closedDate:text(item.closedDate)||undefined,
    closedBy:text(item.closedBy)||undefined,
    updatedAt:text(item.updatedAt)||undefined,
    updatedBy:text(item.updatedBy)||undefined,
    statusLogs:normalizeStatusLogs(item.statusLogs),
  })).filter(item=>{
    if(!item.vesselId||seen.has(item.vesselId))return false;
    seen.add(item.vesselId);
    return true;
  });
}

function canonicalStatusHistory(statusValue: string, logs: StatusLog[], entityId: string, at: string, byUserId: string): { status: string; statusLogs: StatusLog[] } {
  const status = statusValue.trim() || logs[0]?.text.trim() || '待處理';
  if (logs[0]?.text.trim() === status) return { status, statusLogs: logs };
  let id = `normalized-${entityId}-status`;
  while (logs.some(log => log.id === id)) id += '-repair';
  return { status, statusLogs: [{ id, at, by: '系統資料修復', byUserId: byUserId || undefined, text: status }, ...logs] };
}

function normalizeInternalControlCases(value: unknown, timestamp: string): InternalControlCase[] {
  return objects(value).map(item => {
    const id = text(item.id);
    const createdAt = text(item.createdAt, timestamp);
    const updatedAt = text(item.updatedAt, createdAt);
    const createdBy = text(item.createdBy);
    const updatedBy = text(item.updatedBy);
    const reportDate = normalizeDateText(item.reportDate) || taipeiDateKey(createdAt) || taipeiDateKey(timestamp);
    const isClosed = bool(item.isClosed);
    const requestedClosedDate = normalizeDateText(item.closedDate);
    const category = text(item.category) || strings(item.categories)[0] || '其他';
    const history = canonicalStatusHistory(text(item.status), normalizeStatusLogs(item.statusLogs), id, updatedAt, updatedBy || createdBy);
    return {
      id,
      vesselId: text(item.vesselId),
      reportDate,
      ...(typeof item.expectedDate === 'string' ? { expectedDate: text(item.expectedDate) } : {}),
      ...retainedVesselResponsibilities(item.vesselResponsibilities),
      reportSource: oneOf(item.reportSource, internalControlReportSources, '日常'),
      ...(typeof item.trackingItemId === 'string' ? { trackingItemId:item.trackingItemId } : {}),
      ...(item.trackingLinkState === 'invalid' ? { trackingLinkState:'invalid' as const } : {}),
      ...(Array.isArray(item.trackingLifecycle) ? { trackingLifecycle:structuredClone(item.trackingLifecycle) as InternalControlCase['trackingLifecycle'] } : {}),
      description: text(item.description),
      priority: oneOf(item.priority, priorities, '低'),
      category,
      equipmentSubcategory: category === '設備故障' ? text(item.equipmentSubcategory) || DEFAULT_EQUIPMENT_FAILURE_SUBCATEGORIES[0] : undefined,
      isAware: bool(item.isAware),
      status: history.status,
      departments: strings(item.departments),
      syncToTask: bool(item.syncToTask) || Boolean(text(item.linkedTaskId)),
      linkedTaskId: text(item.linkedTaskId) || undefined,
      origin: oneOf(item.origin, ['internal-control', 'task'] as const, 'internal-control'),
      isClosed,
      closedDate: isClosed ? requestedClosedDate && requestedClosedDate >= reportDate ? requestedClosedDate : reportDate : undefined,
      closedBy: isClosed ? text(item.closedBy) || updatedBy || createdBy || 'system' : undefined,
      createdBy,
      updatedBy,
      createdAt,
      updatedAt,
      statusLogs: history.statusLogs,
    };
  });
}

function normalizeAgendaReports(value: unknown): AgendaReport[] {
  return objects(value).map(item => {
    const snapshot = object(item.snapshot);
    const validSnapshot = snapshot && Array.isArray(snapshot.vessels) && Array.isArray(snapshot.tasks) && Array.isArray(snapshot.meetings)
      ? structuredClone(snapshot) as unknown as AgendaReport['snapshot']
      : undefined;
    const normalized: AgendaReport = {
      id: text(item.id),
      title: text(item.title),
      vesselIds: strings(item.vesselIds),
      createdBy: text(item.createdBy),
      createdAt: text(item.createdAt),
      taskCount: finite(item.taskCount),
      kind: item.kind === 'daily-morning' || item.kind === 'ad-hoc' ? item.kind : undefined,
      businessDate: text(item.businessDate) || undefined,
      source: item.source === 'manual' || item.source === 'scheduled' ? item.source : undefined,
      updatedAt: text(item.updatedAt) || undefined,
      snapshot: validSnapshot,
      ...(item.snapshot === undefined && object(item.__recordMorningTimes) ? {__recordMorningTimes:{windowEndedAt:text(object(item.__recordMorningTimes)!.windowEndedAt),capturedAt:text(object(item.__recordMorningTimes)!.capturedAt)}} : {}),
      ...(item.snapshot === undefined && item.__recordSnapshotAvailable === true ? {__recordSnapshotAvailable:true as const} : {}),
    };
    return normalized;
  }).filter(item => item.id);
}

function normalizeTaskDismissals(value: unknown): TaskDismissal[] {
  const seen = new Set<string>();
  return objects(value).map(item => ({
    id: text(item.id),
    userId: text(item.userId),
    itemKind: item.itemKind === 'internal-control' ? 'internal-control' as const : 'task' as const,
    itemId: text(item.itemId),
    dismissedAt: text(item.dismissedAt),
    dismissedBy: text(item.dismissedBy),
  })).filter(item => {
    if (!item.id || !item.userId || !item.itemId || !item.dismissedAt || !item.dismissedBy || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function normalizeAuditLogs(value: unknown): AuditLog[] {
  return objects(value).map(item => ({
    id: text(item.id),
    at: text(item.at),
    actorId: text(item.actorId),
    actorName: text(item.actorName),
    actorRole: oneOf(item.actorRole, auditRoles, 'system'),
    action: text(item.action),
    entityType: text(item.entityType),
    entityId: text(item.entityId),
    detail: text(item.detail),
    ipAddress: text(item.ipAddress) || undefined,
    ipCountryCode: text(item.ipCountryCode) || undefined,
  })).filter(item => item.id);
}

function normalizeNotifications(value: unknown): UserNotification[] {
  const kinds: UserNotification['kind'][] = ['task_created', 'task_updated', 'task_archived', 'internal_control_cancelled', 'task_deleted'];
  return objects(value).map(item => ({
    id: text(item.id), userId: text(item.userId), vesselId: text(item.vesselId), taskId: text(item.taskId),
    kind: oneOf(item.kind, kinds, 'task_updated'), title: text(item.title), message: text(item.message),
    actorId: text(item.actorId), createdAt: text(item.createdAt), readAt: text(item.readAt) || undefined,
  })).filter(item => item.id && item.userId && item.taskId);
}

function normalizeMeetings(value: unknown, timestamp: string, meetingTaskCategories: string[]): TemporaryMeeting[] {
  return objects(value).map(item => {
    const id = text(item.id);
    const taskDescription = text(item.taskDescription);
    const rawTaskItems = objects(item.taskItems).map((taskItem, index) => {
      const isClosed=bool(taskItem.isClosed);
      return {
        id: text(taskItem.id, `${id}-task-${index + 1}`),
        description: text(taskItem.description).trim(),
        distributeToVessels: bool(taskItem.distributeToVessels),
        categories: normalizeMeetingTaskCategoryList(taskItem.categories ?? taskItem.category, meetingTaskCategories),
        isClosed,
        closedDate:isClosed?(normalizeDateText(taskItem.closedDate)||undefined):undefined,
        closedBy:isClosed?(text(taskItem.closedBy)||undefined):undefined,
      };
    });
    const taskItems = canonicalizeMeetingTaskItemIds(rawTaskItems, `${id}-task`).filter(taskItem=>taskItem.description);
    if (!taskItems.length && Object.prototype.hasOwnProperty.call(item, 'taskDescription') && taskDescription.trim()) {
      taskItems.push({ id: `${id}-task-1`, description: taskDescription.trim(), categories: normalizeMeetingTaskCategoryList([], meetingTaskCategories), distributeToVessels: false, isClosed:false, closedDate:undefined, closedBy:undefined });
    }
    const participantUserIds = strings(item.participantUserIds);
    const responsibleUserIds = strings(item.responsibleUserIds);
    const trackingUserIds = Object.prototype.hasOwnProperty.call(item, 'trackingUserIds') ? strings(item.trackingUserIds) : [...responsibleUserIds];
    return {
      id,
      ...retainedVesselResponsibilities(item.vesselResponsibilities),
      subject: text(item.subject),
      status: normalizeMeetingStatus(item.status),
      meetingDate: text(item.meetingDate),
      vesselScopeMode: oneOf(item.vesselScopeMode, scopeModes, 'vessels'),
      vesselTypeScopes: strings(item.vesselTypeScopes),
      vessels: strings(item.vessels),
      reason: text(item.reason),
      departments: strings(item.departments),
      participantUserIds,
      trackingUserIds,
      responsibleUserIds,
      resolution: text(item.resolution),
      taskDescription,
      taskItems,
      expectedDate: text(item.expectedDate),
      completedDate: text(item.completedDate) || undefined,
      completedBy: text(item.completedBy) || undefined,
      priority: oneOf(item.priority, priorities, '中'),
      isInternalControl: bool(item.isInternalControl),
      isAbnormal: bool(item.isAbnormal) || bool(item.isInternalControl),
      internalControlCancelledAt: text(item.internalControlCancelledAt) || undefined,
      internalControlCancelledBy: text(item.internalControlCancelledBy) || undefined,
      includeInMorning: bool(item.includeInMorning),
      latestStatus: text(item.latestStatus),
      statusLogs: normalizeStatusLogs(item.statusLogs),
      createdBy: text(item.createdBy),
      createdAt: text(item.createdAt, timestamp),
      updatedAt: text(item.updatedAt, text(item.createdAt, timestamp)),
    };
  }).filter(item => item.id);
}

/** Migrate optional fields while rejecting payloads that do not contain the core collections and settings object. */
export function normalizeAppData(value: unknown): AppData | null {
  const raw = object(value);
  if (!raw || !Array.isArray(raw.users) || !Array.isArray(raw.vessels) || !Array.isArray(raw.tasks)) return null;
  if (Object.prototype.hasOwnProperty.call(raw, 'internalControlCases') && (
    !Array.isArray(raw.internalControlCases)
    || raw.internalControlCases.some(item => !object(item))
  )) return null;
  const settings = object(raw.settings);
  if (!settings) return null;
  const trackingItems = readTrackingItems(raw.trackingItems);
  if (!trackingItems) return null;
  const timestamp = text(raw.updatedAt, nowIso());
  const meetingTaskDescriptionWasProvided = new Map(objects(raw.meetings).map(item => [text(item.id), Object.prototype.hasOwnProperty.call(item, 'taskDescription')]));
  const meetingTaskItemsWereProvided = new Map(objects(raw.meetings).map(item => [text(item.id), Object.prototype.hasOwnProperty.call(item, 'taskItems')]));
  const taskOwnerUserIdsWereProvided = new Map(objects(raw.tasks).map(item => [text(item.id), Object.prototype.hasOwnProperty.call(item, 'ownerUserIds')]));
  const normalizedTaskCategories = finite(settings.taskCategorySchemaVersion) === 2
    ? sanitizeEditableTaskCategories(settings.taskCategories)
    : normalizeConfiguredTaskCategories(settings.taskCategories);
  const normalizedMeetingTaskCategories = finite(settings.meetingTaskCategorySchemaVersion) === 2
    ? sanitizeEditableMeetingTaskCategories(settings.meetingTaskCategories)
    : normalizeConfiguredMeetingTaskCategories(settings.meetingTaskCategories);
  const configuredEquipmentFailureSubcategories = Object.prototype.hasOwnProperty.call(settings, 'equipmentFailureSubcategories')
    ? sanitizeEquipmentFailureSubcategories(settings.equipmentFailureSubcategories)
    : [...DEFAULT_EQUIPMENT_FAILURE_SUBCATEGORIES];
  const normalizedEquipmentFailureSubcategories = configuredEquipmentFailureSubcategories.length
    ? configuredEquipmentFailureSubcategories
    : [...DEFAULT_EQUIPMENT_FAILURE_SUBCATEGORIES];

  const resetVersion = finite(settings.nonOwnerPasswordResetVersion, 0);
  const shouldResetOperatorPasswords = resetVersion < OPERATOR_PASSWORD_RESET_VERSION;

  const normalized: AppData = {
    trackingItems,
    revision: finite(raw.revision),
    updatedAt: timestamp,
    settings: {
      sitePasswordHash: text(settings.sitePasswordHash),
      systemTitle: text(settings.systemTitle, '船舶動態與會議管理系統'),
      departments: strings(settings.departments),
      ...(Object.prototype.hasOwnProperty.call(settings, 'supervisorOrder') ? { supervisorOrder: Array.from(new Set(Array.isArray(settings.supervisorOrder) ? settings.supervisorOrder.filter((id): id is string => typeof id === 'string' && Boolean(id)) : [])) } : {}),
      taskCategories: normalizedTaskCategories,
      taskCategorySchemaVersion: 2,
      meetingTaskCategories: normalizedMeetingTaskCategories,
      meetingTaskCategorySchemaVersion: 2,
      equipmentFailureSubcategories: normalizedEquipmentFailureSubcategories,
      equipmentFailureSubcategorySchemaVersion: 1,
      vesselStatuses: [...shipStatuses],
      priorities: [...priorities],
      rolePermissions: normalizeRolePermissions(settings.rolePermissions),
      nonOwnerPasswordResetVersion: Math.max(resetVersion, OPERATOR_PASSWORD_RESET_VERSION),
      meetingTaskAggregationVersion: finite(settings.meetingTaskAggregationVersion, 0),
      lastCloudSyncAt: text(settings.lastCloudSyncAt),
    },
    users: objects(raw.users).map(item => {
      const role = oneOf(item.role, roles, 'operator');
      const normalizedRawPassword=item.passwordHash;
      const passwordHashValid=typeof normalizedRawPassword==='string'&&(normalizedRawPassword===''||/^[a-f0-9]{64}$/i.test(normalizedRawPassword));
      const clearOperatorPassword = shouldResetOperatorPasswords && role === 'operator';
      return {
        id: text(item.id),
        department: text(item.department),
        name: text(item.name),
        username: text(item.username),
        role,
        passwordHash: clearOperatorPassword ? '' : passwordHashValid ? text(normalizedRawPassword).toLowerCase() : INVALID_PASSWORD_HASH,
        isActive: clearOperatorPassword ? bool(item.isActive, true) : passwordHashValid && bool(item.isActive, true),
        managedVesselIds: strings(item.managedVesselIds),
        createdAt: text(item.createdAt, timestamp),
        updatedAt: text(item.updatedAt, timestamp),
      };
    }).filter(item => item.id && item.name),
    vessels: objects(raw.vessels).map(item => {
      const position = object(item.position) || {};
      const cargo = object(item.cargo) || {};
      const note = object(item.note) || {};
      const cargoItems = objects(cargo.items).map(entry => ({
        name: text(entry.name),
        quantity: text(entry.quantity),
      })).filter(entry => entry.name || entry.quantity);
      const legacyCargoName = text(cargo.name);
      const legacyCargoQuantity = text(cargo.quantity);
      const recentDynamics = Array.from(new Set([text(note.recentDynamics), text(note.subsequentDynamics)].filter(Boolean))).join('\n');
      if (!cargoItems.length && (legacyCargoName || legacyCargoQuantity)) cargoItems.push({ name: legacyCargoName, quantity: legacyCargoQuantity });
      return {
        id: text(item.id),
        name: text(item.name),
        shortName: text(item.shortName, text(item.name)),
        fullName: text(item.fullName, text(item.name)),
        shipType: text(item.shipType),
        ...(typeof item.yearLabel === 'string' ? { yearLabel: item.yearLabel } : {}),
        ...(typeof item.tonnageLabel === 'string' ? { tonnageLabel: item.tonnageLabel } : {}),
        fleetCategory: text(item.fleetCategory),
        fleetTags: strings(item.fleetTags),
        assignedUserIds: strings(item.assignedUserIds),
        delegateManagers: normalizeVesselDelegateManagers(item.delegateManagers),
        isActive: bool(item.isActive, true),
        position: {
          source: oneOf(position.source, positionSources, 'manual'),
          location: text(position.location),
          speedKnots: finite(position.speedKnots),
          navigationStatus: oneOf(position.navigationStatus, navigationStatuses, '航行'),
          lastPort: text(position.lastPort),
          nextPort: text(position.nextPort),
          eta: text(position.eta),
          etb: text(position.etb),
          etd: text(position.etd),
          updatedAt: text(position.updatedAt, timestamp),
          manualRemark: text(position.manualRemark),
        },
        cargo: {
          source: oneOf(cargo.source, positionSources, 'manual'),
          loadStatus: oneOf(cargo.loadStatus, loadStatuses, legacyCargoName === '空載' ? '空載' : '非空載'),
          name: legacyCargoName || cargoItems[0]?.name || '',
          quantity: legacyCargoQuantity || cargoItems[0]?.quantity || '',
          items: cargoItems,
          updatedAt: text(cargo.updatedAt, timestamp),
        },
        note: {
          statusList: Array.from(new Set(strings(note.statusList).map(normalizeShipStatus).filter((entry): entry is ShipStatus => Boolean(entry)))),
          statusSupplement: text(note.statusSupplement),
          captain: text(note.captain),
          chiefOfficer: text(note.chiefOfficer),
          chiefEngineer: text(note.chiefEngineer),
          firstEngineer: text(note.firstEngineer),
          recentDynamics,
          maintenanceOverview: text(note.maintenanceOverview),
          subsequentDynamics: '',
          updatedAt: text(note.updatedAt, timestamp),
        },
        weeklyAttention: strings(item.weeklyAttention).filter((entry): entry is WeeklyAttentionKey => weeklyAttentionKeys.includes(entry as WeeklyAttentionKey)),
        manualAttentionLevel: oneOf(item.manualAttentionLevel, ['', ...vesselAttentionLevels], ''),
        createdAt: text(item.createdAt, timestamp),
        updatedAt: text(item.updatedAt, timestamp),
      };
    }).filter(item => item.id && item.name),
    tasks: objects(raw.tasks).map(item => {
      const vesselId=text(item.vesselId);
      const vesselIds=strings(item.vesselIds);
      const sourceMeetingId=text(item.sourceMeetingId)||undefined;
      const sourceType=oneOf(item.sourceType, ['morning', 'temporary'] as const, sourceMeetingId ? 'temporary' : 'morning');
      const attentionDimension=oneOf(item.attentionDimension, ['task', 'meeting'] as const, sourceMeetingId || sourceType === 'temporary' ? 'meeting' : 'task');
      const meetingSource=isMeetingTaskSource({ sourceType, sourceMeetingId, attentionDimension });
      const categories = meetingSource ? normalizeMeetingTaskCategoryList(item.categories || item.category, normalizedMeetingTaskCategories) : normalizeTaskCategoryList(item.category, item.categories);
      const status=text(item.status);
      const isClosed=bool(item.isClosed);
      const closedDate=text(item.closedDate)||undefined;
      const closedBy=text(item.closedBy)||undefined;
      const updatedAt=text(item.updatedAt,timestamp);
      const createdAt=text(item.createdAt, timestamp);
      const updatedBy=text(item.updatedBy);
      const statusLogs=normalizeStatusLogs(item.statusLogs);
      const taskScopeIds=Array.from(new Set([vesselId,...vesselIds].filter(Boolean)));
      const isLegacyMultiVesselMeeting=Boolean(sourceMeetingId)&&taskScopeIds.length>1&&!Object.prototype.hasOwnProperty.call(item,'vesselProgress');
      const vesselProgress=isLegacyMultiVesselMeeting
        ? taskScopeIds.map(progressVesselId=>({vesselId:progressVesselId,status,isClosed,closedDate,closedBy,updatedAt,updatedBy,statusLogs:statusLogs.map(log=>({...log}))}))
        : normalizeTaskVesselProgress(item.vesselProgress);
      return ({
      id: text(item.id),
      vesselId,
      ...(Array.isArray(item.trackingLifecycle) ? { trackingLifecycle:structuredClone(item.trackingLifecycle) as InternalControlCase['trackingLifecycle'] } : {}),
      vesselIds,
      vesselScopeMode: oneOf(item.vesselScopeMode, scopeModes, 'vessels'),
      vesselTypeScopes: strings(item.vesselTypeScopes),
      priority: oneOf(item.priority, priorities, '中'),
      attentionDimension,
      isAware: bool(item.isAware),
      isAbnormal: bool(item.isAbnormal),
      isInternalControl: bool(item.isInternalControl),
      internalControlCancelledAt: text(item.internalControlCancelledAt) || undefined,
      internalControlCancelledBy: text(item.internalControlCancelledBy) || undefined,
      internalControlCaseId: text(item.internalControlCaseId) || undefined,
      category: categories[0] || '',
      categories,
      equipmentSubcategory: categories[0] === '設備故障' ? text(item.equipmentSubcategory) || undefined : undefined,
      description: text(item.description),
      status,
      expectedDate: text(item.expectedDate),
      reportDate: normalizeDateText(item.reportDate) || taipeiDateKey(text(item.createdAt, timestamp)) || taipeiDateKey(timestamp),
      plannedStartDate: normalizePlannedStartDate(item.plannedStartDate),
      plannedDurationDays: normalizePlannedDurationDays(item.plannedDurationDays),
      departments: strings(item.departments),
      ownerUserIds: strings(item.ownerUserIds),
      ...retainedVesselResponsibilities(item.vesselResponsibilities),
      isClosed,
      closedDate,
      closedBy,
      sourceMeetingId,
      sourceMeetingItemId: text(item.sourceMeetingItemId) || undefined,
      distributeToVessels: bool(item.distributeToVessels),
      sourceType,
      createdBy: text(item.createdBy),
      updatedBy,
      createdAt,
      updatedAt,
      statusLogs,
      vesselProgress,
    });
    }).filter(item => item.id && item.vesselId),
    internalControlCases: normalizeInternalControlCases(raw.internalControlCases, timestamp),
    meetings: normalizeMeetings(raw.meetings, timestamp, normalizedMeetingTaskCategories),
    agendaReports: normalizeAgendaReports(raw.agendaReports),
    taskDismissals: normalizeTaskDismissals(raw.taskDismissals),
    auditLogs: normalizeAuditLogs(raw.auditLogs),
    notifications: normalizeNotifications(raw.notifications),
  };


  // Backfill a single canonical case for every ordinary task already marked as internal control.
  // Existing custom report-source/equipment metadata is preserved while shared fields follow the task.
  const claimedInternalControlCaseIds = new Set<string>();
  let invalidExistingInternalControlLink = false;
  normalized.tasks.forEach(task => {
    const ordinaryInternalTask = task.isInternalControl && !isMeetingTaskSource(task);
    if (!ordinaryInternalTask) {
      delete task.internalControlCaseId;
      return;
    }
    delete task.vesselIds;
    task.vesselScopeMode = 'vessels';
    task.vesselTypeScopes = [];
    task.distributeToVessels = false;
    task.vesselProgress = [];
    if (!task.category) {
      task.category = '其他';
      task.categories = ['其他'];
    }
    const taskHistory = canonicalStatusHistory(task.status, task.statusLogs, task.id, task.updatedAt || timestamp, task.updatedBy || task.createdBy);
    task.status = taskHistory.status;
    task.statusLogs = taskHistory.statusLogs;
    if (task.isClosed) {
      task.closedDate = isValidInternalControlDate(task.closedDate) && task.closedDate! >= task.reportDate ? task.closedDate : task.reportDate;
      task.closedBy ||= task.updatedBy || task.createdBy || 'system';
    } else {
      delete task.closedDate;
      delete task.closedBy;
    }
    const canonicalVessel = normalized.vessels.find(vessel => vessel.id === task.vesselId);
    const explicitOwners = taskOwnerUserIdsWereProvided.get(task.id);
    const ownerUserIds = explicitOwners
      ? task.ownerUserIds
      : canonicalVessel?.assignedUserIds || [];
    task.ownerUserIds = task.isClosed || task.vesselResponsibilities !== undefined || (canonicalVessel && !canonicalVessel.isActive) ? ownerUserIds : canonicalVessel
      ? Array.from(new Set(ownerUserIds.filter(id => {
          const user = normalized.users.find(entry => entry.id === id);
          // Reopening a legacy linked case must not discard a stored contact or invent one from defaults.
          return (explicitOwners && user?.isActive === false && user.role !== 'vessel')
            || isEligibleTaskOwner(normalized.settings.rolePermissions, user, [canonicalVessel]);
        })))
      : [];
    let linked = normalized.internalControlCases.find(item => (
      item.id === task.internalControlCaseId
      && !claimedInternalControlCaseIds.has(item.id)
      && (!item.linkedTaskId || item.linkedTaskId === task.id)
    )) || normalized.internalControlCases.find(item => item.linkedTaskId === task.id && !claimedInternalControlCaseIds.has(item.id));
    if (task.category === '設備故障' && !task.equipmentSubcategory) task.equipmentSubcategory = linked?.equipmentSubcategory || normalized.settings.equipmentFailureSubcategories[0] || DEFAULT_EQUIPMENT_FAILURE_SUBCATEGORIES[0];
    if (!linked) {
      let id = `internal-${task.id}`;
      let suffix = 2;
      while (normalized.internalControlCases.some(item => item.id === id)) id = `internal-${task.id}-${suffix++}`;
      task.internalControlCaseId = id;
      linked = taskToInternalControlCase(task, undefined, { actorId: task.updatedBy || task.createdBy, at: task.updatedAt || timestamp });
      linked.id = id;
      normalized.internalControlCases.push(linked);
    } else {
      if (linked.vesselId !== task.vesselId || !statusHistoriesEqual(linked.statusLogs, task.statusLogs)) {
        invalidExistingInternalControlLink = true;
        return;
      }
      task.internalControlCaseId = linked.id;
      const synced = taskToInternalControlCase(task, linked, { actorId: task.updatedBy || task.createdBy, at: task.updatedAt || timestamp });
      // Old cases gain the shared DL only on an explicit edit, not a read.
      if (linked.expectedDate === undefined) delete synced.expectedDate;
      Object.assign(linked, synced);
    }
    claimedInternalControlCaseIds.add(linked.id);
  });
  if (invalidExistingInternalControlLink) return null;
  normalized.internalControlCases.forEach(item => {
    const linkedTask = item.linkedTaskId ? normalized.tasks.find(task => (
      task.id === item.linkedTaskId
      && task.isInternalControl
      && !isMeetingTaskSource(task)
      && task.internalControlCaseId === item.id
      && claimedInternalControlCaseIds.has(item.id)
    )) : undefined;
    if (linkedTask) {
      item.syncToTask = true;
    } else {
      item.syncToTask = false;
      delete item.linkedTaskId;
    }
  });

  const topLevelCollections=[normalized.users,normalized.vessels,normalized.tasks,normalized.internalControlCases,normalized.meetings,normalized.agendaReports,normalized.auditLogs,normalized.notifications];
  if(topLevelCollections.some(collection=>!idsAreUnique(collection)))return null;
  const duplicateStatusHistory=normalized.tasks.some(task=>!idsAreUnique(task.statusLogs)||task.vesselProgress.some(progress=>!idsAreUnique(progress.statusLogs)))
    ||normalized.internalControlCases.some(item=>!idsAreUnique(item.statusLogs))
    ||normalized.meetings.some(meeting=>!idsAreUnique(meeting.statusLogs));
  if(duplicateStatusHistory)return null;
  const rawMeetingById=new Map(objects(raw.meetings).map(item=>[text(item.id),item]));
  normalized.meetings.forEach(meeting => {
    const rawMeeting=rawMeetingById.get(meeting.id);
    const rawItemIdCounts=new Map<string,number>();
    objects(rawMeeting?.taskItems).forEach((item,index)=>{
      const rawId=text(item.id,`${meeting.id}-task-${index+1}`);
      rawItemIdCounts.set(rawId,(rawItemIdCounts.get(rawId)||0)+1);
    });
    const duplicatedRawItemIds=new Set([...rawItemIdCounts].filter(([,count])=>count>1).map(([id])=>id));
    const taskItemsProvided = meetingTaskItemsWereProvided.get(meeting.id);
    const taskDescriptionProvided = meetingTaskDescriptionWasProvided.get(meeting.id);
    if (!meeting.taskItems.length && !taskItemsProvided && !taskDescriptionProvided) {
      const linkedTask = normalized.tasks.find(task => task.sourceMeetingId === meeting.id && task.description.trim());
      if (linkedTask) meeting.taskItems.push({ id: `${meeting.id}-task-1`, description: linkedTask.description, categories: normalizeMeetingTaskCategoryList(linkedTask.categories, normalizedMeetingTaskCategories), distributeToVessels: linkedTask.distributeToVessels === true });
    }
    if (meeting.taskItems.length) meeting.taskDescription = meeting.taskItems[0].description;
    if (meeting.taskItems.length) {
      const itemIds=new Set(meeting.taskItems.map(item=>item.id));
      normalized.tasks.filter(task=>task.sourceMeetingId===meeting.id).forEach(task=>{
        const sourceIdWasDuplicated=Boolean(task.sourceMeetingItemId&&duplicatedRawItemIds.has(task.sourceMeetingItemId));
        if(task.sourceMeetingItemId&&itemIds.has(task.sourceMeetingItemId)&&!sourceIdWasDuplicated)return;
        const matches=meeting.taskItems.filter(item=>item.description.trim()===task.description.trim());
        if(matches.length===1)task.sourceMeetingItemId=matches[0].id;
        else if(sourceIdWasDuplicated)delete task.sourceMeetingItemId;
      });
    }
  });
  const activeVesselIds = new Set(normalized.vessels.filter(vessel => vessel.isActive).map(vessel => vessel.id));
  const retainedVesselIds = new Set(normalized.vessels.map(vessel => vessel.id));
  if (normalized.internalControlCases.some(item => !retainedVesselIds.has(item.vesselId) || validateInternalControlCase(item).length || item.statusLogs[0]?.text.trim() !== item.status.trim())) return null;
  if (!normalized.users.some(user => user.role === 'owner')) {
    const designatedOwner = normalized.users.find(user => user.name === '朱世毅');
    if (designatedOwner) designatedOwner.role = 'owner';
  }

  const vesselUserIds = new Set(normalized.users.filter(user => user.role === 'vessel').map(user => user.id));
  const ownerUserIds = new Set(normalized.users.filter(user => user.role === 'owner').map(user => user.id));
  const personnelDepartments = normalized.settings.departments.map(department => department.trim()).filter(department => department && department !== '船舶帳戶');
  const fallbackPersonnelDepartment = personnelDepartments[0] || '未指定部門';
  if (!personnelDepartments.length && !normalized.settings.departments.includes(fallbackPersonnelDepartment)) normalized.settings.departments.push(fallbackPersonnelDepartment);
  normalized.users.filter(user => user.role !== 'vessel').forEach(user => {
    if (!user.department.trim() || user.department === '船舶帳戶') user.department = fallbackPersonnelDepartment;
    if (!normalized.settings.departments.includes(user.department)) normalized.settings.departments.push(user.department);
  });
  normalized.users.filter(user => ownerUserIds.has(user.id)).forEach(user => { user.managedVesselIds = []; });
  normalized.users.filter(user => user.role === 'vessel').forEach(user => {
    const managed = user.managedVesselIds.filter((id, index, ids) => retainedVesselIds.has(id) && ids.indexOf(id) === index);
    const assigned = normalized.vessels.filter(vessel => vessel.isActive && vessel.assignedUserIds.includes(user.id)).map(vessel => vessel.id);
    const binding = [...managed, ...assigned].find((id, index, ids) => retainedVesselIds.has(id) && ids.indexOf(id) === index);
    user.department = '船舶帳戶';
    user.managedVesselIds = binding ? [binding] : [];
    if (!binding || !activeVesselIds.has(binding)) user.isActive = false;
  });
  normalized.vessels.forEach(vessel => {
    vessel.assignedUserIds = vessel.assignedUserIds.filter(userId => !vesselUserIds.has(userId) && !ownerUserIds.has(userId));
    vessel.delegateManagers = vessel.delegateManagers.filter(delegate => normalized.users.some(user => user.id === delegate.userId && user.isActive && (user.role === 'admin' || user.role === 'operator')) && !vessel.assignedUserIds.includes(delegate.userId));
  });
  normalized.users.filter(user => user.isActive && (user.role === 'admin' || user.role === 'operator')).forEach(user => {
    const explicitManaged = user.managedVesselIds.filter((id, index, ids) => retainedVesselIds.has(id) && ids.indexOf(id) === index);
    const assigned = normalized.vessels.filter(vessel => vessel.assignedUserIds.includes(user.id)).map(vessel => vessel.id);
    user.managedVesselIds = Array.from(new Set([...explicitManaged, ...assigned]));
  });
  normalized.vessels.forEach(vessel => {
    const explicitManagers = normalized.users.filter(user => user.isActive && (user.role === 'admin' || user.role === 'operator') && user.managedVesselIds.includes(vessel.id)).map(user => user.id);
    vessel.assignedUserIds = Array.from(new Set([...vessel.assignedUserIds, ...explicitManagers])).filter(userId => normalized.users.some(user => user.id === userId && user.isActive && (user.role === 'admin' || user.role === 'operator')));
  });
  return normalized;
}
