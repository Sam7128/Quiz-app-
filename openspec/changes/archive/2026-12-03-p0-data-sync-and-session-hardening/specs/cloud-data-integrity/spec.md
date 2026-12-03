# Spec: Cloud Data Integrity Hardening

## MODIFIED Requirements

### Requirement: addDirtyBank and removeDirtyBank are idempotent
`addDirtyBank(bankId)` 與 `removeDirtyBank(bankId)` SHALL 為 idempotent；且 `retryCleanupDirtyBanks` 在清理已處理或無效的 dirty bank 時，MUST 採用原子化讀取-修改-寫入（re-read latest `mindspark_dirty_banks` 並僅移除已成功處理或明確無效的 ID），禁止在多趟非同步 `await` 後以執行開頭的快照整包覆寫 `mindspark_dirty_banks` 而抹除並行新增的 dirty bank。

#### Scenario: Concurrent addDirtyBank during retryCleanupDirtyBanks is preserved
- **WHEN** `retryCleanupDirtyBanks` 正在非同步清理 `bank-A`
- **AND** 期間另一操作透過 `addDirtyBank('bank-B')` 將 `bank-B` 加入 `mindspark_dirty_banks`
- **THEN** `retryCleanupDirtyBanks` 完成並移除 `bank-A` 後，`mindspark_dirty_banks` SHALL 仍保留 `'bank-B'`

#### Scenario: Repeated addDirtyBank and missing removeDirtyBank remain idempotent
- **WHEN** `addDirtyBank('bank-A')` 重複呼叫或 `removeDirtyBank('bank-X')` 移除不存在的項目
- **THEN** 系統 SHALL 不重複寫入、不拋出例外，且於 localStorage 異常時僅記錄 `console.warn`

## ADDED Requirements

### Requirement: Cloud question saves synchronize local bank cache
`CloudStorageRepository.saveQuestions(bankId, questions)` 在接收題庫更新時，MUST 同步將最新題目陣列寫入本地快取 `mindspark_bank_<bankId>`（同時維持既有 `saveCloudQuestions` 預寫 `mindspark_dirty_banks` 與失敗重試機制），確保雲端寫入失敗後 `retryCleanupDirtyBanks` 能讀取最新本地權威題目重試，而非因本地快取為 `null` 靜默放棄或以過期快取洗白雲端。

#### Scenario: Cloud save failure retains latest questions in local cache for dirty retry
- **WHEN** 已登入使用者編輯題庫 `bank-1` 並呼叫 `CloudStorageRepository.saveQuestions('bank-1', updatedQuestions)`
- **AND** Supabase upsert 失敗並留下 `mindspark_dirty_banks` 標記
- **THEN** `localStorage['mindspark_bank_bank-1']` SHALL 已同步更新為 `updatedQuestions`
- **AND** 後續 `retryCleanupDirtyBanks()` 執行時 SHALL 讀取 `updatedQuestions` 完成雲端同步並清除 dirty 標記

### Requirement: syncLocalToCloud preserves folderId and handles empty banks safely
`syncLocalToCloud` 在將本機題庫上傳至雲端時，MUST 傳遞 `bank.folderId` 至 `createCloudBank`，對題目數為 `0` 的空題庫 MUST 跳過 `saveCloudQuestions`（避免觸發 `forceDeleteAll=false` 保護性錯誤並留下雲端孤兒空庫），且當非空題庫的 `saveCloudQuestions` 失敗時，MUST 確保記錄可被 `retryCleanupDirtyBanks` 正確重試的雲端 bank ID 與本地快取對應。

#### Scenario: syncLocalToCloud preserves folderId and skips empty bank question upsert
- **WHEN** 本機存在隸屬於資料夾 `folder-1` 的空題庫（`questions.length === 0`）與非空題庫（隸屬 `folder-2`）執行 `syncLocalToCloud`
- **THEN** `createCloudBank` SHALL 接收對應的 `folderId`（`'folder-1'`、`'folder-2'`）
- **AND** 空題庫在雲端建庫成功後 SHALL 跳過 `saveCloudQuestions`，不拋出 `Prevented accidental deletion of all questions` 錯誤
- **AND** 該空題庫 SHALL 正常寫回 `cloudSyncedAt` 不會於下次登入重複建立

#### Scenario: Non-empty bank save failure during syncLocalToCloud remains retryable
- **WHEN** `syncLocalToCloud` 建立雲端題庫 `cloudBankId` 成功，但隨後的 `saveCloudQuestions(cloudBankId, localQuestions)` 失敗
- **THEN** 系統 SHALL 確保 `mindspark_bank_<cloudBankId>` 存有 `localQuestions` 快取且 `mindspark_dirty_banks` 包含 `cloudBankId`
- **AND** 下次 `retryCleanupDirtyBanks()` SHALL 能成功完成該題庫的雲端寫入
