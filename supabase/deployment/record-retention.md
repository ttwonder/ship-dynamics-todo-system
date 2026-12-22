# Ship Dynamics｜技術歷史 72 小時維護

只限 `ship-dynamics-main`、已受管理且開放寫入的 `records-v1`。既有前端可照常讀寫，新前端快捷鍵沿用原本 Owner RPC。下列各步分開決定，不要整包執行。**不要重跑舊安裝 SQL。**

## 通過條件及順序（相對 `supabase/`）

1. 先單獨跑 `verification/record_retention_preflight.sql`（唯讀），六列 `passed` 都須為真，核對工作區、epoch、目前版、批次積壓。`live_columns_mib` 是此工作區指定欄位的儲存量；`allocated_mib` 包含全表、TOAST、索引與可重用頁。`dead_rows_est` 是估算行數，不是可歸還容量。`matching_revision_keys` 只是相同鍵，不代表內容已核對。可另跑 `deployment/record-receipt-compression.sql`（唯讀）量測回執。
2. 核對備份及回復路徑後，經授權低峰單獨跑 `migrations/20261222223500_record_retention.sql`，另跑 `verification/record_retention_readback.sql`，須 `passed=true`，來源、epoch 符合預期。安裝不改任何已存資料，不啟動排程。漂移、逾時或結果不明即停，不盲目重試。
3. 用既有頁面驗證讀取、不同船舶兩人保存、同步和重新連線，確認無異常後才發布前端。Owner → 管理 → 數據管理 → 歷史版本清理 → 清理逾 72 小時。顯示的是還原點數，不是磁碟空間。確認後每批 25 份；一般勾選仍每批最多 100 份。若清單變動，該批拒絕，前批不回滾；未知回執照舊對帳。手動勾選仍可選較新的非目前版。
4. **自動刪除另行核准**。只有備份已驗證、名單與影響已確認、`pg_cron` 已有且 UTC/GMT 才用 `deployment/record-retention-enable.sql`。獨立執行 `verification/record_retention_cron_readback.sql`：啟用應為 1 / 1 / true；另核對真正執行紀錄、下次早會及行程日報與保留數，不把註冊視為已執行。每天台北 01:00–03:57 每三分鐘一個獨立批次，最多各 25 筆，不追補忙碌批次。若寫入量高過清理量，舊資料會多留，不加大批次搶保存。
5. 停排程：`deployment/record-retention-stop.sql`，再查排程應為 0 / 0 / true。停寫新引用：停排程後執行 `deployment/record-retention-revert.sql`，獨立重查 preflight 與正常保存。讀取端保持向後相容；回退不會復活已刪還原點。排程綁定 epoch；來源切換需重新核對，不自動追隨。

## 保護範圍

- 伺服器時間保留最近 72 小時、交界時可能仍在使用的前一版及目前版。無法證明已過期的基準保留。清理遇到寫入者、維護、其他批次或暫停時跳過或停止；不取用業務寫入的獨佔鎖。新保存若在批次中到達，只會新增版本，不屬本批。過期的離線頁面可能要完整讀取一次；既有草稿、衝突檢查與租約不變。
- 只在舊頭版的 root 和 orders 都一致時，改存原 token + 兩個 JSON null 引用標誌。只按相同工作區、版號、token 讀取；舊格式照讀。若手動移除所依版本或基準不存在，回到完整快照，不把缺少的基準當成空資料。
- 自動工作只移除 `record_versions`、`record_read_bases` 過期列，不刪共用內容、要事進度、正式資料、操作回執、早會／會議、行程或日報。原有 09:00、10:00 排程不變。不跑 `VACUUM FULL`、不重建表；回收頁優先重用，實體配置不保證立即下降。
- 舊系統 `ship_dynamics_app_state` 與 `ship_dynamics_app_revisions` 仍有來源保護與切換驗證依賴；不能只依占用量判定可刪。先核對保留的業務歷史、遷移及回復測試，另案決定。保留所有防重複簽章；本機降低 TOAST 門檻沒有量得改善，不變更回執格式或表設定。

## 本機驗證

沿用隔離原生 PG 工具環境（`SHIP_QA_PG_BIN`、`SHIP_QA_PG_MODULE`、`QA_EVIDENCE_ROOT` 指向專案外），執行 `npm run test:record-storage:retention`。另跑 `node scripts/verify-cloud-record-data-management-browser.mjs`、`node scripts/verify-cloud-record-data-management.mjs`、`node scripts/verify-data-management-contract.mjs`、typecheck 及 Vite build。本機瀏覽器使用測試資料；Windows 無真 pg_cron，僅驗證缺少擴充時拒絕、隔離目錄契約與實際 worker SQL。正式執行及儲存效益須另讀回。
