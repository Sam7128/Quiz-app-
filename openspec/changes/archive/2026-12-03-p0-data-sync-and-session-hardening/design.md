# 設計文件：P0 資料同步與測驗會話強化 (`p0-data-sync-and-session-hardening`)

## 1. 設計目標、範圍與排除邊界

本設計對應 [2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md](file:///c:/Users/user/Desktop/Quiz-app-/docs/audits/2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md) 中的 **Phase 0（前置核對、備份與 O(1) 快速止血）** 與 **Phase 1（資料安全、狀態機與同步止血）**，聚焦於根因槓桿排序表的 **#1（統一 Repository 錯誤契約 + 雲端／本地快取對稱性）** 與 **#2（統一 `quizSessionId` + `RequestTicket` + 統一結算匯流排）**。

- **納入範圍**：`[P0-01]`, `[P0-02]`, `[P0-04]`, `[P0-05]`, `[P0-06]`, `[P0-07]`, `[P0-08]`, `[P1-01]`, `[P1-02]`, `[P1-03]`, `[P1-06]`, `[P1-08]`, `[P1-09]`, `[P2-01]`（移除無效 `quizPoolQuestions` 與 `BankManager` `try/finally`）、`[P3-04]`（清理誤入 `remediate-cross-verification-defects/`）。
- **明確排除（留待 Phase 2～4）**：`[P0-03]`、`[P1-04]`、`[P1-05]`、`[P1-07]`、`[P1-10]`、`[P1-11]`、`[P2-02..07]`、`[P3-01..03]`、`[VFX-01..12]`。

---

## 2. Blast Radius、高危地雷拆彈與既有測試衝突盤點

### 2.1 高危地雷拆彈設計
1. **地雷 B 拆彈（`[P0-07]` `battlePersistence` × `writeQueue` × `quizSessionId`）**：
   - 若僅把 `useQuizEngine.ts:317` 改成同步 `clearV2()`，先前的 `signer.sign()` 異步任務在 resolve 後仍會寫回 `mindspark_battle_state_v2`，使舊血量復活；若 `useBattleSystem` 與 `useQuizEngine` 各自實例化 `createBattlePersistence`，兩者不共用 `writeQueue` 與 `generation`；且若未區分新局與 `chunked` 斷線重整，會誤殺合法續練進度。
   - **解法**：於 `battlePersistence.ts` 提供依 `storage` 快取的模組單例工廠 `getSharedBattlePersistence(storage)`（保留 `createBattlePersistence(storage, signer)` 供單元測試隔離），內部維護 `generation` 計數器並將 `clearV2(): Promise<void>` 排入同一個 `writeQueue`（`write` 檢查前後 `generation` 若變更則放棄寫入）；`startQuiz` 在 `mode === 'chunked' && Boolean(draftState)` 時跳過 `clearV2()` 並沿用 `chunkMeta.sessionId`；並以 `quizSessionId` 綁定 `BattleProgressState.sessionId`，僅在 `sessionId` 變更或推進新 chunk 時重置，同 `sessionId` 重整或關開 `gameMode` 則保留。
2. **地雷 E 拆彈（`[P0-02]` `saveCloudPracticeSession` `WriteResult` × 全站呼叫點）**：
   - 若直接把 `saveCloudPracticeSession` 的 `return` 改為 `throw`，會使 `cloudRepo.savePracticeSession`、`syncLocalPracticeSessions` 及缺 `.catch` 的 `AppSessionContainer.tsx:133` 產生 unhandled rejection 或每步跳錯。
   - **解法**：定義 `export type WriteResult = 'saved' | 'degraded' | 'failed'`，`saveCloudPracticeSession` 回傳 `WriteResult`；`cloudRepo.savePracticeSession` 僅在 `'saved'` 時呼叫 `removeLocalPracticeSessionCache(session.id)`，`'degraded'` / `'failed'` 時保留本地快取並設 `dirty: true`；`syncLocalPracticeSessions` 亦僅在 `'saved'` 時遞增 `uploaded` 與清 `dirty`；`AppSessionContainer.tsx:133` 補上 `.catch(...)`。

### 2.2 既有測試衝突盤點（Read-Existing-Tests-Before-Propose）

> 規劃前已實讀受影響模組之全部既有單元測試，明確區分「① 須同步對齊舊 Bug 斷言」與「② 須以可選參數／相容介面保護」兩類：

| 類別 | 既有測試檔案與精確行號 | 衝突原因 | 處置方案與 `// ponytail:` 退場條件 |
|---|---|---|---|
| **① 對齊舊 Bug 斷言** | `src/__tests__/saveChunkDraft.test.ts:69-94` | 原案例 `bypasses version guard when clock rewind is greater than 1 hour` 專門驗證 `[P1-08]` 的 `isRewind` 安全漏洞。 | 移除 `isRewind` 繞過後，同步將該測試改為斷言「即使時差 >1 小時，較舊 `updatedAt` 仍被拒絕寫入」。 |
| **① 對齊舊 Bug 斷言** | `src/__tests__/remediateBypass.challenger.test.ts:958-960` | 原案例 `Adversarial 18` 驗證 `recordLocalStudySession` 在 `QuotaExceededError` 下吞錯不拋錯，與 D5 `[P0-04]` Fail-Fast 契約衝突（吞錯會造成訪客結算假成功）。 | 保留 D5 Fail-Fast 契約，同步將該斷言改為驗證 `recordLocalStudySession` 顯式拋出 `QuotaExceededError`（`saveQuizSession` 與 `getUserSettings` 仍維持優雅降級不拋錯）。 |
| **① 對齊舊測試目標** | `src/__tests__/useAppDataLoader.stale.test.tsx:40-74` | `L61, L71` 直接斷言已確認全站 0 消費的 `result.current.quizPoolQuestions`（`[P2-01]`）。 | 移除 `quizPoolQuestions` 後，將此測試檔改為驗證 `editingQuestions` 的 `loadVersionRef` + `bankId` stale-response 防護。 |
| **① 對齊非 UUID 測試 Fixture** | `src/__tests__/practiceSessionStorage.test.ts:26`、`src/__tests__/syncLocalPracticeSessions.test.ts:50` | 既有測試使用非 UUID 假題庫 ID（`'bank-a'`、`'bank-1'`）驗證 `practice_sessions` 雲端 upsert。 | 啟用雲端邊界 UUID 格式檢核後，同步將兩檔測試 fixture 的 `bankIds` / `bankQuestionMap` key 對齊為合法 UUID v4，維持原斷言標準不降級。 |
| **① 注意執行時序** | `src/__tests__/studySessionSettlement.test.ts:104-174` | `L135` 變 `isFinished: true` 後才手動呼叫 `settleCurrentSession('retry')`（`L139`），接著 `L151` `mockClear()`。 | 自動結算觸發後需確保測試以 `await act(async () => {})` 等待自動結算 microtask 完成再執行 `mockClear()`，避免殘留計數污染下個斷言。 |
| **② 向下相容介面** | `src/__tests__/studySessionSettlement.test.ts:14,33` 等 **8 個測試檔** | 8 個測試檔 mock `IStorageRepository.recordStudySession` 為 `Promise<void>`。 | 維持 `IStorageRepository.recordStudySession(): Promise<void>` 介面不變；`cloudRepo.recordStudySession` 與 `recordLocalStudySession` 失敗時改為 `throw Error`，100% 相容既有 8 檔 mock。 |
| **② 向下相容參數** | `src/__tests__/useBattleSystem.test.ts:35..191`（11 處） | 11 處無參數呼叫 `useBattleSystem()`。 | `useBattleSystem(options?: { quizSessionId?: string })` 設為可選參數；`// ponytail: Phase 3 重造 Presenter 時強制傳入 quizSessionId 後移除可選預設`。 |
| **② 向下相容 Props** | `src/__tests__/autoAdvance.test.tsx`（10 處）、`quizAudio.test.tsx`（4 處）、`remediateBypass.challenger.test.ts:770` | 多處無傳 `quizSessionId` 渲染 `<QuizCard />`，且前兩檔 mock `useBattleSystem`。 | `QuizCardProps.quizSessionId?: string` 設為可選；對新增解構的 `useBattleSystem` 方法採 optional chaining（`?.`）；`// ponytail: Phase 3 整合重寫 QuizCard 測試後轉必填`。 |
| **② 向下相容型別** | `src/__tests__/useQuizEngineRace.test.ts:180-187`、`saveChunkDraft.test.ts:15-67,96-160`、`useChunkedPractice.draft.test.ts:175` | `SavedQuizProgress` 不含新欄位；`ChunkDraftState` 測試以 `toEqual` 做物件深比較。 | `SavedQuizProgress` (`sessionId?`, `startedAt?`, `accumulatedMs?`, `userAnswerMap?`) 與 `ChunkDraftState` (`userAnswerMap?`) 新增欄位**全設為選填，且無資料時不補預設空物件**。 |
| **② 向下相容 Props** | `src/__tests__/bankManagerImportExport.test.tsx:78-94` | `renderComponent` 未傳 `loadedBankId` 或 `isQuestionsLoading`。 | `BankManagerProps` 新增 `loadedBankId?: string` 與 `isQuestionsLoading?: boolean`（未傳時不阻擋，僅當有傳 `loadedBankId` 且 `!== currentBankId` 時阻擋跨庫寫入）；`// ponytail: Phase 2 補齊 BankManager 測試 props 後轉必填`。 |
| **② 向下相容 Mock 防護** | `src/__tests__/crossAccountIsolation.test.tsx:29-47` | 僅 mock `supabase.auth` 與部分 `cloudStorage`，未 mock `supabase.from('question_progress')`。 | `hydrateCloudSpacedRepetition` / `retryDirtySpacedRepetition` 必須以 `try/catch` 保護並檢查取消與帳號守衛，不拋未處理例外。 |
| **② 向下相容 ID** | `src/__tests__/questionDataIntegrity.test.ts:186-224` | 3 個測試明確斷言舊遷移題庫 ID 為 `'default'`。 | 保留 `services/storage.ts:517-526` `'default'` 遷移相容，改於雲端 `practice_sessions` / `syncLocalToCloud` 邊界以 UUID 格式檢核攔截非 UUID（`isUuid`）。 |
| **② 向下相容簽章** | `src/__tests__/battlePersistence.test.ts:80-135`、`streak.test.ts:32-33` | 斷言 `createBattlePersistence(storage, signer)` 不刪 V1；斷言 `supabase.rpc('update_streak')` 無參數。 | 維持雙參數簽章與 V1 唯讀；維持 `update_streak` 無參數 RPC 契約。 |

---

## 3. 全生命週期數據流追溯（Data Flow Tracing）

```mermaid
flowchart LR
    UI["UI / Event\n(QuizCard / BankManager / AppHeader)"] --> Hook["Domain Hooks\n(useQuizEngine / useBattleSystem / useBankManager)"]
    Hook --> Repo["Repository 契約\n(IStorageRepository: WriteResult / Fail-Fast)"]
    Repo --> Local["本地快取與佇列\n(localStorage / dirty_banks / dirty_sr / writeQueue)"]
    Local --> Cloud["雲端同步\n(Supabase + RPC + runWithSyncLock)"]
    Cloud --> Life["登出 / 重整恢復\n(clearUserDataOnSignOut / hydrate / restoreSession)"]
```

### 3.1 五條核心數據流與故障點保護
1. **流 1：SM-2 記憶曲線（`[P0-01]`）**
   - `QuizCard` 作答 → `useQuizEngine.handleAnswer` → `spacedRepetition.calculateNextInterval`（`Math.round()` 整數化）→ `repository.saveSpacedRepetitionItem` → 寫本地 `mindspark_spaced_repetition` → 呼叫 `saveCloudSpacedRepetition`。
   - **故障點保護**：(a) 雲端失敗時入 `mindspark_dirty_sr`；(b) 登入時 `AppSessionContainer` 觸發 `hydrateCloudSpacedRepetition()` 與重試 dirty queue，採較新 `lastReviewDate`／較高 `repetitions` 合併至本地（寫回前檢查取消／帳號一致並以 `try/catch` 保護），防止重登歸零覆蓋雲端；(c) 登出時 `clearUserDataOnSignOut()` 清除本地與 `mindspark_dirty_sr`，避免跨帳號污染。
2. **流 2：分階段練習與草稿（`[P0-02]` + `[P1-08]`）**
   - `QuizCard` / `useChunkedPractice` → `saveChunkDraftSafely` → `storage.saveChunkDraft`（嚴格 `updatedAt` 守衛 + 可選 `userAnswerMap`）→ 完成 Chunk 時呼叫 `repository.savePracticeSession` → `saveCloudPracticeSession` 回傳 `WriteResult`。
   - **故障點保護**：(a) 入口攔截非 UUID `bankIds`（`'degraded'`）；(b) 熔斷 `'degraded'` 或 `'failed'` 時保留本地 `mindspark_practice_sessions` (`dirty: true`) 不刪快取；(c) 登出取消進行中 `syncLocalPracticeSessions`（檢查 `cancelled` + 帳號一致），不回寫、不彈幽靈 Toast。
3. **流 3：學習統計、成就與連勝結算（`[P0-04]` + `[P1-06]` + `[P1-09]`）**
   - 非 `chunked` `isFinished` 自動觸發 / `chunk_complete` / `exit` / `QuizResult` 按鈕 → `useQuizEngine.settleCurrentSession`（單一 in-flight Promise + 兩階段冪等鍵 `{ quizSessionId, statsRecorded, achievementsTracked }`）→ `repository.recordStudySession`（雲端走 `record_study_session_atomic` RPC，失敗拋錯不吞）→ `trackQuizCompletion`（失敗拋錯不吞）→ `repository.updateStreak()`（故障隔離）。
   - **故障點保護**：(a) 部分成功重試不重複累加統計；(b) `study_sessions` `UNIQUE (user_id, session_date)` 消滅多開分頁重複列。
4. **流 4：題庫編輯、Dirty Queue 與跨庫保護（`[P0-08]` + `[P1-01]` + `[P1-03]`）**
   - `BankManager`（校驗 `loadedBankId === currentBankId`）→ `CloudStorageRepository.saveQuestions` → 同步寫入 `mindspark_bank_<bankId>` + `saveCloudQuestions` → 登入 `syncLocalToCloud`（`runWithSyncLock` 含租約續期）+ `retryCleanupDirtyBanks`（原子讀寫 `mindspark_dirty_banks`）。
   - **故障點保護**：(a) 切換題庫時 `loadEditingQuestions` 以 `loadVersionRef` + `bankId` 丟棄遲到回應；(b) 空題庫跳過 `saveCloudQuestions`，補傳 `folderId`；(c) 登出清除本地銀行與 dirty queue。
5. **流 5：測驗狀態機、Battle V2 與訪客切換（`[P0-05]` + `[P0-06]` + `[P0-07]` + `[P1-02]`）**
   - `App.tsx`（唯一 `guestMode`）→ `AppSessionContainer`（透傳 `onExitGuestMode`）→ `useQuizEngine`（產生 `quizSessionId` + `RequestTicket`）→ `QuizCard`（`handleNext` advancing lock + 退出清 timer）→ `useBattleSystem`（綁定 `quizSessionId`）→ `battlePersistence`（`writeQueue` + `generation` guard 序列化 `clearV2()`）。
   - **故障點保護**：(a) 刪除題目後重整由 `restoreSession` clamp `currentIndex`/`score`；(b) 新局 `clearV2()` 阻斷飛行中 HMAC 回寫；(c) chunked 重整同 `quizSessionId` 保留合法 V2 戰鬥進度。

---

## 4. 核心架構決策（Decisions D1～D12）

- **D1（Phase 0 止血）**：`AppSessionContainer` 解構並透傳 `onExitGuestMode` 至 `AppContent`/`AppHeader`（`[P0-05]`）；`calculateNextInterval` 加 `Math.round()`（`[P0-01 Part A]`）；`getGameMode()` 加 `try/catch` 與 `typeof parsed === 'boolean'` 守衛直接保護 `initialAppState`（`[P1-08 Part A]`）；前置確認無人使用後刪除誤入的 `openspec/changes/remediate-cross-verification-defects/`（`[P3-04]`）。
- **D2（SM-2 雲端 Hydrate 與重試）**：`cloudStorage.ts` 新增 `hydrateCloudSpacedRepetition()`（以 `lastReviewDate`／`repetitions` 保守合併並包 `try/catch`）與 `mindspark_dirty_sr`（寫入失敗加入、登入同步重試並移除）；由 `AppSessionContainer` 登入初始化 effect 呼叫（檢查 `cancelled` 與 `userId`），並在 `clearUserDataOnSignOut` 清理。
- **D3（`WriteResult` 契約與分階段練習閉環）**：`types/battleTypes.ts` 定義 `WriteResult = 'saved' | 'degraded' | 'failed'`；`saveCloudPracticeSession` 回傳 `WriteResult`；將 `isCloudPracticeAvailable` 改為具 60s 冷卻 TTL 之半開重探測（覆蓋 `getCloudPracticeSessions`、`saveCloudPracticeSession`、`deleteCloudPracticeSession`、`abandonCloudPracticeSession`、`syncLocalPracticeSessions` 全部 5 個入口，並於登出重置）；非 UUID `bankIds` 於雲端邊界回傳 `'degraded'` 並保留本地；`mergeChunkedPracticeSessions` 對 `abandoned` 採單調終態 `||`；`syncLocalPracticeSessions` 寫回前重讀最新 `localStorage` 合併。
- **D4（題庫快取對稱與 Dirty Queue 原子化）**：`CloudStorageRepository.saveQuestions` 同步呼叫 `saveQuestions(bankId, questions)` 寫本地快取；`retryCleanupDirtyBanks` 結尾重讀最新 `mindspark_dirty_banks` 僅移除已處理/無效 ID；`syncLocalToCloud` 傳 `bank.folderId`、空題庫跳過 `saveCloudQuestions`、非空庫失敗時將 `localQuestions` 寫入 `mindspark_bank_<cloudBankId>` 以確保可重試。
- **D5（結算不吞錯、兩階段冪等與原子統計）**：新增 `docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql`（先以 CTE 聚合合併既有重複 `(user_id, session_date)` 列並刪冗餘列，再建 `UNIQUE (user_id, session_date)` 與使用真實欄位 `session_duration` 之 `record_study_session_atomic` RPC；前端偵測 RPC 缺失 `PGRST202`/`42883` 時安全降級）；`analytics.ts`（夾限 `correctCount <= questionsAnswered` 與 `durationSeconds <= 14400`）、`cloudRepo.recordStudySession`、`services/achievements.ts:70-83`（`unlockLocalAchievement`）與 `useAchievementTracker.trackQuizCompletion` 失敗時顯式拋錯；`Dashboard.tsx:75` 補 `.catch`；`useQuizEngine` 引入 `quizSessionId`、`inFlightSettlementRef`（含 `{ sessionId, promise }`）與兩階段完成旗標（`statsSettledSessionIdsRef` / `achievementsSettledSessionIdsRef`）；非 `chunked` `isFinished` 自動結算（失敗時彈 `toast.warning` 並保留 `QuizResult` 手動補結算）；結算成功後故障隔離呼叫 `repository.updateStreak()`。
- **D6（鎖租約續期）**：`runWithSyncLock` 的 localStorage fallback 鎖值格式改為 `${timestamp}:${ownerId}`（保留前綴純時間戳相容既有 `parseInt` 逾時檢查），每 10s 心跳僅在 `ownerId` 相符時更新前綴時間戳，`finally` 比對 `ownerId` 釋放並 `clearInterval`。
- **D7（`restoreSession` 安全邊界與 `RequestTicket`）**：`SavedQuizProgress` 擴充可選 `sessionId?`, `startedAt?`, `accumulatedMs?`, `userAnswerMap?`；`restoreSession` 將 `currentIndex` clamp 至 `[0, activeQuestions.length - 1]`、`score` clamp 至 `[0, activeQuestions.length]`，還原累積時長與 `userAnswerMap`；`startQuiz` / `restoreSession` / `startChallengeQuiz` 使用遞增 `requestTicketRef` 丟棄過期非同步結果。
- **D8（`QuizCard` Advancing Lock 與 Timer 清理）**：`QuizCard` 新增 `isAdvancingRef`（於 `question` 變更時歸零）鎖定 `handleNext()` 單題只觸發一次；`useQuizEngine` 新增 `isExitingRef` 並在 `handleExitQuiz` 期間封鎖 `nextQuestion`；`QuizCard` 卸載或退出時清空 `timerRef` / `explanationTimerRef` / `restModalTimerRef`；`question` 為 `undefined` 時渲染安全空狀態不崩潰。
- **D9（Battle V2 單一生命週期與序列化清除）**：`battlePersistence.ts` 提供依 `storage` 快取的模組單例工廠 `getSharedBattlePersistence(storage)`（保留 `createBattlePersistence` 供測試隔離），`clearV2()` 遞增 `generation` 並排入 `writeQueue`；`useBattleSystem({ quizSessionId })` 讀取 V2 時比對 `progress.sessionId === quizSessionId`（未傳 `quizSessionId` 時維持既有讀取行為相容測試），並提供同 `sessionId` `resumeBattle()` 恢復 `isActive: true`；`useQuizEngine` 移除 `L317` 直刪 V1，僅在非續練新局（`!(mode === 'chunked' && Boolean(draftState))`）時產生新 `quizSessionId` 並 `await clearBattleV2()`；`QuizCard` 僅於新 chunk 或新 `sessionId` 重置，chunked 重整同 `sessionId` 保留 V2，同 `sessionId` 關開 `gameMode` 不重置滿血。
- **D10（Loader Stale Guard 與 `BankManager` 防跨庫洗白）**：移除 `useAppDataLoader` / `AppSessionContainer` / `AppContent` 中的 `quizPoolQuestions`；`loadEditingQuestions` 補 `editingLoadVersionRef` + `bankId` 驗證並回傳 `editingQuestionsBankId`、`isEditingQuestionsLoading`；`BankManager` 若收到可選 `loadedBankId` 且 `!== currentBankId` 或 `isQuestionsLoading === true` 時停用儲存/匯入/匯出/刪除；`useChunkedPractice` / `useStudyStats` / `useChallenges` 補請求序號保護 `finally` `setLoading(false)`；`BankManager` `refreshBanks` / `handleDeleteBank` 補 `try/finally`。
- **D11（登入同步取消、Refresh 複用與 Auth 序號）**：`AppSessionContainer` 登入 `syncLocalPracticeSessions` 加上 `cancelled` + 帳號 ID 守衛與 `.catch(...)`；`useBankManager.refreshBanksData` 改為複用 `inFlightRefreshPromiseRef` 並記錄待重刷旗標，不回傳假 `[]`；`AuthContext` 導入 `authSeqRef`、`isMounted` 與 `lastUserIdRef` 守衛（偵測不同 `user.id` 直接登入時主動執行 `clearUserDataOnSignOut()` 並重置雲端練習熔斷狀態），並為 `getSession()` 補 `.catch(() => setLoading(false))`。
- **D12（草稿版本守衛嚴格化）**：`services/storage.ts` `saveChunkDraft` 移除 `isRewind` >1h 覆蓋例外，只要 `existing.updatedAt > draft.updatedAt` 一律拒絕寫入；`persistPracticeSessions` 補 `try/catch`；`ChunkDraftState` 新增可選 `userAnswerMap?` 並於 `useChunkedPractice` 恢復草稿時一併還原。

---

## 5. 端到端消費閉環核對表（No Orphan APIs）

| 新增／修改 API | 定義位置 | 生產端呼叫／消費點（100% 閉環） |
|---|---|---|
| `onExitGuestMode` 接線 | `App.tsx:41` → `AppSessionContainer.tsx` | `AppContent.tsx:326` → `AppHeader.tsx:100` |
| `hydrateCloudSpacedRepetition` / `retryDirtySpacedRepetition` | `services/cloudStorage.ts` | `components/AppSessionContainer.tsx`（登入初始化 effect） |
| `WriteResult` (`saveCloudPracticeSession`) | `services/cloudStorage.ts` | `services/cloudRepo.ts:182`、`services/cloudStorage.ts:885, 981` |
| `record_study_session_atomic` RPC + `recordStudySession` 拋錯 | `docs/migrations/` + `services/analytics.ts` | `services/cloudRepo.ts:120` → `hooks/useQuizEngine.ts:settleCurrentSession`、`components/Dashboard.tsx:75`（補 `.catch`） |
| `unlockLocalAchievement` 拋錯 | `services/achievements.ts:70-83` | `hooks/useAchievementTracker.ts:23-50` → `hooks/useQuizEngine.ts:settleCurrentSession` |
| `repository.updateStreak()` | `services/repository.ts` | `hooks/useQuizEngine.ts:settleCurrentSession`（取代零呼叫狀態） |
| `getSharedBattlePersistence` + `clearV2()` (async serialized) | `services/battle/battlePersistence.ts` | `hooks/useQuizEngine.ts`（`startQuiz`/`handlePracticeMistakes`/`startChallengeQuiz`）與 `hooks/useBattleSystem.ts` |
| `editingQuestionsBankId` / `isEditingQuestionsLoading` | `hooks/useAppDataLoader.ts` | `components/AppSessionContainer.tsx` → `components/AppContent.tsx` → `components/BankManager.tsx` |

---

## 6. 測試策略與回滾策略

- **負向回歸驗證原則**：每個分組（Group 0～3）皆獨立拆出專屬負向回歸測試任務，撰寫測試時必須先確認該測試在未修復版本上會明確失敗（Red），實作修復後轉綠（Green），嚴禁只測 Mock 自身。
- **回滾策略**：
  - 儲存層：保留 V2 key 與既有 `SavedQuizProgress`/`ChunkDraftState` 舊格式相容讀取，可單獨 revert 對應 service 函式不損毀使用者資料。
  - DB Migration：`study_sessions` unique constraint 與 `record_study_session_atomic` RPC 採冪等建立，前端保留 fallback，可獨立回滾 RPC 呼叫。
  - Git：按 Group 0→1→2→3 原子提交，任一閘門失敗可局部 `git revert` 單一 commit。

---

## 7. Design ↔ Tasks 雙向覆蓋核查表

| 設計決策 | 對應缺陷 ID | 對應 `tasks.md` 任務編號 |
|---|---|---|
| D1 | Phase 0 DB 核對、`[P3-04]`、`[P0-05]`、`[P0-01 Part A]`、`[P1-08 Part A]` | `0.1`, `0.2`, `0.3`, `0.4`, `0.5`, `0.6` |
| D2 | `[P0-01 Part B]`（SM-2 雲端 hydrate 與重試） | `1.1`, `1.6` |
| D3 | `[P0-02]`（`WriteResult`、熔斷保留、非 UUID 守衛、單調 `abandoned`） | `1.2`, `1.6` |
| D4 | `[P0-08]`（快取同步、dirty_banks 原子化、空庫/`folderId`） | `1.3`, `1.6` |
| D5 | `[P0-04]`, `[P1-06]`, `[P1-09]`（結算不吞錯、兩階段冪等、自動結算、streak、RPC） | `1.5`, `1.6`, `2.1`, `2.5` |
| D6 | `[P1-09]`（`runWithSyncLock` fallback 租約續期） | `1.5`, `1.6` |
| D7 | `[P1-02]`（`restoreSession` clamp / 時長 / `userAnswerMap` + `RequestTicket`） | `2.2`, `2.5` |
| D8 | `[P0-06]`（`QuizCard` advancing lock、timer 清理、`question` 防護） | `2.3`, `2.5` |
| D9 | `[P0-07]`（`clearV2` 序列化 + `quizSessionId` 綁定 + 移除 V1 直刪） | `2.4`, `2.5` |
| D10 | `[P1-01]`, `[P2-01]`（移除 `quizPoolQuestions`、stale guard、`BankManager` 防洗白） | `3.1`, `3.3` |
| D11 | `[P1-03]`（登出取消同步 + `.catch`、`refreshBanksData` 複用、`AuthContext` 序號） | `3.2`, `3.3` |
| D12 | `[P1-08 Part B]`（`persistPracticeSessions` try/catch、移除 `isRewind`、`userAnswerMap`） | `1.4`, `1.6` |
| 收斂驗證 | 既有測試衝突核對、文件更新、全量閘門 | `4.1`, `4.2`, `4.3` |
