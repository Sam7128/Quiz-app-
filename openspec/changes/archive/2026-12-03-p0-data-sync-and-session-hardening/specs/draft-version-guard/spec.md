# Spec: Draft Version Guard & Session Restore Hardening

## MODIFIED Requirements

### Requirement: saveChunkDraft performs updatedAt comparison before write
`saveChunkDraft` 函式 SHALL 在寫入 localStorage 之前，嚴格比較傳入草稿的 `updatedAt` 與現有草稿的 `updatedAt`。若現有草稿的 `updatedAt` 嚴格大於傳入草稿的 `updatedAt`，系統 MUST 一律拒絕覆寫並記錄警告（移除原時差超過 1 小時允許 `isRewind` 覆蓋舊草稿的安全漏洞）。`ChunkDraftState` SHALL 支援可選的 `userAnswerMap` 欄位以完整還原答題作答狀態。

#### Scenario: Stale draft with >1 hour clock difference cannot overwrite newer draft
- **WHEN** 現有草稿 `updatedAt` 為 `10_000_000`，傳入較舊草稿 `updatedAt` 為 `1_000_000`（差距超過 1 小時）
- **THEN** `saveChunkDraft` SHALL 拒絕覆寫並記錄 `console.warn`
- **AND** `localStorage` 中仍保留 `updatedAt = 10_000_000` 的較新草稿

#### Scenario: Optional userAnswerMap is preserved across draft save and restore
- **WHEN** 草稿包含 `userAnswerMap` 時進行儲存與讀取，且當草稿不含 `userAnswerMap` 時保持選填相容
- **THEN** 含 `userAnswerMap` 的草稿還原後 SHALL 完整保留已作答選項紀錄
- **AND** 不含 `userAnswerMap` 的舊格式草稿 SHALL 不會被強補多餘欄位而破壞既有深比較契約

## ADDED Requirements

### Requirement: Defensive game mode initialization and session restore bounds
`services/storage.ts` 中的 `getGameMode()` MUST 使用 `try/catch` 包裹 `JSON.parse` 並驗證結果為 `boolean`，在 `localStorage` 資料損毀時安全降級回傳預設值 `true`（不導致 `reducers/appReducer.ts` 頂層模組初始化白屏）。`useQuizEngine.restoreSession` MUST 對 `currentIndex` 與 `score` 進行邊界 clamp、透過 `SavedQuizProgress` 可選欄位（`startedAt`、`accumulatedMs`、`userAnswerMap`、`sessionId`）保留既有學習時長與作答紀錄，且 `startQuiz` / `restoreSession` / `startChallengeQuiz` MUST 使用 `RequestTicket` 防止快速連點造成過期非同步載入覆蓋。

#### Scenario: Corrupted mindspark_game_mode does not crash app startup
- **WHEN** `localStorage['mindspark_game_mode']` 包含損毀 JSON（如 `"{bad"`）或非布林值（如 `"123"`）
- **THEN** `getGameMode()` SHALL 安全捕獲異常、記錄警告並回傳 `true`
- **AND** 應用啟動與 `initialAppState` 初始化 SHALL 正常完成不白屏

#### Scenario: restoreSession clamps out-of-bounds index and score after question deletion
- **WHEN** 儲存的進度為 `currentIndex = 4, score = 4`，但題庫被刪除後只剩 2 題（`activeQuestions.length = 2`）
- **THEN** `restoreSession` SHALL 將 `currentIndex` 安全夾限在合法範圍內（`< activeQuestions.length`）且 `score <= activeQuestions.length`
- **AND** 若 `SavedQuizProgress` 附帶 `startedAt` / `accumulatedMs` / `userAnswerMap`，恢復後 SHALL 保留累積時長與作答紀錄
