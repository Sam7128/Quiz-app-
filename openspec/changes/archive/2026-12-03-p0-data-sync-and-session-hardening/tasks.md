# 執行任務：`p0-data-sync-and-session-hardening`

> **執行規範**：
> 1. 嚴禁使用 `any` 型別，禁止修改既有測試來繞過真實錯誤；僅可依 `design.md` §2.2 既有測試衝突盤點表同步對齊舊 Bug 斷言。
> 2. 每個 Group 的專屬負向回歸測試必須先於未修版本確認失敗（Red），實作修復後轉綠（Green）。
> 3. 完成任務並通過對應驗證指令後方可將 `- [ ]` 勾選為 `- [x]`。

---

## Group 0：Phase 0 前置核對、備份與 O(1) 快速止血

- [x] **0.1 線上 Supabase Schema/RLS/RPC 唯讀核對與本地 `localStorage` 快照備份**
  - **依賴**：無（起點任務）
  - **對應設計與缺陷**：D1 / Phase 0 DB 核對與備份
  - **修改檔案**：唯讀核對線上環境並記錄核對結果至本變更備註（或 `docs/migrations/` 註記）；嚴禁對正式帳號執行破壞性寫入。
  - **DoD**：確認線上 `question_progress.interval`、`practice_sessions.bank_ids`、`study_sessions` 約束與 `update_streak()` RPC 與 repo migration 一致性，並建立本地測試用 `localStorage` 快照備份。
  - **自動化驗證**：`pwsh -Command "Test-Path 'docs/migrations/supabase_spaced_repetition_migration.sql'; Test-Path 'docs/migrations/PRACTICE_SESSIONS_MIGRATION.sql'; Test-Path 'docs/migrations/supabase_study_sessions_migration.sql'"`
  - **回滾策略**：純唯讀核對與備份，無代碼改動，備份檔可隨時保留或移除。

- [x] **0.2 `[P3-04]` 清理誤入的無關 OpenSpec 目錄 `remediate-cross-verification-defects`**
  - **依賴**：無
  - **對應設計與缺陷**：D1 / `[P3-04]`
  - **前置確認與修改**：執行前先以 `git status` 與 `rg -n "remediate-cross-verification-defects" .` 確認該目錄為 untracked 且本專案無人引用，隨後移除 `openspec/changes/remediate-cross-verification-defects/`。
  - **DoD**：`openspec list --json` 不再出現 `remediate-cross-verification-defects`。
  - **自動化驗證**：`pwsh -Command "openspec list --json | Select-String -NotMatch 'remediate-cross-verification-defects'"`
  - **回滾策略**：如確認有外部需求，可從備份還原該資料夾。

- [x] **0.3 `[P0-05]` 收斂 `guestMode` 單一所有權並接通 `onExitGuestMode`**
  - **依賴**：0.1
  - **對應設計與缺陷**：D1 / `[P0-05]`
  - **修改檔案與呼叫點**：`components/AppSessionContainer.tsx:25-37, 224-228`（解構 `onExitGuestMode` 並透傳至 `AppContent`）、`components/AppContent.tsx:30-119, 144, 326`（改為呼叫 `onExitGuestMode?.()` 而非僅改內層 `appReducer`）、`App.tsx:33-42`。
  - **DoD**：訪客模式下點擊 `AppHeader`「登入」按鈕後，`App.tsx` `guestMode` 立即轉為 `false` 並渲染 `<Login />`。
  - **自動化驗證**：`npx tsc --noEmit`
  - **回滾策略**：`git checkout -- App.tsx components/AppSessionContainer.tsx components/AppContent.tsx`。

- [x] **0.4 `[P0-01 Part A]` `calculateNextInterval` 補齊 `Math.round()` 整數化**
  - **依賴**：0.1
  - **對應設計與缺陷**：D1 / `[P0-01 Part A]`
  - **修改檔案與呼叫點**：`services/spacedRepetition.ts:40`（`return Math.round(interval * easinessFactor)`）。
  - **DoD**：所有 `repetitions >= 2` 計算回傳之 `interval` 均為非負整數且不超過 `MAX_INTERVAL_DAYS`。
  - **自動化驗證**：`npx vitest run src/__tests__/spacedRepetition.test.ts`
  - **回滾策略**：還原 `services/spacedRepetition.ts:40`。

- [x] **0.5 `[P1-08 Part A]` `getGameMode()` 補齊 `try/catch` 與布林型別守衛**
  - **依賴**：0.1
  - **對應設計與缺陷**：D1 / `[P1-08 Part A]`
  - **修改檔案與呼叫點**：`services/storage.ts:400-403`、`reducers/appReducer.ts:4-14`（確認由強化後的 `getGameMode()` 直接保護 `initialAppState` 初始化，不新增冗餘包裝函式）。
  - **DoD**：`localStorage['mindspark_game_mode']` 損毀（如 `"{bad"` 或 `"123"`）時安全回傳 `true` 且不中斷應用啟動。
  - **自動化驗證**：`npx vitest run src/__tests__/appReducer.test.ts`
  - **回滾策略**：`git checkout -- services/storage.ts reducers/appReducer.ts`。

- [x] **0.6 Group 0 專屬負向回歸測試**
  - **依賴**：0.3, 0.4, 0.5
  - **對應設計與缺陷**：D1
  - **新增／更新測試**：新增或擴充測試覆蓋 (1) 訪客點擊 `AppHeader` 登入鈕返回 `Login`；(2) `updateSpacedRepetition` 於 `6 * 1.96` 等浮點情境回傳整數 `12`；(3) 損毀 `mindspark_game_mode` 不導致啟動崩潰。
  - **DoD**：3 項負向回歸測試於修復前必敗、修復後全過。
  - **自動化驗證**：`npx vitest run src/__tests__/spacedRepetition.test.ts src/__tests__/appReducer.test.ts`
  - **回滾策略**：獨立測試檔案／區塊可直接 revert。

---

## Group 1：儲存、錯誤契約與雲端同步層

- [x] **1.1 `[P0-01 Part B]` SM-2 登入雲端 Hydrate 安全合併與離線重試佇列**
  - **依賴**：0.4
  - **對應設計與缺陷**：D2 / `[P0-01 Part B]`
  - **修改檔案與呼叫點**：`services/storage.ts`（新增 `STORAGE_KEYS.DIRTY_SR` 與 `saveSpacedRepetitionMap` 輔助）、`services/cloudStorage.ts:1053-1100`（新增 `hydrateCloudSpacedRepetition()` 與 `retryDirtySpacedRepetition()`，以 `lastReviewDate`／`repetitions` 保守合併並包 `try/catch`；`saveCloudSpacedRepetition` 失敗納入 `mindspark_dirty_sr`）、`services/cloudRepo.ts:105-113`、`components/AppSessionContainer.tsx`（登入初始化呼叫 hydrate/retry，寫回前檢查 `cancelled` 與 `userId` 一致性）、`services/storage.ts` `clearUserDataOnSignOut`（清理 `mindspark_dirty_sr`）。
  - **DoD**：重登或換機後雲端 SM-2 進度安全合併至本地，答題不再以 `repetitions: 0` 覆蓋雲端；寫入失敗可於下次同步重試；不破壞缺 `supabase.from` mock 的既有隔離測試。
  - **自動化驗證**：`npx tsc --noEmit && npx vitest run src/__tests__/crossAccountIsolation.test.tsx`
  - **回滾策略**：還原 `cloudStorage.ts`、`cloudRepo.ts`、`storage.ts`、`AppSessionContainer.tsx` 對應變更。

- [x] **1.2 `[P0-02]` `WriteResult` 錯誤契約、熔斷本地保留與單調終態合併（拆彈地雷 E）**
  - **依賴**：0.1
  - **對應設計與缺陷**：D3 / `[P0-02]`
  - **修改檔案與呼叫點**：`types/battleTypes.ts`（匯出 `WriteResult = 'saved' | 'degraded' | 'failed'`）、`services/cloudStorage.ts:17, 605-711, 723-817, 819-1047`（`isCloudPracticeAvailable` 改為 60s TTL 半開熔斷並覆蓋全部 5 個 cloud practice 函式 + 匯出重置函式；`saveCloudPracticeSession` 回傳 `WriteResult`；非 UUID `bankIds` 攔截回傳 `'degraded'`；`mergeChunkedPracticeSessions` `abandoned` 改用 `||`；`syncLocalPracticeSessions` 寫回重讀最新 `localStorage` 合併且僅 `'saved'` 清 `dirty`）、`services/cloudRepo.ts:172-195`（`getPracticeSessions` 合併本地 `dirty: true`；`savePracticeSession` 僅 `'saved'` 才刪本地快取，`'degraded'`/`'failed'` 保留 `dirty: true`）；同步將 `src/__tests__/practiceSessionStorage.test.ts:26` 與 `src/__tests__/syncLocalPracticeSessions.test.ts:50` 的非 UUID 測試 fixture 對齊為合法 UUID v4。
  - **DoD**：`isCloudPracticeAvailable` 處於冷卻期或非 UUID `bankIds` 時不再刪除本地快取，60s 後可半開復原；單邊 `abandoned` 不復活，離線 `dirty: true` 不被雲端非空覆蓋。
  - **自動化驗證**：`npx vitest run src/__tests__/practiceSessionStorage.test.ts src/__tests__/syncLocalPracticeSessions.test.ts`
  - **回滾策略**：`git checkout -- types/battleTypes.ts services/cloudStorage.ts services/cloudRepo.ts src/__tests__/practiceSessionStorage.test.ts src/__tests__/syncLocalPracticeSessions.test.ts`。

- [x] **1.3 `[P0-08]` `saveQuestions` 本地快取同步、`dirty_banks` 原子化與 `syncLocalToCloud` 修復**
  - **依賴**：0.1
  - **對應設計與缺陷**：D4 / `[P0-08]`
  - **修改檔案與呼叫點**：`services/cloudRepo.ts:75-77`（`saveQuestions` 同步寫入 `mindspark_bank_<bankId>`）、`services/cloudStorage.ts:263-389`（`retryCleanupDirtyBanks` 結尾原子重讀 `mindspark_dirty_banks` 僅移除已處理/無效 ID）、`services/cloudStorage.ts:490-547`（`syncLocalToCloud` 傳 `bank.folderId`、空題庫跳過 `saveCloudQuestions`、非空失敗寫入 `mindspark_bank_<cloudBankId>` 供重試）。
  - **DoD**：雲端改題失敗後重試不因快取為空靜默放棄；並行 `addDirtyBank` 不被覆寫；空題庫與 `folderId` 正確同步。
  - **自動化驗證**：`npx vitest run src/__tests__/cloudStorage.test.ts src/__tests__/cloudStorageDataIntegrity.test.ts src/__tests__/retryCleanupDirtyBanks.test.ts src/__tests__/syncLocalToCloud.test.ts`
  - **回滾策略**：`git checkout -- services/cloudRepo.ts services/cloudStorage.ts`。

- [x] **1.4 `[P1-08 Part B]` `persistPracticeSessions` 防護與 `saveChunkDraft` 版本守衛嚴格化**
  - **依賴**：0.5
  - **對應設計與缺陷**：D12 / `[P1-08 Part B]`
  - **修改檔案與呼叫點**：`services/storage.ts:175-177, 295-359`（`persistPracticeSessions` 加 `try/catch`；移除 `saveChunkDraft` >1h `isRewind` 繞過）、`types/battleTypes.ts:409-416`（`ChunkDraftState` 新增可選 `userAnswerMap?: Record<string, string | string[]>`，不強補預設空物件）、`hooks/useChunkedPractice.ts:291, 394, 407`（保存／還原 `userAnswerMap`）；同步更新 `src/__tests__/saveChunkDraft.test.ts:69-94`（對齊舊 Bug 斷言）。
  - **DoD**：時差 >1h 的舊草稿被拒絕覆寫；`QuotaExceededError` 不崩潰；可選 `userAnswerMap` 保留且不破壞既有深比較測試。
  - **自動化驗證**：`npx vitest run src/__tests__/saveChunkDraft.test.ts src/__tests__/useChunkedPractice.draft.test.ts`
  - **回滾策略**：`git checkout -- services/storage.ts types/battleTypes.ts hooks/useChunkedPractice.ts src/__tests__/saveChunkDraft.test.ts`。

- [x] **1.5 `[P1-09]` `study_sessions` 原子累加 RPC、分析不吞錯與 `runWithSyncLock` 租約續期**
  - **依賴**：0.1
  - **對應設計與缺陷**：D5, D6 / `[P1-09]`
  - **修改檔案與呼叫點**：新增 `docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql`（先以 CTE 聚合合併既有重複 `(user_id, session_date)` 列並刪除冗餘列，再建 `UNIQUE (user_id, session_date)` 與使用真實欄位 `session_duration` 之 `record_study_session_atomic` RPC）、`services/analytics.ts:18-85, 172-216`（夾限 `correctCount <= questionsAnswered` 與 `durationSeconds <= 14400`；優先呼叫 RPC 並於 RPC 缺失 `PGRST202`/`42883` 時安全降級；雲端/本地失敗顯式拋錯）、`services/cloudRepo.ts:119-121`（失敗拋出 Error，維持 `Promise<void>` 介面相容既有 8 檔測試）、`components/Dashboard.tsx:75`（`recordStudySession(..., 'focus')` 補 `.catch` 防 unhandled rejection）、`services/cloudStorage.ts:39-84`（fallback 鎖值改為 `${timestamp}:${ownerId}`，每 10s 心跳僅在 `ownerId` 相符時更新前綴時間戳，`finally` 比對 `ownerId` 刪除並清除 timer）。
  - **DoD**：統計寫入失敗明確拋錯至呼叫端（Dashboard 專注模式不產生 unhandled rejection）；多開分頁原子累加；長同步期間 fallback 鎖持續續期且不遺留 30s 殭屍鎖。
  - **自動化驗證**：`npx vitest run src/__tests__/runWithSyncLock.test.ts`
  - **回滾策略**：移除新 SQL migration 檔並 `git checkout -- services/analytics.ts services/cloudRepo.ts services/cloudStorage.ts components/Dashboard.tsx`。

- [x] **1.6 Group 1 專屬負向回歸測試**
  - **依賴**：1.1, 1.2, 1.3, 1.4, 1.5
  - **對應設計與缺陷**：D2, D3, D4, D5, D6, D12
  - **新增測試**：覆蓋 (1) SM-2 登入 hydrate 防歸零與 dirty 重試；(2) `saveCloudPracticeSession` 熔斷回 `'degraded'` 保留本地快取、非 UUID 攔截、單調 `abandoned`；(3) `saveQuestions` 本地快取同步與 `retryCleanupDirtyBanks` 並行保留與空庫 `syncLocalToCloud`；(4) `study_sessions` RPC 呼叫與失敗拋錯、`runWithSyncLock` 心跳續期。
  - **DoD**：全部新增負向回歸案例於未修版必敗、修復後全過。
  - **自動化驗證**：`npx vitest run src/__tests__/practiceSessionStorage.test.ts src/__tests__/retryCleanupDirtyBanks.test.ts src/__tests__/syncLocalToCloud.test.ts src/__tests__/runWithSyncLock.test.ts`
  - **回滾策略**：獨立新增測試可單獨 revert。

---

## Group 2：Domain Hooks、結算匯流排與狀態機對接

- [x] **2.1 `[P0-04]` + `[P1-06]` 統一 `quizSessionId`、兩階段冪等結算、自動結算與 `updateStreak` 接通**
  - **依賴**：1.5
  - **對應設計與缺陷**：D5 / `[P0-04]`, `[P1-06]`
  - **修改檔案與呼叫點**：`services/achievements.ts:70-83`（`unlockLocalAchievement` 失敗顯式拋錯不吞錯）、`hooks/useAchievementTracker.ts:23-50`（失敗顯式拋錯不吞錯）、`hooks/useQuizEngine.ts:61-127, 144-166`（產生 `quizSessionId`、兩階段冪等記錄 `statsSettledSessionIdsRef`/`achievementsSettledSessionIdsRef`、單一 `inFlightSettlementRef` Promise 複用、非 chunked `isFinished` 自動結算且失敗時顯示 `toast.warning` 並保留 `QuizResult` 手動補結算、成功後故障隔離呼叫 `repository.updateStreak()`）。
  - **DoD**：訪客／雲端成就與統計部分失敗重試不重複累加；並發結算複用同一個 Promise 回傳真實結果；非 chunked 完賽自動結算且失敗有警告提示；`updateStreak()` 獲得真實生產呼叫。
  - **自動化驗證**：`npx vitest run src/__tests__/studySessionSettlement.test.ts src/__tests__/useAchievementTracker.test.ts`
  - **回滾策略**：`git checkout -- services/achievements.ts hooks/useAchievementTracker.ts hooks/useQuizEngine.ts`。

- [x] **2.2 `[P1-02]` `restoreSession` 邊界 Clamp、時長／作答還原與 `RequestTicket` 防連點**
  - **依賴**：2.1
  - **對應設計與缺陷**：D7 / `[P1-02]`
  - **修改檔案與呼叫點**：`types/battleTypes.ts:363-371`（`SavedQuizProgress` 新增可選 `sessionId?`, `startedAt?`, `accumulatedMs?`, `userAnswerMap?`）、`hooks/useQuizEngine.ts:168-204, 221-320, 322-407`（`restoreSession` clamp `currentIndex` 與 `score`、還原累積時長與 `userAnswerMap`；`startQuiz`/`restoreSession`/`startChallengeQuiz` 導入 `requestTicketRef`）。
  - **DoD**：刪題後恢復舊進度不越界崩潰、分數不超過 100%、不丟失先前學習時長；快速連點開局不發生過期覆蓋。
  - **自動化驗證**：`npx vitest run src/__tests__/useQuizEngineRace.test.ts src/__tests__/useQuizEngine.userAnswerMap.test.ts`
  - **回滾策略**：`git checkout -- types/battleTypes.ts hooks/useQuizEngine.ts`。

- [x] **2.3 `[P0-06]` `QuizCard` Advancing Lock、退出 Timer 清理與 `question` 邊界防護**
  - **依賴**：2.1
  - **對應設計與缺陷**：D8 / `[P0-06]`
  - **修改檔案與呼叫點**：`components/QuizCard.tsx:164-166, 184-226, 314-334`（新增 `isAdvancingRef` 鎖定 `handleNext` 單題只推一次；卸載與退出清除 `timerRef`/`explanationTimerRef`/`restModalTimerRef`；`!question` 安全防呆）、`hooks/useQuizEngine.ts:352-375, 462-469`（`isExitingRef` 封鎖退出期間 `nextQuestion` 並防護越界）。
  - **DoD**：答題後連按 `Enter` 不越界白屏；`handleExitQuiz` 期間 `autoAdvance` 不重入 `onNext()` 與 `settleCurrentSession('chunk_complete')`。
  - **自動化驗證**：`npx vitest run src/__tests__/autoAdvance.test.tsx src/__tests__/remediateBypass.challenger.test.ts`
  - **回滾策略**：`git checkout -- components/QuizCard.tsx hooks/useQuizEngine.ts`。

- [x] **2.4 `[P0-07]` `battlePersistence.clearV2` 序列化與 `quizSessionId` 單一生命週期（拆彈地雷 B）**
  - **依賴**：2.1, 2.2, 2.3
  - **對應設計與缺陷**：D9 / `[P0-07]`
  - **修改檔案與呼叫點**：`services/battle/battlePersistence.ts:247-311`（提供依 `storage` 快取的共用單例 `getSharedBattlePersistence(storage)` 並保留 `createBattlePersistence` 供測試隔離；`clearV2(): Promise<void>` 遞增 `generation` 並排入 `writeQueue`）、`hooks/useBattleSystem.ts:75, 86-149`（改用 `getSharedBattlePersistence(storage)`、可選 `{ quizSessionId?: string }` 參數 + `// ponytail: Phase 3 重造 Presenter 時強制傳入`，並新增同 `sessionId` 恢復 `isActive: true` 的 `resumeBattle()`）、`hooks/useQuizEngine.ts:317, 322-350, 377-407`（移除直刪 V1 `STORAGE_KEYS.BATTLE_STATE`，僅於非續練新局 `!(mode === 'chunked' && Boolean(draftState))` 時透過共用單例 `await clearV2()` 與新 `quizSessionId`，續練重整則沿用 `chunkMeta.sessionId`）、`components/QuizCard.tsx:20-30, 140-161`（可選 `quizSessionId?: string` prop；chunked 同 `sessionId` 重整保留 V2 不呼叫 `resetForNewChunk()`；同 `sessionId` 關開 `gameMode` 呼叫 `resumeBattle()` 不重置滿血）。
  - **DoD**：共用單例下飛行中 HMAC 簽章不復活已清除的 V2 狀態；非 chunked 新局不繼承殘血；chunked 重整保留 V2；關開 `gameMode` 不刷滿血。
  - **自動化驗證**：`npx vitest run src/__tests__/battlePersistence.test.ts src/__tests__/useBattleSystem.test.ts`
  - **回滾策略**：`git checkout -- services/battle/battlePersistence.ts hooks/useBattleSystem.ts hooks/useQuizEngine.ts components/QuizCard.tsx`。

- [x] **2.5 Group 2 專屬負向回歸測試**
  - **依賴**：2.1, 2.2, 2.3, 2.4
  - **對應設計與缺陷**：D5, D7, D8, D9
  - **新增測試**：覆蓋 (1) 結算失敗不吞錯、兩階段重試不重複累加、in-flight Promise 複用、非 chunked 自動結算、`updateStreak` 呼叫；(2) 刪題後 `restoreSession` clamp 與 `startedAt`/`accumulatedMs` 保留；(3) `QuizCard` 連按 `Enter` 不越界與 `Esc` 退出取消 `autoAdvance`；(4) `battlePersistence.clearV2` 阻斷飛行中 `write()`、chunked 重整保留 V2。
  - **DoD**：全部新增負向回歸測試於未修版必敗、修復後全過。
  - **自動化驗證**：`npx vitest run src/__tests__/studySessionSettlement.test.ts src/__tests__/battlePersistence.test.ts src/__tests__/autoAdvance.test.tsx src/__tests__/useQuizEngineRace.test.ts`
  - **回滾策略**：獨立新增測試可單獨 revert。

---

## Group 3：App Shell、資料載入器與並發守衛收斂

- [x] **3.1 `[P1-01]` + `[P2-01]` Loader Stale Guard、`BankManager` 防跨庫洗白與移除 `quizPoolQuestions`**
  - **依賴**：1.3
  - **對應設計與缺陷**：D10 / `[P1-01]`, `[P2-01]`
  - **修改檔案與呼叫點**：`hooks/useAppDataLoader.ts:23-90`（移除 `quizPoolQuestions`/`loadQuizPool`；`loadEditingQuestions` 補 `editingLoadVersionRef` + `bankId` 驗證並回傳 `editingQuestionsBankId`/`isEditingQuestionsLoading`）、`components/AppSessionContainer.tsx:65, 237` 與 `components/AppContent.tsx:40`（移除 `quizPoolQuestions` prop，傳遞 `editingQuestionsBankId`/`isEditingQuestionsLoading`）、`components/BankManager.tsx:19-26, 276-281, 318-334, 364-590`（新增可選 `loadedBankId?`/`isQuestionsLoading?` + `// ponytail: Phase 2 補齊測試 props 後轉必填`，不匹配時阻擋編輯/匯入/匯出/刪除；`refreshBanks`/`handleDeleteBank` 補 `try/finally`）、`hooks/useChunkedPractice.ts:97-106`、`hooks/useStudyStats.ts:19-35`、`hooks/useChallenges.ts:24-40`（請求序號保護 `finally` `setLoading(false)`）；同步更新 `src/__tests__/useAppDataLoader.stale.test.tsx:40-74` 改測 `editingQuestions` stale guard。
  - **DoD**：快速切換題庫 A→B 不再把 A 題目存進 B；`quizPoolQuestions` 無效撈取完全清除；`BankManager` 異常不永久卡 loading。
  - **自動化驗證**：`npx vitest run src/__tests__/useAppDataLoader.stale.test.tsx src/__tests__/bankManagerImportExport.test.tsx`
  - **回滾策略**：`git checkout -- hooks/useAppDataLoader.ts components/AppSessionContainer.tsx components/AppContent.tsx components/BankManager.tsx hooks/useChunkedPractice.ts hooks/useStudyStats.ts hooks/useChallenges.ts src/__tests__/useAppDataLoader.stale.test.tsx`。

- [x] **3.2 `[P1-03]` 登入同步取消與 `.catch`、`refreshBanksData` 並發複用與 `AuthContext` 序號守衛**
  - **依賴**：1.2, 3.1
  - **對應設計與缺陷**：D11 / `[P1-03]`
  - **修改檔案與呼叫點**：`components/AppSessionContainer.tsx:125-142`（`syncLocalPracticeSessions` 加上 `cancelled` + 帳號 ID 守衛與 `.catch(...)`）、`hooks/useBankManager.ts:44-95`（`inFlightRefreshPromiseRef` 複用 + 待重刷標記，不回傳假 `[]`）、`contexts/AuthContext.tsx:25-52`（`authSeqRef`、`isMounted` 與 `lastUserIdRef` 守衛 `getSession()`/`onAuthStateChange()`，偵測不同 `user.id` 切換時主動執行 `clearUserDataOnSignOut()` 與重置雲端練習熔斷狀態，並為 `getSession()` 補 `.catch`）。
  - **DoD**：同步飛行中登出不回寫且不彈幽靈 Toast；帳號直切不殘留前帳號快取；等待 `confirmDialog` 期間並發呼叫 `refreshBanksData` 不回傳 `[]`；晚回 `getSession()` 不覆寫最新 auth 狀態。
  - **自動化驗證**：`npx vitest run src/__tests__/useBankManager.test.ts src/__tests__/authLogout.test.ts src/__tests__/crossAccountIsolation.test.tsx`
  - **回滾策略**：`git checkout -- components/AppSessionContainer.tsx hooks/useBankManager.ts contexts/AuthContext.tsx`。

- [x] **3.3 Group 3 專屬負向回歸測試**
  - **依賴**：3.1, 3.2
  - **對應設計與缺陷**：D10, D11
  - **新增測試**：覆蓋 (1) 切換題庫 A→B 時遲到回應被丟棄且 `BankManager` 阻擋跨庫寫入；(2) 同步飛行中登出不回寫、不彈 Toast 且錯誤被 `.catch` 捕獲；(3) `refreshBanksData` 並發呼叫複用 Promise；(4) `AuthContext` 晚回 `getSession()` 被序號丟棄。
  - **DoD**：全部新增負向回歸測試於未修版必敗、修復後全過。
  - **自動化驗證**：`npx vitest run src/__tests__/useAppDataLoader.stale.test.tsx src/__tests__/useBankManager.test.ts src/__tests__/crossAccountIsolation.test.tsx`
  - **回滾策略**：獨立新增測試可單獨 revert。

---

## Group 4：端到端收斂、文件維護與最終全自動驗證

- [x] **4.1 既有測試衝突核對、Zero Orphan APIs 與 `// ponytail:` 標註審查**
  - **依賴**：0.6, 1.6, 2.5, 3.3
  - **對應設計與缺陷**：`design.md` §2.2 & §5
  - **檢查項目**：確認 `studySessionSettlement.test.ts:104-174`、`crossAccountIsolation.test.tsx` 等全部既有測試無隱含競態；以 `git grep` 確認所有新增／修改 API 皆有生產呼叫點，且全部 4 處向下相容墊片（`useBattleSystem` 可選參數、`QuizCardProps.quizSessionId?`、`QuizCard` `useBattleSystem` `?.`、`BankManagerProps.loadedBankId?/isQuestionsLoading?`）皆附 `// ponytail:` 退場條件。
  - **DoD**：無孤兒 API，無 `any` 型別，無未標註退場條件的相容墊片。
  - **自動化驗證**：`npx -y knip --reporter compact`
  - **回滾策略**：依審查結果局部修正對應檔案。

- [x] **4.2 同步更新專案文件與任務勾選狀態**
  - **依賴**：4.1
  - **對應設計與缺陷**：`AGENTS.md` Rule 10 & Rule 11
  - **修改檔案**：`docs/DEVELOPMENT_LOG.md`、`MEMORY.md`、`CHECKLIST.md` 與本變更 `tasks.md`（全數實作與驗證通過後方可勾選 `[x]`）。
  - **DoD**：文件與最新實碼狀態 100% 同步。
  - **自動化驗證**：`openspec status --change "p0-data-sync-and-session-hardening"`
  - **回滾策略**：`git checkout -- docs/DEVELOPMENT_LOG.md MEMORY.md CHECKLIST.md`。

- [x] **4.3 最終全自動品質閘門**
  - **依賴**：4.2
  - **對應設計與缺陷**：全階段總驗收
  - **DoD**：型別檢查 0 錯誤、Vitest 全量測試通過、OpenSpec 嚴格驗證通過、Vite 正式建置成功。
  - **自動化驗證**：`npx tsc --noEmit && npm test -- --run && openspec validate p0-data-sync-and-session-hardening --strict && npm run build`
  - **回滾策略**：依失敗項目回到對應 Group 修正後重跑全量閘門。

---

## 依賴順序總覽

```mermaid
flowchart TD
    G0["Group 0: Phase 0 前置核對與 O(1) 快速止血\n(0.1 ~ 0.6)"]
    G1["Group 1: 儲存、WriteResult 與雲端同步層\n(1.1 ~ 1.6)"]
    G2["Group 2: Domain Hooks、結算匯流排與狀態機\n(2.1 ~ 2.5)"]
    G3["Group 3: App Shell、Loader 與並發守衛\n(3.1 ~ 3.3)"]
    G4["Group 4: 端到端收斂、文件與全量驗證\n(4.1 ~ 4.3)"]

    G0 --> G1
    G1 --> G2
    G1 --> G3
    G2 --> G4
    G3 --> G4
```

## 最終全自動驗證指令

```powershell
npx tsc --noEmit
npm test -- --run
openspec validate p0-data-sync-and-session-hardening --strict
npm run build
```
