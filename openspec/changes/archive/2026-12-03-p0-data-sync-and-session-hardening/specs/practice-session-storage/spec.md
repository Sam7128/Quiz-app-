# Spec: Practice Session Storage Hardening

## MODIFIED Requirements

### Requirement: CloudStorageRepository practice session implementation
`CloudStorageRepository` SHALL 通過 Supabase API 操作 `practice_sessions` 表，並透過明確的 `WriteResult`（`'saved' | 'degraded' | 'failed'`）契約回報雲端寫入狀態，禁止在熔斷或失敗時靜默成功並刪除本地快取。非 UUID 格式的舊版題庫 ID（如 `'default'`）MUST 於雲端寫入邊界攔截並僅保留於本地，不得送入 `bank_ids UUID[]` 導致永久性 `22P02` 錯誤卡死同步佇列。

#### Scenario: Cloud save succeeds and clears local cache
- **WHEN** 已登入使用者完成一個 Chunk 且 `saveCloudPracticeSession` 回傳 `'saved'`
- **THEN** `CloudStorageRepository.savePracticeSession` SHALL 確認雲端寫入成功後才移除本地對應 session 快取
- **AND** `updated_at` SHALL 更新為當前時間戳

#### Scenario: Circuit-breaker degraded mode preserves local cache
- **WHEN** `isCloudPracticeAvailable`（具 60 秒冷卻 TTL 之半開重探測機制，涵蓋 `getCloudPracticeSessions`、`saveCloudPracticeSession`、`deleteCloudPracticeSession`、`abandonCloudPracticeSession` 與 `syncLocalPracticeSessions` 全部 5 個入口，並於登出時重置）處於冷卻期，或 Supabase 回報 `schema cache` / 表缺失錯誤觸發熔斷
- **THEN** `saveCloudPracticeSession` SHALL 回傳 `'degraded'`（不得靜默回傳 `void` 假裝成功），且冷卻期過後 SHALL 允許半開重探測恢復雲端同步
- **AND** `CloudStorageRepository.savePracticeSession` SHALL 保留本地 `mindspark_practice_sessions` 快取並標記 `dirty: true`（不得呼叫 `removeLocalPracticeSessionCache`）

#### Scenario: Cloud getPracticeSessions merges local dirty sessions
- **WHEN** `CloudStorageRepository.getPracticeSessions()` 取得非空雲端資料，且本地同時存在 `dirty: true` 的離線進度
- **THEN** 系統 SHALL 將本地 `dirty: true` sessions 與雲端結果合併（採用更先進的進度／最新狀態）
- **AND** 不得因為雲端非空而丟棄本地未同步的離線進度

#### Scenario: Non-UUID bankIds are guarded before cloud upsert
- **WHEN** 分階段練習包含非 UUID 格式的 `bankIds`（例如舊版遷移 ID `'default'`）
- **THEN** 雲端寫入邊界 SHALL 跳過該筆對 Supabase `practice_sessions` 的 upsert，回傳 `'degraded'` 並保留於本地
- **AND** 系統 SHALL 記錄 `console.warn` 且不阻斷其他合法 UUID sessions 的同步

### Requirement: Login triggers practice session sync
系統 SHALL 在使用者登入時，將 localStorage 中的 practice sessions 同步到雲端；同步期間 MUST 具備登出取消守衛與 `.catch(...)` 錯誤處理，且合併邏輯 MUST 遵守單調終態原則（`abandoned` 不可被未放棄端復活）與最新本地狀態合併（不得以同步開始前的舊快照整包覆寫 `localStorage`）。

#### Scenario: Unilateral abandoned status is monotonic during merge
- **WHEN** 本地 session 為 `abandoned` 而雲端為 `active`（或反之）
- **THEN** `mergeChunkedPracticeSessions` SHALL 保留 `abandoned` 狀態，不得以 `&&` 判定使其復活為 `active`

#### Scenario: Sync writeback preserves concurrent local updates
- **WHEN** `syncLocalPracticeSessions` 執行雲端請求期間，使用者或背景流程更新了 `localStorage` 中的其他 session
- **THEN** 寫回本地時 SHALL 重新讀取最新 `localStorage` 快照並逐筆合併，不得以同步開始前的舊快照整包覆寫
- **AND** 僅在 `saveCloudPracticeSession` 回傳 `'saved'` 時才遞增 `uploaded` 並清除 `dirty` 標記；回傳 `'degraded'` 或 `'failed'` 時 MUST 保留 `dirty: true`

#### Scenario: Logout cancels in-flight practice sync without ghost toast
- **WHEN** `syncLocalPracticeSessions` 仍在執行中，使用者觸發登出（或元件卸載）
- **THEN** 進行中的同步結尾 SHALL 檢查取消／帳號比對守衛，放棄回寫 `localStorage` 至已登出狀態
- **AND** 系統 SHALL NOT 在登入頁彈出幽靈同步 Toast
- **AND** `AppSessionContainer` 呼叫端 SHALL 具備 `.catch(...)` 防護，避免產生 unhandled promise rejection

## ADDED Requirements

### Requirement: Practice session persistence handles storage quota errors safely
`services/storage.ts` 中的 `persistPracticeSessions` MUST 使用 `try/catch` 包裹 `localStorage.setItem`，在遭遇 `QuotaExceededError` 或儲存異常時安全降級並記錄錯誤，不得拋出未捕獲例外導致整個測驗流程崩潰。

#### Scenario: QuotaExceededError during persistPracticeSessions does not crash UI
- **WHEN** `localStorage.setItem` 於 `persistPracticeSessions` 拋出 `QuotaExceededError`
- **THEN** 系統 SHALL 捕獲該例外並記錄 `console.error`（或安全提示）
- **AND** 不得使上層 React 事件處理崩潰
