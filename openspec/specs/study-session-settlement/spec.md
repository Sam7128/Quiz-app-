# Study Session Settlement Specification

## Purpose
測驗與專注計時結算統計、冪等保護與每日學習連勝規格。
## Requirements
### Requirement: All quiz exit paths settle study session statistics with idempotency protection
所有從測驗退出的路徑（`onRetry`, `onRestart`, `onHome`, `handleExitQuiz`, Chunked Practice 退出, RestBreakModal 終止退出）以及非 `chunked` 模式的正常完賽結算 SHALL 透過統一的 `quizSessionId` 結算匯流排呼叫 `recordStudySession` 與成就追蹤，並具備**顯式失敗傳遞（禁止吞錯）**、**兩階段冪等保護**與**單一 in-flight Promise 複用**。

#### Scenario: Cloud analytics or achievement failure propagates to settlement retry guard
- **WHEN** 雲端 `recordStudySession` 失敗（Supabase 錯誤）、本地 `recordLocalStudySession` 儲存異常、`services/achievements.ts` 的 `unlockLocalAchievement` 失敗或 `useAchievementTracker.trackQuizCompletion` 寫入失敗
- **THEN** `CloudStorageRepository.recordStudySession`、`recordLocalStudySession`、`unlockLocalAchievement` 與 `trackQuizCompletion` SHALL 顯式拋出 Error（不得靜默吞錯並回傳 `undefined`/`true`）
- **AND** `settleCurrentSession` SHALL 回傳 `false` 且不將該輪測驗標記為完全已結算，保留後續重試能力

#### Scenario: Two-phase idempotency prevents duplicate stats accumulation on partial retry
- **WHEN** `recordStudySession` 已寫入成功，但緊接著的 `trackQuizCompletion` 失敗導致 `settleCurrentSession` 回傳 `false`
- **AND** 使用者隨後重試結算同一 `quizSessionId`
- **THEN** 系統 SHALL 依據該 `quizSessionId` 的兩階段結算記錄跳過已成功的 `recordStudySession`，僅重試尚未成功的 `trackQuizCompletion`
- **AND** 學習統計（總題數、答對數、時長）SHALL NOT 被重複累加

#### Scenario: Concurrent settlement calls reuse the single in-flight Promise
- **WHEN** `chunk_complete` 自動結算尚未完成（`inFlightPromise` 進行中），使用者立即點擊「繼續下一階段」觸發第二次 `settleCurrentSession`
- **THEN** 第二次呼叫 SHALL await 同一個 in-flight Promise 並回傳其最終真實結果（成功時為 `true`）
- **AND** 系統 SHALL NOT 因 `isSettlingRef.current === true` 直接回傳 `false` 而誤彈結算失敗警告

#### Scenario: Non-chunked quiz auto-settles upon finishing
- **WHEN** 非 `chunked` 測驗進入 `isFinished === true`（顯示 `QuizResult`）
- **THEN** `useQuizEngine` SHALL 自動呼叫 `settleCurrentSession('complete')` 完成學習統計與成就結算
- **AND** 若自動結算失敗，系統 SHALL 顯示 `toast.warning` 提示且不標記 settled，使用者點擊 `QuizResult` 按鈕時仍可補結算
- **AND** 若使用者隨後直接關閉分頁或重整，已作答統計 SHALL 已持久化；若在 `QuizResult` 點擊「重試／重新開始／回首頁」，同一 `quizSessionId` SHALL 冪等跳過不重複累加

### Requirement: Study session settlement updates daily learning streak
測驗結算匯流排（`settleCurrentSession`）在成功完成有效測驗作答（`answeredCount > 0`）結算時，MUST 呼叫 `repository.updateStreak()` 更新使用者每日連續學習天數，且與統計／成就步驟維持故障隔離（streak 更新失敗不得導致已記錄的學習統計重複累加）。

#### Scenario: Completing a quiz updates daily learning streak
- **WHEN** 使用者完成有效測驗答題（`answeredCount > 0`）並觸發 `settleCurrentSession`
- **THEN** 系統 SHALL 呼叫 `repository.updateStreak()` 推進每日連勝記錄
- **AND** 同一 `quizSessionId` 的冪等保護 SHALL 確保重複觸發結算不會重複呼叫造成異常

### Requirement: Atomic study session daily aggregation
Supabase `study_sessions` 表 MUST 建立 `UNIQUE (user_id, session_date)` 約束與原子累加 RPC（`record_study_session_atomic`），使多開分頁並發結算時透過單一原子操作累加 `questions_answered`、`correct_count` 與 `session_duration`，徹底消除「先查再寫」的重複列與 Lost Update。Migration 建立 `UNIQUE` 約束前 MUST 先以 CTE 聚合合併既有重複 `(user_id, session_date)` 列（累加 `questions_answered`、`correct_count`、`session_duration`）並刪除多餘列，防止既有重複資料觸發 `23505`；前端 `services/analytics.ts` 偵測到 RPC 尚未部署（`PGRST202` / `42883`）時 MUST 安全降級至既有查詢／更新路徑（真實寫入失敗仍須拋錯，不得吞錯）。

#### Scenario: Concurrent multi-tab settlement aggregates atomically
- **WHEN** 使用者同時在兩個分頁完成測驗並於相同 `session_date` 寫入 `study_sessions`
- **THEN** 資料庫 SHALL 僅保留一筆 `(user_id, session_date)` 資料列
- **AND** `questions_answered`、`correct_count` 與 `session_duration` SHALL 等於兩個分頁數值的精確總和

