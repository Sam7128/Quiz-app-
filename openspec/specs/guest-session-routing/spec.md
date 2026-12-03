# guest-session-routing Specification

## Purpose
TBD - created by archiving change p0-data-sync-and-session-hardening. Update Purpose after archive.
## Requirements
### Requirement: Single guest mode ownership enables returning to login
系統 MUST 以 `App.tsx` 的 `guestMode` state 作為訪客模式的唯一所有權來源。`AppSessionContainer` MUST 解構並透傳 `onExitGuestMode` 至 `AppContent` 與 `AppHeader`，確保訪客在 Header 點擊「登入」按鈕時立即返回 `Login` 頁面，並可順利登入正式帳號觸發雲端同步。

#### Scenario: Guest clicks login button in header and returns to Login page
- **WHEN** 使用者以訪客模式進入系統（`user === null && guestMode === true`）
- **AND** 點擊 `AppHeader` 上的「登入」按鈕（觸發 `onLoginRedirect`）
- **THEN** `App.tsx` 的 `guestMode` SHALL 更新為 `false`
- **AND** 畫面 SHALL 立即切換回 `Login` 頁面

### Requirement: Workspace OpenSpec directory hygiene
在執行清理前經前置確認（確認為未追蹤且無本專案任務引用）後，系統 MUST 移除誤入的無關專案 OpenSpec 變更目錄 `openspec/changes/remediate-cross-verification-defects/`（ZenTrade AI Simulator 殘留），確保 `openspec list` 僅反映 MindSpark 專案之真實變更。

#### Scenario: Irrelevant ZenTrade OpenSpec directory is removed after pre-check
- **WHEN** 執行 `openspec list --json`
- **THEN** 輸出清單 SHALL NOT 包含 `remediate-cross-verification-defects`

