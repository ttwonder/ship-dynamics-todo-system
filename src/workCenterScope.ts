import type { AppData, InternalControlCase, TaskItem, TemporaryMeeting, UserAccount, Vessel } from './types';
import { isMeetingAttentionTask, isVesselDelegatedMeetingTask } from './taskAttention';
import { userManagesInternalControlVessel } from './internalControlWorkflow';
import { taskVesselIds } from './taskVesselScope';
import { taskIsClosedForScope } from './taskVesselProgress';
import { vesselResponsibilityIncludes } from './vesselManagerHandover';
import { isWorkCenterItemDismissed } from './taskDismissals';

const meetingInvolvesUser = (meeting: TemporaryMeeting | undefined, userId: string) => Boolean(
  meeting && ((meeting.trackingUserIds || []).includes(userId) || meeting.responsibleUserIds.includes(userId)),
);

const indexVessels = (vessels: Vessel[]) => new Map(vessels.map(vessel => [vessel.id, vessel]));

export function taskBelongsToUserWorkCenter(
  task: TaskItem,
  user: UserAccount,
  visibleVessels: Vessel[],
  meetings: TemporaryMeeting[],
): boolean {
  return belongsWithIndex(task, user, indexVessels(visibleVessels), meetings);
}

function belongsWithIndex(task: TaskItem, user: UserAccount, visibleById: ReadonlyMap<string, Vessel>, meetings: TemporaryMeeting[]): boolean {
  const meeting = task.sourceMeetingId ? meetings.find(item => item.id === task.sourceMeetingId) : undefined;
  const scopeVessels = taskVesselIds(task).map(id => visibleById.get(id)).filter((vessel): vessel is Vessel => Boolean(vessel));
  const assignedToScopedVessel = scopeVessels.some(vessel =>
    vesselResponsibilityIncludes(task,vessel,user),
  );
  const explicitlyResponsible = task.ownerUserIds.includes(user.id);

  if (isMeetingAttentionTask(task)) {
    return explicitlyResponsible || meetingInvolvesUser(meeting, user.id) || (isVesselDelegatedMeetingTask(task) && assignedToScopedVessel);
  }

  return explicitlyResponsible || assignedToScopedVessel;
}

export function selectUserWorkCenterTasks(data: Pick<AppData, 'tasks' | 'meetings' | 'taskDismissals'>, user: UserAccount, visibleVessels: Vessel[]): TaskItem[] {
  const visibleById = indexVessels(visibleVessels);
  return data.tasks.filter(task => {
    if (isWorkCenterItemDismissed({ taskDismissals: data.taskDismissals || [] }, user.id, 'task', task.id)) return false;
    if (!belongsWithIndex(task, user, visibleById, data.meetings)) return false;
    const scopedIds = taskVesselIds(task).filter(id => visibleById.has(id));
    return scopedIds.length ? !taskIsClosedForScope(task, scopedIds) : !task.isClosed;
  });
}

export function selectUserWorkCenterInternalCases(
  data: Pick<AppData, 'internalControlCases' | 'taskDismissals'>,
  user: Pick<UserAccount, 'id' | 'role' | 'managedVesselIds'>,
  visibleVessels: Vessel[],
): InternalControlCase[] {
  if (user.role === 'vessel') return [];
  const vesselMap = new Map(visibleVessels.map(vessel => [vessel.id, vessel]));
  return data.internalControlCases.filter(item => {
    if (isWorkCenterItemDismissed({ taskDismissals: data.taskDismissals || [] }, user.id, 'internal-control', item.id)) return false;
    if (item.isClosed || item.linkedTaskId) return false;
    const vessel = vesselMap.get(item.vesselId);
    return Boolean(vessel && (user.role==='owner'||user.role==='admin' ? userManagesInternalControlVessel(user,vessel) : vesselResponsibilityIncludes(item,vessel,user)));
  });
}
