# sync-concurrency-control Specification

## Purpose
TBD - created by archiving change security-and-sync-hardening. Update Purpose after archive.
## Requirements
### Requirement: Sync concurrency lock prevents duplicate sync execution
系統 SHALL 在 `syncLocalPracticeSessions` 與 `syncLocalToCloud` 執行期間透過跨分頁安全鎖阻止並發調用（以 `navigator.locks` 為主，降級為 `mindspark_sync_lock_ts`）。當 fallback 鎖執行時間較長時，系統 MUST 定期續期鎖的時間戳租約（heartbeat renewal），鎖值格式 MUST 採用 `${timestamp}:${ownerId}`（保留前綴純時間戳相容既有 `parseInt` 逾時檢查），心跳續期與 `finally` 釋放皆 MUST 驗證 `ownerId` 一致性，防止改寫時間戳破壞 `current === token` 造成 30 秒殭屍鎖；同時維持原有的 30 秒無心跳過期接管與多頁搶鎖契約。

#### Scenario: Long-running fallback sync renews lock lease
- **WHEN** `navigator.locks` 不可用且同步作業持續超過 10 秒（例如大量題庫分批上傳）
- **THEN** `runWithSyncLock` fallback 機制 SHALL 定期更新 `mindspark_sync_lock_ts` 中屬於自身 `ownerId` 的前綴時間戳
- **AND** 在 `finally` 釋放鎖或元件卸載時先比對 `ownerId` 一致再刪除鎖並清除續期計時器

#### Scenario: Dead or frozen tab lock still expires after 30s without heartbeat
- **WHEN** 持有 fallback 鎖的分頁凍結或崩潰導致超過 30000ms 未續期
- **THEN** 後續呼叫 SHALL 仍可偵測過期鎖、記錄 `console.warn('[Sync] Detected expired fallback lock')` 並接管執行

### Requirement: syncLocalToCloud limits concurrent bank uploads
系統 SHALL 對 `syncLocalToCloud` 的 bank 上傳加入並發上限，避免一次性觸發大量請求造成 Rate Limit。

#### Scenario: Concurrency is capped
- **WHEN** 使用者有 50 個 bank 需要同步
- **THEN** 系統 SHALL 以固定並發上限分批處理（例如每批 3~5 個）
- **AND** 系統 SHALL 仍回傳完整的成功/失敗摘要

### Requirement: syncLocalToCloud returns failure summary
系統 SHALL 回傳同步摘要（成功/失敗 bank IDs 與錯誤訊息），供 UI 呈現部分失敗與重試入口。

#### Scenario: Partial failure summary is returned
- **WHEN** 同步過程中有部分 bank 失敗
- **THEN** 回傳結果 SHALL 包含失敗 bank 的識別與錯誤訊息

### Requirement: syncLocalToCloud uses Promise.allSettled for fault isolation
系統 SHALL 在 `syncLocalToCloud` 中使用 `Promise.allSettled` 替代 `Promise.all`，以確保單一 bank 的同步失敗不會中斷其他 bank 的同步。

#### Scenario: One bank fails while others succeed
- **WHEN** 使用者有 3 個本機 bank 需要同步
- **AND** 第 2 個 bank 的 `createCloudBank` 失敗（例如網路超時）
- **THEN** 第 1 個和第 3 個 bank 的同步 SHALL 正常完成
- **AND** 系統 SHALL 記錄第 2 個 bank 的失敗原因至 console.error
- **AND** 函式 SHALL NOT 拋出 unhandled rejection

#### Scenario: All banks fail
- **WHEN** 所有 bank 的同步都失敗（例如 Supabase 完全不可用）
- **THEN** 系統 SHALL 記錄所有失敗原因
- **AND** 函式 SHALL 正常返回（不拋錯）
- **AND** 本機資料 SHALL 不受影響

#### Scenario: All banks succeed
- **WHEN** 所有 bank 的同步都成功
- **THEN** 行為 SHALL 與使用 `Promise.all` 時完全一致

### Requirement: Sync lock uses typed Window interface extension
若 NavigatorLocks 在專案 TypeScript lib.dom.d.ts 中型別不完整，`types/global.d.ts` SHALL 補充 `NavigatorLocks` 介面擴充以避免 `as any`。`navigator.locks.request` 的存取 SHALL 通過 TypeScript 編譯不需 `as any`。

#### Scenario: Sync lock access with typed interface
- **WHEN** `syncLocalPracticeSessions` 讀寫 `navigator.locks.request`
- **THEN** 存取 SHALL 通過 `navigator.locks.request`（無需 `as any` 轉型）
- **AND** TypeScript 編譯 SHALL 通過 `npx tsc --noEmit` 無型別錯誤

#### Scenario: global.d.ts declares fallback lock types as needed
- **WHEN** TypeScript 編譯器處理 `cloudStorage.ts`
- **THEN** 若 lib.dom.d.ts 的 `NavigatorLocks` 型別不完整，`types/global.d.ts` SHALL 包含補充宣告
- **AND** 專案中 SHALL 不存在 any `as any` 表達式用於 sync lock 存取

### Requirement: Cross-tab sync lock via Web Locks API
`syncLocalPracticeSessions` 與 `syncLocalToCloud` SHALL 透過 `navigator.locks.request(SYNC_LOCK_NAME, { mode: 'exclusive' }, callback)` 取得跨分頁排他鎖。`SYNC_LOCK_NAME` 為模組常數 `'mindspark_practice_sync'`。Callback SHALL 傳入非同步邏輯，且鎖的持有期 SHALL 完整包覆 Supabase 雲端請求與本地寫入，直至 Promise resolve。

#### Scenario: Web Locks acquired successfully
- **WHEN** `navigator.locks.request` 可用且鎖為空閒
- **THEN** Web Locks API SHALL 執行 callback
- **AND** 同步邏輯 (包含網路與本地 I/O) SHALL 在 callback 內執行
- **AND** Promise resolve 後鎖 SHALL 自動釋放

#### Scenario: BANKS_META updates protected by lock
- **WHEN** `syncLocalToCloud` 觸發
- **THEN** 其讀取與更新本地 `BANKS_META` (寫入 `cloudSyncedAt`) 的全部非同步操作 SHALL 完整在 `runWithSyncLock` 封裝中被執行
- **AND** 多個分頁同時登入時，對 `BANKS_META` 的讀寫會依序序列化執行，無法並發 Race。

### Requirement: Stale-response protection for editing bank loader and domain hooks
系統 MUST 移除未消費的 `quizPoolQuestions` 全量撈取邏輯，並為 `useAppDataLoader.loadEditingQuestions` 補齊 `loadVersionRef` + `bankId` 票據保護；`BankManager` MUST 透過可選 `loadedBankId` 與 `isQuestionsLoading` 確認目前顯示的題目與 `currentBankId` 一致後才允許編輯、匯入或匯出，防止快速切換題庫時發生跨庫洗白。此外，`useChunkedPractice`、`useStudyStats` 與 `useChallenges` 的資料抓取 MUST 使用請求序號與掛載守衛保護 `finally` 中的 `setLoading(false)`，且 `BankManager` 的 `refreshBanks` 與 `handleDeleteBank` MUST 使用 `try/finally` 釋放 loading 狀態。

#### Scenario: Rapid bank switching rejects stale editingQuestions response
- **WHEN** 使用者快速從題庫 A 切換至題庫 B，且題庫 A 的 `getQuestions('A')` 慢於題庫 B 的 `getQuestions('B')` 回傳
- **THEN** `loadEditingQuestions` SHALL 丟棄題庫 A 的遲到回應
- **AND** `BankManager` 在 `loadedBankId !== currentBankId` 期間 SHALL 鎖定或阻擋儲存/匯入/刪除，確保不會將題庫 A 的題目寫入題庫 B

#### Scenario: Domain hook stale request does not clobber loading or logged-out state
- **WHEN** `useChunkedPractice`、`useStudyStats` 或 `useChallenges` 觸發連續兩次抓取，或請求飛行中登出
- **THEN** 僅最新請求序號且仍處於掛載／對應認證狀態的結果 SHALL 更新 state 與執行 `setLoading(false)`

### Requirement: Concurrent bank refresh and auth state sequencing
`useBankManager.refreshBanksData` 在持有 `isRefreshingRef` 等待 `confirmDialog` 期間，若收到新的刷新請求 MUST 複用進行中 Promise 或標記待重刷，不得直接回傳空陣列 `[]` 誤導呼叫端。`AuthContext` MUST 為 `getSession()` 與 `onAuthStateChange()` 建立事件序號／掛載守衛並為 `getSession()` 補上 `.catch(...)`，同時追蹤 `lastUserIdRef`，當 `SIGNED_IN` 偵測到不同 `user.id`（未經 `SIGNED_OUT` 直接切帳號）時亦 MUST 執行 `clearUserDataOnSignOut()`，防止晚回的 `getSession()` 覆寫較新的認證事件、跨帳號殘留資料或使 `loading` 永久卡死在 `true`。

#### Scenario: Concurrent refreshBanksData does not return empty array prematurely
- **WHEN** `refreshBanksData` 正在等待使用者操作 `confirmDialog`
- **AND** 另一流程呼叫 `refreshBanksData()`
- **THEN** 第二次呼叫 SHALL await 同一進行中任務（或於完成後重刷）並回傳真實題庫清單，不得回傳假 `[]`

#### Scenario: Late getSession does not override newer auth state change
- **WHEN** `onAuthStateChange` 已先觸發 `SIGNED_OUT`（或切換至 `userB`），隨後初始 `getSession()` 才 resolve 舊 session
- **THEN** `AuthContext` SHALL 忽略過期的 `getSession()` 回應
- **AND** 若 `getSession()` 發生網路異常，`.catch(...)` SHALL 確保 `loading` 最終設為 `false`

