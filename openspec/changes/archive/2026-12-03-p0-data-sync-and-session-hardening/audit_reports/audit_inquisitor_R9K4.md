# 獨立紅隊法醫級實證審計報告 (`p0-data-sync-and-session-hardening`)

- **審計角色**：Project Inquisitor / 首席紅隊獵殺官（第二位完全獨立審計員）
- **審計標的**：`openspec/changes/p0-data-sync-and-session-hardening/` 與當前 Git 工作樹
- **審計時間**：2026-12-03
- **審計裁決**：🔴 **BLOCKED**（發現 **7** 項具可複現實證之程式碼與契約 Blocker、**3** 項偽綠燈測試缺陷與 **1** 處不可達死碼）

---

## 一、全量基線驗證與隔離 PoC 實證總覽

> 全數命令均於 100% 唯讀狀態下實跑完整全量（未使用子集或 `--collect-only`），隔離 PoC 執行於對話暫存沙盒（零污染工作樹與正式 `mindspark_*` / 線上 Supabase 資料）。

| 驗證項目 | 執行命令 | 結果 | 客觀數據與觀察 |
|---|---|---|---|
| TypeScript 型別檢查 | `npx tsc --noEmit` | ✅ Exit 0 | 0 型別錯誤；本次 `git diff` 業務與測試檔新增 `any` 數為 0 |
| OpenSpec 嚴格驗證 | `openspec validate p0-data-sync-and-session-hardening --strict` | ✅ Exit 0 | `Change 'p0-data-sync-and-session-hardening' is valid` |
| 死碼與未使用匯出檢查 | `npx -y knip --reporter compact` | ✅ Exit 0 | 0 未使用檔案／匯出（註：函式內部不可達分支如 `cloudRepo.ts:198-200` 無法由 knip 偵測） |
| 生產環境建置 | `npm run build` | ✅ Exit 0 | Vite v6.4.2，3180 modules transformed，14.24s 完成 |
| Vitest 全量單元測試 | `npm test -- --run` | ⚠️ 75/75 檔、562/562 項通過 | **全綠燈底下隱藏 3 處偽綠燈測試**（詳見 §三） |
| 隔離紅隊 PoC 複現 | 隔離 Vitest config + 6 項實證探針 | 🔴 6/6 項成功證偽 | 輸出 `PROOF_1` ～ `PROOF_6` 客觀實證（詳見 §二） |

---

## 二、Blockers 清單（Code & Test Observations === Blockers）

### [BLK-01] `AppSessionContainer` 登入同步 `useEffect` 依賴非穩定物件，首次 Re-render 即提前中止 SM-2 Hydrate 與分階段同步通知
- **嚴重度**：P0（功能失效／SM-2 跨機恢復與離線重試在真實 UI 生命週期中被靜默中止）
- **違反規格**：`spaced-due-review`（Cloud spaced repetition hydration and offline retry on login）、`practice-session-storage`（Login triggers practice session sync）
- **精確位置**：
  - [AppSessionContainer.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppSessionContainer.tsx#L107-L176)（`L134-L176` `useEffect` 與 `L176` `[chunkedPractice, toast, user]`）
  - [useChunkedPractice.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useChunkedPractice.ts#L99-L116) 與 [useChunkedPractice.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useChunkedPractice.ts#L444-L459)
  - [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L1272-L1358)
- **根因分析**：
  1. `useChunkedPractice` 回傳全新物件字面值（`L444-L459`），且在掛載 `useEffect`（`L114-L116`）呼叫 `loadActiveSessions()`，同步執行 `setIsLoading(true)`（`L101`）觸發 `AppSessionContainer` re-render。
  2. `AppSessionContainer` 在首次執行登入同步 `useEffect` 時將 `syncedUserIdRef.current` 設為 `user.id`（`L140`），隨即因 `chunkedPractice` 物件參考改變而於下一幀觸發該 `useEffect` 的 cleanup（`L173-L175`：`cancelled = true`）。
  3. Re-render 後重新進入 `useEffect` 命中 `if (syncedUserIdRef.current === user.id) return;`（`L139`）直接早退，不再重啟同步。
  4. 結果：仍在飛行中的 `hydrateCloudSpacedRepetition` 讀到 `isCancelled() === true`（`cloudStorage.ts:L1285`）直接放棄寫入本地 `mindspark_spaced_repetition`；`retryDirtySpacedRepetition` 被跳過（`L150`）；`syncLocalPracticeSessions().then(...)` 命中 `if (cancelled || ...)`（`L161`）不顯示同步 Toast 也不刷新 `loadActiveSessions()`。
- **隔離 PoC 實證（`PROOF_1`）**：
  - 以模擬真實網路延遲渲染 `<AppSessionContainer user={user} ... />`（`question_progress` 含 `q-cloud-1`，本地含待同步分階段練習），於 30ms re-render 後 resolve：
  - `PROOF_1_HYDRATED_SR: {}`（雲端 SM-2 未寫入本地）
  - `PROOF_1_SYNC_TOAST_SHOWN: false`（同步成功 Toast 遭取消吞掉）
- **修復指引**：將 `loadActiveSessions`（穩定 `useCallback`）或僅必要 callback 自 `useChunkedPractice` 拆出放入 `useRef` / `useMemo`，使登入同步 `useEffect` 僅依賴 `[user]`（`toast` 亦可由 ref 持有），確保 cleanup 僅於 `user` 變更或元件真正卸載時觸發。

---

### [BLK-02] `useQuizEngine` 分階段練習 `quizSessionId` 生命週期分裂：重整誤毀 V2 戰鬥進度且跨 Chunk 續練碰撞結算冪等鍵
- **嚴重度**：P0（戰鬥殘血/連擊重整歸零＋後續 Chunk 學習統計與連勝靜默漏算）
- **違反規格**：`battle-mode`（Battle state reset on chunk boundary）、`study-session-settlement`（Two-phase idempotency & streak）
- **精確位置**：
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L108-L114)（`statsSettledSessionIdsRef` / `achievementsSettledSessionIdsRef`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L400-L425)（`nextSessionId` 決定邏輯 `L422-L424`）
  - [useBattleSystem.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useBattleSystem.ts#L116-L120)
  - [QuizCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizCard.tsx#L183-L191)
- **根因分析（雙重缺陷）**：
  1. **Part A（Chunk 0 初開局→重整續練洗白 V2）**：初次開啟 Chunk 0 時 `draftState` 為 `undefined`，`useQuizEngine.ts:L422-L424` 產生隨機 `crypto.randomUUID()` 作為 `quizSessionId` 寫入 V2 快照；頁面重整後從草稿恢復 Chunk 0 時 `Boolean(draftState)` 為 `true`，`nextSessionId` 卻改用 `chunkMeta.sessionId`。兩者不等導致 `useBattleSystem.ts:L116`（`loaded?.sessionId === quizSessionId`）驗證失敗並丟棄 V2 快照，`QuizCard.tsx:L190` 呼叫 `resetForNewChunk()` 將已受損血量與連擊重置回滿血。
  2. **Part B（跨 Chunk 續練碰撞冪等鍵漏算統計）**：若同一 SPA 會話中先後以草稿恢復 Chunk 0 與 Chunk 1，兩者皆取得相同的 `quizSessionId = chunkMeta.sessionId`。Chunk 0 結算後將 `chunkMeta.sessionId` 加入 `statsSettledSessionIdsRef`；後續 Chunk 1 完賽呼叫 `settleCurrentSession` 時於 `L112` 判定已結算並直接回傳 `true`，造成 Chunk 1 學習統計、成就與 `updateStreak()` 全部漏算。
- **隔離 PoC 實證（`PROOF_2`）**：
  - `PROOF_2A_IDS: { freshSessionId: '7d7de6f5-ab5f-48e0-9d08-4f59f83910b2', resumedSessionId: 'chunk-sess-1' }`
  - `PROOF_2A_HP_AFTER_RELOAD: { damagedHp: 85, reloadedHp: 100 }`（戰鬥血量重整後被重置為 100）
  - `PROOF_2B_RECORD_STUDY_SESSION_CALLS: 1`（Chunk 0 與 Chunk 1 兩階段完賽僅寫入 1 次統計）
- **修復指引**：`chunked` 模式無論是否帶 `draftState`，`nextSessionId` 皆應統一採用含 `chunkIndex` 的穩定複合鍵 `${chunkMeta.sessionId}:${chunkMeta.chunkIndex}`；同時在 `startQuiz` 推進到新 Chunk（無 `draftState`）時正常呼叫 `clearSharedBattleV2()`，而在同 Chunk 帶 `draftState` 重整恢復時跳過 `clearSharedBattleV2()` 並沿用同一 `${chunkMeta.sessionId}:${chunkMeta.chunkIndex}`。

---

### [BLK-03] `checkIsTableMissingError` 漏判 PostgreSQL `42P01`／`does not exist`，導致 60s 熔斷器在真實缺表錯誤下完全失靈
- **嚴重度**：P0（`practice_sessions` 缺表時熔斷降級契約失效，每次操作持續打向 Supabase 並回傳 `'failed'` 與遞增 `retryCount`）
- **違反規格**：`practice-session-storage`（Circuit-breaker degraded mode preserves local cache）
- **精確位置**：
  - [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L135-L147)
  - [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L714-L716) / [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L755-L759) / [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L785-L788) / [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L811-L814) / [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L958-L961)
- **根因分析**：
  `checkIsTableMissingError` 僅檢查 `code === 'PGRST205'`、`msg` 同時含 `'practice_sessions'` 與 `'not found'`、`msg` 含 `'schema cache'`，或誤植的 `hint.toLowerCase().includes('study_sessions')`（`L145`）。PostgreSQL 缺表標準錯誤碼 `'42P01'` 與標準訊息 `'relation "practice_sessions" does not exist'` 皆會回傳 `false`，使 `saveCloudPracticeSession` 回傳 `'failed'` 而非 `'degraded'`，`cloudPracticeDegradedAt` 保持 `null`，60s 熔斷冷卻永不開啟。
- **隔離 PoC 實證（`PROOF_3`）**：
  - 以 `{ code: '42P01', message: 'relation "practice_sessions" does not exist' }` 連續呼叫兩次 `saveCloudPracticeSession`：
  - `PROOF_3_RESULTS: { res1: 'failed', res2: 'failed', upsertCalls: 2 }`（未回傳 `'degraded'` 且第 2 次未短路）
- **修復指引**：於 `checkIsTableMissingError` 補齊 `code === '42P01'`（PostgreSQL undefined_table）與 `msg.toLowerCase().includes('does not exist')`（並限制表名關聯或移除錯植的 `study_sessions` hint 比對）。

---

### [BLK-04] `CloudStorageRepository.getPracticeSessions` 忽略離線 `abandoned`/`completed` 髒資料造成狀態復活，且含不可達死碼；`syncLocalPracticeSessions` 亦漏傳本地 `abandoned`
- **嚴重度**：P0（已放棄／已完成練習復活為進行中）
- **違反規格**：`practice-session-storage`（Unilateral abandoned status is monotonic during merge；Cloud getPracticeSessions merges local dirty sessions）
- **精確位置**：
  - [cloudRepo.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudRepo.ts#L177-L204)（特別是 `L179` 與 `L198-L200` 不可達死碼）
  - [storage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/storage.ts#L207-L209)
  - [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L1047-L1085)
- **根因分析**：
  1. `cloudRepo.ts:L179` 呼叫 `getLocalPracticeSessions()`（即 `storage.ts:L207`），該函式只回傳 `status === 'active'` 的項目。因此 `dirtyLocalSessions`（`L180`）永遠不可能包含 `'abandoned'` 或 `'completed'`。這導致 `cloudRepo.ts:L198-L200`（`else { mergedMap.delete(localDirty.id); }`）成為 **100% 不可達死碼**；當使用者於離線／雲端失敗時執行 `abandonPracticeSession`（`L246-L253` 寫入 `status: 'abandoned', dirty: true`）或完成最後一個 Chunk，隨後呼叫 `getPracticeSessions()` 仍會把雲端舊 `'active'` 列復活回清單。
  2. 在 `syncLocalPracticeSessions`（`cloudStorage.ts:L1047-L1085`）中，即使 `mergeChunkedPracticeSessions` 正確依單調原則產出 `mergedSession.status = 'abandoned'`，後續 `shouldUploadToCloud`（`L1063-L1072`）未比較 `mergedSession.status !== cloudSession.status`。當雙方已完成 Chunk 數相同且 `localSession.updatedAt <= cloudSession.updatedAt` 時，`shouldUploadToCloud` 為 `false`，跳過上傳並把本地覆寫為 `dirty: false`，使雲端持續保持 `'active'` 並在下次重新載入時復活。
- **隔離 PoC 實證（`PROOF_4`）**：
  - `PROOF_4A_LOCAL_STATUS: abandoned DIRTY: true` → `PROOF_4A_ACTIVE_RESURRECTED_COUNT: 1`（離線放棄後呼叫 `cloudRepo.getPracticeSessions()` 仍回傳該 session 為 active）
  - `PROOF_4B_SYNC_RES: { uploaded: 0, skipped: 1, dirty: 0 } UPSERT_CALLS: 0`（本地 `abandoned` 且時戳較早時未同步至雲端）
- **修復指引**：
  1. `cloudRepo.ts:L179` 改為讀取 `getAllPracticeSessions()`，同時僅保留 `status === 'active'`（且可合併 `dirtyLocalSessions` 中非 `'active'` 的終態用來從 `mergedMap` 剔除雲端舊 `'active'`），`L182-L184` 回傳亦須過濾 `status === 'active'`（或呼叫 `getLocalPracticeSessions()` 作為純離線 fallback）。
  2. `cloudStorage.ts:L1063-L1072` 增補 `mergedSession.status !== cloudSession.status` 條件為 `shouldUploadToCloud = true`。

---

### [BLK-05] 雲端模式刪除題庫最後一題時 `CloudStorageRepository.saveQuestions` 拋錯阻斷操作，卻已將本地快取洗空並標記 Dirty
- **嚴重度**：P1／資料雙寫不對稱（UI 操作失敗，但本地已清空為 `[]` 且於下次同步時透過 `retryCleanupDirtyBanks` 逕行全刪雲端題目）
- **精確位置**：
  - [cloudRepo.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudRepo.ts#L76-L79)
  - [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L463-L514)（`L464`, `L500-L504`）與 [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L417-L427)
  - [BankManager.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/BankManager.tsx#L606-L625)
- **根因分析**：
  在 `BankManager.handleDeleteQuestion` 刪除題庫僅存的最後 1 題時，傳入 `updatedQuestions = []` 給 `CloudStorageRepository.saveQuestions(bankId, [])`。`cloudRepo.ts:L77` 先將 `localStorage['mindspark_bank_' + bankId]` 寫成 `[]`，接著呼叫預設 `forceDeleteAll = false` 的 `saveCloudQuestions(bankId, [])`；`saveCloudQuestions` 先行 `addDirtyBank(bankId)`（`L464`），再於 `L500-L504` 拋出 `Prevented accidental deletion of all questions. Force flag required.`。結果 UI 報錯並跳過 `deleteQuestionArtifacts`，卻已留下 `localStorage = []` 與 `mindspark_dirty_banks = [bankId]`，造成下次 `retryCleanupDirtyBanks`（`L417-L427`）在未經使用者同意下全刪雲端題目。
- **隔離 PoC 實證（`PROOF_5`）**：
  - `PROOF_5_LOCAL_AFTER: [] DIRTY_AFTER: ["bank-empty-poc"]`（`repo.saveQuestions(bankId, [])` 拋錯拒絕的同時，本地快取已被寫為 `[]` 且 `bankId` 已寫入 `mindspark_dirty_banks`）
- **修復指引**：
  1. `IStorageRepository.saveQuestions`／`CloudStorageRepository.saveQuestions` 應支援明確的 `options?: { forceDeleteAll?: boolean }`，僅於顯式使用者刪題動作（如 `BankManager.handleDeleteQuestion`）傳入 `{ forceDeleteAll: true }`；若未傳該旗標且拒絕空陣列寫入，應於寫入本地快取與 `addDirtyBank` **之前**攔截拋錯，維持本地與雲端狀態原子對稱。

---

### [BLK-06] `useQuizEngine` 邊界與數值防衛不對稱：`chunked` 草稿恢復未 Clamp `score`／未過濾已刪題錯題，`restoreSession` 遇 `NaN` 索引失守
- **嚴重度**：P1（刪題後 `chunked` 恢復出現 `> 100%` 分數與錯誤統計人數；損毀數字引發 `NaN` 索引卡死）
- **違反規格**：`draft-version-guard`（Defensive game mode initialization and session restore bounds）
- **精確位置**：
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L252-L256)（`restoreSession`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L395-L415)（`startQuiz` `draftState` 恢復）
- **根因分析**：
  1. `startQuiz`（`L395-L398`）雖將 `initialIndex` 夾限至 `finalQuestions.length - 1`，卻未對 `draftState.score` 執行 `Math.min(..., finalQuestions.length)`，亦未過濾 `draftState.wrongQuestionIds` 中已被刪除的題目 ID。
  2. `restoreSession`（`L253-L254`）直接以 `Math.min(Math.max(session.currentIndex, 0), maxIndex)` 運算；若 `localStorage['mindspark_quiz_session']` 中欄位為 `NaN`／`null`／非數字（`getQuizSession` 未做型別守衛），`Math.max(NaN, 0)` 傳回 `NaN` 導致 `activeQuestions[NaN]` 為 `undefined` 無法作答。
- **隔離 PoC 實證（`PROOF_6`）**：
  - `PROOF_6_CHUNKED_SCORE_AND_WRONG: { total: 1, score: 2, wrong: [ 'q-deleted' ] }`
  - `PROOF_6_RESTORE_NAN: { index: NaN, score: NaN }`
- **修復指引**：抽出共用有限非負整數守衛 `toBoundedInt(value, min, max, fallback)`，同時套用於 `restoreSession` 與 `startQuiz`（含 `score` 夾限與 `wrongQuestionIds` 集合過濾）。

---

### [BLK-07] 次要生命週期交互漏洞：`QuizResult` 重試／重開忽略結算失敗回傳值，且 `QuizCard.handleExit` 雙擊 `Esc` 重複寫入錯題會話
- **嚴重度**：P1（結算失敗仍覆蓋會話導致無法補結算；退出階段重複寫入 `RecentMistakeSession`）
- **違反規格**：`study-session-settlement`（All quiz exit paths settle study session statistics with idempotency protection）
- **精確位置**：
  - [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L166-L187)（對比 [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L294-L320)）
  - [QuizCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizCard.tsx#L245-L249) 與 [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L466-L476)
- **根因分析**：
  1. `AppContent.tsx` 在 `ChunkCompleteSummary` 的 `onContinueNext` / `onReviewMistakes`（`L296-L312`）均檢查 `if (!settled) { toast.warning(...); return; }` 以防止覆蓋未結算會話；但同檔案 `QuizResult` 的 `onRetry`（`L166-L174`）與 `onRestart`（`L175-L183`）僅 `await quizEngine.settleCurrentSession(...)` 而未檢查回傳值，失敗時仍直接呼叫 `startQuiz(...)` 覆蓋 `quizSessionId` 與 `sessionStartTime`，永久丟失失敗場次統計。
  2. `QuizCard.tsx:L245-L249` `handleExit` 無重入鎖，在 `useQuizEngine.handleExitQuiz` 非同步等待 `await settleCurrentSession('exit')`（`L478`）尚未切換 view 期間若再按一次 `Esc`，`handleExitQuiz`（`L466-L476`）未檢查 `isExitingRef.current`，將重複執行 `repository.addRecentMistakeSession(session)`。
- **修復指引**：`QuizResult.onRetry`／`onRestart` 應於 `!settled` 時顯示警告並中止跳轉（或保留原會話）；`handleExitQuiz` 開頭若已為 `isExitingRef.current === true` 且正在退出，僅複用或等待退出而不重複呼叫 `addRecentMistakeSession`。

---

## 三、偽綠燈測試、不可達死碼與契約漂移審查

| 類別 | 精確位置 | 問題說明與證偽依據 |
|---|---|---|
| **偽綠燈測試 #1** | [practiceSessionStorage.test.ts](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/practiceSessionStorage.test.ts#L377-L407) | 測試名稱宣稱驗證「missing table 60s 熔斷降級與恢復」，並傳入 `code: '42P01'` 模擬錯誤。實際上 `checkIsTableMissingError`（`cloudStorage.ts:L135-L147`）對 `'42P01'` 回傳 `false` 而未觸發熔斷，測試僅因 `cloudRepo.savePracticeSession` 對 `'failed'` 亦設 `dirty: true` 而僥倖通過，從未斷言 `'degraded'` 或冷卻期內未再呼叫 Supabase（見 `PROOF_3`）。 |
| **偽綠燈測試 #2** | [battleQuizIntegration.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/battleQuizIntegration.test.tsx#L102-L158) | 測試手動將寫死的 `sessionId: 'chunk-session-restore-v2'` 直接寫入 `persistence.write(...)`，跳過「不帶 `draftState` 初次啟動 Chunk 0」之真實路徑，因而完全掩蓋 `useQuizEngine.ts:L422-L424` 初次啟動給隨機 UUID、重整卻改給 `chunkMeta.sessionId` 導致 V2 進度洗白的嚴重 Bug（見 `PROOF_2`）。 |
| **偽綠燈測試 #3** | [crossAccountIsolation.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/crossAccountIsolation.test.tsx#L154-L228) | `BM-08` 兩項測試僅驗證登出／切帳號後「未彈出幽靈 Toast」，從未驗證正常登入保持掛載時 Toast 與 `hydrateCloudSpacedRepetition` 是否真的生效，致未能察覺 `AppSessionContainer.tsx:L176` 依賴 `chunkedPractice` 造成甫登入即自我取消之退化（見 `PROOF_1`）。 |
| **不可達死碼** | [cloudRepo.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudRepo.ts#L198-L200) | `L179` 呼叫 `getLocalPracticeSessions()`（僅含 `status === 'active'`），導致 `dirtyLocalSessions` 永遠不含非 `'active'` 項目，`L198-L200` `else { mergedMap.delete(localDirty.id); }` 分支永久不可達。 |
| **環境相容小提示** | [utils/uuid.ts](file:///c:/Users/user/Desktop/Quiz-app-/utils/uuid.ts#L10-L14) | `isUuid` 嚴格限定 RFC 4122 v1-v5 與變體位元 `[89ab]`，而 PostgreSQL `uuid` 型別接受任意 32 位十六進位（含 Nil UUID 或非 v1-v5 測試/舊資料 UUID）；非阻斷，但若雲端存在非 RFC4122 版本位元之歷史 UUID 題庫 ID 時會於前端被降級為 `'degraded'`。 |

---

## 四、正向合規豁免清單（已驗證安全實作）

以下項目經本次紅隊實碼逐一核對後確認合規安全，無誤報：
1. **SM-2 間隔整數化與防禦性合併**：[spacedRepetition.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/spacedRepetition.ts#L40) 已使用 `Math.round(interval * easinessFactor)` 並於 `L82` 夾限 `MAX_INTERVAL_DAYS`；[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L1306-L1314) 的 `hydrateCloudSpacedRepetition` 本體合併邏輯（較新 `lastReviewDate`／較高 `repetitions` 優先與雙重 `user` 守衛）實作嚴謹（惟受 `[BLK-01]` 呼叫端提前取消影響無法在 App 啟動時落盤）。
2. **`runWithSyncLock` Fallback 鎖租約續期與防搶鎖**：[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L48-L133) 採用 `${timestamp}:${ownerId}` 格式相容舊 `parseInt`，每 10s 驗證 `ownerId` 續期並於 `finally` 比對 `ownerId` 釋放與清理 interval；`navigator.locks` 分支亦正確回傳原生 Promise。
3. **`retryCleanupDirtyBanks` 原子讀寫合併與 `syncLocalToCloud` 空題庫處理**：[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L434-L457) 於迴圈結尾重讀最新 `mindspark_dirty_banks` 並僅剃除已處理／無效 ID；[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L582-L607) 正確傳遞 `bank.folderId`、跳過空題庫上傳並於非空失敗時寫入 `mindspark_bank_<cloudBankId>`。
4. **`battlePersistence` 序列化清除與 `generation` guard**：[battlePersistence.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/battle/battlePersistence.ts#L255-L341) 將 `clearV2()` 排入 `writeQueue` 並於 `signer.sign()` 前後雙重比對 `generation`，有效阻斷飛行中 HMAC 回寫復活；單例工廠 `getSharedBattlePersistence` 依 `storage` 透過 `WeakMap` 快取且保留 `createBattlePersistence` 供測試隔離。
5. **跨帳號直切、認證序號與 `Loader` Stale Guard**：[AuthContext.tsx](file:///c:/Users/user/Desktop/Quiz-app-/contexts/AuthContext.tsx#L25-L71) 實作 `authSeqRef`、`isMounted`、`lastUserIdRef` 與 `.catch`；[useAppDataLoader.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useAppDataLoader.ts#L48-L72) 移除未消費 `quizPoolQuestions` 並以 `editingLoadVersionRef` 搭配 [BankManager.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/BankManager.tsx#L281-L284) `isBankContextMismatch` 阻擋跨庫寫入；[useBankManager.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useBankManager.ts#L44-L106) 以 `inFlightRefreshPromiseRef` 與 `pendingRefreshRequestedRef` 複用並發重整；`useStudyStats`、`useChallenges`、`useChunkedPractice`（`finally`）、`BankManager` `try/finally` 與 `getGameMode()` / `persistPracticeSessions` / `saveChunkDraft` 均正確防禦。
6. **既有 `ponytail:` 技術債標記合規**：本次新增之 4 處相容墊片（共 5 處註解：[useBattleSystem.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useBattleSystem.ts#L79)、[QuizCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizCard.tsx#L30)、[QuizCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizCard.tsx#L186)、[QuizCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizCard.tsx#L194)、[BankManager.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/BankManager.tsx#L22)）均明確標註 Phase 2／Phase 3 退場條件，無無條件過渡墊片；`App.tsx` 與 `AppSessionContainer.tsx` 亦正確接通 `onExitGuestMode`。
7. **`study_sessions` SQL Migration 語義審查**：[supabase_study_sessions_unique_atomic_rpc.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql#L6-L96) 先以單一 CTE 快照合併既有重複 `(user_id, session_date)` 列再建 `uq_study_sessions_user_date`，RPC 使用真實欄位 `session_duration`、`SECURITY INVOKER` 搭配既有 RLS insert/update 政策與 `ON CONFLICT` 原子累加，靜態 SQL 語義一致（惟尚待隔離 PostgreSQL staging 實測）。

---

## 五、工作區與交付提醒（與程式碼 Blocker 獨立分離）

1. **待驗證資料庫遷移（交付勾選事項）**：
   - 新增的 [supabase_study_sessions_unique_atomic_rpc.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql) 目前為未追蹤檔案，且本地 Vitest 僅透過 mock 驗證 `supabase.rpc('record_study_session_atomic', ...)`；正式套用前**必須**於可拋棄或隔離之 PostgreSQL／Supabase staging 環境實測重複列 CTE 合併、`UNIQUE (user_id, session_date)` 建立、authenticated RLS 執行權限與併發 `ON CONFLICT` 累加行為。
2. **工作區無關變更／未追蹤殘留檔（提交前須人工整理）**：
   - 專案根與工具設定變更／刪除：`.agents/`（技能與 `__pycache__`、新增 `.agents/pitfalls.jsonl`、`.agents/workflows/pitfall-memory.md`）、`.codex/config.toml`、`.cursor/mcp.json`、`.gemini/settings.json`、`.mcp.json`、`.memory-index/index.json`（D）、`.project-memory/project_memory_mcp_entry.py`（D）。
   - 舊 OpenSpec 變更刪除：`openspec/changes/p1-runtime-hardening-final/`、`openspec/changes/p1-tech-debt-and-data-optimization/`。
   - 本變更及先導審計未追蹤檔案：`docs/audits/2026-12-02-*.md`、`openspec/changes/p0-data-sync-and-session-hardening/`、`src/__tests__/battleQuizIntegration.test.tsx`、`src/__tests__/guestModeExit.test.tsx`、`src/__tests__/sm2CloudAndAnalytics.test.ts`。
