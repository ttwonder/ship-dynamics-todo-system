import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
try {
  const { createInitialData } = await server.ssrLoadModule('/src/data/seed.ts');
  const dataLayer = await server.ssrLoadModule('/src/internalControlData.ts');
  const modalModule = await server.ssrLoadModule('/src/InternalControlModals.tsx');
  const { deleteTaskBatchFromDraft } = await server.ssrLoadModule('/src/App.tsx');
  const pageSource = await readFile(new URL('../src/InternalControlPage.tsx', import.meta.url), 'utf8');
  const modalSource = await readFile(new URL('../src/InternalControlModals.tsx', import.meta.url), 'utf8');
  const taskModalSource = await readFile(new URL('../src/EditModals.tsx', import.meta.url), 'utf8');
  const appSource = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const normalizedAppSource = await readFile(new URL('../src/NormalizedApp.tsx', import.meta.url), 'utf8');
  assert.equal(typeof modalModule.internalControlTaskSyncChoice, 'function', 'sync toggle must open one explicit abnormal-state choice');
  let promptText = '';
  const withoutAbnormal = modalModule.internalControlTaskSyncChoice(true, message => {
    promptText = message;
    return false;
  });
  assert.deepEqual(withoutAbnormal, { syncToTask: true, isAbnormal: false }, 'choosing no abnormal must still establish the task link');
  assert.match(promptText, /近期內需要特別關注的異常/);
  assert.match(promptText, /不勾選.*仍會建立關聯要事/s);
  const withAbnormal = modalModule.internalControlTaskSyncChoice(true, () => true);
  assert.deepEqual(withAbnormal, { syncToTask: true, isAbnormal: true }, 'choosing abnormal must establish a checked derived task');
  let askedWhileDisabling = false;
  assert.deepEqual(
    modalModule.internalControlTaskSyncChoice(false, () => { askedWhileDisabling = true; return true; }),
    { syncToTask: false },
    'turning synchronization off must not ask an abnormal-state question',
  );
  assert.equal(askedWhileDisabling, false);
  assert.doesNotMatch(
    modalSource,
    /checked=\{projection\.isAbnormal\s*===\s*true\}/,
    'the internal-control modal must not expose a persistent abnormal checkbox; later edits belong to the task editor',
  );
  assert.doesNotMatch(
    taskModalSource,
    /target\.isInternalControl\s*=\s*value\s*;\s*if\s*\(value\)\s*target\.isAbnormal\s*=\s*true/,
    'the task editor must not overwrite its independent abnormal checkbox when internal-control classification changes',
  );
  const data = createInitialData();
  const actor = data.users.find(user => user.role === 'owner') || data.users[0];
  const vessel = data.vessels.find(item => item.isActive) || data.vessels[0];
  assert.ok(actor && vessel, 'seed must provide actor and vessel');
  data.tasks = [];
  data.internalControlCases = [];
  vessel.assignedUserIds = [...new Set([...vessel.assignedUserIds, actor.id])];
  actor.managedVesselIds = [...new Set([...actor.managedVesselIds, vessel.id])];
  const category = data.settings.taskCategories[0] || '一般事項';
  const department = data.settings.departments[0] || '管理層';
  const at = '2026-07-24T02:00:00.000Z';
  const makeCase = (id, syncToTask) => ({
    id, vesselId: vessel.id, reportDate: '2026-07-24', reportSource: '日常', description: `${id} 事項`, priority: '高', category,
    isAware: false, status: `${id} 狀態`, departments: [department], syncToTask, isClosed: false,
    createdBy: actor.id, updatedBy: actor.id, createdAt: at, updatedAt: at, origin: 'internal-control', statusLogs: [],
  });
  const projection = { categories: [category], expectedDate: '2026-08-01', ownerUserIds: [actor.id], isAbnormal: false };
  const assertAtomicRejection = (draft, action, expected, message) => {
    const before = structuredClone(draft);
    assert.throws(action, expected, message);
    assert.deepEqual(draft, before, `${message} must leave the complete draft unchanged`);
  };
  assertAtomicRejection(
    data,
    () => dataLayer.createInternalControlCases(
      data,
      [makeCase('reject-missing-abnormal-choice', true)],
      actor,
      at,
      {
        'reject-missing-abnormal-choice': {
          categories: [category], expectedDate: '2026-08-01', ownerUserIds: [actor.id],
        },
      },
    ),
    /是否.*近期內需要特別關注的異常/,
    'creating a linked task without an explicit abnormal choice must be rejected',
  );
  const invalidOwnerFixtures = [
    { ...structuredClone(actor), id: 'inactive-owner', role: 'operator', isActive: false, managedVesselIds: [vessel.id] },
    { ...structuredClone(actor), id: 'vessel-owner', role: 'vessel', isActive: true, managedVesselIds: [vessel.id] },
    { ...structuredClone(actor), id: 'unauthorized-owner', role: 'operator', isActive: true, managedVesselIds: [] },
  ];
  data.users.push(...invalidOwnerFixtures);
  for (const owner of invalidOwnerFixtures) {
    const id = `reject-owner-${owner.id}`;
    assertAtomicRejection(
      data,
      () => dataLayer.createInternalControlCases(data, [makeCase(id, true)], actor, at, { [id]: { ...projection, ownerUserIds: [owner.id] } }),
      /追蹤窗口.*(停用|船舶|權限|無效)/,
      `projection owners must reject ${owner.id} against the final vessel scope`,
    );
  }

  const scopedOwner = { ...structuredClone(actor), id: 'scoped-owner', role: 'operator', isActive: true, managedVesselIds: [vessel.id] };
  const otherVessel = { ...structuredClone(vessel), id: 'projection-other-vessel', assignedUserIds: [actor.id] };
  data.users.push(scopedOwner);
  data.vessels.push(otherVessel);
  vessel.assignedUserIds = [...new Set([...vessel.assignedUserIds, scopedOwner.id])];
  const historical = structuredClone(data);
  dataLayer.createInternalControlCases(historical, [makeCase('retained',true)], actor, at, { retained: projection });
  const linked = historical.tasks.find(t => t.internalControlCaseId === 'retained');
  linked.ownerUserIds = ['inactive-owner', actor.id];
  linked.vesselResponsibilities = [{vesselId:vessel.id,managerUserIds:[scopedOwner.id]}];
  const prior = structuredClone(historical);
  const saveCase = (state,changes,ids) => {
    const item = state.internalControlCases.find(c => c.id === 'retained');
    return dataLayer.updateInternalControlCase(state,{...item,...changes},item.updatedAt,actor,'2026-07-25T02:00:00.000Z',{...projection,ownerUserIds:ids});
  };
  const { normalizeAppData } = await server.ssrLoadModule('/src/normalize.ts');
  const legacy = structuredClone(prior);
  delete legacy.tasks.find(t => t.id === linked.id).vesselResponsibilities;
  assert.deepEqual(normalizeAppData(legacy).tasks.find(t => t.id === linked.id).ownerUserIds, linked.ownerUserIds,
    'a reopened linked task without a handover must not lose its explicit historical contact on reload');
  const returned = structuredClone(legacy);
  Object.assign(returned.users.find(u=>u.id==='inactive-owner'),{role:'operator',isActive:true,managedVesselIds:[]});
  const restored = normalizeAppData(returned);
  assert.deepEqual(restored.tasks.find(t=>t.id===linked.id).ownerUserIds,linked.ownerUserIds,'reactivation must not rewrite linked contacts');
  saveCase(restored,{isClosed:true,closedDate:'2026-07-25'},[...linked.ownerUserIds]);
  assert.equal(restored.tasks.find(t=>t.id===linked.id).isClosed,true);
  saveCase(historical,{isClosed:true,closedDate:'2026-07-25'},[...linked.ownerUserIds]);
  const done = historical.tasks.find(t => t.id === linked.id);
  assert.equal(done.isClosed,true);
  assert.equal(done.closedDate,'2026-07-25');
  for(const key of ['ownerUserIds','vesselResponsibilities','statusLogs'])assert.deepEqual(done[key],linked[key],key);
  for(const id of ['missing','vessel-owner']){
    assertAtomicRejection(prior,()=>saveCase(prior,{},[...linked.ownerUserIds,id]),/追蹤窗口/,'invalid addition');
  }
  assertAtomicRejection(prior,()=>saveCase(prior,{vesselId:otherVessel.id},linked.ownerUserIds),/追蹤窗口/,'no carry to another vessel');
  saveCase(prior,{},[actor.id]);
  assertAtomicRejection(prior,()=>saveCase(prior,{},linked.ownerUserIds),/追蹤窗口/,'no re-add after removal');
  dataLayer.createInternalControlCases(data, [makeCase('final-vessel-owner-scope', true)], actor, at, {
    'final-vessel-owner-scope': { ...projection, ownerUserIds: [scopedOwner.id] },
  });
  const movedOwnerCase = structuredClone(data.internalControlCases.find(item => item.id === 'final-vessel-owner-scope'));
  movedOwnerCase.vesselId = otherVessel.id;
  assertAtomicRejection(
    data,
    () => dataLayer.updateInternalControlCase(data, movedOwnerCase, movedOwnerCase.updatedAt, actor, '2026-07-24T02:01:00.000Z', { ...projection, ownerUserIds: [scopedOwner.id] }),
    /追蹤窗口.*權限/,
    'explicit projection owners must be authorized for the case final vessel after a vessel move',
  );

  for (const [claimKind, claimTask] of [
    ['ordinary', { id: 'preexisting-case-claim', isInternalControl: true, internalControlCaseId: 'claimed-new-case' }],
    ['meeting-derived', { id: 'preexisting-meeting-case-claim', sourceType: 'temporary', attentionDimension: 'meeting', sourceMeetingId: 'meeting-1', internalControlCaseId: 'claimed-new-case' }],
  ]) {
    const claimedIdDraft = { ...structuredClone(data), tasks: [claimTask], internalControlCases: [] };
    assertAtomicRejection(
      claimedIdDraft,
      () => dataLayer.createInternalControlCases(claimedIdDraft, [makeCase('claimed-new-case', false)], actor, at),
      /唯一雙向關係/,
      `case creation must fail closed when any pre-existing ${claimKind} task already claims the new case id`,
    );
  }

  const delayedLinkDraft = { ...structuredClone(data), tasks: [], internalControlCases: [] };
  dataLayer.createInternalControlCases(delayedLinkDraft, [makeCase('standalone-before-orphan', false)], actor, at);
  delayedLinkDraft.tasks.push(
    { id: 'orphan-claim-a', isInternalControl: true, internalControlCaseId: 'missing-case' },
    { id: 'orphan-claim-b', isInternalControl: true, internalControlCaseId: 'missing-case' },
  );
  const delayedCandidate = structuredClone(delayedLinkDraft.internalControlCases[0]);
  delayedCandidate.syncToTask = true;
  assertAtomicRejection(
    delayedLinkDraft,
    () => dataLayer.updateInternalControlCase(delayedLinkDraft, delayedCandidate, delayedCandidate.updatedAt, actor, '2026-07-24T02:02:00.000Z', projection),
    /唯一雙向關係/,
    'establishing a linked task from a standalone case must reject global orphan or duplicate task claims',
  );
  assertAtomicRejection(
    delayedLinkDraft,
    () => dataLayer.deleteInternalControlCase(delayedLinkDraft, delayedCandidate.id, delayedCandidate.updatedAt),
    /唯一雙向關係/,
    'deleting a standalone case must reject unrelated orphan or duplicate task claims globally',
  );

  data.tasks = [];
  data.internalControlCases = [];
  dataLayer.createInternalControlCases(data, [makeCase('create-linked', true)], actor, at, { 'create-linked': projection });
  assert.equal(data.tasks.length, 1, 'create sync must atomically create the linked task');
  assert.equal(data.tasks[0].id, 'internal-task-create-linked', 'initial synchronization must preserve the established deterministic task identity');
  assert.deepEqual(data.tasks[0].categories, projection.categories);
  assert.equal(data.tasks[0].expectedDate, projection.expectedDate);
  assert.deepEqual(data.tasks[0].ownerUserIds, projection.ownerUserIds);
  assert.equal(data.tasks[0].isAbnormal, false, '初次同步選擇不需要近期異常時，派生要事必須明確保存 false');

  dataLayer.createInternalControlCases(data, [makeCase('create-linked-abnormal', true)], actor, '2026-07-24T02:04:00.000Z', {
    'create-linked-abnormal': { ...projection, isAbnormal: true },
  });
  assert.equal(
    data.tasks.find(task => task.internalControlCaseId === 'create-linked-abnormal')?.isAbnormal,
    true,
    '初次同步選擇需要近期異常時，派生要事必須明確保存 true',
  );

  dataLayer.createInternalControlCases(data, [makeCase('later-link', false)], actor, '2026-07-24T02:05:00.000Z');
  const standalone = structuredClone(data.internalControlCases.find(item => item.id === 'later-link'));
  standalone.syncToTask = true;
  const linkedLater = dataLayer.updateInternalControlCase(data, standalone, standalone.updatedAt, actor, '2026-07-24T02:06:00.000Z', projection);
  assert.ok(linkedLater.linkedTaskId, 'edit sync must atomically establish a reciprocal link');
  const laterTask = data.tasks.find(task => task.id === linkedLater.linkedTaskId);
  assert.equal(laterTask?.internalControlCaseId, linkedLater.id);
  assert.equal(laterTask?.expectedDate, projection.expectedDate);
  assert.equal(laterTask?.isAbnormal, false, '既有案件稍後建立同步要事時也必須採用明確 false');

  const editedProjection = { categories: [category], expectedDate: '2026-08-15', ownerUserIds: [] };
  dataLayer.updateInternalControlCase(data, {...structuredClone(linkedLater),expectedDate:editedProjection.expectedDate}, linkedLater.updatedAt, actor, '2026-07-24T02:07:00.000Z', editedProjection);
  const editedTask = data.tasks.find(task => task.id === linkedLater.linkedTaskId);
  assert.equal(editedTask?.expectedDate, editedProjection.expectedDate, 'edit modal must update the shared case/task DL');
  assert.equal(data.internalControlCases.find(c=>c.id===linkedLater.id).expectedDate,editedProjection.expectedDate);
  assert.deepEqual(editedTask?.ownerUserIds, []);
  assert.equal(editedTask?.isAbnormal, false, '後續案件同步未改異常欄位時，不得把既有 false 重設為 true');

  assert.equal(typeof dataLayer.withdrawInternalControlTaskSync, 'function', 'a dedicated origin-bound sync withdrawal command must exist');
  const withdrawalDraft = structuredClone(data);
  const withdrawalCase = withdrawalDraft.internalControlCases.find(item => item.id === 'create-linked');
  const withdrawalTask = withdrawalDraft.tasks.find(task => task.id === withdrawalCase?.linkedTaskId);
  assert.ok(withdrawalCase && withdrawalTask, 'withdrawal fixture must contain one reciprocal linked pair');
  const originalTaskId = withdrawalTask.id;
  const originalCaseStatus = withdrawalCase.status;
  const originalCaseUpdatedAt = withdrawalCase.updatedAt;
  const originalTaskUpdatedAt = withdrawalTask.updatedAt;
  const historicalReport = {
    id: 'withdrawal-history', title: '已保存早會', vesselIds: [vessel.id], createdBy: actor.id, createdAt: at, taskCount: 2,
    snapshot: { capturedAt: at, vessels: [structuredClone(vessel)], tasks: [structuredClone(withdrawalTask)], internalControlCases: [structuredClone(withdrawalCase)], meetings: [] },
  };
  withdrawalDraft.agendaReports = [historicalReport];
  withdrawalDraft.notifications = [
    { id: 'withdraw-target-notice', userId: actor.id, vesselId: vessel.id, taskId: originalTaskId, kind: 'task_updated', title: 'target', message: 'target', actorId: actor.id, createdAt: at },
    { id: 'withdraw-other-notice', userId: actor.id, vesselId: vessel.id, taskId: 'other-task', kind: 'task_updated', title: 'other', message: 'other', actorId: actor.id, createdAt: at },
  ];
  withdrawalDraft.taskDismissals = [
    { id: 'withdraw-target-dismissal', userId: actor.id, itemKind: 'task', itemId: originalTaskId, dismissedAt: at, dismissedBy: actor.id },
    { id: 'withdraw-other-dismissal', userId: actor.id, itemKind: 'task', itemId: 'other-task', dismissedAt: at, dismissedBy: actor.id },
  ];
  const eligibleWithdrawalBase = structuredClone(withdrawalDraft);
  assert.equal(typeof dataLayer.internalControlTaskSyncWithdrawalEligibility, 'function', 'the UI needs a read-only eligibility result from the same domain guard');
  assert.deepEqual(
    dataLayer.internalControlTaskSyncWithdrawalEligibility(eligibleWithdrawalBase, withdrawalCase.id),
    { eligible: true, taskId: originalTaskId },
    'an active origin-bound reciprocal pair must be visibly withdrawable',
  );
  const taskOriginEligibilityDraft = structuredClone(eligibleWithdrawalBase);
  taskOriginEligibilityDraft.internalControlCases.find(item => item.id === withdrawalCase.id).origin = 'task';
  assert.equal(dataLayer.internalControlTaskSyncWithdrawalEligibility(taskOriginEligibilityDraft, withdrawalCase.id).eligible, false, 'a task-origin relation must not expose withdrawal');
  const historicalBefore = structuredClone(withdrawalDraft.agendaReports);
  const withdrawnAt = '2026-07-24T02:07:30.000Z';
  const withdrawn = dataLayer.withdrawInternalControlTaskSync(
    withdrawalDraft,
    withdrawalCase.id,
    originalCaseUpdatedAt,
    originalTaskUpdatedAt,
    actor,
    withdrawnAt,
  );
  assert.deepEqual(withdrawn, { caseId: withdrawalCase.id, taskId: originalTaskId });
  const retainedCase = withdrawalDraft.internalControlCases.find(item => item.id === withdrawalCase.id);
  assert.ok(retainedCase, 'withdrawal must retain the parent internal-control case');
  assert.equal(retainedCase.isClosed, false, 'withdrawal must not close the parent case');
  assert.equal(retainedCase.status, originalCaseStatus, 'withdrawal must preserve the parent business status');
  assert.equal(retainedCase.syncToTask, false);
  assert.equal(retainedCase.linkedTaskId, undefined);
  assert.equal(retainedCase.updatedAt, withdrawnAt);
  assert.equal(retainedCase.updatedBy, actor.id);
  assert.equal(withdrawalDraft.tasks.some(task => task.id === originalTaskId), false, 'withdrawal must remove only the exact generated task');
  assert.deepEqual(withdrawalDraft.notifications.map(item => item.id), ['withdraw-other-notice'], 'withdrawal must clear live notifications scoped to the removed task');
  assert.deepEqual(withdrawalDraft.taskDismissals.map(item => item.id), ['withdraw-other-dismissal'], 'withdrawal must clear personal dismissal receipts scoped to the removed task');
  assert.deepEqual(withdrawalDraft.agendaReports, historicalBefore, 'withdrawal must not rewrite frozen morning-history snapshots');

  const resyncCandidate = structuredClone(retainedCase);
  resyncCandidate.syncToTask = true;
  const resyncedCase = dataLayer.updateInternalControlCase(
    withdrawalDraft,
    resyncCandidate,
    retainedCase.updatedAt,
    actor,
    '2026-07-24T02:07:45.000Z',
    { ...editedProjection, isAbnormal: false },
  );
  assert.ok(resyncedCase.linkedTaskId, 'a retained case may be synchronized again later');
  assert.notEqual(resyncedCase.linkedTaskId, originalTaskId, 're-synchronization after withdrawal must create a new task identity');
  assert.equal(withdrawalDraft.tasks.find(task => task.id === resyncedCase.linkedTaskId)?.internalControlCaseId, retainedCase.id);
  assert.equal(withdrawalDraft.tasks.find(task => task.id === resyncedCase.linkedTaskId)?.isAbnormal, false);

  const rejectWithdrawal = (mutate, expectedCaseAt, expectedTaskAt, expectedError, message) => {
    const draft = structuredClone(eligibleWithdrawalBase);
    mutate?.(draft);
    assertAtomicRejection(
      draft,
      () => dataLayer.withdrawInternalControlTaskSync(draft, withdrawalCase.id, expectedCaseAt, expectedTaskAt, actor, withdrawnAt),
      expectedError,
      message,
    );
  };
  rejectWithdrawal(draft => { draft.internalControlCases.find(item => item.id === withdrawalCase.id).origin = 'task'; }, originalCaseUpdatedAt, originalTaskUpdatedAt, /只有由內控案件建立/, 'a task-origin case must never delete its pre-existing source task');
  rejectWithdrawal(draft => { const item = draft.internalControlCases.find(entry => entry.id === withdrawalCase.id); item.isClosed = true; item.closedDate = '2026-07-24'; item.closedBy = actor.id; }, originalCaseUpdatedAt, originalTaskUpdatedAt, /已結案/, 'a closed case must be reopened before sync withdrawal');
  rejectWithdrawal(undefined, 'stale-case-version', originalTaskUpdatedAt, /內控案件已由其他人更新/, 'a stale parent version must reject sync withdrawal');
  rejectWithdrawal(undefined, originalCaseUpdatedAt, 'stale-task-version', /關聯要事已由其他人更新/, 'a stale child version must reject sync withdrawal');
  rejectWithdrawal(draft => { const task = draft.tasks.find(entry => entry.id === originalTaskId); task.vesselId = otherVessel.id; task.vesselIds = [otherVessel.id]; }, originalCaseUpdatedAt, originalTaskUpdatedAt, /船舶範圍不一致/, 'a cross-vessel linked task must reject sync withdrawal');
  rejectWithdrawal(draft => { const task = draft.tasks.find(entry => entry.id === originalTaskId); task.sourceType = 'temporary'; task.attentionDimension = 'meeting'; task.sourceMeetingId = 'meeting-parent'; task.sourceMeetingItemId = 'meeting-item'; }, originalCaseUpdatedAt, originalTaskUpdatedAt, /唯一雙向關係|臨會/, 'a meeting-derived task must reject internal-case sync withdrawal');
  rejectWithdrawal(draft => { draft.tasks.push(structuredClone(draft.tasks.find(entry => entry.id === originalTaskId))); }, originalCaseUpdatedAt, originalTaskUpdatedAt, /唯一雙向關係/, 'a duplicate linked task identity must reject sync withdrawal');
  rejectWithdrawal(draft => { draft.internalControlCases.push(structuredClone(draft.internalControlCases.find(entry => entry.id === withdrawalCase.id))); }, originalCaseUpdatedAt, originalTaskUpdatedAt, /唯一雙向關係/, 'a duplicate parent identity must reject sync withdrawal');
  rejectWithdrawal(draft => { draft.tasks.find(entry => entry.id === originalTaskId).internalControlCaseId = 'different-case'; }, originalCaseUpdatedAt, originalTaskUpdatedAt, /唯一雙向關係/, 'a one-sided relation must reject sync withdrawal');

  const beforeDeleteCount = data.tasks.length;
  dataLayer.deleteInternalControlCase(data, linkedLater.id, data.internalControlCases.find(item => item.id === linkedLater.id).updatedAt);
  assert.equal(data.internalControlCases.some(item => item.id === linkedLater.id), false);
  assert.equal(data.tasks.length, beforeDeleteCount - 1, 'deleting a linked case must atomically delete its unique reciprocal task');

  const syncFlagUpdateDraft = structuredClone(data);
  const syncFlagUpdateCase = syncFlagUpdateDraft.internalControlCases.find(item => item.id === 'create-linked');
  syncFlagUpdateCase.syncToTask = false;
  assertAtomicRejection(
    syncFlagUpdateDraft,
    () => dataLayer.updateInternalControlCase(syncFlagUpdateDraft, structuredClone(syncFlagUpdateCase), syncFlagUpdateCase.updatedAt, actor, '2026-07-24T02:08:00.000Z'),
    /唯一雙向關係/,
    'linked-case update must reject a stored linkedTaskId whose syncToTask flag is false',
  );
  const syncFlagDeleteDraft = structuredClone(data);
  const syncFlagDeleteCase = syncFlagDeleteDraft.internalControlCases.find(item => item.id === 'create-linked');
  syncFlagDeleteCase.syncToTask = false;
  assertAtomicRejection(
    syncFlagDeleteDraft,
    () => dataLayer.deleteInternalControlCase(syncFlagDeleteDraft, syncFlagDeleteCase.id, syncFlagDeleteCase.updatedAt),
    /唯一雙向關係/,
    'linked-case deletion must reject a stored linkedTaskId whose syncToTask flag is false',
  );

  const globalDuplicateCreateDraft = structuredClone(data);
  const canonicalTask = globalDuplicateCreateDraft.tasks.find(task => task.internalControlCaseId === 'create-linked');
  globalDuplicateCreateDraft.tasks.push({ ...structuredClone(canonicalTask), id: 'global-duplicate-forward-claim' });
  assertAtomicRejection(
    globalDuplicateCreateDraft,
    () => dataLayer.createInternalControlCases(globalDuplicateCreateDraft, [makeCase('unrelated-create-on-corrupt-graph', false)], actor, '2026-07-24T02:09:00.000Z'),
    /唯一雙向關係/,
    'case creation must reject an unrelated duplicate task claim already present anywhere in the graph',
  );

  const newTask = { ...structuredClone(data.tasks[0]), id: 'task-origin-create', internalControlCaseId: undefined };
  const taskOriginCreateDraft = {
    ...structuredClone(data),
    tasks: [newTask, { ...structuredClone(data.tasks[0]), id: 'unrelated-orphan-task', internalControlCaseId: 'missing-case' }],
    internalControlCases: [],
  };
  assertAtomicRejection(
    taskOriginCreateDraft,
    () => dataLayer.reconcileInternalControlAfterTaskSave(taskOriginCreateDraft, undefined, taskOriginCreateDraft.tasks[0], actor, '2026-07-24T02:10:00.000Z'),
    /唯一雙向關係/,
    'task-origin case creation must reject unrelated orphan task claims globally',
  );

  const batchDraft = structuredClone(data);
  dataLayer.createInternalControlCases(batchDraft, [makeCase('batch-linked-two', true)], actor, '2026-07-24T02:11:00.000Z', { 'batch-linked-two': projection });
  const batchTasks = ['create-linked','batch-linked-two'].map(caseId => batchDraft.tasks.find(task => task.internalControlCaseId === caseId));
  assert.ok(batchTasks.every(Boolean), 'batch fixture must contain two valid reciprocal linked tasks');
  deleteTaskBatchFromDraft(batchDraft, batchTasks, actor, '2026-07-24T02:12:00.000Z');
  assert.ok(batchTasks.every(task => !batchDraft.tasks.some(item => item.id === task.id)), 'batch deletion must remove each task before validating the next linkage');
  for (const caseId of ['create-linked','batch-linked-two']) {
    const closedCase = batchDraft.internalControlCases.find(item => item.id === caseId);
    assert.equal(closedCase?.syncToTask, false, 'deleted linked task must disable case synchronization');
    assert.equal(closedCase?.linkedTaskId, undefined, 'deleted linked task must clear the reciprocal case pointer');
    assert.equal(closedCase?.isClosed, true, 'deleted linked task must close its internal-control case');
  }
  const malformedBatchDraft = structuredClone(data);
  const malformedBefore = structuredClone(malformedBatchDraft);
  assert.throws(() => deleteTaskBatchFromDraft(malformedBatchDraft, [malformedBatchDraft.tasks[0], malformedBatchDraft.tasks[0]], actor, at), /空白或重複/);
  assert.deepEqual(malformedBatchDraft, malformedBefore, 'duplicate batch selection must be rejected before any draft mutation');

  const broken = data.internalControlCases.find(item => item.id === 'create-linked');
  const linkedTask = data.tasks.find(task => task.id === broken.linkedTaskId);
  data.tasks.push({ ...structuredClone(linkedTask), id: 'duplicate-forward-claim' });
  const beforeBrokenDelete = structuredClone(data);
  assert.throws(() => dataLayer.deleteInternalControlCase(data, broken.id, broken.updatedAt), /唯一雙向關係/);
  assert.deepEqual(data, beforeBrokenDelete, 'ambiguous linked deletion must be atomic');

  assert.ok(pageSource.includes("from './InternalControlModals'") && pageSource.includes('<BatchCreateModal') && pageSource.includes('<CaseEditModal'), 'internal-control page must mount the extracted create and edit modals');
  assert.ok(modalSource.includes('ic-case-classification-row') && modalSource.includes('ic-case-content-row'), 'create and edit forms need explicit classification and content rows');
  assert.ok(modalSource.includes('同步要事設定') && modalSource.includes('要事分類 *') && modalSource.includes('期望完成日期/DL') && modalSource.includes('與本案件共用上方日期') && modalSource.includes('追蹤窗口'), 'sync toggle must reveal task-equivalent options');
  assert.ok(modalSource.includes('刪除案件') && modalSource.includes('onDelete'), 'edit modal must expose a permission-gated delete action');
  assert.ok(modalSource.includes('撤回同步要事') && modalSource.includes('保留此內控案件') && modalSource.includes('重新同步會建立新的要事') && modalSource.includes('onWithdrawSync'), 'edit modal must expose an explicit confirmed sync-withdrawal action');
  assert.ok(pageSource.includes('internalControlTaskSyncWithdrawalEligibility') && pageSource.includes('canWithdrawSync') && pageSource.includes('onWithdrawTaskSync'), 'internal-control page must gate withdrawal from the shared domain eligibility result');
  assert.ok(appSource.includes('withdrawInternalControlTaskSync') && appSource.includes('withdrawInternalCaseTaskSync') && appSource.includes('onWithdrawTaskSync={withdrawInternalCaseTaskSync}'), 'the legacy composition root must wire the modal action to the dedicated atomic helper');
  assert.ok(normalizedAppSource.includes('controller.withdrawInternalCaseTaskSync')
    && normalizedAppSource.includes('onWithdrawTaskSync={withdrawInternalCaseTaskSync}'),
  'the normalized production composition root must wire the modal action to the dedicated controller command');
  console.log('Internal-control task projection runtime contracts passed.');
} finally {
  await server.close();
}
