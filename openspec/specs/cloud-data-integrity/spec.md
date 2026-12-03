# Spec: Cloud Data Integrity

## Purpose
Maintain consistency and persistence of learning data (stats, mistakes, spaced repetition) by ensuring stable question identifiers.
## Requirements
### Requirement: Stable Question IDs
Every question MUST have a stable, unique UUID that persists across save operations. The system SHALL use `crypto.randomUUID()` to generate IDs at question creation time if no ID is provided. Non-UUID IDs (numbers, short strings) MUST be normalized to UUID format before cloud storage operations.

#### Scenario: New question gets stable ID
- **WHEN** a user creates a question (via import, AI generation, or manual entry)
- **AND** the question does not already have an `id` field
- **THEN** the system SHALL assign a UUID via `crypto.randomUUID()`
- **AND** this ID SHALL remain unchanged for the lifetime of that question

#### Scenario: Non-UUID id is normalized
- **WHEN** a question has a non-UUID `id` (numeric, short string, etc.)
- **AND** the question is being saved to cloud storage (Supabase)
- **THEN** the system SHALL replace the `id` with a newly generated UUID
- **AND** the old non-UUID id SHALL be discarded (it is incompatible with Supabase's uuid column type)

### Requirement: Cloud Save Preserves Question IDs
The `saveCloudQuestions` function MUST use Supabase `upsert` (with `onConflict: 'id'`) instead of delete-and-reinsert. Question IDs MUST be included in the upsert payload. Furthermore, the storage tables involved MUST be protected by Row Level Security (RLS) to ensure that the process cannot be exploited to overwrite or upsert IDs belonging to other users. 

當 `saveCloudQuestions` 被呼叫時，系統 SHALL 在執行 upsert **之前** 透過 `addDirtyBank(bankId)` 將該 bankId 預寫至 `mindspark_dirty_banks` localStorage 鍵。此預寫機制收斂「極限中斷」（例如用戶強制關閉分頁、行動裝置 OOM、突發斷電）期間 upsert 已成功但 cleanup（orphan 刪除）尚未執行的幽靈題目風險：由於 dirty 標記在 upsert 前已寫入，後續同步流程可在 `retryCleanupDirtyBanks` 中重試 cleanup，避免產生永久幽靈資料。

當 upsert 與 cleanup 全部成功完成後，系統 SHALL 透過 `removeDirtyBank(bankId)` 清除預寫標記。`addDirtyBank` 與 `removeDirtyBank` SHALL 為 idempotent（重複呼叫相同 bankId 不產生副作用）。

當 cleanup（delete）步驟在 upsert 成功後失敗，系統 SHALL 記錄警告並繼續不拋出（避免 rollback 已成功的 upsert），且因 dirty 標記在 upsert 前已寫入、尚未清除，下次同步可於 `retryCleanupDirtyBanks` 重試。

當 `keepIds` 為空，系統 SHALL NOT 執行全量刪除，除非呼叫者明確提供 `forceDeleteAll`（或同等明確確認旗標）。否則系統 SHALL 回傳安全、可由使用者操作的錯誤並記錄警告。

#### Scenario: Saving questions to cloud preserves IDs with Authorization
- **WHEN** an authenticated user saves a bank with 5 questions to Supabase
- **THEN** each question row SHALL retain its original `id` value
- **AND** the database SHALL accept the upsert ONLY if the user owns the resources being overwritten
- **AND** the `question_progress` (spaced repetition) records linked to these IDs SHALL remain valid

#### Scenario: Deleted questions are cleaned up
- **WHEN** an authenticated user deletes 2 of 5 questions from a bank and saves
- **THEN** the 3 remaining questions SHALL be upserted with their original IDs
- **AND** the 2 deleted questions SHALL be removed from the `questions` table
- **AND** the operation SHALL NOT use a full delete-then-reinsert strategy
- **AND** the database SHALL block deletion commands if the user is not authorized

#### Scenario: Dirty bank is pre-written before upsert
- **WHEN** `saveCloudQuestions` 被呼叫且即將執行 upsert
- **THEN** 系統 SHALL 在 upsert 前呼叫 `addDirtyBank(bankId)` 將 bankId 寫入 `mindspark_dirty_banks`
- **AND** 若 upsert 隨後失敗，dirty 標記 SHALL 保留（下次同步時重試 cleanup）
- **AND** 若 upsert 與 cleanup 全部成功，dirty 標記 SHALL 透過 `removeDirtyBank(bankId)` 移除

#### Scenario: Cleanup failure after successful upsert degrades gracefully
- **WHEN** `saveCloudQuestions` upsert 成功完成
- **AND** 後續的 cleanup delete 操作失敗（例如網路中斷、超時）
- **THEN** 系統 SHALL 記錄 `console.warn` 包含失敗原因
- **AND** 系統 SHALL NOT 拋出 Error
- **AND** 已 upsert 的題目 SHALL 保留在雲端
- **AND** 未被刪除的幽靈題目 SHALL 在雲端保留（可接受的降級行為）
- **AND** dirty-bank 標記 SHALL 保留（因 upsert 前已預寫且未在成功路徑被清除）
- **AND** 下次 `syncLocalToCloud` 觸發時 `retryCleanupDirtyBanks` SHALL 嘗試清理該 bankId

#### Scenario: Extreme interruption between upsert and cleanup-write
- **WHEN** `saveCloudQuestions` 的 upsert 成功
- **AND** 在執行 cleanup 之前發生極限中斷（分頁強關 / OOM / 斷電）
- **THEN** 此情況下 dirty 標記已於 upsert 前預寫完成（除非中斷發生在 `addDirtyBank` 寫入 localStorage 的 ~1ms 內）
- **AND** 系統 SHALL 接受 < 1ms 中斷窗口為不可避免殘餘風險
- **AND** 此殘餘風險與「不採用自訂 RPC 腳本」的安全性取捨 SHALL 明文記錄於 `docs/SECURITY_LIMITATIONS.md`

#### Scenario: Large keepIds are cleaned up in batches
- **WHEN** `keepIds.length` 超過安全上限（例如 500）
- **THEN** 系統 SHALL 以分批方式執行 cleanup
- **AND** 任一批次失敗時依「cleanup 失敗降級」策略處理

#### Scenario: Upsert failure still throws error and keeps dirty mark
- **WHEN** `saveCloudQuestions` 的 upsert 操作失敗
- **THEN** 系統 SHALL 拋出 Error 包含失敗原因
- **AND** 系統 SHALL NOT 執行 cleanup delete
- **AND** 雲端資料 SHALL 維持修改前的狀態
- **AND** 已預寫的 dirty-bank 標記 SHALL 保留（upsert 前已寫入，下次同步重試）

#### Scenario: Empty questions array requires explicit confirmation
- **WHEN** `saveCloudQuestions` 被呼叫時 `questions` 為空陣列
- **AND** `keepIds` 因此為空
- **AND** 未提供 `forceDeleteAll`
- **THEN** 系統 SHALL **不** 執行全量刪除
- **AND** 系統 SHALL 回傳可處理的錯誤或狀態，提示需要明確確認

#### Scenario: Explicit forceDeleteAll allows full cleanup with logging
- **WHEN** `saveCloudQuestions` 被呼叫時 `questions` 為空陣列
- **AND** `keepIds` 因此為空
- **AND** 提供 `forceDeleteAll = true`
- **THEN** 系統 SHALL 執行 `delete` 清除該 bank 的所有雲端題目
- **AND** 系統 SHALL 記錄 `console.info` 說明執行了全量清除

### Requirement: Cloud createBank Error Handling
When `createCloudBank` fails (returns `null`), `CloudStorageRepository.createBank` MUST throw an error instead of returning a `BankMetadata` with `id: ''`.

#### Scenario: createBank failure propagates error
- **WHEN** `createCloudBank` returns `null` (Supabase error)
- **THEN** `CloudStorageRepository.createBank` SHALL throw an `Error`
- **AND** the calling code SHALL catch and display a user-friendly error message

### Requirement: addDirtyBank and removeDirtyBank are idempotent
`addDirtyBank(bankId)` 與 `removeDirtyBank(bankId)` SHALL 為 idempotent；且 `retryCleanupDirtyBanks` 在清理已處理或無效的 dirty bank 時，MUST 採用原子化讀取-修改-寫入（re-read latest `mindspark_dirty_banks` 並僅移除已成功處理或明確無效的 ID），禁止在多趟非同步 `await` 後以執行開頭的快照整包覆寫 `mindspark_dirty_banks` 而抹除並行新增的 dirty bank。

#### Scenario: Concurrent addDirtyBank during retryCleanupDirtyBanks is preserved
- **WHEN** `retryCleanupDirtyBanks` 正在非同步清理 `bank-A`
- **AND** 期間另一操作透過 `addDirtyBank('bank-B')` 將 `bank-B` 加入 `mindspark_dirty_banks`
- **THEN** `retryCleanupDirtyBanks` 完成並移除 `bank-A` 後，`mindspark_dirty_banks` SHALL 仍保留 `'bank-B'`

#### Scenario: Repeated addDirtyBank and missing removeDirtyBank remain idempotent
- **WHEN** `addDirtyBank('bank-A')` 重複呼叫或 `removeDirtyBank('bank-X')` 移除不存在的項目
- **THEN** 系統 SHALL 不重複寫入、不拋出例外，且於 localStorage 異常時僅記錄 `console.warn`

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

