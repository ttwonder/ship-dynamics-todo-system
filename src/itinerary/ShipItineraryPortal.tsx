import { useEffect, useMemo, useRef, useState } from 'react';
import ShipPortalBrand from '../ShipPortalBrand';
import { LocalDemoItineraryBackend, type ItineraryLease } from './itineraryCollaboration';
import { createDemoItineraryDocuments } from './itineraryDemoData';
import { ITINERARY_DEMO_VESSELS } from './itineraryDemoVessels';
import { deleteItineraryDraft, deleteItineraryDraftIfUnchanged, itineraryDraftKey, readItineraryDraft, saveItineraryDraft, type ItineraryDraftRecord, type ItineraryPendingOperation } from './itineraryDraftStore';
import { downloadItineraryWorkbook, downloadItineraryWorkbookWithAlternatives, parseItineraryWorkbook } from './itineraryExcel';
import { formatItinerarySaveConfirmation, formatRelativeUpdatedAt } from './itineraryTime';
import { createEmptyItineraryDocument, createItineraryId, type ItineraryDocument } from './itineraryTypes';
import { validateItineraryDocument } from './itineraryValidation';

import { createShipDraft, hasShipDraftBusinessContent, hasShipPreviousPortName, replaceShipDraftRows, trimTrailingBlankShipRows } from './shipItineraryModel';
import { buildItineraryMailto } from './itineraryEmail';
import { PublicItineraryCloudRepository, type PublicItineraryVessel } from './itineraryCloud';
import { pendingOperationForDocument } from './itineraryOperation';
import { selectLatestItineraryDocument } from './itineraryFreshness';
import ShipItineraryEditor from './ShipItineraryEditor';
import { dashboardVesselDisplayName } from '../vesselDisplay';
import { ItineraryBrowseTable, ItineraryMoreParametersButton } from './ItineraryBrowseTable';
import { ShipItineraryAlternativesBrowse } from './ShipItineraryAlternativesBrowse';
import ItineraryCopyEmailButton from './ItineraryCopyEmailButton';
import ItineraryVesselMetadata from './ItineraryCurrentTimeZone';
import ItineraryCurrentVesselStateSummary from './ItineraryCurrentVesselStateSummary';
import ShipItineraryBriefDialog from './ShipItineraryBriefDialog';
import { shipItineraryVesselOptionName, sortShipItineraryVesselsByEnglishName } from './itineraryVesselDisplay';

interface EditorState {
  session: object;
  draft: ItineraryDocument;
  baseRevision: number;
  lease: ItineraryLease;
  dirty: boolean;
  readOnly: boolean;
  remoteUpdated: boolean;
  conflictDraft?: ItineraryDraftRecord;
  pendingOperation?: ItineraryPendingOperation;
}

type PortalNotice =
  | { kind: 'text'; text: string }
  | { kind: 'saved'; updatedAt: string | null };

export const SHIP_ITINERARY_SAVE_CONFIRMATION_MESSAGE = [
  '請確認以下項目：',
  '1. 上一港名稱已更新；',
  '2. 報告時間已更新；',
  '3. 其他需要更新的項目已完整更新。',
  '',
  '是否繼續保存並同步？',
].join('\n');

export function confirmShipItinerarySave(confirmAction: (message: string) => boolean = message => window.confirm(message)): boolean {
  return confirmAction(SHIP_ITINERARY_SAVE_CONFIRMATION_MESSAGE);
}

export function ShipItineraryLatestHeading({ document, nowMs }: { document: ItineraryDocument; nowMs?: number }) {
  return <div className="ship-latest-heading">
    <div className="ship-latest-title-line"><h2>{document.vesselName}</h2><ItineraryVesselMetadata document={document} /></div>
    <span>{formatRelativeUpdatedAt(document.updatedAt, nowMs)}</span>
  </div>;
}

function browserId(storage: Storage, key: string, prefix: string): string {
  const existing = storage.getItem(key);
  if (existing) return existing;
  const created = createItineraryId(prefix);
  storage.setItem(key, created);
  return created;
}

function saveError(code: string): string {
  if (code === 'revision-conflict') return '雲端已有較新版本，請先同步最新。';
  if (code === 'lease-expired' || code === 'lease-mismatch') return '編輯鎖已失效，草稿已保留。';
  if (code === 'invalid-document') return '欄位未通過檢查，請補齊後再保存。';
  if (code === 'unknown-outcome') return '保存結果仍無法確認；草稿與相同操作識別已保留，可重試相同內容。';
  return '保存未完成，草稿仍保留。';
}

function withPublicVesselName(document: ItineraryDocument, vessel?: PublicItineraryVessel): ItineraryDocument {
  if (!vessel) return document;
  const vesselName = dashboardVesselDisplayName(vessel);
  return document.vesselName === vesselName ? document : { ...document, vesselName };
}

function localShipPortalDemoRequested() {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return (host === 'localhost' || host === '127.0.0.1')
    && new URLSearchParams(window.location.search).get('itineraryDemo') === '1';
}

export default function ShipItineraryPortal() {
  const demoMode = localShipPortalDemoRequested();
  const [holderId] = useState(() => typeof window === 'undefined' ? 'ship-ssr' : browserId(window.sessionStorage, 'ship-dynamics-itinerary/public/holder-id', 'ship-tab'));
  const [draftActorId] = useState(() => typeof window === 'undefined' ? 'ship-ssr' : browserId(window.localStorage, 'ship-dynamics-itinerary/public/browser-id', 'ship-browser'));
  const localBackend = useMemo(() => demoMode && typeof window !== 'undefined'
    ? new LocalDemoItineraryBackend({ storage: window.localStorage, workspaceKey: 'local-itinerary-demo' })
    : null, [demoMode]);
  const cloudBackend = useMemo(() => {
    if (demoMode || typeof window === 'undefined') return null;
    try { return new PublicItineraryCloudRepository(undefined, undefined, draftActorId); } catch { return null; }
  }, [demoMode, draftActorId]);
  const backend = localBackend || cloudBackend;
  const [cloudVessels, setCloudVessels] = useState<PublicItineraryVessel[]>([]);
  const vessels = demoMode ? ITINERARY_DEMO_VESSELS : cloudVessels;
  const vesselOptions = useMemo(() => sortShipItineraryVesselsByEnglishName(vessels), [vessels]);
  const [selectedVesselId, setSelectedVesselId] = useState('');
  const selectedVesselRef = useRef(''), openGeneration = useRef(0);
  const [latest, setLatest] = useState<ItineraryDocument | null>(null);
  const [editor, setEditorState] = useState<EditorState | null>(null);
  const editorRef = useRef<EditorState | null>(null);
  const setEditor = (next: EditorState | null | ((previous: EditorState | null) => EditorState | null)) => {
    const value = typeof next === 'function' ? next(editorRef.current) : next;
    editorRef.current = value;
    setEditorState(value);
  };
  const [notice, setNoticeState] = useState<PortalNotice | null>(null);
  const [noticeNowMs, setNoticeNowMs] = useState(() => Date.now());
  const setNotice = (text: string) => setNoticeState(text ? { kind: 'text', text } : null);
  const [saving, setSaving] = useState(false);
  const [showMoreParameters, setShowMoreParameters] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);


  useEffect(() => {
    if (notice?.kind !== 'saved') return;
    setNoticeNowMs(Date.now());
    const timer = window.setInterval(() => setNoticeNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [notice]);

  useEffect(() => {
    if (!localBackend) return;
    const demo = createDemoItineraryDocuments(ITINERARY_DEMO_VESSELS);
    Object.values(demo).forEach(document => localBackend.seedDocument(document));
  }, [localBackend]);

  useEffect(() => {
    if (!cloudBackend) return;
    let current = true;
    void cloudBackend.listVessels().then(values => { if (current) setCloudVessels(values); }).catch(error => { if (current) setNotice(error instanceof Error ? error.message : '船舶清單載入失敗。'); });
    return () => { current = false; };
  }, [cloudBackend]);

  useEffect(() => {
    if (!backend || !selectedVesselId) { setLatest(null); return; }
    setLatest(null);
    let current = true;
    void Promise.resolve(backend.loadDocument(selectedVesselId)).then(document => {
      if (!current) return;
      const vessel = vessels.find(item => item.id === selectedVesselId);
      const loaded = document
        ? withPublicVesselName(document, vessel)
        : createEmptyItineraryDocument({ workspaceKey: cloudBackend?.config.workspaceKey || 'local-itinerary-demo', vesselId: selectedVesselId, vesselName: vessel ? dashboardVesselDisplayName(vessel) : selectedVesselId });
      setLatest(previous => selectLatestItineraryDocument(previous, loaded));
    }).catch(error => { if (current) setNotice(error instanceof Error ? error.message : 'Itinerary 載入失敗。'); });
    return () => { current = false; };
  }, [backend, cloudBackend, selectedVesselId, vessels]);

  useEffect(() => {
    if (!backend || !selectedVesselId || typeof window === 'undefined') return;
    let current = true;
    const publish = (document: ItineraryDocument | null) => {
      if (!current || !document) return;
      const displayed = withPublicVesselName(document, vessels.find(vessel => vessel.id === selectedVesselId));
      setLatest(previous => selectLatestItineraryDocument(previous, displayed));
      setEditor(previous => previous && displayed.revision > previous.baseRevision ? { ...previous, readOnly: true, remoteUpdated: true } : previous);
    };
    const onStorage = (event: StorageEvent) => {
      if (!localBackend || event.key !== localBackend.documentKey(selectedVesselId)) return;
      publish(localBackend.loadDocument(selectedVesselId));
    };
    if (localBackend) window.addEventListener('storage', onStorage);
    const poll = cloudBackend ? window.setInterval(() => { void cloudBackend.loadDocument(selectedVesselId).then(publish).catch(() => undefined); }, 15_000) : null;
    return () => { current = false; if (localBackend) window.removeEventListener('storage', onStorage); if (poll !== null) window.clearInterval(poll); };
  }, [backend, localBackend, cloudBackend, selectedVesselId]);

  useEffect(() => {
    // A submit persists its own exact document and operation before dispatch.
    if (!editor?.dirty || editor.pendingOperation) return;
    const key = itineraryDraftKey(editor.draft.workspaceKey, editor.draft.vesselId, draftActorId);
    const timer = window.setTimeout(() => {
      if (editorRef.current?.session !== editor.session || editorRef.current.draft !== editor.draft || editorRef.current.pendingOperation) return;
      void saveItineraryDraft({ key, workspaceKey: editor.draft.workspaceKey, vesselId: editor.draft.vesselId, actorId: draftActorId, baseRevision: editor.baseRevision, savedAt: new Date().toISOString(), document: editor.draft, pendingOperation: editor.pendingOperation });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [editor?.session, editor?.draft, editor?.dirty, editor?.baseRevision, editor?.pendingOperation, draftActorId]);

  useEffect(() => {
    if (!backend || !editor || editor.readOnly) return;
    const timer = window.setInterval(() => {
      const current = editorRef.current;
      if (!current || current.readOnly) return;
      void Promise.resolve(backend.renewLease(current.lease, 75)).then(renewed => {
        setEditor(previous => {
          if (!previous || previous.lease.leaseId !== current.lease.leaseId) return previous;
          if (renewed.ok) return { ...previous, lease: renewed.lease };
          setNotice('編輯鎖已失效；已凍結畫面並保留草稿。');
          return { ...previous, readOnly: true };
        });
      }).catch(() => { setNotice('編輯鎖更新失敗；已凍結畫面並保留草稿。'); setEditor(previous => previous ? { ...previous, readOnly: true } : previous); });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [backend, editor?.lease.leaseId, editor?.readOnly]);

  useEffect(() => {
    if (!editor?.dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [editor?.dirty]);

  useEffect(() => () => {
    const active = editorRef.current;
    if (active && backend) void backend.releaseLease(active.lease);
  }, [backend]);

  const startEditing = async (mode: 'blank' | 'latest') => {
    if (!backend || !latest || latest.vesselId !== selectedVesselRef.current) return;
    if (mode === 'blank' && !window.confirm('這將清空之前的記錄，如要更新，請點擊“從最新狀態修改”。是否繼續？')) return;
    const generation = ++openGeneration.current;
    const current = () => generation === openGeneration.current && latest.vesselId === selectedVesselRef.current;
    const vessel = vessels.find(item => item.id === latest.vesselId);
    const claim = localBackend
      ? await localBackend.claimLease(latest.vesselId, { holderId, holderLabel: `船端：${vessel?.name || latest.vesselName}` }, 75)
      : await cloudBackend!.claimLease(latest.vesselId, holderId, 75);
    if (!current()) { if (claim.ok) await backend.releaseLease(claim.lease); return; }
    if (claim.ok === false) {
      setNotice(`目前由「${claim.holderLabel}」編輯中，暫時不能修改。`);
      return;
    }
    let editingBase: ItineraryDocument;
    try {
      const reloaded = await Promise.resolve(backend.loadDocument(latest.vesselId));
      editingBase = withPublicVesselName(selectLatestItineraryDocument(latest, reloaded) || latest, vessels.find(vessel => vessel.id === latest.vesselId));
    } catch (error) {
      await Promise.resolve(backend.releaseLease(claim.lease));
      setNotice(error instanceof Error ? error.message : '取得最新 Itinerary 失敗，未開啟編輯器。');
      return;
    }
    if (!current()) { await backend.releaseLease(claim.lease); return; }
    setLatest(previous => selectLatestItineraryDocument(previous, editingBase));
    let draft = createShipDraft(editingBase, mode);
    let pendingOperation: ItineraryPendingOperation | undefined;
    const key = itineraryDraftKey(editingBase.workspaceKey, editingBase.vesselId, draftActorId);
    const saved = await readItineraryDraft(key);
    if (!current()) { await backend.releaseLease(claim.lease); return; }
    let restored = false;
    if (mode === 'blank') await deleteItineraryDraft(key);
    else if (saved) {
      if (saved.baseRevision !== editingBase.revision) {
        // Never silently promote an older draft to the latest CAS baseline.
        await backend.releaseLease(claim.lease);
        if (!current()) return;
        setEditor({ session: {}, draft: saved.document, baseRevision: saved.baseRevision, lease: claim.lease,
          dirty: false, readOnly: true, remoteUpdated: true, conflictDraft: saved, pendingOperation: saved.pendingOperation });
        setNotice('');
        return;
      }
      if (window.confirm('找到本機草稿，是否恢復？')) {
        draft = saved.document;
        pendingOperation = saved.pendingOperation;
        restored = true;
      } else if (!window.confirm('若從最新狀態繼續，下次修改或保存將取代本機草稿。確定繼續？')) {
        await backend.releaseLease(claim.lease);
        return;
      }
    }
    if (!current()) { await backend.releaseLease(claim.lease); return; }
    setEditor({ session: {}, draft, baseRevision: editingBase.revision, lease: claim.lease, dirty: restored, readOnly: false, remoteUpdated: false, pendingOperation });
    setNotice('');
  };

  const closeEditor = () => {
    openGeneration.current++;
    if (editor && backend) void backend.releaseLease(editor.lease);
    setEditor(null);
  };

  const discardEditor = async () => {
    if (!editor) return;
    if ((editor.dirty || editor.conflictDraft) && !window.confirm('確定丟棄這份本機草稿？此動作不會改動雲端最新版。')) return;
    const current = () => editorRef.current?.session === editor.session;
    if (editor.conflictDraft) {
      if (!await deleteItineraryDraftIfUnchanged(editor.conflictDraft, current) && current()) setNotice('無法確認本機草稿是否已變更，已保留草稿。');
    } else if (editor.dirty) {
      await deleteItineraryDraft(itineraryDraftKey(editor.draft.workspaceKey, editor.draft.vesselId, draftActorId));
    }
    if (current()) closeEditor();
  };

  const saveEditor = async () => {
    if (!editor || !backend || saving || editor.readOnly || editor.remoteUpdated || editor.draft.vesselId !== selectedVesselRef.current) return;
    if (!hasShipPreviousPortName(editor.draft)) { setNotice('請填寫上一港名稱。'); return; }
    if (!hasShipDraftBusinessContent(editor.draft)) { setNotice('請至少填寫一列 Itinerary 資料。'); return; }
    const candidate = trimTrailingBlankShipRows(editor.draft);
    const validation = validateItineraryDocument(candidate, { requirePreviousPortName: true });
    if (validation.ok === false) { setNotice(validation.errors.slice(0, 3).map(error => error.message).join('；')); return; }
    if (!confirmShipItinerarySave()) return;
    setSaving(true);
    const pendingOperation = pendingOperationForDocument(validation.value, editor.pendingOperation);
    setEditor(previous => previous ? { ...previous, pendingOperation } : previous);
    await saveItineraryDraft({ key: itineraryDraftKey(editor.draft.workspaceKey, editor.draft.vesselId, draftActorId), workspaceKey: editor.draft.workspaceKey, vesselId: editor.draft.vesselId, actorId: draftActorId, baseRevision: editor.baseRevision, savedAt: new Date().toISOString(), document: validation.value, pendingOperation });
    const result = await backend.save({ document: validation.value, expectedRevision: editor.baseRevision, operationId: pendingOperation.id, lease: editor.lease, actorLabel: `船端：${editor.draft.vesselName}` });
    setSaving(false);
    const ownsEditor = () => editorRef.current?.session === editor.session;
    if (!ownsEditor()) return;
    if (result.ok === false) {
      setNotice(saveError(result.code));
      const current = editorRef.current;
      if (!current || result.code === 'unknown-outcome') return;
      const conflict = result.code === 'revision-conflict';
      setEditor({ ...current, pendingOperation: undefined, remoteUpdated: current.remoteUpdated || conflict,
        readOnly: current.readOnly || conflict || result.code === 'lease-expired' || result.code === 'lease-mismatch' });
      // A definitive rejection belongs to the submitted operation, not later input.
      const { draft, baseRevision } = current;
      await saveItineraryDraft({ key: itineraryDraftKey(draft.workspaceKey, draft.vesselId, draftActorId), workspaceKey: draft.workspaceKey, vesselId: draft.vesselId, actorId: draftActorId, baseRevision, savedAt: new Date().toISOString(), document: draft });
      return;
    }
    const key = itineraryDraftKey(result.document.workspaceKey, result.document.vesselId, draftActorId);
    setLatest(previous => selectLatestItineraryDocument(previous, withPublicVesselName(result.document, vessels.find(vessel => vessel.id === result.document.vesselId))));
    const unchanged = () => ownsEditor() && editorRef.current?.draft === editor.draft;
    const retainLaterDraft = async () => {
      const current = editorRef.current;
      if (!current || !ownsEditor()) return;
      const next = { ...current, draft: { ...current.draft, revision: result.document.revision, updatedAt: result.document.updatedAt }, baseRevision: result.document.revision, pendingOperation: undefined, readOnly: true };
      setEditor(next);
      await saveItineraryDraft({ key, workspaceKey: next.draft.workspaceKey, vesselId: next.draft.vesselId, actorId: draftActorId, baseRevision: next.baseRevision, savedAt: new Date().toISOString(), document: next.draft });
      if (!ownsEditor()) return;
      // A successful SQL save consumes its lease. Keep the later draft and
      // obtain a fresh fence; expectedRevision remains the exact confirmed one.
      try {
        const claim = localBackend
          ? await localBackend.claimLease(next.draft.vesselId, { holderId, holderLabel: `船端：${next.draft.vesselName}` }, 75)
          : await cloudBackend!.claimLease(next.draft.vesselId, holderId, 75);
        if (!ownsEditor()) { if (claim.ok) await backend.releaseLease(claim.lease); return; }
        if (claim.ok === true) setEditor(previous => previous ? { ...previous, lease: claim.lease, readOnly: previous.remoteUpdated } : previous);
        else setNotice(`目前由「${claim.holderLabel}」編輯中，暫時不能修改。`);
      } catch { if (ownsEditor()) setNotice('編輯鎖更新失敗；已凍結畫面並保留草稿。'); }
    };
    if (!unchanged()) { await retainLaterDraft(); return; }
    const stored = await readItineraryDraft(key);
    if (!unchanged()) { await retainLaterDraft(); return; }
    if (stored && !await deleteItineraryDraftIfUnchanged(stored, unchanged)) { await retainLaterDraft(); return; }
    if (!unchanged()) { await retainLaterDraft(); return; }
    void backend.releaseLease(editor.lease);
    setEditor(null);
    setNoticeState({ kind: 'saved', updatedAt: result.document.updatedAt });
  };

  const exportDocument = async (document: ItineraryDocument, prefix: string): Promise<string | null> => {
    setNotice('正在產生 Excel…');
    try {
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const fileName = `${prefix}_${document.vesselName}_${date}.xlsx`;
      await downloadItineraryWorkbook([document], fileName);
      setNotice('Excel 已產生；請查看瀏覽器下載。');
      return fileName;
    } catch (error) {
      setNotice(`Excel 產生失敗：${error instanceof Error ? error.message : '未知錯誤'}`);
      return null;
    }
  };

  const exportDocumentWithAlternatives = async (document: ItineraryDocument): Promise<void> => {
    setNotice('正在產生正式＋備選 Excel…');
    try {
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const fileName = `Itinerary_All_Plans_${document.vesselName}_${date}.xlsx`;
      await downloadItineraryWorkbookWithAlternatives(document, fileName);
      setNotice('正式＋備選 Excel 已產生；請查看瀏覽器下載。');
    } catch (error) {
      setNotice(`Excel 產生失敗：${error instanceof Error ? error.message : '未知錯誤'}`);
    }
  };

  const prepareEmailReport = async (document: ItineraryDocument) => {
    const fileName = await exportDocument(document, 'Itinerary');
    if (!fileName) return;
    setNotice(`Excel「${fileName}」已下載；郵件已準備，寄出前請手動加入附件。`);
    window.location.href = buildItineraryMailto({ vesselName: document.vesselName, fileName, revision: document.revision });
  };

  const syncLatest = async () => {
    if (!editor || !backend || !latest || saving) return;
    if ((editor.dirty || editor.conflictDraft) && !window.confirm('載入最新版本後，下次修改或保存將取代本機草稿。確定繼續？')) return;
    const current = () => editorRef.current?.session === editor.session && selectedVesselRef.current === latest.vesselId;
    const claim = localBackend
      ? await localBackend.claimLease(latest.vesselId, { holderId, holderLabel: `船端：${latest.vesselName}` }, 75)
      : await cloudBackend!.claimLease(latest.vesselId, holderId, 75);
    if (!current()) { if (claim.ok) await backend.releaseLease(claim.lease); return; }
    if (claim.ok === false) { setNotice(`最新版本仍由「${claim.holderLabel}」編輯中。`); return; }
    let editingBase: ItineraryDocument;
    try {
      const reloaded = await Promise.resolve(backend.loadDocument(latest.vesselId));
      editingBase = withPublicVesselName(selectLatestItineraryDocument(latest, reloaded) || latest, vessels.find(vessel => vessel.id === latest.vesselId));
    } catch (error) {
      await Promise.resolve(backend.releaseLease(claim.lease));
      setNotice(error instanceof Error ? error.message : '取得最新 Itinerary 失敗，原草稿已保留。');
      return;
    }
    if (!current()) { await backend.releaseLease(claim.lease); return; }
    setLatest(previous => selectLatestItineraryDocument(previous, editingBase));
    setEditor({ session: {}, draft: createShipDraft(editingBase, 'latest'), baseRevision: editingBase.revision, lease: claim.lease, dirty: false, readOnly: false, remoteUpdated: false, pendingOperation: undefined });
    setNotice('已載入最新版本；先前草稿仍保留至下一次修改。');
  };

  const importFile = async (file: File) => {
    if (!editor) return;
    setNotice('正在檢查 Excel…');
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('檔案超過 10 MB');
      const parsed = await parseItineraryWorkbook(await file.arrayBuffer());
      if (parsed.sheets.length !== 1) throw new Error('船端一次只接受一艘船、一個資料分頁');
      const sheet = parsed.sheets[0];
      if (sheet.embeddedVesselId && sheet.embeddedVesselId !== editor.draft.vesselId) throw new Error('Excel 內的船舶與目前選擇不一致');
      if (sheet.issues.length) throw new Error(sheet.issues.slice(0, 3).map(issue => issue.message).join('；'));
      setEditor(previous => {
        if (!previous) return previous;
        const rows = sheet.rows.map(row => ({ ...row }));
        if (rows[0] && !rows[0].previousPortName.trim()) rows[0].previousPortName = previous.draft.rows[0]?.previousPortName || '';
        return { ...previous, draft: replaceShipDraftRows(previous.draft, rows), dirty: true, pendingOperation: undefined };
      });
      setNotice(`已匯入 ${sheet.rows.length} 列，尚未同步；請確認後點「保存並同步」。`);
    } catch (error) {
      setNotice(`匯入失敗：${error instanceof Error ? error.message : '未知錯誤'}`);
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  if (!backend) return <main className="ship-portal-shell"><div className="ship-state-card"><ShipPortalBrand><h1>船端服務設定不完整</h1><p>目前無法建立受限 Itinerary RPC 連線，未讀取或寫入資料。</p></ShipPortalBrand></div></main>;

  return <main className="ship-portal-shell">
    <header className="ship-portal-header ship-itinerary-header"><ShipPortalBrand>{demoMode && <span className="ship-demo-label">真實 UI＋測試資料</span>}<h1>船端 Itinerary</h1><p>{demoMode ? '免登入測試頁｜只使用去敏資料與獨立本機 demo namespace' : '免登入｜資料經受限單船 RPC 保存至 Itinerary 雲端'}</p></ShipPortalBrand>
      <nav className="ship-itinerary-shortcuts" aria-label="船端快捷入口">
        <a className="ship-internal-control-shortcut ship-tracking-shortcut" href="https://ttwonder.github.io/ship-dynamics-todo-system/packageorwork-tracking" target="_blank" rel="noopener noreferrer" title="另開分頁前往船端配件／物料／工程跟蹤">船端配件／物料／工程跟蹤</a>
        <a className="ship-internal-control-shortcut" href={`${import.meta.env.BASE_URL}ship-internal-control.html`} target="_blank" rel="noopener noreferrer" title="另開分頁前往船端內控／訴求">內控異常/訴求/報告需求</a>
      </nav>
      <div className="ship-vessel-picker"><div className="ship-vessel-picker-label"><button type="button" className="btn ghost small" onClick={() => setBriefOpen(true)}>簡要說明</button><label htmlFor="ship-vessel-select">船名</label></div><select id="ship-vessel-select" value={selectedVesselId} disabled={Boolean(editor)} onChange={event => { selectedVesselRef.current = event.target.value; openGeneration.current++; setLatest(null); setSelectedVesselId(event.target.value); }}><option value="">請選擇船舶</option>{vesselOptions.map(vessel => <option value={vessel.id} key={vessel.id}>{shipItineraryVesselOptionName(vessel)}</option>)}</select></div></header>
    {briefOpen && <ShipItineraryBriefDialog onClose={() => setBriefOpen(false)} />}
    {notice && <div className="ship-notice">{notice.kind === 'saved' ? formatItinerarySaveConfirmation(notice.updatedAt, noticeNowMs) : notice.text}</div>}
    {!selectedVesselId && <div className="ship-state-card compact"><b>先選擇船名</b><span>再選擇從空白或最新狀態開始。</span></div>}
    {selectedVesselId && latest && !editor && <section className="ship-latest-card">
      <div className="ship-latest-head">
        <ShipItineraryLatestHeading document={latest} />
        <ItineraryCurrentVesselStateSummary document={latest} />
        <div className="ship-latest-actions">
          <ItineraryCopyEmailButton document={latest} onNotice={setNotice} />
          <ItineraryMoreParametersButton expanded={showMoreParameters} onToggle={() => setShowMoreParameters(value => !value)} />
          <button className="btn ghost small" onClick={() => void exportDocument(latest, 'Itinerary')}>匯出最新 Excel</button>
          {Boolean(latest.alternativePlans?.length) && <button className="btn ghost small" onClick={() => void exportDocumentWithAlternatives(latest)}>匯出正式＋備選 Excel</button>}
          <button className="btn ghost small" title="下載 Excel 並開啟郵件；附件需手動加入" onClick={() => void prepareEmailReport(latest)}>準備郵件報告</button>
          <button className="btn ghost small" onClick={() => void startEditing('blank')}>從空白開始</button>
          <button className="btn primary small" onClick={() => void startEditing('latest')}>從最新狀態修改</button>
        </div>
      </div>
      <ItineraryBrowseTable rows={latest.rows} showMoreParameters={showMoreParameters} ariaLabel={`${latest.vesselName} Itinerary`} />
    </section>}
    {selectedVesselId && latest && !editor && <ShipItineraryAlternativesBrowse document={latest} />}
    {editor && <><div className="ship-edit-toolbar"><b>{editor.draft.vesselName}</b><span>基準 Revision {editor.baseRevision}</span><button className="btn ghost small" disabled={editor.readOnly} onClick={() => fileInputRef.current?.click()}>匯入單船 Excel</button><button className="btn ghost small" onClick={() => void exportDocument(editor.draft, 'Itinerary_Draft')}>匯出草稿</button><input ref={fileInputRef} className="itinerary-file-input" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={event => { const file = event.target.files?.[0]; if (file) void importFile(file); }} /></div><ShipItineraryEditor document={editor.draft} readOnly={editor.readOnly} canSave={hasShipDraftBusinessContent(editor.draft)} remoteUpdated={editor.remoteUpdated} saving={saving} onChange={draft => setEditor(previous => previous ? { ...previous, draft, dirty: true, pendingOperation: undefined } : previous)} onSave={() => void saveEditor()} onCancel={() => void discardEditor()} onClosePreservingDraft={closeEditor} onDiscardDraft={() => void discardEditor()} onSyncLatest={syncLatest} onExportDraft={() => void exportDocument(editor.draft, 'Itinerary_Conflict_Draft')} /></>}
  </main>;
}
