import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UserAccount } from './types';
import { getSupabaseConfig } from './cloud';
import { expiredRestorePoints } from './recordRetention';
import {
  clearPendingRevisionPrune,
  preparePendingRevisionPrune,
  dataManagementErrorMessage,
  dataManagementConfigIdentity,
  DataManagementRpcError,
  formatDataBytes,
  loadStorageSections,
  pruneShipDynamicsRevisionHistory,
  readPendingRevisionPrune,
  writePendingRevisionPrune,
  type PendingRevisionPrune,
  type StorageSections,
  type StorageIssues,
} from './dataManagement';
import { formatTaipeiDateTime } from './taipeiTime';
import ItineraryReportDataView from './ItineraryReportDataView';

interface Props {
  currentUser: UserAccount;
}

type DataView = 'overview' | 'items' | 'history' | 'itinerary';
const HISTORY_PAGE_SIZE = 100;
const MAX_REVISION_PRUNE_BATCH = 100;

const revisionListLabel = (revisions: number[]) => revisions.length <= 12
  ? revisions.map(revision => `r${revision}`).join('、')
  : `${revisions.slice(0, 12).map(revision => `r${revision}`).join('、')}，另 ${revisions.length - 12} 份`;

// Volatile credential/authority identity is never persisted or displayed.
function cloudContextIdentity() {
  const config = getSupabaseConfig();
  return config ? JSON.stringify([dataManagementConfigIdentity(config), config.supabaseAnonKey]) : '';
}

export default function DataManagementPanel({ currentUser }: Props) {
  const owner = currentUser.role === 'owner';
  const [view, setView] = useState<DataView>('overview');
  const [sections, setSections] = useState<StorageSections>({});
  const [issues, setIssues] = useState<StorageIssues>({});
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [acting, setActing] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedRevisions, setSelectedRevisions] = useState<number[]>([]);
  const [pending, setPending] = useState<PendingRevisionPrune | null>(null);
  const [pruneProgress, setPruneProgress] = useState<{ completed:number; total:number } | null>(null);
  const [itemQuery, setItemQuery] = useState('');
  const [itemCollection, setItemCollection] = useState('all');
  const requestId = useRef(0);
  const cloudIdentity = cloudContextIdentity();
  const identity = JSON.stringify([cloudIdentity, currentUser.id, currentUser.role]);
  const { overview, items: usage, history: stats } = loadedFor === identity ? sections : {};
  const displayed = view !== 'itinerary' && loadedFor === identity ? sections[view] : undefined;
  const mixed = loadedFor === identity && new Set(Object.values(sections).map(part => part.currentRevision)).size > 1;
  // The record schema permits r0, but prune requires a full set of positive revisions.
  const hasInitial = stats?.revisions.some(row => row.revision === 0);
  const complete = Boolean(overview && usage && stats && !mixed && !hasInitial);
  const previewRequest = requestId.current;
  const context = useRef({ identity, generation: 0 });
  if (context.current.identity !== identity) context.current = { identity, generation: context.current.generation + 1 };
  useEffect(() => () => { context.current.generation += 1; }, [identity]);
  const capture = useCallback(() => {
    const captured = context.current;
    const generation = captured.generation;
    return () => context.current === captured && context.current.identity === identity
      && captured.generation === generation && cloudContextIdentity() === cloudIdentity;
  }, [identity, cloudIdentity]);

  const refresh = useCallback(async () => {
    const isCurrent = capture();
    if (!isCurrent()) return;
    const activeRequest = ++requestId.current;
    const valid = () => isCurrent() && activeRequest === requestId.current;
    setLoading(true);
    setErrorText('');
    setSections({});
    setIssues({});
    try {
      const config = getSupabaseConfig();
      if (config) setPending(readPendingRevisionPrune(config, currentUser.id));
      await loadStorageSections(currentUser.id, config, (parts, errors) => {
        if (!valid()) return;
        if (parts.overview || parts.items || parts.history) setLoadedFor(identity);
        setSections(parts);
        setIssues(errors);
        if (parts.history) {
          const available = new Set(parts.history.revisions.filter(row => !row.current).map(row => row.revision));
          setSelectedRevisions(previous => previous.filter(revision => available.has(revision)));
        } else if (errors.history) setSelectedRevisions([]);
      }, valid);
    } catch (error) {
      if (!valid()) return;
      setLoadedFor(null);
      setSections({});
      setIssues({});
      setSelectedRevisions([]);
      setErrorText(error instanceof DataManagementRpcError && error.code === 'RPC_TIMEOUT'
        ? '空間統計讀取逾時，請稍後刷新空間。' : dataManagementErrorMessage(error));
    } finally {
      if (valid()) setLoading(false);
    }
  }, [currentUser.id, identity, capture]);

  useEffect(() => {
    setActing(false);
    setLoadedFor(null);
    setSelectedRevisions([]);
    setPending(null);
    setPruneProgress(null);
    setNotice('');
    void refresh();
    return () => { requestId.current += 1; };
  }, [identity, refresh]);

  const performPrune = async (envelope: PendingRevisionPrune, reconciling: boolean) => {
    const isCurrent = capture();
    if (!isCurrent() || envelope.actorUserId !== currentUser.id) return;
    const config = getSupabaseConfig();
    if (!config) {
      setErrorText(dataManagementErrorMessage(new DataManagementRpcError('CLOUD_NOT_CONFIGURED', '', true)));
      return;
    }
    setActing(true);
    setErrorText('');
    setNotice('');
    try {
      const result = await pruneShipDynamicsRevisionHistory(envelope, config);
      if (!isCurrent()) return;
      clearPendingRevisionPrune(config, currentUser.id);
      setPending(null);
      const reconciled = new Set(envelope.deleteRevisions);
      setSelectedRevisions(previous => previous.filter(revision => !reconciled.has(revision)));
      setNotice(`${reconciling ? '上次操作已對帳' : '歷史版本已刪除'}：${result.deletedCount} 份，邏輯量 ${formatDataBytes(result.deletedBytes)}。目前正式資料未變更。`);
      await refresh();
    } catch (error) {
      if (!isCurrent()) return;
      const definitive = error instanceof DataManagementRpcError && error.definitive;
      const message = dataManagementErrorMessage(error);
      if (definitive) {
        clearPendingRevisionPrune(config, currentUser.id);
        setPending(null);
      } else {
        setPending(envelope);
      }
      if (definitive && error instanceof DataManagementRpcError && error.code === 'REVISION_SET_CHANGED') {
        await refresh();
      }
      if (isCurrent()) setErrorText(message);
    } finally {
      if (isCurrent()) {
        setActing(false);
        setPruneProgress(null);
      }
    }
  };

  const expired = useMemo(() => owner && stats && complete ? expiredRestorePoints(stats) : [], [owner, stats, complete]);
  const startPrune = async (expiredOnly = false) => {
    const isCurrent = capture();
    if (!isCurrent()) return;
    if (!owner || !stats || !complete || loading || pending || acting || previewRequest !== requestId.current) return;
    if (expiredOnly && (selectedRevisions.length || !expired.length)) return;
    const chosen = Array.from(new Set(expiredOnly ? expired : selectedRevisions)).sort((left, right) => left - right);
    if (!chosen.length) {
      setErrorText('請先人工勾選要刪除的歷史版本。');
      return;
    }
    if (chosen.includes(stats.currentRevision)) {
      setErrorText('目前正式 Revision 不可刪除。');
      return;
    }
    const selectedRows = stats.revisions.filter(row => chosen.includes(row.revision));
    const selectedBytes = selectedRows.reduce((sum, row) => sum + row.logicalBytes, 0);
    const batchSize = expiredOnly ? 25 : MAX_REVISION_PRUNE_BATCH;
    const batchCount = Math.ceil(chosen.length / batchSize);
    const confirmed = window.confirm([
      `確定刪除 ${chosen.length} 份 Ship Dynamics 歷史版本？`,
      ...(expiredOnly ? ['只清理已逾 72 小時的還原點；保留目前版、近 72 小時及交界版本。',
        `範圍：r${chosen[0]} 至 r${chosen[chosen.length - 1]} 之間仍存在的版本。`] : []),
      `版本：${revisionListLabel(chosen)}`,
      `所選邏輯量（非可釋放空間）：${formatDataBytes(selectedBytes)}`,
      `系統會自動分成 ${batchCount} 批，每批最多 ${batchSize} 份。`,
      '',
      `目前正式 Revision r${stats.currentRevision}、待辦、船舶、會議、內控、操作紀錄與其他正常資料都不會刪除。`,
      '刪除後無法復原該版；不影響報告中心已保存的早會快照。物理總量不一定縮小。',
    ].join('\n'));
    if (!confirmed || !isCurrent()) return;
    const config = getSupabaseConfig();
    if (!config) {
      setErrorText('尚未配置 Supabase，無法刪除雲端歷史版本。');
      return;
    }
    let expectedRevisions = stats.revisions.map(row => row.revision);
    let completed = 0;
    let deletedBytes = 0;
    setActing(true);
    setErrorText('');
    setNotice('');
    setPruneProgress({ completed: 0, total: chosen.length });
    try {
      for (let index = 0; index < chosen.length; index += batchSize) {
        if (!isCurrent()) return;
        const batch = chosen.slice(index, index + batchSize);
        const envelope = await preparePendingRevisionPrune({
          operationId: crypto.randomUUID(),
          actorUserId: currentUser.id,
          expectedRevisions,
          deleteRevisions: batch,
        }, config, stats.sourceAuthority);
        if (!isCurrent()) return;
        try {
          writePendingRevisionPrune(envelope, config);
        } catch {
          setErrorText(`已完成 ${completed}／${chosen.length} 份；下一批無法保存對帳資料，因此尚未送出。`);
          return;
        }
        setPending(envelope);
        let result;
        try {
          result = await pruneShipDynamicsRevisionHistory(envelope, config);
          if (!isCurrent()) return;
        } catch (error) {
          if (!isCurrent()) return;
          const definitive = error instanceof DataManagementRpcError && error.definitive;
          if (definitive) {
            clearPendingRevisionPrune(config, currentUser.id);
            setPending(null);
          }
          const prefix = completed ? `已完成 ${completed}／${chosen.length} 份；` : '';
          setErrorText(`${prefix}${dataManagementErrorMessage(error)}`);
          return;
        }
        clearPendingRevisionPrune(config, currentUser.id);
        setPending(null);
        const completedBatch = new Set(batch);
        expectedRevisions = expectedRevisions.filter(revision => !completedBatch.has(revision));
        completed += result.deletedCount;
        deletedBytes += result.deletedBytes;
        setSelectedRevisions(previous => previous.filter(revision => !completedBatch.has(revision)));
        setPruneProgress({ completed, total: chosen.length });
        setNotice(`歷史版本分批清理中：已完成 ${completed}／${chosen.length} 份。`);
      }
      await refresh();
      if (!isCurrent()) return;
      setNotice(`歷史版本已刪除：${completed} 份，邏輯量 ${formatDataBytes(deletedBytes)}。目前正式資料未變更。`);
    } catch (error) {
      if (isCurrent()) setErrorText(dataManagementErrorMessage(error));
    } finally {
      if (isCurrent()) {
        setActing(false);
        setPruneProgress(null);
      }
    }
  };

  const selectedBytes = useMemo(() => stats?.revisions
    .filter(row => selectedRevisions.includes(row.revision))
    .reduce((sum, row) => sum + row.logicalBytes, 0) || 0, [stats, selectedRevisions]);
  const filteredItems = useMemo(() => {
    const query = itemQuery.trim().toLocaleLowerCase('zh-TW');
    return (usage?.items || [])
      .filter(item => itemCollection === 'all' || item.collectionKey === itemCollection)
      .filter(item => !query || `${item.label} ${item.id} ${item.collectionLabel}`.toLocaleLowerCase('zh-TW').includes(query))
      .sort((left, right) => right.logicalBytes - left.logicalBytes || left.label.localeCompare(right.label, 'zh-TW'));
  }, [usage, itemCollection, itemQuery]);

  const nav = [
    { id: 'overview' as const, icon: '▦', label: '空間總覽', meta: overview ? formatDataBytes(overview.databaseTotalBytes) : '—' },
    { id: 'items' as const, icon: '≡', label: '單項資料用量', meta: usage ? `${usage.items.length} 項` : '—' },
    { id: 'history' as const, icon: '↺', label: '歷史版本清理', meta: stats ? `${stats.revisionHistoryCount} 份` : '—' },
    { id: 'itinerary' as const, icon: '▤', label: 'Itinerary 日快照', meta: '每日' },
  ];

  return <>
    <div className="management-master data-management-master">
      <div className="management-master-heading"><div><h2>數據管理</h2><small>Supabase 用量與安全清理</small></div><button className="btn small ghost" onClick={() => void refresh()} disabled={loading || acting}>{loading ? '讀取中…' : '↻ 刷新空間'}</button></div>
      <div className="management-list">{nav.map(item => <button key={item.id} className={`management-list-item ${view === item.id ? 'active' : ''}`} onClick={() => setView(item.id)}><span className="management-avatar data">{item.icon}</span><span><b>{item.label}</b><small>{item.id === 'overview' ? '物理量與邏輯量分開' : item.id === 'items' ? '目前正式資料，只供判斷' : item.id === 'history' ? '移除舊版還原入口' : '只管理每日報告快照'}</small></span><em>{item.meta}</em></button>)}</div>
      <div className="data-management-scope-note"><b>安全邊界</b><span>數據管理不直接刪除待辦、船舶、正式 Itinerary、備選行程、會議、內控、帳號或操作紀錄。</span></div>
    </div>

    <div className="management-detail data-management-detail">
      <div className="management-editor data-management-editor">
        {view !== 'itinerary' && <div className="management-editor-heading"><div><h2>{view === 'overview' ? 'Supabase 空間使用' : view === 'items' ? '單項資料用量' : '歷史版本選擇性清理'}</h2><p>{view === 'overview' ? '資料庫物理量、目前內容、revision history 與 Storage 分開顯示。' : view === 'items' ? '逐分類及逐筆計算目前 payload 的 JSONB 邏輯量；不等於物理磁碟分攤。' : '僅 Owner 可清理舊版。刪後不能還原該版；已保存的早會報告不會被刪除。'}</p></div>{displayed?.generatedAt && <small className="data-management-updated">更新：{formatTaipeiDateTime(displayed.generatedAt)}</small>}</div>}

        {errorText && <div className="data-management-message error" role="alert">{errorText}</div>}
        {notice && <div className="data-management-message success" role="status">{notice}</div>}
        {pending && view === 'history' && <div className="data-management-pending" role="alert"><div><b>上次刪除結果尚未確認</b><span>操作 {pending.operationId.slice(0, 8)}｜預定刪除 {pending.deleteRevisions.length} 份。系統不會另建刪除操作；請用相同 operation 對帳。</span></div><button className="btn danger" disabled={acting || loading} onClick={() => void performPrune(pending, true)}>{acting ? '對帳中…' : '對帳上次操作'}</button></div>}

        {view !== 'itinerary' && nav.map(item => {
          if (item.id === 'itinerary' || (view === 'items' && view !== item.id)) return null;
          const issue = issues[item.id];
          return issue && <div key={item.id} className="data-management-message error" role="alert">{item.id === 'history' ? '歷史版本' : item.label}{issue}，請稍後刷新空間。</div>;
        })}
        {mixed && view !== 'itinerary' && <div className="data-management-message error" role="alert">讀取期間資料已更新，各項版本不同，請刷新空間後再清理。</div>}
        {hasInitial && view === 'history' && <div className="data-management-message">歷史包含初始版本 r0，僅供查閱，不可清理。</div>}
        {view !== 'itinerary' && !displayed && !issues[view] && !errorText && <div className="management-empty">
          {loading ? <><b>正在讀取 Supabase</b><span>只讀取用量與 revision metadata，不下載歷史 payload。</span></> : <><b>尚無空間資料</b><span>按「刷新空間」讀取 Supabase。</span></>}
        </div>}

        {overview && view === 'overview' && <Overview stats={overview} usage={usage} history={stats}/>}
        {usage && view === 'items' && <ItemsView stats={usage} items={filteredItems} query={itemQuery} setQuery={setItemQuery} collection={itemCollection} setCollection={setItemCollection}/>}
        {stats && view === 'history' && <HistoryView stats={stats} owner={owner} pending={Boolean(pending) || loading || !complete} acting={acting} pruneProgress={pruneProgress} selected={selectedRevisions} setSelected={setSelectedRevisions} selectedBytes={selectedBytes} expiredCount={expired.length} onDelete={startPrune}/>}
        {loadedFor === identity && view === 'itinerary' && <ItineraryReportDataView currentUser={currentUser}/>}
      </div>
    </div>
  </>;
}

function Overview({ stats, usage, history }: {
  stats: NonNullable<StorageSections['overview']>; usage: StorageSections['items']; history: StorageSections['history'];
}) {
  const versions = history?.currentRevision === stats.currentRevision ? history : undefined;
  return <>
    <div className="data-management-metrics">
      <article className="database"><small>Supabase 資料庫總用量</small><b>{formatDataBytes(stats.databaseTotalBytes)}</b><span>整個 Project database；含本系統、其他表及索引。</span></article>
      <article className="application"><small>本系統資料表用量</small><b>{formatDataBytes(stats.appDatabasePhysicalBytes)}</b><span>ship_dynamics_*／sd_* 的 heap、index、TOAST。</span></article>
      <article className="storage"><small>Supabase Storage 檔案</small><b>{formatDataBytes(stats.storageObjectBytes)}</b><span>{stats.storageObjectCount} 個物件；整個 Project Bucket 合計。</span></article>
      <article className="static"><small>網站程式檔</small><b>{stats.staticSiteHost}</b><span>HTML／JS／CSS 不佔 Supabase Storage。</span></article>
    </div>
    <section className="management-editor-section"><h3>目前內容與歷史邏輯量</h3><div className="management-editor-section-body"><div className="data-management-secondary-metrics"><span><small>目前雲端主資料</small><b>{usage?.currentRevision === stats.currentRevision ? formatDataBytes(usage.currentStateBytes) : '—'}</b></span><span><small>歷史版本合計</small><b>{versions ? formatDataBytes(versions.revisionHistoryBytes) : '—'}</b></span><span><small>歷史版本數</small><b>{versions?.revisionHistoryCount ?? '—'}</b></span><span><small>目前 Revision</small><b>r{stats.currentRevision}</b></span></div></div></section>
    {stats.physicalGroups && <section className="management-editor-section">
      <h3>本系統實佔空間（含索引，按大小排列）</h3>
      <div className="management-editor-section-body"><div className="data-management-table-wrap">
        <table className="data-management-table"><thead><tr><th>資料類別</th><th>配置量</th><th>佔系統</th></tr></thead>
          <tbody>{stats.physicalGroups.map(row=><tr key={row.label}><td>{row.label}</td><td>{formatDataBytes(row.bytes)}</td>
            <td>{stats.appDatabasePhysicalBytes ? `${(row.bytes/stats.appDatabasePhysicalBytes*100).toFixed(1)}%` : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div></div>
    </section>}
    <div className="data-management-warning"><b>計量說明</b><p>資料庫總用量與本系統資料表用量是物理配置量，後者已包含在前者內，不能相加。單項／目前內容／歷史版本使用 <code>pg_column_size</code> 邏輯量；歷史合計會重複計入各版共用的資料，不是可釋放空間。清理後資料庫可能只回收供內部再用。</p></div>
  </>;
}

function ItemsView({ stats, items, query, setQuery, collection, setCollection }: { stats:NonNullable<StorageSections['items']>; items:NonNullable<StorageSections['items']>['items']; query:string; setQuery:(value:string)=>void; collection:string; setCollection:(value:string)=>void }) {
  const pageSize = 200;
  const [limit,setLimit] = useState(pageSize);
  useEffect(()=>setLimit(pageSize),[query,collection,stats]);
  return <>
    <section className="management-editor-section"><h3>目前資料分類</h3><div className="management-editor-section-body"><div className="data-management-table-wrap"><table className="data-management-table"><thead><tr><th>資料分類</th><th>筆數</th><th>目前邏輯量</th><th>平均／筆</th></tr></thead><tbody>{stats.collections.map(row => <tr key={row.key}><td><b>{row.label}</b><small>{row.key}</small></td><td>{row.itemCount}</td><td>{formatDataBytes(row.logicalBytes)}</td><td>{row.itemCount ? formatDataBytes(row.logicalBytes / row.itemCount) : '—'}</td></tr>)}</tbody></table></div></div></section>
    <section className="management-editor-section"><h3>逐筆邏輯量</h3><div className="management-editor-section-body"><div className="data-management-filters"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜尋名稱或系統 ID…"/><select value={collection} onChange={event => setCollection(event.target.value)}><option value="all">全部分類</option>{stats.collections.filter(row => row.key !== 'settings').map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select><span>顯示 {items.length} 項</span></div><div className="data-management-table-wrap items"><table className="data-management-table"><thead><tr><th>分類</th><th>單項資料</th><th>系統 ID</th><th>邏輯量</th></tr></thead><tbody>{items.slice(0,limit).map(item => <tr key={`${item.collectionKey}:${item.id}`}><td>{item.collectionLabel}</td><td title={item.label}><b>{item.label}</b></td><td><code>{item.id}</code></td><td>{formatDataBytes(item.logicalBytes)}</td></tr>)}{!items.length && <tr><td colSpan={4} className="data-management-empty-row">沒有符合條件的資料。</td></tr>}</tbody></table>
      {items.length>limit && <button className="btn small ghost" onClick={()=>setLimit(n=>n+pageSize)}>顯示更多（已列 {limit} / {items.length}）</button>}
    </div></div></section>
    <div className="data-management-warning safe"><b>只供人工判斷</b><p>這一頁不提供正式業務資料的刪除鍵。待辦、船舶、會議、內控、人員與操作紀錄必須沿用各自原本的權限、關聯與保存流程處理；只有「歷史版本清理」可移除舊版的還原入口。</p></div>
  </>;
}

function HistoryView({ stats, owner, pending, acting, pruneProgress, selected, setSelected, selectedBytes, expiredCount, onDelete }: { stats:NonNullable<StorageSections['history']>; owner:boolean; pending:boolean; acting:boolean; pruneProgress:{completed:number;total:number}|null; selected:number[]; setSelected:React.Dispatch<React.SetStateAction<number[]>>; selectedBytes:number; expiredCount:number; onDelete:(expiredOnly?:boolean)=>Promise<void> }) {
  const pageCount = Math.max(1, Math.ceil(stats.revisions.length / HISTORY_PAGE_SIZE));
  const [page, setPage] = useState(1);
  useEffect(() => setPage(previous => Math.min(previous, pageCount)), [pageCount]);
  const pageStart = (page - 1) * HISTORY_PAGE_SIZE;
  const pageRows = stats.revisions.slice(pageStart, pageStart + HISTORY_PAGE_SIZE);
  const selectablePageRevisions = pageRows.filter(row => !row.current).map(row => row.revision);
  const pageFullySelected = selectablePageRevisions.length > 0 && selectablePageRevisions.every(revision => selected.includes(revision));
  const toggle = (revision:number) => setSelected(previous => {
    if (previous.includes(revision)) return previous.filter(value => value !== revision);
    return [...previous, revision];
  });
  const togglePageSelection = () => setSelected(previous => {
    if (pageFullySelected) {
      const currentPage = new Set(selectablePageRevisions);
      return previous.filter(revision => !currentPage.has(revision));
    }
    const next = new Set(previous);
    selectablePageRevisions.forEach(revision => next.add(revision));
    return Array.from(next).sort((left, right) => right - left);
  });
  return <>
    <div className="data-management-retention-head"><div><b>{owner ? `已人工選擇 ${selected.length} 份` : '管理員可查看；只有 Owner 可清理'}</b><span>{owner ? `所選邏輯量（非可釋放空間） ${formatDataBytes(selectedBytes)}｜可跨頁累積，刪除時每批最多 ${MAX_REVISION_PRUNE_BATCH} 份` : '正式資料與歷史版本均為唯讀'}</span></div>{owner && <><button className="btn small ghost data-management-page-select" title="可跨頁累積；再次點擊只取消目前頁" disabled={!selectablePageRevisions.length || acting || pending} onClick={togglePageSelection}>{pageFullySelected ? '取消當頁全部' : '勾選當頁全部'}</button><button className="btn small ghost" disabled={!selected.length || acting || pending} onClick={() => setSelected([])}>清除選擇</button><button className="btn danger" disabled={!selected.length || acting || pending} onClick={() => void onDelete()}>{acting ? (pruneProgress ? `刪除中 ${pruneProgress.completed}／${pruneProgress.total}` : '處理中…') : `刪除所選 ${selected.length} 份`}</button></>}</div>
    <div className="data-management-history-pagination"><button className="btn small ghost" disabled={page <= 1} onClick={() => setPage(previous => Math.max(1, previous - 1))}>← 上一頁</button><label><span>第</span><select aria-label="歷史版本頁次" value={page} onChange={event => setPage(Number(event.target.value))}>{Array.from({ length: pageCount }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}</select><span>／{pageCount} 頁</span></label><button className="btn small ghost" disabled={page >= pageCount} onClick={() => setPage(previous => Math.min(pageCount, previous + 1))}>下一頁 →</button>{owner && stats.sourceAuthority?.source === 'records-v1' && <button type="button" className="btn small ghost" data-retention-preview="true" title={selected.length ? '請先清除人工選擇' : '預覽後確認；保留近 72 小時、交界版本與目前版，不清理早會報告'} disabled={!expiredCount || acting || pending || Boolean(selected.length)} onClick={() => void onDelete(true)}>清理逾 72 小時（{expiredCount}）</button>}<em>顯示 {stats.revisions.length ? pageStart + 1 : 0}–{Math.min(pageStart + pageRows.length, stats.revisions.length)}／共 {stats.revisions.length} 份</em></div>
    <div className="data-management-table-wrap history"><table className="data-management-table"><thead><tr><th>選擇</th><th>Revision</th><th>保存時間</th><th>保存者</th><th>單份邏輯量</th><th>保護狀態</th></tr></thead><tbody>{pageRows.map(row => <tr key={row.revision} className={row.current ? 'current' : selected.includes(row.revision) ? 'selected' : ''}><td>{row.current ? <span className="data-management-lock">🔒</span> : <input type="checkbox" aria-label={`選擇刪除 revision ${row.revision}`} disabled={!owner || pending || acting} checked={selected.includes(row.revision)} onChange={() => toggle(row.revision)}/>}</td><td><b>r{row.revision}</b></td><td>{row.savedAt ? formatTaipeiDateTime(row.savedAt) : '未記錄'}</td><td>{row.savedBy || '未記錄'}</td><td>{formatDataBytes(row.logicalBytes)}</td><td>{row.current ? <strong>目前正式版本｜不可刪</strong> : '歷史快照'}</td></tr>)}</tbody></table></div>
    <div className="data-management-warning danger"><b>刪除範圍</b><p>人工勾選：只會清理所勾選的歷史版本；不會改動目前版本、未勾選的歷史版本或正式業務資料。{stats.sourceAuthority?.source === 'records-v1' && '快速清理：保留近 72 小時、交界版本和目前版。'}不會改動 Storage object、Lease 或一般操作紀錄。每批都會核對版本清單；若有新保存就停止，已完成的批次不會回復。</p></div>
  </>;
}