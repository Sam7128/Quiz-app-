# Spec: Battle Mode Session & Input Hardening

## ADDED Requirements

### Requirement: Battle state reset on chunk boundary
戰鬥系統 SHALL 透過統一的 `quizSessionId` 綁定 V2 戰鬥狀態快照（`BattleProgressState.sessionId`）。當進入新測驗局或進入新的 Chunk 時，系統 MUST 重置戰鬥狀態；但當 `chunked` 模式因斷線重整恢復同一個進行中 `quizSessionId` 時，系統 MUST 保留並恢復從 V2 讀回的合法戰鬥進度，不得無條件呼叫 `resetForNewChunk()` 銷毀既有進度。

#### Scenario: Chunked page reload restores valid V2 battle progress
- **WHEN** 使用者在 `chunked` 模式進行中重新整理頁面並恢復同一 `quizSessionId` 與 `chunkIndex` 的草稿
- **AND** `battlePersistence.load()` 讀回同一 `sessionId` 的有效 V2 戰鬥進度（例如怪物殘血、連擊數 > 0）
- **THEN** `QuizCard` / `useBattleSystem` SHALL 保留該戰鬥進度繼續對戰
- **AND** 不得觸發 `resetForNewChunk()` 將其歸零

#### Scenario: Advancing to a new chunk resets battle state
- **WHEN** 使用者完成當前 Chunk 並進入下一個 `chunkIndex`
- **THEN** 系統 SHALL 重置戰鬥狀態（`streak`、`questionsAnswered` 歸零並重新生成怪物）

### Requirement: Game Mode toggle during an in-progress chunk
當使用者在測驗或分階段練習進行中切換 `gameMode` 時，系統 MUST 維持安全可預期的戰鬥生命週期，不得允許透過「關閉再開 `gameMode`」把已受損的主角 HP 無條件刷滿至 100。當在同一個 `quizSessionId` 中關閉再重新開啟 `gameMode` 時，`useBattleSystem` MUST 透過 `resumeBattle()`（或同 `sessionId` 恢復契約）將既有戰鬥進度的 `isActive` 恢復為 `true`，不得重置滿血。

#### Scenario: Toggling gameMode OFF then ON mid-quiz does not heal hero to full HP
- **WHEN** 使用者在同一個 `quizSessionId` 測驗進行中（主角 HP < 100）將 `gameMode` 關閉後再重新開啟
- **THEN** 系統 SHALL 恢復該 `quizSessionId` 對應的既有戰鬥進度（保留受損 HP 並恢復 `isActive: true`），或依安全規則避免重置滿血刷分

### Requirement: Double submission prevention in QuizCard
`QuizCard` 的 `handleNext` MUST 具備同步 advancing lock（於同一題作答後僅允許推進一次），防止快速連按 `Enter` 或連點按鈕對舊閉包重複呼叫 `onNext()` 造成 `currentQuestionIndex` 越界崩潰；且在 `handleExitQuiz` 執行期間或元件卸載時，MUST 立即清除所有計時器（含 `autoAdvanceOnCorrect` timer），並對 `question` 為 `undefined` 的異常邊界提供安全防呆渲染。

#### Scenario: Rapid Enter presses after answering advance at most one question
- **WHEN** 使用者答對倒數第二題或最後一題後在 50ms 內連續按下 3 次 `Enter`
- **THEN** `handleNext` SHALL 僅執行第一次推進
- **AND** `useQuizEngine.nextQuestion` SHALL NOT 將 `currentQuestionIndex` 推至 `>= activeQuestions.length` 導致 `question.type` TypeError

#### Scenario: Exit during autoAdvance delay cancels pending onNext transition
- **WHEN** 使用者開啟 `autoAdvanceOnCorrect` 並答對題目，在 800ms / 2000ms 計時器尚未到期前按 `Esc` 觸發 `handleExitQuiz`
- **THEN** `QuizCard` / `useQuizEngine` SHALL 立即取消待執行的 `autoAdvance` 計時器並封鎖退出中的 `nextQuestion`
- **AND** 計時器到期後 SHALL NOT 觸發 `onNext()` 或重入 `settleCurrentSession('chunk_complete')`

### Requirement: Serialized V2 battle persistence cleanup bound to quizSessionId
`useBattleSystem` 與 `useQuizEngine` MUST 共用同一個 `battlePersistence` 實例（依 `storage` 快取的模組單例，並保留 `createBattlePersistence(storage, signer)` 供單元測試隔離）。`battlePersistence.clearV2()` MUST 排入與 `write()` 相同的非同步 `writeQueue` 並搭配 generation/epoch guard，確保清除指令之後不會被先前飛行中的非同步 HMAC `signer.sign()` 回寫復活舊狀態；且 `useQuizEngine` 啟動一般測驗、錯題複習與挑戰賽新局時 MUST 透過統一的序列化 V2 清除契約（或新 `quizSessionId`），禁止在 `useQuizEngine` 直接操作 `localStorage.removeItem(STORAGE_KEYS.BATTLE_STATE)` 遺留 V2 殘血。當 `startQuiz` 處於 `mode === 'chunked' && Boolean(draftState)`（分階段斷線重整恢復）時 MUST 跳過 `clearV2()` 並沿用該 chunk 會話識別碼，僅在開新局或切換新 chunk 時執行 `clearV2()`。

#### Scenario: In-flight HMAC write cannot resurrect cleared V2 battle state
- **WHEN** `battlePersistence.write(oldState)` 正在等待非同步 `signer.sign()` 完成
- **AND** 新測驗局呼叫 `await battlePersistence.clearV2()`
- **THEN** `clearV2()` SHALL 遞增 generation token 並排入 `writeQueue`
- **AND** 舊 `write(oldState)` 即使 resolve 也不得寫回 `mindspark_battle_state_v2` 與 `_sig`，最終 V2 狀態 SHALL 為空

#### Scenario: Starting new standard or mistake quiz starts with fresh battle state
- **WHEN** 上一場測驗結束並留下 `mindspark_battle_state_v2`（殘血狀態）
- **AND** 使用者透過 `startQuiz` 或 `handlePracticeMistakes` 開啟全新測驗局（新 `quizSessionId`）
- **THEN** 新局 SHALL 啟動全新滿血戰鬥，不得繼承上一場的殘血與怪物狀態
