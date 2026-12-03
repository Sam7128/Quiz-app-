# 變更提案：P0 資料同步與測驗會話強化 (`p0-data-sync-and-session-hardening`)

## Why

2026-12-02 全專案深度法醫審計（[2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md](file:///c:/Users/user/Desktop/Quiz-app-/docs/audits/2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md)）揭露：儘管 `tsc`、`knip` 與現有 72 個測試檔／522 項 Vitest 全數綠燈，跨模組契約斷裂、靜默吞錯、離線快取黑洞與狀態機多頭所有權仍造成多項 P0 資料遺失與流程癱瘓風險。

本變更為四份 OpenSpec 路線圖的**第 1 份（最高槓桿底座止血）**，整合 **Phase 0（前置核對、備份與 O(1) 快速止血）** 與 **Phase 1（資料安全、狀態機與同步止血）**，旨在建立統一的 `WriteResult`／Fail-Fast 錯誤契約與統一 `quizSessionId`／`RequestTicket` 生命週期匯流排，徹底封堵 SM-2 寫入失敗與歸零覆蓋、分階段練習熔斷蒸發、結算假成功、Battle V2 雙向錯位、連按 Enter 越界崩潰與訪客登入無法返回等核心漏洞，為後續 Phase 2～4 提供穩固底座。

---

## 問題與證據（Phase 0 + Phase 1 嚴格對應）

> 以下每項缺陷 ID 與現行實碼行號均經 100% 唯讀實碼核實，嚴格鎖定於原報告 Phase 0 與 Phase 1 範圍，未納入 Phase 2～4 項目。

| 階段 | 缺陷／工作項 ID | 現行實碼證據（精確檔案與行號） | 核心根因與影響 |
|---|---|---|---|
| **Phase 0** | **DB 核對與本地備份** | `docs/migrations/supabase_spaced_repetition_migration.sql:10`、`PRACTICE_SESSIONS_MIGRATION.sql:7`、`supabase_study_sessions_migration.sql:4-28`、`supabase_update_streak_rpc_authuid.sql:1-66` | 線上正式／staging DB 實際 schema/RLS/RPC 與 repo migration 須先唯讀核對，並為 `localStorage` 建立快照備份，嚴禁直接對正式資料做破壞性操作。 |
| **Phase 0** | **`[P3-04]`** | `openspec/changes/remediate-cross-verification-defects/proposal.md:1-70` | 經核對全文屬於無關專案 ZenTrade AI Simulator（`src/stores/tradingStore.ts`、`server/backtest_runner.py` 等）且為 untracked 檔案，污染 `openspec list`；確認無人使用後須於 Phase 0 清理。 |
| **Phase 0** | **`[P0-05]`** | `App.tsx:9, 26-43`、`components/AppSessionContainer.tsx:18-37, 224-228`、`components/AppContent.tsx:144, 326` | `App.tsx:41` 傳入 `onExitGuestMode={() => setGuestMode(false)}`，但 `AppSessionContainer.tsx:25-29` 未解構該 prop，且 `L227` 傳外層 `guestMode` 給 `AppContent`。訪客點 Header 登入僅改內層 `appReducer`，外層永遠為 `true`，無法返回登入頁。 |
| **Phase 0 + 1** | **`[P0-01]`** | `services/spacedRepetition.ts:40, 76-82`、`docs/migrations/supabase_spaced_repetition_migration.sql:10`、`services/cloudStorage.ts:1053-1100`、`services/cloudRepo.ts:101-113`、`hooks/useQuizEngine.ts:421-430` | (1) `calculateNextInterval` 在 `L40` 回傳未取整 `interval * easinessFactor`，寫入 PostgreSQL `interval integer` 必爆 `22P02` 且回傳 `false` 被 `L430` 忽略；(2) 答題時 `cloudRepo.getSpacedRepetitionItem` 只讀未 hydrate 的 `localStorage`，重登／換機後直接以 `repetitions: 0, interval: 0` 歸零覆蓋雲端記憶曲線。 |
| **Phase 1** | **`[P0-02]`** | `services/cloudStorage.ts:17, 605-711, 723-817, 819-1047`、`services/cloudRepo.ts:172-223`、`services/storage.ts:517-526`、`docs/migrations/PRACTICE_SESSIONS_MIGRATION.sql:7` | (1) `isCloudPracticeAvailable = false` 時 `saveCloudPracticeSession`（L644, L660）靜默 `return`，`cloudRepo.ts:182-183` 誤刪本地快取造成資料黑洞，且單例布林於暫時性錯誤後永久鎖死（須改為 60s TTL 半開熔斷並覆蓋全部 5 個 cloud practice 入口）；(2) 舊版 `'default'` 題庫 ID 對上 `bank_ids UUID[]` 遭 DB `22P02` 永久拒收並卡死 dirty queue；(3) `cloudRepo.ts:174` 雲端非空忽略本地 `dirty: true`；`cloudStorage.ts:797` `&&` 讓單邊 `abandoned` 復活；`L1029` 以同步開頭舊快照整包覆寫 `localStorage`。 |
| **Phase 1** | **`[P0-04]`** | `hooks/useQuizEngine.ts:71-108, 110-127, 144-166`、`services/cloudRepo.ts:119-121`、`services/analytics.ts:18-85, 172-216`、`services/achievements.ts:61-64, 70-83`、`hooks/useAchievementTracker.ts:23-50`、`components/AppContent.tsx:163-184`、`components/Dashboard.tsx:75` | (1) 雲端 `analytics.ts` 吞錯回傳 `false`（`cloudRepo.ts:120` 丟棄）、本地 `analytics.ts:211-215`、`services/achievements.ts:61-64, 80-82` 與 `useAchievementTracker.ts:47-49` 皆 `try/catch` 吞錯，導致 `settleCurrentSession` 恆回傳 `true`（且 `Dashboard.tsx:75` `void repository.recordStudySession(..., 'focus')` 缺 `.catch` 需補防 unhandled rejection）；且欠缺冪等結算鍵使部分成功重試會重複累加；(2) `L73` 遇 `isSettlingRef.current === true` 直接回傳 `false` 而非複用 in-flight Promise；(3) 非 chunked `isFinished`（`L110-127`）未自動結算，關分頁即丟失統計。 |
| **Phase 1** | **`[P0-06]`** | `components/QuizCard.tsx:118-132, 164-166, 184-226, 314-334`、`hooks/useQuizEngine.ts:144-166, 352-375, 462-469` | (1) `handleNext`（`L209-226`）無同步 advancing lock，連按 `Enter` 將 `currentQuestionIndex` 推至越界，`QuizCard.tsx:165` 讀取 `question.type` 觸發 `TypeError` 白屏；(2) 答對最後一題後 `handleExitQuiz` 執行期間 `autoAdvance` timer 未清，800ms 到期重入 `onNext()` 與 `settleCurrentSession('chunk_complete')`。 |
| **Phase 1** | **`[P0-07]`** | `hooks/useQuizEngine.ts:317, 322-350, 377-407`、`services/battle/battlePersistence.ts:9-11, 247-311`、`hooks/useBattleSystem.ts:75, 106-138`、`components/QuizCard.tsx:140-161` | (1) `useQuizEngine.ts:317` 只刪 V1 key 且 `handlePracticeMistakes`/`startChallengeQuiz` 全未清，非 chunked 新局誤繼承舊 V2 殘血；(2) `QuizCard.tsx:156-157` 見 `hasChunkMeta` 無條件 `resetForNewChunk()`，銷毀 chunked 重整恢復的合法 V2 進度；(3) `clearV2()` 未排入 `writeQueue`（`L301-309`），飛行中 `signer.sign()` 會回寫復活舊狀態；(4) 測驗中關開 `gameMode` 可無條件刷滿 HP。 |
| **Phase 1** | **`[P0-08]`** | `services/cloudRepo.ts:75-77`、`services/cloudStorage.ts:263-389, 428-432, 490-547` | (1) `CloudStorageRepository.saveQuestions` 未同步寫入 `mindspark_bank_<bankId>`，導致 `retryCleanupDirtyBanks`（`L278-281`）在快取為 `null` 時靜默放棄重試，或用過期快取洗白雲端；(2) `retryCleanupDirtyBanks`（`L381-385`）整包覆寫 `mindspark_dirty_banks` 抹除並行新增；(3) `syncLocalToCloud` 漏傳 `bank.folderId`（`L510`）、空題庫 `[]` 在 `L431` 必拋錯留下孤兒空庫、非空庫失敗寫入錯誤 dirty key（`L517`）。 |
| **Phase 1** | **`[P1-01]` + `[P2-01]`** | `hooks/useAppDataLoader.ts:23-90`、`components/BankManager.tsx:19-26, 276-281, 318-334, 364-379, 410-439, 494-590`、`components/AppContent.tsx:40`、`hooks/useChunkedPractice.ts:97-106`、`hooks/useStudyStats.ts:19-35`、`hooks/useChallenges.ts:24-40` | `loadEditingQuestions`（`L72-84`）無 `loadVersionRef` 票據保護且 `BankManager` 無 `loadedBankId` 檢查，快速切換題庫 A→B 時 A 遲到回應覆寫畫面並把 A 題目存進 B；`quizPoolQuestions` 全文 0 消費卻每次勾選全量撈取 Supabase；`useChunkedPractice`/`useStudyStats`/`useChallenges` 在 `finally` 無條件 `setLoading(false)`；`BankManager` `refreshBanks`/`handleDeleteBank` 缺 `try/finally`。 |
| **Phase 1** | **`[P1-02]`** | `hooks/useQuizEngine.ts:168-204, 221-320`、`types/battleTypes.ts:363-371` | `restoreSession` 未對 `currentIndex`/`score` 做邊界 clamp（刪題後恢復即越界崩潰或 `>100%`）、`userAnswerMap` 歸零、重設 `sessionStartTime` 漏計先前時長；`startQuiz`/`restoreSession`/`startChallengeQuiz` 缺 `RequestTicket` 防連點覆蓋。 |
| **Phase 1** | **`[P1-03]`** | `components/AppSessionContainer.tsx:125-142`、`hooks/useBankManager.ts:44-95`、`contexts/AuthContext.tsx:25-52` | (1) `syncLocalPracticeSessions` 缺登出取消守衛與 `.catch(...)`，飛行中登出仍回寫並彈幽靈 Toast；(2) `useBankManager.refreshBanksData` 等待 `confirmDialog` 期間併發呼叫直接回傳 `[]`；(3) `AuthContext` `getSession()` 與 `onAuthStateChange()` 缺序號與 `.catch` 守衛。 |
| **Phase 1** | **`[P1-06]`** | `hooks/useStreak.ts:13-55`、`components/StreakCard.tsx:6`、`hooks/useQuizEngine.ts:90-98` | `updateStreak()` / `repository.updateStreak()` 全專案生產代碼 0 呼叫，`StreakCard` 永遠顯示 `0 天連續學習`。 |
| **Phase 1** | **`[P1-08]`** | `services/storage.ts:175-177, 295-359, 400-403`、`reducers/appReducer.ts:13`、`types/battleTypes.ts:409-416` | (1) `getGameMode()` 無 `try/catch` 且於 `appReducer.ts:13` 頂層執行，單一損毀設定鍵導致全站白屏；(2) `persistPracticeSessions` 無 `try/catch`；(3) `saveChunkDraft` 的 `isRewind`（`L301-310`）時差 >1 小時允許舊草稿覆蓋新草稿，且草稿漏保存 `userAnswerMap`。 |
| **Phase 1** | **`[P1-09]`** | `docs/migrations/supabase_study_sessions_migration.sql:4-28`、`services/analytics.ts:37-82`、`services/cloudStorage.ts:39-84` | (1) `study_sessions` 缺 `UNIQUE (user_id, session_date)`，多開分頁「先查再加法更新」造成重複列與 Lost Update；(2) `runWithSyncLock` fallback 鎖 30s 靜態逾時無租約續期，大型同步期間可能被其他分頁搶鎖。 |

---

## What Changes

- **錯誤契約與本地/雲端對稱性（根因 #1）**：
  - `calculateNextInterval` 取整（`Math.round()`）、登入雲端 SM-2 安全 hydrate 與 `mindspark_dirty_sr` 重試佇列。
  - 導入 `WriteResult` (`'saved' | 'degraded' | 'failed'`) 改造 `saveCloudPracticeSession` 及其全站呼叫點，徹底封堵熔斷資料黑洞與單邊 `abandoned` 復活，並於雲端邊界攔截非 UUID `bankIds`。
  - `CloudStorageRepository.saveQuestions` 同步本地快取、`retryCleanupDirtyBanks` 原子化更新、`syncLocalToCloud` 補傳 `folderId` 與安全處理空題庫。
  - `analytics.ts` / `cloudRepo.recordStudySession` / `useAchievementTracker` 不再靜默吞錯；新增 `study_sessions` `UNIQUE (user_id, session_date)` 與原子累加 RPC migration，以及 `runWithSyncLock` fallback 租約續期。
- **統一會話生命週期與狀態機收斂（根因 #2）**：
  - 引入統一 `quizSessionId`、兩階段冪等結算鍵與單一 in-flight Promise 複用、非 chunked `isFinished` 自動結算，並串接 `repository.updateStreak()`。
  - `battlePersistence.clearV2()` 排入 `writeQueue` 並加 generation guard（拆彈地雷 B），`useBattleSystem` 與 `QuizCard` 以可選 `quizSessionId` 綁定 V2 快照，移除 `useQuizEngine.ts:317` 直刪 V1。
  - `QuizCard` `handleNext` 同步 advancing lock 與退出 timer 清理、`restoreSession` 邊界 clamp 與時長／答案還原、`RequestTicket` 防連點。
  - `App.tsx` 收斂單一 `guestMode` 所有權、移除無效 `quizPoolQuestions`、`loadEditingQuestions` 與 `BankManager` 綁定 `loadedBankId` 防跨庫洗白、登出取消進行中同步與補 `.catch`、`AuthContext` 序號守衛、`getGameMode` / `persistPracticeSessions` / `saveChunkDraft` 防護。
  - 清理誤入的無關 OpenSpec 目錄 `openspec/changes/remediate-cross-verification-defects/`。

---

## Capabilities

### New Capabilities
- `guest-session-routing`: 收斂 `guestMode` 單一所有權並接通 `onExitGuestMode`，以及工作區誤入 OpenSpec 目錄清理規範。

### Modified Capabilities
- `spaced-due-review`: SM-2 `interval` 整數化、登入雲端 hydrate 與 `mindspark_dirty_sr` 離線重試。
- `practice-session-storage`: `WriteResult` 錯誤契約、熔斷本地保留、非 UUID `bankIds` 隔離、單調 `abandoned` 合併、登出取消同步與 `persistPracticeSessions` 防護。
- `study-session-settlement`: 顯式失敗不吞錯、兩階段冪等結算、in-flight Promise 複用、非 chunked 自動結算、串接 `updateStreak` 與 `study_sessions` 原子累加 RPC。
- `cloud-data-integrity`: `saveQuestions` 同步本地快取、`retryCleanupDirtyBanks` 原子化更新與 `syncLocalToCloud` 空題庫/`folderId` 修正。
- `sync-concurrency-control`: `runWithSyncLock` 租約續期、`loadEditingQuestions`/`BankManager` 跨庫洗白防護、domain hooks 請求序號保護、`refreshBanksData` 並發複用與 `AuthContext` 序號守衛。
- `battle-mode`: `battlePersistence.clearV2` 序列化與 generation guard、`quizSessionId` 綁定 V2 生命週期、移除直刪 V1、`QuizCard` `handleNext` advancing lock 與退出 timer 清理。
- `draft-version-guard`: 移除 `saveChunkDraft` 1 小時 `isRewind` 漏洞、可選保存 `userAnswerMap`、`getGameMode` 防護、`restoreSession` 邊界 clamp 與 `RequestTicket`。

---

## Goals & Non-Goals

### Goals
1. 100% 閉環 Phase 0 與 Phase 1 共 15 項缺陷／工作項，且每個新增／修改之 Service/Repo API 都有明確生產端呼叫者（Zero Orphan APIs）。
2. 所有既有 72 個測試檔保持相容或針對「舊 Bug 斷言」精確對齊更新，並為每組修復補齊**於未修版本證實必敗**的負向回歸測試。
3. 所有資料層與狀態機變更皆具明確回滾方案與向後相容 V2 讀取契約。

### Non-Goals（明確排除至後續 OpenSpec）
- **排除 Phase 2（`challenge-closure-and-test-hygiene`）**：好友挑戰賽 Supabase RLS/RPC（`[P0-03]`）、`SavedQuizProgress.challengeId`（`[P1-04]`）、`ChallengeList` 對手分數標籤（`[P1-05]`）、`useChallenges.pendingCount`（`[P2-04]`）、非 Phase 1 跨層直觸清理（`[P1-10]`）、假綠燈安全 E2E 重寫（`[P1-11]`）、死代碼／過期 V2 墊片／孤兒資產清理（`[P2-05..07]`、`[P3-01..03]`）。
- **排除 Phase 3（`battle-presentation-engine-v3`）**：2000ms 切題與 `RestBreakModal` 演出時間軸解耦（`[P1-07]`）、`displayHp`/`lagHp`、Canvas 2D VFX、4 軌混音（`[VFX-01..12]`）。
- **排除 Phase 4（`battle-assets-spritesheet-and-audio-v2`）**：Sprite Sheet 序列幀、寬幅背景、WebM 剪輯、`FocusTimer`/`QuizCard` `setInterval` 與 memo 效能調校（`[P2-02]`、`[P2-03]` 除 `question` undefined 與 0 題防護外之其餘項目）。

---

## Blast Radius 與高危地雷摘要

- **受影響模組**：`App.tsx`、`reducers/appReducer.ts`、`contexts/AuthContext.tsx`、`types/battleTypes.ts`、`services/{spacedRepetition,storage,cloudStorage,cloudRepo,analytics,achievements,repository}.ts`、`services/battle/battlePersistence.ts`、`hooks/{useQuizEngine,useBattleSystem,useAppDataLoader,useBankManager,useAchievementTracker,useStreak,useChunkedPractice,useStudyStats,useChallenges}.ts`、`components/{AppSessionContainer,AppContent,QuizCard,BankManager,Dashboard}.tsx`、`docs/migrations/`。
- **地雷 B 防護（`[P0-07]`）**：禁止直接將 `useQuizEngine.ts:317` 改為同步 `clearV2()`；必須讓 `clearV2()` 排入 `battlePersistence` 同一個 `writeQueue` 並搭配 generation guard，且以 `quizSessionId` 綁定 V2 快照，保護 chunked 斷線重整恢復進度不被誤殺。
- **地雷 E 防護（`[P0-02]`）**：禁止直接將 `saveCloudPracticeSession` 的 `return` 改為 `throw`；必須改回傳 `WriteResult` (`'saved' | 'degraded' | 'failed'`)，並同步更新 `cloudRepo.savePracticeSession`、`syncLocalPracticeSessions` 與 `AppSessionContainer.tsx:133`（補 `.catch`）。

---

## Acceptance Criteria

1. `openspec validate p0-data-sync-and-session-hardening --strict` 通過（Exit Code 0）。
2. Phase 0 與 Phase 1 全部缺陷 100% 閉環且無孤兒 API。
3. 實作階段完成後，`npx tsc --noEmit`（0 錯誤）、`npm test -- --run`（全量通過且含所有新增負向回歸測試）、`npm run build`（Exit Code 0）。
