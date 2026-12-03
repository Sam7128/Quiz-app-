# Spec: Sync Concurrency & Loader Sequencing Control

## MODIFIED Requirements

### Requirement: Sync concurrency lock prevents duplicate sync execution
系統 SHALL 在 `syncLocalPracticeSessions` 與 `syncLocalToCloud` 執行期間透過跨分頁安全鎖阻止並發調用（以 `navigator.locks` 為主，降級為 `mindspark_sync_lock_ts`）。當 fallback 鎖執行時間較長時，系統 MUST 定期續期鎖的時間戳租約（heartbeat renewal），鎖值格式 MUST 採用 `${timestamp}:${ownerId}`（保留前綴純時間戳相容既有 `parseInt` 逾時檢查），心跳續期與 `finally` 釋放皆 MUST 驗證 `ownerId` 一致性，防止改寫時間戳破壞 `current === token` 造成 30 秒殭屍鎖；同時維持原有的 30 秒無心跳過期接管與多頁搶鎖契約。

#### Scenario: Long-running fallback sync renews lock lease
- **WHEN** `navigator.locks` 不可用且同步作業持續超過 10 秒（例如大量題庫分批上傳）
- **THEN** `runWithSyncLock` fallback 機制 SHALL 定期更新 `mindspark_sync_lock_ts` 中屬於自身 `ownerId` 的前綴時間戳
- **AND** 在 `finally` 釋放鎖或元件卸載時先比對 `ownerId` 一致再刪除鎖並清除續期計時器

#### Scenario: Dead or frozen tab lock still expires after 30s without heartbeat
- **WHEN** 持有 fallback 鎖的分頁凍結或崩潰導致超過 30000ms 未續期
- **THEN** 後續呼叫 SHALL 仍可偵測過期鎖、記錄 `console.warn('[Sync] Detected expired fallback lock')` 並接管執行

## ADDED Requirements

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
