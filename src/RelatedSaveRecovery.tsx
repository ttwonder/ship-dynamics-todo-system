import { useRef, useState } from 'react';

export type RelatedSaveRecovery = {
  sectionKey: string;
  busy: boolean;
  confirmed: boolean;
  committed: boolean;
  rejected: boolean;
  message?: string;
  resolve: () => Promise<boolean>;
};

// Only mounted for the exact retained editor. Never submit the surrounding
// form: recovery operates on an immutable prior command, not current inputs.
export function RelatedSaveActions({ recovery, onFinish }: { recovery: RelatedSaveRecovery; onFinish: () => void }) {
  const running = useRef(false);
  const [working, setWorking] = useState(false);
  const busy = working || recovery.busy;
  const run = async () => {
    if (running.current || busy) return;
    running.current = true;
    setWorking(true);
    try {
      if (await recovery.resolve()) onFinish();
    } finally {
      running.current = false;
      setWorking(false);
    }
  };
  const [hint, action] = recovery.confirmed ? ['已讀回雲端資料。', '完成核對']
    : recovery.committed ? ['已保存，畫面尚未更新。重新讀取不會再送出。', '重新讀取已保存結果']
    : recovery.rejected ? ['這次修改未保存。請先核對或複製原輸入，再決定是否放棄。', '放棄本次修改並讀取最新資料']
    : ['保存結果未確認。先查雲端紀錄，只有未保存時才會用原內容續存。', '核對並續存原提交'];
  return <div role="status">
    <p>{hint}</p>
    {!busy && !recovery.confirmed && recovery.message && <p role="alert">{recovery.message}</p>}
    <div className="modal-actions"><button type="button" className="btn primary" disabled={busy} onClick={() => void run()}>{busy ? '核對中…' : action}</button></div>
  </div>;
}
