# Spec: Spaced Due Review Hardening

## ADDED Requirements

### Requirement: SM-2 interval calculation produces integer days
`services/spacedRepetition.ts` 中的 `calculateNextInterval` MUST 對計算結果執行 `Math.round()`，確保回傳值永遠為非負整數天數，以符合 PostgreSQL `question_progress.interval`（`INTEGER`）欄位約束，避免產生 `22P02` 寫入失敗。

#### Scenario: Fractional interval product is rounded to integer
- **WHEN** 題目連對 `repetitions >= 2` 且 `interval * easinessFactor` 產生小數（例如 `6 * 1.96 = 11.76` 或 `15 * 2.5 = 37.5`）
- **THEN** `calculateNextInterval` SHALL 回傳四捨五入後的整數（例如 `12`、`38`）
- **AND** `updateSpacedRepetition` 輸出的 `interval` SHALL 為整數且不超過 `MAX_INTERVAL_DAYS`

#### Scenario: Existing integer intervals remain unchanged
- **WHEN** `interval * easinessFactor` 為整數（例如 `10 * 2.5 = 25`）
- **THEN** `calculateNextInterval` SHALL 回傳 `25`

### Requirement: Cloud spaced repetition hydration and offline retry on login
系統 MUST 在已登入使用者初始化或同步時，將雲端 `question_progress`（SM-2 紀錄）安全 hydrate 至本地 `localStorage`（採較新 `lastReviewDate` / 較高 `repetitions` 的保守合併策略，不得以空本地狀態覆蓋雲端進度）；寫回 `localStorage` 前 MUST 檢查取消與帳號一致守衛並以 `try/catch` 保護，防止跨帳號污染或未處理例外。且當 `saveCloudSpacedRepetition` 寫入失敗時，系統 MUST 將對應 `questionId` 納入離線重試佇列 `mindspark_dirty_sr` 並於下次同步重試。

#### Scenario: Re-login or cross-device answer preserves cloud SM-2 curve
- **WHEN** 使用者登出清除本地資料後重新登入（或於新裝置登入）
- **AND** 使用者對已有雲端 `repetitions = 4, interval = 15` 的題目作答
- **THEN** 登入階段 hydrate SHALL 已將該題雲端 SM-2 紀錄合併回本地快取
- **AND** `handleAnswer` 讀取該題進度時 SHALL 延續 `repetitions = 4` 計算下一階段間隔，不得歸零重置為 `repetitions: 0` 覆蓋雲端

#### Scenario: Cloud SM-2 upsert failure is queued for retry
- **WHEN** `saveCloudSpacedRepetition` 因暫時性網路錯誤或 DB 異常失敗（回傳 `false`）
- **THEN** 系統 SHALL 將該 `questionId` 原子寫入 `mindspark_dirty_sr` 重試佇列（保持本地最新紀錄）
- **AND** 下次登入同步或連線重試成功後 SHALL 自 `mindspark_dirty_sr` 移除該 `questionId`
