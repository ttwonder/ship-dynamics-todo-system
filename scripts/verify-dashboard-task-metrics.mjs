import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
try {
  const { default: Dashboard } = await server.ssrLoadModule('/src/Dashboard.tsx');

  const user = {
    id: 'owner-1', department: '航運處', name: 'Owner', username: 'owner', role: 'owner',
    passwordHash: '', isActive: true, managedVesselIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const vessel = {
    id: 'v-1', name: '測試輪', shortName: '測試輪', fullName: 'TEST VESSEL', shipType: '散裝船',
    fleetCategory: 'bulk fleet', fleetTags: ['bulk fleet'], assignedUserIds: [], delegateManagers: [], isActive: true,
    position: {
      source: 'manual', location: '高雄', speedKnots: 0, navigationStatus: '停泊', lastPort: '高雄', nextPort: '台中',
      eta: '', etb: '', etd: '', updatedAt: '2026-01-01T00:00:00.000Z', manualRemark: '',
    },
    cargo: { source: 'manual', loadStatus: '空載', name: '', quantity: '', items: [], updatedAt: '2026-01-01T00:00:00.000Z' },
    note: {
      statusList: [], statusSupplement: '', captain: '', chiefOfficer: '', chiefEngineer: '', firstEngineer: '',
      recentDynamics: '', subsequentDynamics: '', updatedAt: '2026-01-01T00:00:00.000Z',
    },
    weeklyAttention: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const task = (overrides = {}) => ({
    id: 'task-ordinary', vesselId: vessel.id, vesselIds: [vessel.id], priority: '高', attentionDimension: 'task',
    isAware: false, isAbnormal: false, isInternalControl: false, category: '一般', categories: ['一般'], description: '一般未結要事',
    status: '', expectedDate: '2999-01-01', reportDate: '2026-08-12', departments: [], ownerUserIds: [], isClosed: false,
    sourceType: 'morning', createdBy: user.id, updatedBy: user.id, createdAt: '2026-08-12T00:00:00.000Z',
    updatedAt: '2026-08-12T00:00:00.000Z', statusLogs: [], ...overrides,
  });
  const tasks = [
    task(),
    task({
      id: 'task-company-meeting', priority: '急', attentionDimension: 'meeting', sourceType: 'temporary',
      sourceMeetingId: 'meeting-1', sourceMeetingItemId: 'item-1', distributeToVessels: false,
      description: '公司層臨會決議', expectedDate: '2000-01-01',
    }),
  ];

  const render = overrides => renderToStaticMarkup(React.createElement(Dashboard, {
    user, users: [user], vessels: [vessel], tasks, internalControlCases: [], meetings: [], selected: [], setSelected: () => {},
    batchSelected: [], setBatchSelected: () => {}, onOpenVessel: () => {}, onEdit: () => {}, onAddTask: () => {},
    onToggleAttention: () => {}, onAdjustAttention: () => {}, onStartMeeting: () => {}, onOpenReport: () => {},
    onTaskMetric: () => {}, onOpenBatchManagedVessels: () => {}, canEdit: false, canCreateTasks: false,
    canUseMeetings: false, canUseReports: false, ...overrides,
  }));

  const original = render();
  const metricCount = (label, markup = original) => {
    const match = markup.match(new RegExp(`<small>${label}</small><b>(\\d+)</b>`));
    assert.ok(match, `找不到首頁 KPI「${label}」`);
    return Number(match[1]);
  };

  assert.equal(metricCount('未結要事'), 2, '未結要事 KPI 必須包含待辦總表會列出的公司層臨會／專題決議');
  assert.equal(metricCount('急／高關注'), 2, '急／高關注 KPI 必須使用與待辦總表相同的實際項目集合');
  assert.equal(metricCount('已逾期'), 1, '已逾期 KPI 必須使用與待辦總表相同的實際項目集合');

  const other = {...vessel, id:'v-2', name:'第二輪', shortName:'第二輪'};
  const split = task({...tasks[1], id:'split', vesselIds:['v-1','v-2','v-2'], distributeToVessels:true,
    description:'分船決議', vesselProgress:[{vesselId:'v-1',isClosed:true},{vesselId:'v-2',isClosed:false}]});
  const mixed = render({vessels:[vessel,other], tasks:[...tasks, split,
    task({id:'legacy',vesselIds:[],description:'舊單船'}),
    task({id:'outside',vesselId:'hidden',vesselIds:['hidden'],description:'範圍外資料'})],
    meetings:[{id:'alert',isAbnormal:true,subject:'受限主旨',vessels:['v-2','v-2']}],
    internalControlCases:[{id:'standalone',vesselId:'v-1',priority:'高',isClosed:false},
      {id:'linked',vesselId:'v-2',priority:'高',isClosed:false,linkedTaskId:'split'}]});
  assert.equal(metricCount('未結要事',mixed),4,'multiple open memberships count once; outside tasks do not count');
  const [,first,second] = mixed.split(/data-dashboard-vessel-id="v-[12]"/);
  assert.match(first,/舊單船/); assert.match(first,/未同步為要事的內控異常/);
  assert.doesNotMatch(first,/分船決議|臨會\/專題異常/);
  assert.equal(second.match(/分船決議/g)?.length,1);
  assert.match(second,/存在需關注之臨會\/專題異常 1 件/);
  assert.doesNotMatch(second,/舊單船|未同步為要事的內控異常/);
  assert.doesNotMatch(mixed,/受限主旨|範圍外資料|公司層臨會決議/);
  const {taipeiDateKey}=await server.ssrLoadModule('/src/taipeiTime.ts');
  const updatedAt=new Date(`${taipeiDateKey()}T00:01:00+08:00`).toISOString();
  const older='2000-01-01T00:00:00Z';
  const projected=(card,formal)=>render({vessels:[{...vessel,updatedAt:card}],itineraryOperationalFeed:{records:{
    'v-1':{document:{updatedAt:formal}}}}});
  assert.equal(metricCount('今日已更新',projected(older,updatedAt)),1,'use the itinerary instant and Taipei day');
  assert.equal(metricCount('今日已更新',projected(updatedAt,older)),0,'an older formal itinerary still takes precedence');
  assert.equal(metricCount('今日已更新',render({vessels:[{...vessel,updatedAt}]})),1,'fall back to the vessel instant');

  console.log('Dashboard task KPI/list parity contracts passed.');
} finally {
  await server.close();
}
