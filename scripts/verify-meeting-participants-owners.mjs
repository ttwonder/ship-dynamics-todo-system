import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'vite';

const types = fs.readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
const page = fs.readFileSync(new URL('../src/TemporaryMeetings.tsx', import.meta.url), 'utf8');
const workflow = fs.readFileSync(new URL('../src/meetingTaskWorkflow.ts', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

assert.match(types, /TemporaryMeetingStatus = '待召開' \| '追蹤中' \| '已完成'/, '会议状态只可保留三种');
assert.match(types, /participantUserIds: string\[\]/, '会议需保存與會人員');
assert.match(types, /trackingUserIds: string\[\]/, '会议需保存追蹤窗口');
assert.match(types, /responsibleUserIds: string\[\]/, '会议需保存负责人');
assert.match(page, /const statuses:[^=]+ = \['待召開', '追蹤中', '已完成'\]/, '表单与筛选只显示三状态');
assert.ok(!page.includes("'待開會', '進行中'"), 'UI 不得继续显示旧状态');
assert.match(page, /MeetingPeoplePicker/, '與會人員、追蹤窗口與负责人应使用专用下拉多选');
assert.match(page, /label="與會人員"[^>]+required/, '與會人員需标记必填');
assert.match(page, /label="追蹤窗口"[^>]+required/, '追蹤窗口需标记必填');
assert.match(page, /同與會人員/, '追蹤窗口需提供同與會人員快捷按鈕');
assert.match(page, /label="追蹤窗口" required users=\{meetingPeople\}/, '追蹤窗口需可手動選擇 active 非船舶帳戶，不得因空涉船範圍無人可選');
assert.match(page, /trackingUserIds: previous\.participantUserIds\.filter\(id=>meetingPeople\.some\(user=>user\.id===id\)\)/, '同與會人員只複製仍可選取的與會人員');
assert.match(page, /label="負責人"/, '负责人需提供下拉多选');
assert.match(page, /請至少選擇一位與會人員/, '保存时需拒绝空與會人員');
assert.match(page, /請至少選擇一位追蹤窗口/, '保存时需拒绝空追蹤窗口');
assert.match(page, /請至少選擇一個涉及部門/, '保存时需拒绝空涉及部门');
assert.match(page, /請填寫召開緣由/, '保存时需拒绝空召開緣由');
assert.doesNotMatch(page, /請填寫會議決議/, '會議決議不應再是必填');
assert.match(page, /請選擇召開日期/, '保存时需拒绝空召开日期');
assert.doesNotMatch(page, /請選擇預計完成日期/, '保存時不得拒絕空白預計完成日期');
assert.match(page, /<label>預計完成日期<\/label><input type="date"/, '預計完成日期需保留為選填欄位');
assert.match(page, /ariaLabel="召開緣由" required/, '召開緣由欄位需標示必填');
assert.doesNotMatch(page, /ariaLabel="決議／會議結論" required/, '決議／會議結論欄位不得標示必填');
assert.match(page, /ownerUserIds:effectiveDraft\.trackingUserIds/, '追蹤窗口需同步到会议待办');
assert.match(page, /flushSync\(\(\)=>setData\(prev=>[\s\S]*liveMeeting=prev\.meetings\.find/, '会议保存需在最新 state 重验目标与权限');
assert.match(page, /!wasCreating&&\(!liveMeeting[\s\S]*未保存任何變更/, '已删除会议不得被更新流程复活');
assert.match(page,/liveMeeting!\.updatedAt!==baseMeetingUpdatedAt/,'会议保存必须执行版本冲突检测');
assert.doesNotMatch(page,/prev\.revision!==baseRevision/,'雲端會議保存不得因無關實體 revision 產生假衝突');
assert.match(page,/runDurableRelatedMutation\(sectionKey,'臨會\/專題保存',apply\)/,'會議保存必須在完整關聯鎖後走 durable block mutation');
assert.match(page,/visibleVesselKey[\s\S]*\[selectedId, creating, editable, editingSessionActive, canViewAllMeetings, visibleVesselKey, currentUser\.id, authorizationEpoch\]/,'会议编辑同步 effect 必须保留稳定船舶签名、原编辑会话及身份 epoch 依赖');
assert.doesNotMatch(page,/\[selectedId, creating[^\]]*visibleVessels/,'会议编辑同步 effect 不得依赖每次资料更新都会重建的船舶数组引用');
assert.match(app, /liveTask\.sourceMeetingId[\s\S]*meeting\.taskItems=meeting\.taskItems\.filter/, '明确删除会议关联待办时需同步移除会议事项，防止复活');
assert.ok((app.match(/resolveMeetingTaskItemIdForDeletion\(/g)||[]).length>=2,'单笔与批量删除都必须执行会议事项关联消歧');
assert.match(page, /<h2>與會人員<\/h2>/, '会议 PDF 需显示與會人員');
assert.match(page, /<h2>追蹤窗口<\/h2>/, '会议 PDF 需显示追蹤窗口');
assert.match(page, /<h2>負責人<\/h2>/, '会议 PDF 需显示负责人');
assert.match(page, /<th>追蹤窗口／負責人<\/th>/, '臨會總清單只需顯示追蹤窗口與負責人欄');
assert.doesNotMatch(page, /<th>與會人員／追蹤窗口／負責人<\/th>/, '臨會總清單不得列上與會人員');
assert.doesNotMatch(page, /<b>與會：\{peopleNames\(meeting\.participantUserIds\)\}<\/b>/, '臨會總清單內容不得列上與會人員');
assert.match(page, /const canDeleteMeetings = \(currentUser\.role === 'owner' \|\| currentUser\.role === 'admin'\) && editable/, '臨會刪除鍵只能給 Owner／管理員且需具備臨會編輯權限');
assert.match(page, /只有 Owner／管理員可以刪除臨會\/專題/, '臨會刪除需有權限拒絕訊息');
assert.match(page, /sourceMeetingId !== meeting\.id/, '刪除臨會時需同步刪除該臨會產生的待辦');
assert.match(page, /刪除會議/, '臨會詳情需提供刪除會議按鈕');
assert.match(page, /deleteMeeting\(meeting\)/, '臨會總清單每列需提供刪除按鈕');
assert.match(workflow, /ownerUserIds\?: string\[\]/, '会议待办 reconcile 需接收负责人');
assert.match(page,/sanitizeMeetingStatusMutation\(/,'會議保存端需重新驗證歷程新增、刪除與作者來源');
assert.match(page,/isAbnormal:requestedDraft\.isAbnormal\|\|requestedDraft\.isInternalControl/,'父會議內部管控必須同步 canonical 異常旗標');
assert.match(page,/taskIsClosedForScope\(task,taskVesselIds\(task\)\)/,'關聯分船待辦顯示需使用 canonical 範圍結案語意');
assert.doesNotMatch(page,/task\.isClosed \? '已結案'/,'關聯待辦不得用 raw isClosed 顯示完成狀態');
assert.match(page,/completedBy:previousCompleted\?\(liveMeeting\?\.completedBy\|\|liveUser\.id\):liveUser\.id/,'會議完成人必須依 live 狀態轉換及目前操作人蓋章');

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
try {
  const { normalizeAppData } = await server.ssrLoadModule('/src/normalize.ts');
  const { reconcileMeetingTasks } = await server.ssrLoadModule('/src/meetingTaskWorkflow.ts');
  const { buildTaskNotificationsForVessels } = await server.ssrLoadModule('/src/taskWorkflow.ts');
  const { sanitizeMeetingStatusMutation } = await server.ssrLoadModule('/src/meetingStatusWorkflow.ts');
  const base = {
    revision: 1,
    updatedAt: '2026-07-19T00:00:00.000Z',
    settings: { sitePasswordHash: 'hash', systemTitle: 'QA', departments: ['航務部', '工務部'], taskCategories: [], taskCategorySchemaVersion: 2, lastCloudSyncAt: '' },
    users: [
      { id: 'owner', name: 'Owner', username: 'owner', role: 'owner', department: '管理層', passwordHash: 'hash', isActive: true, managedVesselIds: [] },
      { id: 'u1', name: '航務甲', username: 'u1', role: 'operator', department: '航務部', passwordHash: 'hash', isActive: true, managedVesselIds: [] },
      { id: 'u2', name: '工務乙', username: 'u2', role: 'operator', department: '工務部', passwordHash: 'hash', isActive: true, managedVesselIds: [] },
    ],
    vessels: [], tasks: [], agendaReports: [], auditLogs: [], notifications: [],
    meetings: [
      { id: 'm-old-wait', subject: '旧待开', status: '待開會', meetingDate: '2026-07-19', vessels: [], departments: ['航務部'], participantUserIds: ['u1', null], responsibleUserIds: ['u2', { bad: true }], resolution: '决议', expectedDate: '2026-07-20', priority: '中', taskItems: [{id:'blank',description:'   '},{id:'trimmed',description:'  有效事項  '}], createdBy: 'owner', createdAt: '2026-07-19' },
      { id: 'm-old-doing', subject: '旧进行', status: '進行中', meetingDate: '2026-07-19', vessels: [], departments: [], resolution: '', expectedDate: '', priority: '中', taskItems: [], createdBy: 'owner', createdAt: '2026-07-19' },
    ],
  };
  const normalized = normalizeAppData(base);
  assert.equal(normalized.meetings[0].status, '待召開', '旧待开会需迁移为待召开');
  assert.equal(normalized.meetings[1].status, '追蹤中', '旧进行中需迁移为追踪中');
  assert.deepEqual(normalized.meetings[0].participantUserIds, ['u1']);
  assert.deepEqual(normalized.meetings[0].trackingUserIds, ['u2'], '旧会议追蹤窗口需由原负责人回填');
  assert.deepEqual(normalized.meetings[0].responsibleUserIds, ['u2']);
  assert.deepEqual(normalized.meetings[1].participantUserIds, [], '旧会议需补空人员字段');
  assert.deepEqual(normalized.meetings[1].responsibleUserIds, [], '旧会议需补空负责人字段');
  assert.deepEqual(normalized.meetings[0].taskItems.map(item=>({id:item.id,description:item.description})),[{id:'trimmed',description:'有效事項'}],'正規化必須移除空白會議事項並修剪有效描述');

  const tasks = [];
  const result = reconcileMeetingTasks({
    tasks, meetingId: 'm-new', vesselIds: ['v1'], followUps: [{ id: 'f1', description: '跟进' }], priority: '高', expectedDate: '2026-07-31', departments: ['航務部'], ownerUserIds: ['u2'], initialStatus: '待执行', actorId: 'owner', actorName: 'Owner', at: '2026-07-19T00:00:00.000Z',
  });
  assert.equal(result.created.length, 1);
  assert.deepEqual(result.created[0].ownerUserIds, ['u2'], '会议追蹤窗口需成为新待办追蹤窗口');
  reconcileMeetingTasks({
    tasks, meetingId: 'm-new', vesselIds: ['v1'], followUps: [{ id: 'f1', description: '跟进' }], priority: '高', expectedDate: '2026-07-31', departments: ['航務部'], ownerUserIds: ['u1'], initialStatus: '待执行', actorId: 'owner', actorName: 'Owner', at: '2026-07-20T00:00:00.000Z',
  });
  assert.deepEqual(tasks[0].ownerUserIds, ['u1'], '修改会议追蹤窗口需同步现有待办');
  // A retained tracker belongs to this particular historical task, not to every new decision.
  const historical = structuredClone(tasks);
  historical[0].ownerUserIds = ['u1','former'];
  const sync = {
    tasks: historical, meetingId:'m-new', vesselIds:['v1'], priority:'高', expectedDate:'', departments:['航務部'],
    ownerUserIds:['u1','former'], inactiveTrackerIds:new Set(['former']), initialStatus:'待辦',
    followUps:[{id:'f1',description:'跟进'},{id:'f2',description:'new decision'}],
    at:'2026-07-25T02:00:00.000Z',actorId:'owner',actorName:'Owner',
  };
  // An unchanged two-vessel parent can still expand a legacy, closed single-vessel child.
  const priorItems = [{...sync.followUps[0],distributeToVessels:true}];
  const closed = {...structuredClone(historical[0]),distributeToVessels:true,isClosed:true,closedDate:'2026-07-24',closedBy:'u1'};
  const pending = {...structuredClone(historical[0]),id:'pending',sourceMeetingItemId:'f2'};
  const unchangedParent = {...sync,vesselIds:['v1','v2'],followUps:[...priorItems,sync.followUps[1]]};
  for (const ownerUserIds of [sync.ownerUserIds,['u1']]) {
    const children = [structuredClone(pending),structuredClone(closed)];
    const before = structuredClone(children);
    assert.throws(() => reconcileMeetingTasks({...unchangedParent,previousMeetingItems:unchangedParent.followUps,tasks:children,ownerUserIds}),
      /已結案會議待辦/, 'a closed child must not carry an inactive owner to another vessel even after removal on the parent');
    assert.deepEqual(children,before,'reject before changing any sibling, progress, contact or history');
  }
  const sameScope = [structuredClone(closed)];
  reconcileMeetingTasks({...sync,followUps:priorItems,previousMeetingItems:priorItems,tasks:sameScope});
  assert.deepEqual(sameScope,[closed],'the same scope remains saveable without rewriting the closed child');
  const activeOnly = [{...structuredClone(closed),ownerUserIds:['u1']}];
  reconcileMeetingTasks({...unchangedParent,tasks:activeOnly,followUps:priorItems,previousMeetingItems:priorItems});
  assert.deepEqual(activeOnly[0].ownerUserIds,['u1']);
  assert.deepEqual(activeOnly[0].vesselIds,['v1','v2']);
  assert.equal(activeOnly[0].vesselProgress.find(v=>v.vesselId==='v1')?.isClosed,true);
  assert.equal(activeOnly[0].isClosed,false);
  const onlyFormer = structuredClone(historical);
  onlyFormer[0].ownerUserIds = ['former'];
  const frozen = structuredClone(onlyFormer);
  assert.throws(() => reconcileMeetingTasks({...sync,tasks:onlyFormer,ownerUserIds:['former']}), /啟用中的追蹤窗口/,
    'new work needs an active tracker even if a historical tracker is retained');
  assert.deepEqual(onlyFormer,frozen,'reject before mutating the existing work');
  const retained = reconcileMeetingTasks({...sync,tasks:onlyFormer,ownerUserIds:['former'],followUps:sync.followUps.slice(0,1)});
  assert.equal(retained.created.length,0);
  assert.deepEqual(onlyFormer[0].ownerUserIds,['former'],'historical work can still be saved');
  const added = reconcileMeetingTasks(sync).created;
  assert.equal(added.length,1);
  assert.deepEqual(added[0].ownerUserIds,['u1'],'do not assign a disabled meeting tracker to a new child');
  assert.deepEqual(historical.find(t=>t.sourceMeetingItemId==='f1').ownerUserIds,['u1','former']);
  reconcileMeetingTasks(sync);
  assert.deepEqual(historical.find(t=>t.sourceMeetingItemId==='f2').ownerUserIds,['u1'],'do not add the inactive contact on the next save either');
  const ownerNotices = buildTaskNotificationsForVessels(
    [{ id: 'u1', role: 'operator', department: '航務部', managedVesselIds: [], isActive: true }],
    [{ id: 'v1', assignedUserIds: ['u1'] }],
    'owner',
    tasks[0],
    'task_updated',
    'Owner',
  );
  assert.deepEqual(ownerNotices.map(notice => notice.userId), ['u1'], '会议追蹤窗口应收到自己追蹤事项的通知');
  const previousLogs=[
    {id:'other-log',at:'2026-07-18T00:00:00.000Z',by:'工務乙',byUserId:'u2',text:'他人歷程'},
    {id:'own-log',at:'2026-07-17T00:00:00.000Z',by:'航務甲',byUserId:'u1',text:'本人歷程'},
  ];
  const actor={id:'u1',name:'航務甲',role:'operator'};
  assert.equal(sanitizeMeetingStatusMutation([previousLogs[1]],previousLogs,actor,'2026-07-22T00:00:00.000Z',()=> 'new-id').ok,false,'非管理員不得刪除他人會議歷程');
  assert.equal(sanitizeMeetingStatusMutation([{...previousLogs[0],text:'偽造改寫'},previousLogs[1]],previousLogs,actor,'2026-07-22T00:00:00.000Z',()=> 'new-id').ok,false,'既有會議歷程不得改寫');
  const trustedMeetingLogs=sanitizeMeetingStatusMutation([
    {id:'forged',at:'2000-01-01T00:00:00.000Z',by:'Owner',byUserId:'owner',text:'新增進度'},
    previousLogs[0],
  ],previousLogs,actor,'2026-07-22T00:00:00.000Z',()=> 'server-log');
  assert.equal(trustedMeetingLogs.ok,true,'本人可刪除自己的舊歷程並新增狀態');
  assert.deepEqual(trustedMeetingLogs.logs?.[0],{id:'server-log',at:'2026-07-22T00:00:00.000Z',by:'航務甲',byUserId:'u1',text:'新增進度'},'新增會議歷程的 ID、時間與作者必須由保存端蓋章');
  assert.deepEqual(trustedMeetingLogs.logs?.[1],previousLogs[0],'未刪除的既有會議歷程必須逐字保留');
  assert.equal(trustedMeetingLogs.latestStatus,'新增進度','最新狀態必須由可信歷程首筆推導');
  assert.equal(sanitizeMeetingStatusMutation([
    {id:'forged',at:'2000-01-01T00:00:00.000Z',by:'Owner',text:'新狀態'},
    ...previousLogs,
  ],previousLogs,actor,'2026-07-22T00:00:00.000Z',()=> 'other-log').ok,false,'新增會議歷程 ID 不得碰撞既有歷程');
  let generatedIndex=0;
  assert.equal(sanitizeMeetingStatusMutation([
    {id:'new-1',at:'',by:'',text:'新增一'},
    {id:'new-2',at:'',by:'',text:'新增二'},
    ...previousLogs,
  ],previousLogs,actor,'2026-07-22T00:00:00.000Z',()=> ['dup','dup'][generatedIndex++]||'dup').ok,false,'同批新增會議歷程 ID 碰撞必須原子拒絕');
  console.log('Meeting participants, owners and required-field contracts passed.');
} finally {
  await server.close();
}
