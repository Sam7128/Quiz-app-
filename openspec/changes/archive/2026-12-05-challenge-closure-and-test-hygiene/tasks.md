# Tasks: 好友挑戰全鏈路閉環、跨層解耦與測試／代碼淨化 (`challenge-closure-and-test-hygiene`)

> **執行順序總則**：`Group 1 (SQL/RLS/RPC) → Group 2 (Service/Hook) → Group 3 (Frontend UI Closure) → Group 4 (Cross-Layer Decoupling) → Group 5 (Test Hygiene) → Group 6 (Shims/Dead Code/Assets) → Group 7 (Final Convergence)`。每項任務皆須通過其自動化驗證與 DoD 方可標記 `[x]`。

---

## Group 1: Supabase 挑戰 RLS 與 RPC 契約修復 (`[P0-03]`)

- [x] **1.1 建立挑戰 RLS、防直連 `PATCH` Trigger 與強化版 `submit_challenge_score` RPC Migration 及同步 SQL**
  - **依賴 (Depends on)**：無（必須於 Group 2/3 之前完成）
  - **目標檔案**：`docs/migrations/supabase_challenge_rls_and_rpc_v2.sql`（新建）、`docs/sql/submit_challenge_score.sql`（同步更新）
  - **實作摘要**：
    1. 於 migration 頂部加入線上 schema 唯讀預檢查詢與實機快照（`pg_get_functiondef('public.submit_challenge_score(uuid,integer)'::regprocedure)`、`pg_policies`、`information_schema.role_routine_grants`、確認 `challenges.status` 型別、`challenger_score`/`opponent_score` nullable 狀態、`challenger_id = opponent_id` 歷史髒列檢查），絕不假設 repo 舊 migration 為線上真相。
    2. 新增冪等 `SELECT` RLS policy（`DROP POLICY IF EXISTS` + `CREATE POLICY`）：允許 `pending`/`active`/`completed` 挑戰的 `challenger_id` 或 `opponent_id` 唯讀查詢該挑戰關聯之 `public.banks`（含 `c.challenger_id = banks.user_id` 驗證）與 `public.questions`；新增複合索引 `idx_challenges_bank_status` ON `public.challenges(bank_id, status)`。
    3. 新增 `BEFORE UPDATE` trigger `guard_challenges_direct_update()`（由 `app.challenge_rpc_bypass = 'on'` 授權 RPC 更新），阻擋一般角色直連 REST `PATCH` 修改分數、`winner_id`、`current_turn`、`challenger_id`、`opponent_id`、`bank_id` 或設終態 `completed`，同時保留 `acceptChallenge`/`cancelChallenge` 狀態轉換；新增 `CHECK (challenger_id <> opponent_id)` 禁止自我挑戰。
    4. 重建 `public.submit_challenge_score(p_challenge_id UUID, p_score INT)`（`p_score` 為答對題數 `0..10000`）：`SELECT ... FOR UPDATE` 行鎖、驗證 `status = 'active'`（`22023`）與 `current_turn IS NOT DISTINCT FROM v_user_id`（`42501`）；**同分重放冪等對帳**（若本人分數已非 `NULL` 且等於 `p_score` 則視為冪等成功直接 `RETURN;`；若不等則拋 `22023`）；設定 `app.challenge_rpc_bypass = 'on'`、移除無效 `::challenge_status` 轉型改用純文字 `'completed'`、輪轉 `current_turn` 或完賽設為 `NULL`、維持 `winner_id` 平手 `NULL` 判定。
    5. 於 migration 末尾附上與實機快照綁定之完整 **Rollback SQL**（移除 trigger、trigger function、constraint、index、兩條新 RLS policy 並還原實機 RPC 定義與 grants）。
  - **Zero Orphan APIs 消費端配對**：由 `services/challenges.ts`（`getMyChallenges` / `submitChallengeScore`）、`repository.getQuestions(bankId)` 及任務 `1.2` 驗證腳本直接消費。
  - **DoD**：SQL 語法完整無截斷、無 `::challenge_status`、含 `FOR UPDATE`、trigger 阻擋直連 `PATCH`、同分重放冪等對帳、Rollback SQL 與 staging 提醒。
  - **自動化驗證**：靜態檢查 SQL 關鍵字與語法結構；配合任務 `1.2` 於 staging 執行實測。
  - **失敗回滾策略**：於 Supabase SQL Editor 執行 migration 末尾附帶的 Rollback SQL 區塊即可無損還原。

- [x] **1.2 建立雙真實身份 Supabase RLS/RPC 整合驗證腳本與 Staging Release 門禁**
  - **依賴 (Depends on)**：`1.1`
  - **目標檔案**：`scripts/verifyChallengeRlsRpc.mjs`（新建）
  - **實作摘要**：使用 `@supabase/supabase-js` 依序以 Challenger、Opponent、Non-Participant 三組測試帳號登入 staging Supabase（透過環境變數讀取 URL、Anon Key 與三組測試帳號；本地開發缺環境變數時明確輸出跳過原因，**但傳入 `--require-staging` 或於 Release/Staging CI 門禁執行時，缺憑證或任一角色跳過必回傳非零 exit code**）：驗證 Opponent 可讀挑戰 `banks` 與 `questions`、Non-Participant 讀不到；驗證 Challenger 與 Opponent 直連 `PATCH /rest/v1/challenges` 竄改分數/`winner_id`/`current_turn`/終態被拒絕（403/`42501`）且資料列不變；驗證分數邊界 `0` 與 `10000` 接受、`-1` 與 `10001` 拒絕且列不變；驗證兩回合 `submit_challenge_score` 完整閉環、同分重放冪等對帳成功、異分重送拒絕與非當前回合者交分被拒。
  - **Zero Orphan APIs 消費端配對**：直接調用 `public.banks`、`public.questions`、`public.challenges` 與 `submit_challenge_score` RPC，並作為 Staging/Release 部署前必過驗收腳本。
  - **DoD**：腳本覆蓋 3 種真實身份、直連 `PATCH` 拒絕、分數邊界與同分重放，結束後自動清理測試建立之臨時挑戰列。
  - **自動化驗證**：`node --check scripts/verifyChallengeRlsRpc.mjs`（無環境變數）；連線 staging 時執行 `node scripts/verifyChallengeRlsRpc.mjs --require-staging`。
  - **失敗回滾策略**：刪除 `scripts/verifyChallengeRlsRpc.mjs` 並清理臨時測試挑戰列。

---

## Group 2: 挑戰賽 Service / Hook / 狀態持久化閉環 (`[P0-03]`, `[P1-04]`, `[P2-04]`)

- [x] **2.1 擴充 `SavedQuizProgress` 完賽待交分狀態、接通挑戰結算回調並修正 `useChallenges.pendingCount`**
  - **依賴 (Depends on)**：`1.1`
  - **目標檔案**：`types/battleTypes.ts`、`hooks/useQuizEngine.ts`、`hooks/useChallenges.ts`、`services/challenges.ts`
  - **實作摘要**：
    1. `types/battleTypes.ts:368-380`：`SavedQuizProgress` 新增 `challengeId?: string`、`isFinished?: boolean`、`challengeSubmitStatus?: 'idle' | 'submitting' | 'submitted' | 'failed'`。
    2. `hooks/useQuizEngine.ts`：`saveQuizSession` 持久化 `challengeId`、`isFinished` 與 `challengeSubmitStatus`（挑戰完賽在 `challengeSubmitStatus === 'submitted'` 前保留快照，成功送出後才 `clearQuizSession()`；非挑戰模式維持完賽即清除）；`restoreSession` 還原 `challengeId`，若 `mode === 'challenge' && isFinished && challengeId` 直接還原為 `isFinished: true` 進入 `QuizResult` 待重試狀態（不重複累加統計）；新增可選 `onChallengeComplete?: (challengeId: string, score: number) => Promise<boolean>`、獨立 `inFlightChallengeSubmitRef` 與 `quizSessionId` stale 守衛；階段 A（學習統計）與階段 B（挑戰交分）採獨立 `try/catch` 隔離，將 reject 或 `false` 正規化為 `'failed'`，並由 `retryChallengeSubmission()` 僅重打階段 B。
    3. `hooks/useChallenges.ts`：擴充簽名為 `useChallenges(isAuthenticated: boolean, currentUserId?: string)`，`pendingCount` 改為過濾 `c.status === 'pending' && (!currentUserId || c.opponentId === currentUserId)`（標註 `// ponytail: 移除 !currentUserId 降級分支，當所有呼叫端均傳入 currentUserId 後清理`），並新增 `createChallenge(opponentId, bankId)`。
    4. `services/challenges.ts`：`sendChallenge` 拒絕 `opponentId === user.id`（回傳 `null`）；L163 `rows.length === 0` 時直接 `return []`，避免空陣列 `.in('id', [])` 請求；保留 `submitChallengeScore` 失敗時 `throw` 契約。
  - **Zero Orphan APIs 消費端配對**：`challengeSubmitStatus`、`retryChallengeSubmission`、`onChallengeComplete`、`currentUserId`、`createChallenge` 將於任務 `3.1` 與 `4.1` 由 `AppSessionContainer`、`Social`、`ChallengeModal` 與 `QuizResult` 全數消費。
  - **DoD**：重整不丟 `challengeId` 與完賽待交分成績、`inFlight` 防連點、`throw` 不卡死 `'submitting'`、`pendingCount` 不含自己發起的挑戰、重試交分不重複記帳學習統計。
  - **自動化驗證**：`npx tsc --noEmit` 與任務 `2.2` 單元測試。
  - **失敗回滾策略**：還原 `types/battleTypes.ts`、`hooks/useQuizEngine.ts`、`hooks/useChallenges.ts`、`services/challenges.ts` 修改。

- [x] **2.2 新增挑戰生命週期、重整恢復與並發守衛負向回歸單元測試**
  - **依賴 (Depends on)**：`2.1`
  - **目標檔案**：`src/__tests__/challengeLifecycleClosure.test.ts`（新建）
  - **實作摘要**：新增非空洞回歸測試，覆蓋：(a) `saveQuizSession` → `restoreSession` 保留 `mode: 'challenge'`、`challengeId` 與 `isFinished: true` 待重試狀態且不重複累加統計；(b) `onChallengeComplete` reject (500) 時正規化為 `'failed'`、無 Unhandled Rejection、階段 A 失敗不阻斷階段 B；(c) 連點 `retryChallengeSubmission()` 僅發出 1 次 RPC、跨局切換忽略 stale 回調，重試成功後清除 session 且僅執行 1 次 `recordStudySession`；(d) `sendChallenge` 拒絕自我挑戰、`useChallenges(true, 'user-a')` 中 `user-a` 發起的 `pending` 挑戰不計入 `pendingCount`。
  - **Zero Orphan APIs 消費端配對**：驗證任務 `2.1` 新增公開 API。
  - **DoD**：測試不讀取私有 `_` 屬性、皆具正/負向對照且於未修前必敗。
  - **自動化驗證**：`npm test -- --run src/__tests__/challengeLifecycleClosure.test.ts`。
  - **失敗回滾策略**：移除或修正該測試檔。

---

## Group 3: 挑戰賽前端 UI 閉環與假 UUID 死口清理 (`[P0-03]`, `[P1-05]`)

- [x] **3.1 接通 `AppSessionContainer` 單一 `useChallenges` → `QuizResult`/`Social`、未交分離開警示、移除假 UUID 並修正 `ChallengeList`**
  - **依賴 (Depends on)**：`2.1`
  - **目標檔案**：`components/AppSessionContainer.tsx`、`components/AppContent.tsx`、`contexts/QuizContext.tsx`、`components/QuizResult.tsx`、`components/Social.tsx`、`components/ChallengeList.tsx`
  - **實作摘要**：
    1. 移除 `AppSessionContainer.tsx:222-229`、`AppContent.tsx:88`、`contexts/QuizContext.tsx:4, 13` 中 `startQuizByBank` 的 `mode: 'challenge' | 'normal'` 參數與 `crypto.randomUUID()` 假挑戰分支，收斂為 `(bankId: string) => Promise<void>`。
    2. `AppSessionContainer.tsx` 作為唯一實例化擁有者呼叫 `useChallenges(!!user, user?.id)`，將 `submitScore` 包裝為 `onChallengeComplete` 傳入 `useQuizEngine`，並將 `challengeId`、`challengeSubmitStatus`、`onRetryChallengeSubmit`、`onReturnToSocial` 與 `challengesState` 傳至 `AppContent` → `QuizResult` / `Social`。
    3. `components/AppContent.tsx`：挑戰局處於 `isFinished && challengeSubmitStatus !== 'submitted'` 時，於 `onRestart` / `onHome` / `handleHeaderNavigate` 離開前透過 `confirmDialog` 警示未交分風險。
    4. `components/QuizResult.tsx`：新增可選挑戰 props，於 `mode === 'challenge'` 顯示提交狀態（提交中／已送出／失敗重試按鈕）與「返回好友挑戰」按鈕，並防護 `totalQuestions === 0` 除零。
    5. `components/Social.tsx:30-37`：移除獨立 `useChallenges` 呼叫，改為消費 `AppContent` 傳入的單一 `useChallenges` 實例。
    6. `components/ChallengeList.tsx:116-123`：左欄標籤固定為 `'你'`（對應當前使用者分數），右欄固定為 `opponentName || '對手'`（對應對方分數）。
  - **Zero Orphan APIs 消費端配對**：完整消費 `2.1` 產出的 `onChallengeComplete`、`challengeSubmitStatus`、`retryChallengeSubmission`、`createChallenge` 與單一 `useChallenges` 實例。
  - **DoD**：無任何假 UUID 挑戰入口；`useChallenges` 全站僅單一實例；挑戰結束自動送分、未交分離開前有警示、失敗可重試；對手視角 `ChallengeList` 分數與名稱完全對齊。
  - **自動化驗證**：`npx tsc --noEmit` 與任務 `3.2` 測試。
  - **失敗回滾策略**：還原上述 6 個檔案至修改前狀態。

- [x] **3.2 新增 `ChallengeList` 視角與 `QuizResult` 挑戰結算／重試 UI 測試**
  - **依賴 (Depends on)**：`3.1`
  - **目標檔案**：`src/__tests__/challengeUiClosure.test.tsx`（新建）
  - **實作摘要**：測試：(a) 被挑戰者視角下 `ChallengeList` 左欄 `'你'` 顯示 `opponentScore`、右欄顯示 `challengerName` 與 `challengerScore`；(b) `QuizResult` 在 `challengeSubmitStatus === 'failed'` 顯示重試按鈕並於點擊時觸發 `onRetryChallengeSubmit`，在 `'submitted'` 顯示完成提示與返回好友挑戰按鈕。
  - **Zero Orphan APIs 消費端配對**：直接驗證 `3.1` 前端元件公開行為。
  - **DoD**：使用真實 DOM/Testing Library 斷言，含成功與失敗對照路徑。
  - **自動化驗證**：`npm test -- --run src/__tests__/challengeUiClosure.test.tsx`。
  - **失敗回滾策略**：移除該測試檔。

---

## Group 4: 跨層邊界違規收斂 (`[P1-10]`)

- [x] **4.1 收斂 `Login.tsx`（透過 `AuthContext`）與 `ChallengeModal.tsx`（透過 `Social` Props 與 `useChallenges`）**
  - **依賴 (Depends on)**：`2.1`
  - **目標檔案**：`contexts/AuthContext.tsx`、`components/Login.tsx`、`hooks/useChallenges.ts`、`components/Social.tsx`、`components/ChallengeModal.tsx`、`src/__tests__/guestModeExit.test.tsx`
  - **實作摘要**：
    1. `AuthContext.tsx` 擴充暴露 `signInWithPassword` 與 `signUp`；`Login.tsx` 移除 `import { supabase }` 改由 `useAuth()` 呼叫；同步更新 `guestModeExit.test.tsx` 的 `useAuth` mock（若需）。
    2. `Social.tsx` 將已載入且過濾 `status === 'accepted'` 的 `friends` 陣列與來自單一 `useChallenges` 實例的 `createChallenge(opponentId, bankId)` 透過 props 傳入 `ChallengeModal.tsx`（YAGNI：不另建 `useSocialFriends`）；重構 `ChallengeModal.tsx` 移除 `services/challenges` 與 `services/socialService` 直接匯入、過濾自己帳號選項、禁用 `questionCount === 0` 的空題庫，並在 `onCreateChallenge` 失敗或回傳 `null` 時顯示 Toast 錯誤提示。
  - **Zero Orphan APIs 消費端配對**：`AuthContext.signInWithPassword/signUp` 由 `Login.tsx` 消費；`useChallenges.createChallenge` 與 `Social.friends` 由 `ChallengeModal.tsx` 消費。
  - **DoD**：`Login.tsx` 零 `supabase` 匯入；`ChallengeModal.tsx` 零 `services/challenges` 或 `services/socialService` 匯入、禁止自我挑戰與 0 題題庫；失敗有明確使用者回饋。
  - **自動化驗證**：`npx tsc --noEmit`、`npm test -- --run src/__tests__/guestModeExit.test.tsx`。
  - **失敗回滾策略**：還原上述檔案修改。

- [x] **4.2 抽離 `useCloudSessionSync` 與 `useUserSettings` 收斂 `AppSessionContainer.tsx` 與 `QuizCard.tsx`**
  - **依賴 (Depends on)**：`3.1`
  - **目標檔案**：`hooks/useCloudSessionSync.ts`（新建）、`hooks/useUserSettings.ts`（新建）、`hooks/useBankManager.ts`、`components/AppSessionContainer.tsx`、`components/QuizCard.tsx`
  - **實作摘要**：
    1. 建立 `hooks/useCloudSessionSync.ts` 承接 `AppSessionContainer.tsx:140-185` 的 `hydrateCloudSpacedRepetition`、`retryDirtySpacedRepetition`、`syncLocalPracticeSessions`（100% 保留 Phase 1 `expectedUserId`、`isCancelled` 與 `.catch` 守衛）。
    2. 建立 `hooks/useUserSettings.ts` 封裝 `getUserSettings`（內部呼叫 `storageModule.getUserSettings` 以保持既有測試 spy 相容）與 `saveGameMode`。
    3. `hooks/useBankManager.ts` 暴露 `clearAllBanks`（包裝 `nukeAllBanks`）；`AppSessionContainer.tsx` 移除對 `services/storage` 與 `services/cloudStorage` 的直接匯入；`QuizCard.tsx:328` 改由 `useUserSettings` 取得設定。
  - **Zero Orphan APIs 消費端配對**：`useCloudSessionSync` 與 `clearAllBanks` 由 `AppSessionContainer.tsx` 消費；`useUserSettings` 由 `QuizCard.tsx` 與 `AppSessionContainer.tsx` 消費。
  - **DoD**：`AppSessionContainer.tsx` 與 `QuizCard.tsx` 零直接匯入 `services/storage` / `services/cloudStorage`；既有 `crossAccountIsolation`、`autoAdvance`、`quizAudio` 測試全數相容通過。
  - **自動化驗證**：`npx tsc --noEmit`、`npm test -- --run src/__tests__/crossAccountIsolation.test.tsx src/__tests__/autoAdvance.test.tsx src/__tests__/quizAudio.test.tsx`。
  - **失敗回滾策略**：還原元件與 `useBankManager.ts` 並移除兩個新 hook。

- [x] **4.3 收斂 `KnowledgeGraphWorkspace.tsx` 直接 `localStorage` 存取與修正 1000ms `URL.revokeObjectURL` 多計時器清理**
  - **依賴 (Depends on)**：無（可與 `4.1`/`4.2` 並行）
  - **目標檔案**：`services/graphStorage.ts`、`hooks/useGraphStorage.ts`、`components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx`
  - **實作摘要**：
    1. `services/graphStorage.ts:5` 改用 `STORAGE_KEYS.GRAPHS`（來自 `services/storage.ts`），新增 `getRawGraphsBackup(): string` 與 `clearAllGraphsStorage(): void` 並透過 `useGraphStorage` 暴露。
    2. `KnowledgeGraphWorkspace.tsx:269, 284` 移除 `localStorage.getItem` / `localStorage.removeItem`，改呼叫 `useGraphStorage` 的 helper。
    3. `KnowledgeGraphWorkspace.tsx:276` 將同步 `URL.revokeObjectURL(url)` 改為 `setTimeout(() => URL.revokeObjectURL(url), 1000)`，並以 `useRef<Set<ReturnType<typeof setTimeout>>>(new Set())` 追蹤所有排程中的 timer（執行完自 Set 移除），於元件 unmount 時迴圈執行 `clearTimeout` 防止連點洩漏。
  - **Zero Orphan APIs 消費端配對**：`getRawGraphsBackup` 與 `clearAllGraphsStorage` 由 `useGraphStorage` → `KnowledgeGraphWorkspace.tsx` 消費。
  - **DoD**：`KnowledgeGraphWorkspace.tsx` 零 `localStorage` 直觸；Blob URL 採 1000ms 延遲釋放且連點多次 unmount 時零 timer 洩漏。
  - **自動化驗證**：`npx tsc --noEmit`、`npm test -- --run src/__tests__/graphStorage.test.ts`。
  - **失敗回滾策略**：還原上述 3 個檔案。

- [x] **4.4 新增跨層重構回歸測試**
  - **依賴 (Depends on)**：`4.1`, `4.2`, `4.3`
  - **目標檔案**：`src/__tests__/crossLayerCompliance.test.tsx`（新建）
  - **實作摘要**：測試：(a) `ChallengeModal` 透過 `onCreateChallenge` prop 建立挑戰失敗（回傳 `null`）時觸發錯誤提示，且禁止選擇 0 題空題庫；(b) `KnowledgeGraphWorkspace` 連續點擊多次備份下載使用 `setTimeout(..., 1000)` 延遲釋放 `URL.revokeObjectURL` 並於 unmount 時清除全部 timer（`vi.getTimerCount() === 0`）；(c) 確認 `Login` 呼叫 `AuthContext` 方法登入。
  - **Zero Orphan APIs 消費端配對**：驗證 `4.1`–`4.3` 新增／重構的跨層介面。
  - **DoD**：使用假計時器驗證 1000ms 延遲與連點 unmount 清理，無空洞斷言。
  - **自動化驗證**：`npm test -- --run src/__tests__/crossLayerCompliance.test.tsx`。
  - **失敗回滾策略**：移除該測試檔。

---

## Group 5: 假綠燈安全 E2E 與核心單元測試重寫 (`[P1-11]`, `[P2-04]`, `[P2-07]`)

- [x] **5.1 重寫 `e2e/security_audit.spec.ts` 與 `e2e/security_hardening.spec.ts` 消滅假綠燈**
  - **依賴 (Depends on)**：`3.1`, `4.1`
  - **目標檔案**：`e2e/security_audit.spec.ts`、`e2e/security_hardening.spec.ts`
  - **實作摘要**：
    1. `e2e/security_audit.spec.ts`：移除對 Vite 相對路徑 `/rest/v1/study_sessions` 與 `index.html` 的假綠燈斷言及 L60-67 空殼；Supabase REST RLS 測試讀取 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`，未設定時明確呼叫 `test.skip()`；保留真實前端 XSS／儲存隔離驗證。
    2. `e2e/security_hardening.spec.ts`：Test 1 驗證連點僅提交一次且模擬錯誤後鎖釋放；Test 2 移除硬編碼 project ref（`sb-aotvcbfrgsxibemsogoh-auth-token`），明確攔截 `**/auth/v1/user`、`**/rest/v1/challenges*`、`**/rest/v1/banks*`、`**/rest/v1/questions*`、`**/rest/v1/profiles*` 5 條路由與 `**/rpc/submit_challenge_score` (500)，真實走完挑戰或觸發送分，驗證 RPC 請求確實送出、無 `from('challenges').update` fallback 且顯示重試/錯誤 UI；**完整保留 Test 3「戰鬥狀態寫入競態與簽名檢測」**；Test 4 移除 `if (isVisible)` 跳過漏洞並斷言登出後回到 Login 且清除 `mindspark_` 鍵；**新增 Test 5** 驗證真實 `UserSettings` 欄位（`autoAdvanceOnCorrect`、`restBreakInterval`）無效值清洗防護。
  - **Zero Orphan APIs 消費端配對**：不適用（測試重寫）。
  - **DoD**：兩支 E2E 檔零假綠燈、零空殼測試、零 `if (isVisible)` 條件跳過，且 Test 3 戰鬥簽名保護不退化。
  - **自動化驗證**：`npx playwright test e2e/security_audit.spec.ts e2e/security_hardening.spec.ts`（或專案既有 Chromium 啟動方式）。
  - **失敗回滾策略**：還原兩支 E2E 測試檔。

- [x] **5.2 修復 `useBattleSystem.test.ts`、`e2e/battle-flow.spec.ts`、`autoAdvance.test.tsx`、`quizAudio.test.tsx` 與 `social.smoke.test.ts`**
  - **依賴 (Depends on)**：`2.1`, `4.2`
  - **目標檔案**：`src/__tests__/useBattleSystem.test.ts`、`e2e/battle-flow.spec.ts`、`src/__tests__/autoAdvance.test.tsx`、`src/__tests__/quizAudio.test.tsx`、`src/__tests__/social.smoke.test.ts`
  - **實作摘要**：
    1. `useBattleSystem.test.ts`：L113-134 補上 5 連擊技能觸發事件斷言；L136-150 移除重複 `expect(streak).toBe(6)` 改驗證未觸發技能事件；L168-189 合併或重寫為先播種非零 `streak`/`questionsAnswered`/`monsterHp` 後再測 `startBattle()` 重置。
    2. `e2e/battle-flow.spec.ts:53`：改清除正確鍵 `'mindspark_battle_state_v2_sig'`。
    3. `autoAdvance.test.tsx:40` 與 `quizAudio.test.tsx:53`：移除過時 V1 `error: undefined` 並補 `resumeBattle: vi.fn()`。
    4. `social.smoke.test.ts:68-90`：RPC mock 補齊 `status = 'active'` 檢查、`current_turn` 輪轉與完賽設 `NULL`（維持 `.update().eq().then()` mock 相容）。
  - **Zero Orphan APIs 消費端配對**：不適用（測試修復）。
  - **DoD**：無重複斷言、無未播種重置測試、無過時 V1 mock 欄位、簽名 key 與生產一致。
  - **自動化驗證**：`npm test -- --run src/__tests__/useBattleSystem.test.ts src/__tests__/autoAdvance.test.tsx src/__tests__/quizAudio.test.tsx src/__tests__/social.smoke.test.ts`。
  - **失敗回滾策略**：逐檔還原對應測試修改。

---

## Group 6: 過期墊片、死代碼、死成就與孤兒資產清理 (`[P2-05]`, `[P2-06]`, `[P3-01]`, `[P3-02]`, `[P3-03]`)

- [x] **6.1 移除 KG V2 `fontWeight` 與 `bgOpacity` 過期雙寫並保留舊檔單向讀取遷移**
  - **依賴 (Depends on)**：`4.3`
  - **目標檔案**：`components/KnowledgeGraph/NodeEditPanel.tsx`、`components/KnowledgeGraph/ConceptNode.tsx`、`components/KnowledgeGraph/StickyNoteNode.tsx`、`components/KnowledgeGraph/graphUtils.ts`、`components/KnowledgeGraph/GraphEditor.tsx`、`components/KnowledgeGraph/GraphToolbar.tsx`、`hooks/useGraphStorage.ts`、`types/graphTypes.ts`、`services/graphStorage.ts`、`src/__tests__/graphStorage.test.ts`
  - **實作摘要**：
    1. 停止 `NodeEditPanel.tsx:266-268` 雙寫 `fontWeight`，移除 `types/graphTypes.ts:55`、`ConceptNode.tsx:46`、`StickyNoteNode.tsx:10`、`graphUtils.ts:56, 253` 之 `fontWeight` 殘留；於 `services/graphStorage.ts:395` `normalizeGraphNode()` 加入一次性舊資料遷移（`rawData.bold === undefined && rawData.fontWeight === 'bold'` → `bold: true`），**不輸出 `fontWeight`**。
    2. 停止 `useGraphStorage.ts:74` 與 `GraphEditor.tsx:181` 雙寫 `bgOpacity`（統一使用 `backgroundOpacity`），移除 `types/graphTypes.ts:86, 110`（含 `DEFAULT_VIEW_STATE.bgOpacity`）與 `ConceptNode.tsx:20, 43` 的 `bgOpacity` 殘留；`services/graphStorage.ts:372-379` `normalizeViewState()` **不再回傳 `bgOpacity`**，保留 L337 舊檔讀取遷移並於 `migrated` 旗標納入 `rawViewState.bgOpacity !== undefined` 與節點含 `fontWeight !== undefined` 之偵測；同步更新 `src/__tests__/graphStorage.test.ts:339, 356` 斷言 `migrated.backgroundOpacity === 'solid'`、`migrated.viewState.bgOpacity === undefined` 及序列化寫回 `localStorage` 不含 `fontWeight` 與 `viewState.bgOpacity`。
  - **Zero Orphan APIs 消費端配對**：`bold` 與 `backgroundOpacity` 由所有圖譜元件與測試消費。
  - **DoD**：全倉不再寫入 `fontWeight` 或 `bgOpacity`，舊格式載入仍無損遷移為 `bold` / `backgroundOpacity`。
  - **自動化驗證**：`npx tsc --noEmit`、`npm test -- --run src/__tests__/graphStorage.test.ts`。
  - **失敗回滾策略**：還原上述檔案修改。

- [x] **6.2 清理已畢業 Feature Flag `betaFeatures` 殘留**
  - **依賴 (Depends on)**：無
  - **目標檔案**：`types/battleTypes.ts`、`components/AppHeader.tsx`、`src/__tests__/betaFeatureToggle.test.ts`（刪除）、`e2e/knowledge-graph.spec.ts`（僅移除 L11-16 `betaFeatures` seed）
  - **實作摘要**：移除 `UserSettings.betaFeatures` 型別定義、簡化 `AppHeader.tsx:28-30, 64` 直接使用 `BASE_NAV_ITEMS`、刪除 `betaFeatureToggle.test.ts`、移除 `e2e/knowledge-graph.spec.ts:11-16` 的 `betaFeatures` seed。
  - **Zero Orphan APIs 消費端配對**：無新增 API（純清理）。
  - **DoD**：全倉 `.ts/.tsx` 對 `betaFeatures` 0 引用（僅保留歷史 docs/archive）。
  - **自動化驗證**：`npx tsc --noEmit`、`npm test -- --run`。
  - **失敗回滾策略**：還原上述檔案與 `betaFeatureToggle.test.ts`。

- [x] **6.3 清理 6 個 Knip 漏抓孤兒函式、11 個未用 Enum 別名、死 Storage Key、死 CSS 與空殼測試**
  - **依賴 (Depends on)**：`6.1`
  - **目標檔案**：`components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx`、`components/KnowledgeGraph/GraphNotesPanel.tsx`、`utils/graphColorHelper.ts`、`utils/questionIdentity.ts`、`services/graphStorage.ts`、`types/graphTypes.ts`、`services/storage.ts`、`index.css`、`src/__tests__/graphStorage.test.ts`、`src/__tests__/graphColorHelper.test.ts`、`src/__tests__/questionIdentity.test.ts`、`src/__tests__/setup.test.ts`（刪除）
  - **實作摘要**：
    1. 移除 6 個零生產呼叫函式：`translateGraphWarning`、`renameNoteKey`（同步清理 `graphStorage.test.ts:649-671`）、`resetClassicNodeColors`（同步清理 `graphColorHelper.test.ts:3, 9-21`）、`mergeImportedQuestions` & `analyzeImportQuestions`（同步清理 `questionIdentity.test.ts:5, 7, 40, 57, 80`）、`getGraphById`（同步清理 `graphStorage.test.ts:4, 236-243, 605, 636-637`）。
    2. 移除 `types/graphTypes.ts:145-169` 的 11 個未使用 `GraphErrorCode` 別名、`services/storage.ts:20` 的 `SOUND_SETTINGS`、`index.css:21, 23, 28, 30` 的 4 個零引用 `@theme` token、刪除 `src/__tests__/setup.test.ts`。
  - **Zero Orphan APIs 消費端配對**：純清理任務。
  - **DoD**：`npx -y knip --reporter compact` 0 報錯且對應測試全數通過。
  - **自動化驗證**：`npx tsc --noEmit`、`npx -y knip --reporter compact`、`npm test -- --run`。
  - **失敗回滾策略**：還原對應檔案與測試案例。

- [x] **6.4 依決策精簡 21 個未實作死成就並更新 `achievementPruning.test.tsx`**
  - **依賴 (Depends on)**：無
  - **目標檔案**：`constants/achievements.ts`、`src/__tests__/achievementPruning.test.tsx`
  - **實作摘要**：將 `constants/achievements.ts` 精簡為僅含 4 個已實作核心成就（`perfect_score`, `first_question`, `night_owl`, `early_bird`），保留 `IMPLEMENTED_ACHIEVEMENT_IDS`；更新 `src/__tests__/achievementPruning.test.tsx` 為在 `localStorage` 播種過時／無效成就 ID（如 `'ten_questions'`, `'first_boss_kill'`）並驗證 UI 僅渲染與計算 4 個合法成就。
  - **Zero Orphan APIs 消費端配對**：`ACHIEVEMENTS` 與 `IMPLEMENTED_ACHIEVEMENT_IDS` 由 `AchievementsCard`、`AchievementsModal`、`achievementTrackerAlignment.test.ts` 消費。
  - **DoD**：`ACHIEVEMENTS.length === 4`、`achievementTrackerAlignment.test.ts` 與 `achievementPruning.test.tsx` 全綠。
  - **自動化驗證**：`npm test -- --run src/__tests__/achievementPruning.test.tsx src/__tests__/achievementTrackerAlignment.test.ts`。
  - **失敗回滾策略**：還原 `constants/achievements.ts` 與 `src/__tests__/achievementPruning.test.tsx`。

- [x] **6.5 搬移 `public/battle/hero.png` 至 `e2e/fixtures/` 並刪除 `public/` 孤兒資產**
  - **依賴 (Depends on)**：`6.2`
  - **目標檔案**：`e2e/fixtures/hero.png`（新建／搬移）、`e2e/knowledge-graph.spec.ts`、`scripts/validateBattleAssets.ts`、`public/battle/hero.png`（刪除）、`public/generated-monster-demo.svg`（刪除）、`public/sounds/attack_fireball.mp3`（刪除）
  - **實作摘要**：建立 `e2e/fixtures/` 並搬移 `public/battle/hero.png` → `e2e/fixtures/hero.png`；更新 `e2e/knowledge-graph.spec.ts:75` `setInputFiles` 路徑為 `'e2e/fixtures/hero.png'`；移除 `scripts/validateBattleAssets.ts:38` 的 `'/battle/hero.png'` 忽略名單；刪除 `public/generated-monster-demo.svg` 與 `public/sounds/attack_fireball.mp3`。
  - **Zero Orphan APIs 消費端配對**：`e2e/fixtures/hero.png` 由 `e2e/knowledge-graph.spec.ts:75` 消費。
  - **DoD**：`public/` 零孤兒資產且 `validateBattleAssets.ts` 無白名單例外直接通過。
  - **自動化驗證**：`npx tsx scripts/validateBattleAssets.ts`、`npm run build`。
  - **失敗回滾策略**：將 `hero.png` 搬回 `public/battle/` 並還原 `e2e/knowledge-graph.spec.ts`、`validateBattleAssets.ts` 與兩個刪除檔。

---

## Group 7: 最終全量收斂驗證與文件同步（DoD Gate）

- [x] **7.1 執行全量自動化門禁與 Staging 雙身份驗證**
  - **依賴 (Depends on)**：`1.1`–`6.5` 全部完成
  - **目標檔案**：全專案
  - **自動化驗證指令**：
    - `npx tsc --noEmit`（0 錯誤）
    - `npm test -- --run`（全量單元測試通過）
    - `npx -y knip --reporter compact`（0 孤兒報錯）
    - `npx tsx scripts/validateBattleAssets.ts`（通過）
    - `npm run build`（Exit Code 0）
    - `npx playwright test e2e/security_audit.spec.ts e2e/security_hardening.spec.ts e2e/battle-flow.spec.ts`
    - Staging / Release 必過門禁：`node scripts/verifyChallengeRlsRpc.mjs --require-staging`（缺憑證或任一角色跳過必非零失敗）
  - **DoD**：以上指令全部綠燈通過，且無任何新增孤兒 API。
  - **失敗回滾策略**：依失敗項目定位回對應微任務修正或回滾。

- [x] **7.2 同步更新專案文件、記憶與 OpenSpec 任務勾選狀態**
  - **依賴 (Depends on)**：`7.1`
  - **目標檔案**：`docs/DEVELOPMENT_LOG.md`、`MEMORY.md`、`CHECKLIST.md`、`openspec/changes/challenge-closure-and-test-hygiene/tasks.md`
  - **實作摘要**：記錄 Phase 2 完成摘要、更新 `MEMORY.md` 事實與風險狀態、將本 `tasks.md` 所有已完成項目標記為 `[x]`。
  - **DoD**：符合 `AGENTS.md` Rule 2、Rule 10、Rule 11。
  - **自動化驗證**：`openspec validate challenge-closure-and-test-hygiene --strict`。
  - **失敗回滾策略**：還原文件更新。

---

## Design ↔ Tasks 雙向覆蓋核查表

| Design 決策 | 涵蓋範圍 | 對應 Tasks | 狀態 |
|---|---|---|---|
| **D1** | `[P0-03]` Supabase `banks`/`questions` 參與者唯讀 RLS + 強化 `submit_challenge_score` RPC + Rollback SQL + 雙身份驗證 | `1.1`, `1.2` | 100% 覆蓋 |
| **D2** | `[P0-03]` + `[P1-04]` + `[P1-05]` + `[P2-04]` 前端挑戰結算/重試、`SavedQuizProgress.challengeId`、假 UUID 清理、`ChallengeList` 標籤、`pendingCount`、空陣列短路 | `2.1`, `2.2`, `3.1`, `3.2` | 100% 覆蓋 |
| **D3** | `[P1-10]` `Login`/`ChallengeModal`/`AppSessionContainer`/`QuizCard`/`KnowledgeGraphWorkspace` 跨層收斂 + 1000ms `revokeObjectURL` | `4.1`, `4.2`, `4.3`, `4.4` | 100% 覆蓋 |
| **D4** | `[P1-11]` + `[P2-04]` + `[P2-07]` 重寫 `security_audit` / `security_hardening` E2E、修復 `useBattleSystem.test.ts`、`battle-flow` key、V1 mock 與 `social.smoke.test.ts` | `1.2`, `5.1`, `5.2` | 100% 覆蓋 |
| **D5** | `[P2-05]` 移除 KG V2 `fontWeight` / `bgOpacity` 雙寫並保留 `graphStorage.ts` 單向遷移 + 對齊測試 | `6.1` | 100% 覆蓋 |
| **D6** | `[P2-06]` + `[P3-01]` + `[P3-02]` 清理 `betaFeatures`、6 孤兒函式、11 Enum 別名、死 Key、4 CSS token、空測試、21 死成就 | `6.2`, `6.3`, `6.4` | 100% 覆蓋 |
| **D7** | `[P3-03]` 搬移 `hero.png` 至 `e2e/fixtures/` 並刪除 `public/` 孤兒資產 | `6.5` | 100% 覆蓋 |
| **D8** | 決策延後 `e2e/knowledge-graph.spec.ts` 47 處 `waitForTimeout`（僅改 `betaFeatures` seed 與 `hero.png` 路徑） | `6.2`, `6.5`（範圍鎖定） | 100% 覆蓋 |

## Phase 2 缺陷 ID ↔ Tasks 覆蓋核查表

| 缺陷 ID | `[P0-03]` | `[P1-04]` | `[P1-05]` | `[P1-10]` | `[P1-11]` | `[P2-04]` | `[P2-05]` | `[P2-06]` | `[P2-07]` | `[P3-01]` | `[P3-02]` | `[P3-03]` |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **對應 Tasks** | `1.1, 1.2, 2.1, 2.2, 3.1, 3.2` | `2.1, 2.2` | `3.1, 3.2` | `4.1, 4.2, 4.3, 4.4` | `5.1, 5.2` | `2.1, 2.2, 3.1, 5.2` | `6.1` | `6.2` | `5.2, 6.2(範圍鎖定)` | `6.3` | `6.3, 6.4` | `6.5` |
