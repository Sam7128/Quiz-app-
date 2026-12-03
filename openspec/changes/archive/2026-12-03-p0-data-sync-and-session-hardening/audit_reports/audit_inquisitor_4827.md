# 獨立紅隊實證審計報告 — 🔴 BLOCKED

- **變更目錄**：`openspec/changes/p0-data-sync-and-session-hardening/`
- **審計角色／識別碼**：Project Inquisitor／4827
- **日期**：2026-12-03（Asia/Taipei）
- **裁決**：🔴 **BLOCKED** — 發現 6 項資料安全／正確性阻斷與 2 項次級缺陷。全量測試通過不改變此裁決。
- **活躍目錄核實**：寫報告前已執行 `openspec list`，清單顯示 `p0-data-sync-and-session-hardening ✓ Complete`；同時確認指定目錄實際存在。報告僅寫入本檔，沒有讀取該目錄下任何既有報告內容。

## 審計範圍與證據方法

檢查了本變更的 proposal/design/tasks 與 8 份 delta spec，並追查現行 services、hooks、contexts、components、SQL migration、受影響測試及其呼叫路徑。程式碼知識圖 MCP 工具在本環境不可用，因此依專案指示以精確路徑的 `rg` 和帶行號源碼讀取替代。行號均以本次實際讀取的工作樹檔案為準。

沒有修改應用程式碼、SQL、正式測試或設定。三個一次性 PoC 在 `%TEMP%` 的工作樹副本內執行，使用 jsdom 記憶體 `localStorage` 與 Supabase mock；沒有連線線上 Supabase，也沒有存取正式 `mindspark_*` 資料。

### 審計隔離偏差揭露

一次全專案符號搜尋意外將 `audit_reports/` 既有報告中的一行匹配片段輸出到工具結果。這偏離了「不得讀取該目錄」紅線；我沒有開啟該報告，也沒有將該片段用作證據或推論。後續搜尋均限制在明確指定的源碼／測試檔案。本節揭露此操作偏差，不宣稱該目錄達成零讀取。

## 阻斷發現

### F-01 — P0：帳號切換期間，A 帳號練習資料可被寫入 B 帳號

**證據**：`services/cloudStorage.ts:940-948` 先取得登入者並捕捉本地 sessions；`services/cloudStorage.ts:1012-1018` 隨後逐筆上傳。每筆又進入 `saveCloudPracticeSession`，在 `services/cloudStorage.ts:734-752` 重新取得「當下」登入者，並把捕捉到的 session 內容改綁到該 user id。`components/AppSessionContainer.tsx:142-175` 的 `cancelled` 只阻止同步完成後的 Toast／UI 更新，沒有取消 service 內已捕捉的快照或每筆雲端寫入。相同身分重取問題也出現在 SM-2：`services/cloudStorage.ts:1336-1353` 以 A 的 dirty 清單／本地 map 逐筆呼叫 `saveCloudSpacedRepetition`，該函式在 `services/cloudStorage.ts:1234-1253` 重新取得當前帳號後寫入。

**可重現證據**：隔離 PoC `PROOF_CROSS_ACCOUNT_01` 讓第一次 `getUser()` 回 A，逐筆儲存時回 B。實際 Supabase mock 收到 `user_id = B`，但 payload 保留 A 的 bank name 與 question id。PoC：`C:\Users\user\AppData\Local\Temp\codex-p0-audit-build-70bb8e7a785d460290e248b9d253f09f\src\__tests__\p0AuditProof.test.ts`。

**測試盲點**：`src/__tests__/crossAccountIsolation.test.tsx:154-228` mock 整個 `syncLocalPracticeSessions`，只驗證登出／A→B 後不顯示舊 Toast、dirty key 已清除；沒有讓真實 service 執行，也沒有檢查 Supabase upsert 的 `user_id` 或 payload。因此該測試對「不污染本地 UI」為綠，對「不把 A 資料送至 B 雲端」沒有覆蓋。

**影響與修復方向**：這是跨租戶資料外洩與資料錯置。把 `expectedUserId`／取消票據傳入每個同步 service，在每個遠端寫入前再次比對並拒絕不同帳號；不能讓巢狀 helper 以新 auth session 將舊快照重新標記成新帳號。dirty SR 重試也須逐筆使用同一帳號柵欄。

### F-02 — P1：fallback 租約過期後，仍存活的舊同步不會被 fencing

**證據**：`services/cloudStorage.ts:40-43` 設 30 秒租約；`services/cloudStorage.ts:85-105` 允許超時後由新 owner 接管。心跳在 `services/cloudStorage.ts:107-118` 會檢查 owner id，但 owner 失效只會停止更新鎖值；舊 callback 仍在 `services/cloudStorage.ts:120-121` 繼續執行，沒有在後續雲端副作用前驗證自己仍持有租約。`finally` 的 owner 比對（`services/cloudStorage.ts:122-130`）只避免舊 owner 刪除新鎖，不能撤銷舊 callback 的寫入。

**可重現證據**：隔離 PoC `PROOF_LOCK_LEASE_03` 以假時鐘模擬 A 分頁持有鎖及 callback 未完成，讓壁鐘前進 31 秒但不跑 A 的 heartbeat，再啟動 B。兩個 callback 同時進入，`maximumActive = 2`。PoC：`C:\Users\user\AppData\Local\Temp\codex-p0-audit-build-70bb8e7a785d460290e248b9d253f09f\src\__tests__\p0LockLeaseProof.test.ts`。

**測試盲點**：`src/__tests__/runWithSyncLock.test.ts:152-176` 只用一個預置的過期 token 測「死 owner 可接管」，沒有保留一個仍在飛行的舊 callback 再讓它恢復。心跳正常續期測試無法證明凍結後恢復的舊工作已被 fencing。

**影響與修復方向**：瀏覽器背景節流／暫停超過 30 秒後，兩個分頁可同時同步，造成重複建庫、覆寫進度或 dirty 狀態競爭。需在副作用邊界使用 fencing token／版本檢查並使過期 owner 的後續寫入失效；只比較鎖字串及釋放時 owner 不足以保證互斥。

### F-03 — P1：同一 bank 的新版失敗寫入會被舊 retry 清除 dirty 標記

**證據**：`retryCleanupDirtyBanks` 在 `services/cloudStorage.ts:323-326` 從清單與本地快取擷取待處理 bank，非同步上傳舊題目；成功後於 `services/cloudStorage.ts:415-416`（或空庫分支 `:425-426`）把 bank id 標為已處理。最後雖重新讀取清單，仍在 `services/cloudStorage.ts:434-450` 無條件濾掉所有已處理 id。另一方面，`CloudStorageRepository.saveQuestions` 先寫最新本地快取再上雲（`services/cloudRepo.ts:75-77`）。因此同一 bank 在 retry 飛行期間更新本地版本且新版雲端寫入失敗時，舊 retry 仍會清掉該 bank 的新 dirty 狀態。

**可重現證據**：隔離 PoC `PROOF_DIRTY_BANK_SAME_ID_02` 先讓 retry 擷取 Q1，期間本地更新為 Q2 且 Q2 upsert 失敗；retry 成功後，本地仍是 Q2，但 `mindspark_dirty_banks` 已被刪除，沒有後續同步 Q2 的重試記錄。證據位於上述 `p0AuditProof.test.ts`。

**測試盲點**：`src/__tests__/retryCleanupDirtyBanks.test.ts:239-269` 的 BM-06 只在 retry 期間新增另一個 `bank-concurrent`，因此驗證了不同 ID 保留，沒有測試同一 ID 的版本競爭。

**修復方向**：dirty 項目需攜帶版本／內容雜湊或 generation；retry 完成只可清除它實際處理的版本。若本地快取在 retry 開始後變更，須保留標記或立即重讀並上傳最新版本。

### F-04 — P1：結算沒有跨 reload／跨分頁冪等性，且失敗後呼叫端仍會離場

**證據**：統計與成就完成記錄只存於 hook 的記憶體 Set（`hooks/useQuizEngine.ts:81-85, 108-135`）。非 chunked 狀態一旦 `isFinished`，`hooks/useQuizEngine.ts:163-179` 立即清除 `mindspark_quiz_session`；自動結算則在另一個 async effect `hooks/useQuizEngine.ts:224-235` 呼叫。`quizSessionId` 沒有傳進統計寫入：`services/analytics.ts:64-69` RPC 只帶日期與計量值，migration 的 `docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql:50-92` 只按日期做加總，沒有 session 級冪等鍵。`AppContent` 的 `onRetry`、`onRestart`、`onHome`（`components/AppContent.tsx:166-186`）都不檢查 `settleCurrentSession()` 的 boolean；`handleExitQuiz` 即使失敗也會切回 dashboard（`hooks/useQuizEngine.ts:478-490`）。

**重現邏輯**：完成測驗後，若雲端請求尚未成功而分頁被關閉，重載沒有持久化中的 quiz session 或 settlement outbox 可補送；若自動結算失敗，點 Retry／Restart／Home 再次失敗時呼叫端仍會開新局或離場，舊 session id 隨後失去入口。相反地，兩個分頁各自恢復同一 session 時，兩個 hook 的 Set 都是空的，RPC 也沒有 `quizSessionId` 可去重，可能把同一場計量加兩次。

**測試盲點**：`src/__tests__/studySessionSettlement.test.ts:461-549` 測同一個 mounted hook 的 in-flight Promise 與兩階段 Set 重試；沒有 remount、兩分頁、頁面關閉或 `settleCurrentSession() === false` 後 `QuizResult` 仍轉場的整合測試。

**修復方向**：以持久化 outbox 保存每個 session 的結算階段，成功前保留重試材料；將 `quizSessionId` 傳入雲端並以資料庫唯一鍵／原子操作去重。任何退出／新局路徑須在結算回傳 false 時保留當前 session，不可繼續轉場。

### F-05 — P1：RPC 缺失時的查詢再更新降級路徑仍會 lost update

**證據**：`services/analytics.ts:30-35` 除 `PGRST202`／`42883` 外，任何錯誤訊息只要包含 RPC 名稱也被視為「RPC 不存在」；之後 `services/analytics.ts:81-116` 執行 `SELECT`，再以讀到的舊值 `UPDATE` 或 `INSERT`。基礎 migration `docs/migrations/supabase_study_sessions_migration.sql:28` 建的是一般索引，唯一限制只在新 migration `docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql:34-44` 建立。

**重現邏輯**：RPC／新 migration 尚未部署時，兩個分頁可各自讀到同日 `questions_answered = 10`，分別以 12、13 更新；最後只留下其中一個結果，而非 15。若原本沒有資料列，兩邊也可能同時 insert 形成重複列。即使已部署唯一鍵，兩個 fallback `UPDATE` 仍是讀舊值再覆寫，無法精確累加。訊息子字串判斷還會把某些包含函式名稱的真實伺服器錯誤誤判為「RPC 缺失」並走不安全路徑。

**契約差異**：`study-session-settlement` spec 要求跨分頁精確加總並將缺 RPC 時的降級稱為安全；目前 client fallback 不具原子性。這份新 migration 尚無 disposable／staging PostgreSQL 的實際驗證證據，故不能以 source-only 驗證宣稱部署後契約成立。

**修復方向**：將 migration 部署與 schema 驗證設為啟用 client 的 release gate；未有原子 RPC 時應明確失敗並保留可重試資料，或改用另一個真正原子的資料庫路徑。不要用 client-side select/update 宣稱保有跨分頁原子累加。

### F-06 — P1：登入 SM-2 hydrate 與答題／dirty retry 沒有初始化及版本同步柵欄

**證據**：登入後 `components/AppSessionContainer.tsx:145-158` 非同步啟動 hydrate，沒有等待完成才允許答題；該容器給 quiz engine 的 `loading` 明確是 `false`（`components/AppSessionContainer.tsx:94-105`）。雲端 repository 的同步 getter 實際讀本地（`services/cloudRepo.ts:112-115`），而 `hooks/useQuizEngine.ts:543-553` 在答題時會以本地空值建立 SM-2 項目、先本地寫入並啟動 cloud upsert。hydrate 在 `services/cloudStorage.ts:1279-1318` 期間與此 upsert 競爭。dirty retry 另在 `services/cloudStorage.ts:1332-1347` 一次捕捉整份 local map，再逐筆 await 寫入；它沒有確認該題在等待期間是否出現較新版本，最後可能移除已被新失敗寫入重新標記的同一 question id（`:1353-1364`）。

**重現邏輯**：登入時雲端已有 repetitions=4，hydrate 尚未完成就答題；本地 getter 回傳空，答題以 repetitions=0 算出新值並 upsert，雲端舊曲線可能先被覆蓋。dirty retry 則可能把捕捉的舊項目晚於新版送達雲端，再把同一題 dirty id 清除。這些路徑未以單一題目 revision／每題序列化寫入互斥。

**測試盲點**：`src/__tests__/sm2CloudAndAnalytics.test.ts` 覆蓋單次 hydrate、單次離線重試與 RPC 呼叫，沒有模擬「登入 hydrate 與首次答題同時進行」或同一題新版失敗寫入與舊 retry 交錯。

**修復方向**：登入 hydrate 未完成前封鎖雲端 SM-2 答題寫入，或提供會先 hydrate 的 async read；以 question id + revision 序列化 upsert，且清 dirty 前重新檢查本地 revision 與帳號。

## 次級缺陷

### F-07 — P2：答題數為 0、停留超過 5 秒仍推進 streak

`hooks/useQuizEngine.ts:120-124` 只在 `answeredCount === 0 && durationSeconds < 5` 提早結束；停留 5 秒以上仍繼續並在 `hooks/useQuizEngine.ts:137-140` 無條件呼叫 `repository.updateStreak()`。這與 study-session-settlement spec 中「`answeredCount > 0` 才更新 streak」的要求不同。使用者只打開測驗但未答題，逾 5 秒離開即可增加學習連續天數；應以有效作答數守住 streak 呼叫。

### F-08 — P2：chunked 載入有未捕捉 rejection，且序號不等於掛載守衛

`hooks/useChunkedPractice.ts:99-111` 只有請求序號與 `finally`，沒有 `catch` 或 mounted guard；初始 effect 以 `void loadActiveSessions()` 分離 Promise（`:114-116`）。`services/cloudStorage.ts:695-701` 的 `getCloudPracticeSessions()` 在 try 區塊外先 await `supabase.auth.getUser()`，該 Promise 若 reject，hook 會以未處理 rejection 結束。`components/AppSessionContainer.tsx:160-170` 的外層 catch 不會捕捉其中另行 `void` 的 `chunkedPractice.loadActiveSessions()`（`:168`）。請求飛行時卸載也沒有使序號失效的 cleanup。需在 hook 內吸收／回傳錯誤、清理掛載票據，並 await／catch 容器內的巢狀載入。

## 正向豁免（本輪未報缺陷）

- `utils/uuid.ts:10-15` 對 `unknown` 做 UUID 守衛；題目讀寫仍由 `parseQuestions` 驗證，沒有以 `any` 放寬輸入。
- `services/battle/battlePersistence.ts:255-314` 的序列化 write queue 與 generation guard 可阻止已排隊的舊簽章寫入越過同一 persistence 的 `clearV2()`；同一 storage 的共享實例也有快取（`:324-340`）。本輪未發現該實作本身的清除競態。
- 舊呼叫點相容參數均有明確 `// ponytail:` 退場條件（例如 `hooks/useBattleSystem.ts:79`、`components/QuizCard.tsx:186,194`、`components/BankManager.tsx:22`）；Knip 沒有報孤兒 API。
- `syncLocalPracticeSessions` 結尾重新讀取最新 localStorage 並逐筆合併（`services/cloudStorage.ts:1110-1141`），可保護不同 session 的新增；F-01 是遠端寫入前缺帳號 fencing，F-03 則是同一 bank dirty version 的 ABA，兩者不被這項保護抵銷。

## 全量驗證結果

| 命令 | 結果 |
|---|---|
| `npx tsc --noEmit` | PASS，exit 0 |
| `npm test -- --run` | PASS，75 個 test files、562 項測試全通過；耗時約 14 秒 |
| `npx -y knip --reporter compact` | PASS，exit 0，無孤兒輸出 |
| `openspec validate p0-data-sync-and-session-hardening --strict` | PASS，變更格式有效 |
| `npm run build` | PASS，exit 0；在 `%TEMP%` 的隔離工作樹副本執行，沒有在專案產生／清除 `dist`。建置輸出有既存 CSS minify 警告（`file` 非 CSS 屬性）及 `vendor-ui-core` 約 1.30 MB chunk 警告。 |
| 隔離 PoC | PASS（表示漏洞重現）：`PROOF_CROSS_ACCOUNT_01`、`PROOF_DIRTY_BANK_SAME_ID_02`、`PROOF_LOCK_LEASE_03`；證據檔位於上述 `%TEMP%\codex-p0-audit-build-...\src\__tests__`。 |

## 工作區與交付提醒

- 審計前後分支皆為 `main...origin/main`。目前工作樹有大量未提交修改；`git diff --stat` 僅計 tracked 檔已是 111 檔、約 2,685 insertions／39,323 deletions，另有未追蹤檔未計入。大宗包含 `.agents/` skills／workflows、MCP 設定、`.memory-index/index.json` 與 `.project-memory/` 刪除，以及兩個先前 P1 OpenSpec 目錄刪除；這些變更未由本審計修改或清理。
- 未追蹤交付物包括：本變更目錄、`docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql`、新增的 `src/__tests__/battleQuizIntegration.test.tsx`、`guestModeExit.test.tsx`、`sm2CloudAndAnalytics.test.ts`、`.agents/pitfalls.jsonl`、`.agents/workflows/pitfall-memory.md` 及 `docs/audits/` 下的報告。它們與本報告的程式阻斷分開列示；本審計沒有讀取 `audit_reports/` 既有檔案。
- `tasks.md:12-18` 將線上 Schema/RLS/RPC 唯讀核對與 localStorage 快照備份標為完成；目前工作樹未見可附核的快照證據。本審計沒有讀取或備份任何正式瀏覽器資料。
- 新 SQL 檔註記要求先在 disposable／staging PostgreSQL 驗證；本輪沒有執行 migration，也沒有連線真實資料庫。**上線前仍須由人類在隔離 PostgreSQL 驗證重複列聚合、UNIQUE、RPC 權限／RLS、並發加總及 rollback。**
- 本報告為本輪唯一寫入專案工作樹的檔案；審計後立即停止，等待人類評估與裁決。
