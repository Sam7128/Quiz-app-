# 核心規格 - 練習進度存儲 (Practice Session Storage)

## Purpose
定義練習進度（Practice Session）在 localStorage 及 Supabase 中的存儲規格、安全 RLS 及登入同步與衝突解決策略。
## Requirements
### Requirement: Supabase practice_sessions table
系統 SHALL 在 Supabase 中建立 `practice_sessions` 表，用於跨設備同步分階段練習進度。

#### Scenario: Table creation via migration
- **WHEN** 管理員執行 migration SQL
- **THEN** `practice_sessions` 表 SHALL 包含以下欄位：
  - `id` (UUID, PK, auto-generated)
  - `user_id` (UUID, FK → auth.users, NOT NULL, ON DELETE CASCADE)
  - `bank_ids` (UUID[], NOT NULL) — 支援多題庫
  - `bank_names` (TEXT[], NOT NULL)
  - `bank_question_map` (JSONB, NOT NULL) — `{ [bankId]: string[] }` 題庫→題目快照對照
  - `chunk_size` (INTEGER, NOT NULL)
  - `question_ids` (TEXT[], NOT NULL) — 所有題目 ID 的有序快照
  - `chunks` (JSONB, NOT NULL) — PracticeChunk[] 序列化
  - `status` (TEXT, NOT NULL, CHECK IN ('active', 'completed', 'abandoned'), DEFAULT 'active')
  - `created_at` (TIMESTAMPTZ, DEFAULT NOW())
  - `updated_at` (TIMESTAMPTZ, DEFAULT NOW()) — SHALL 在 row UPDATE 時自動推進（例如 trigger）
- **THEN** 表 SHALL 有 `idx_practice_sessions_user_status` 索引（`user_id, status`）
- **THEN** 表 SHALL 有複合索引 `idx_practice_sessions_user_status_updated_at`（`user_id, status, updated_at DESC`）以支援 Dashboard 依 `updated_at` 排序

### Requirement: Row Level Security for practice_sessions
系統 SHALL 對 `practice_sessions` 表實施 RLS 政策，確保使用者只能存取自己的資料。

#### Scenario: User reads own sessions
- **WHEN** 已認證的使用者查詢 `practice_sessions`
- **THEN** 系統 SHALL 僅返回 `user_id` 等於當前使用者 ID 的 rows

#### Scenario: User cannot read other user's sessions
- **WHEN** 使用者 A 嘗試查詢使用者 B 的 practice sessions
- **THEN** 系統 SHALL 返回空結果集
- **THEN** 系統 SHALL NOT 拋出錯誤

#### Scenario: User writes own session
- **WHEN** 已認證的使用者插入或更新 practice_sessions
- **THEN** 系統 SHALL 僅允許 `user_id = auth.uid()` 的操作

### Requirement: IStorageRepository practice session extension
系統 SHALL 擴展 `IStorageRepository` 介面，新增以下方法用於 practice session 管理。

#### Scenario: Interface methods
- **WHEN** 開發者實作 `IStorageRepository`
- **THEN** 介面 SHALL 包含以下方法：
  - `getPracticeSessions(): Promise<ChunkedPracticeSession[]>` — 取得所有 active sessions
  - `savePracticeSession(session: ChunkedPracticeSession): Promise<void>` — 新增或更新 session
  - `deletePracticeSession(sessionId: string): Promise<void>` — 刪除 session
  - `abandonPracticeSession(sessionId: string): Promise<void>` — 標記為 abandoned

### Requirement: LocalStorageRepository practice session implementation
`LocalStorageRepository` SHALL 在 `localStorage` key `mindspark_practice_sessions` 下存儲 practice sessions。

#### Scenario: Save and retrieve in guest mode
- **WHEN** Guest 使用者創建一個 practice session
- **THEN** 系統 SHALL 將 session 序列化為 JSON 存入 `mindspark_practice_sessions`
- **THEN** 再次讀取時 SHALL 返回相同的 session 資料

#### Scenario: Guest mode FIFO limit
- **WHEN** Guest 使用者已有 5 個 active sessions，再創建第 6 個
- **THEN** 系統 SHALL 自動將最舊的 session 標記為 `abandoned`
- **THEN** 新 session SHALL 被正常創建
- **THEN** active sessions 總數 SHALL NOT 超過 5

#### Scenario: Guest mode total retention limit
- **WHEN** Guest 模式下 localStorage 中的 sessions 總數（含 `active` / `abandoned` / `completed`）超過 10
- **THEN** 系統 SHALL 從最舊的非 active sessions（`abandoned` / `completed`）開始「物理刪除」直到總數 ≤ 10
- **THEN** active sessions（`status = 'active'`）總數 SHALL 仍維持 ≤ 5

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

### Requirement: STORAGE_KEYS registry update
`services/storage.ts` 的 `STORAGE_KEYS` 物件 SHALL 新增 `PRACTICE_SESSIONS: 'mindspark_practice_sessions'` 條目。

#### Scenario: Storage key registration
- **WHEN** 程式碼引用 practice sessions 的 localStorage key
- **THEN** SHALL 使用 `STORAGE_KEYS.PRACTICE_SESSIONS` 常數
- **THEN** SHALL NOT 使用 hardcoded 字串

### Requirement: Practice session persistence handles storage quota errors safely
`services/storage.ts` 中的 `persistPracticeSessions` MUST 使用 `try/catch` 包裹 `localStorage.setItem`，在遭遇 `QuotaExceededError` 或儲存異常時安全降級並記錄錯誤，不得拋出未捕獲例外導致整個測驗流程崩潰。

#### Scenario: QuotaExceededError during persistPracticeSessions does not crash UI
- **WHEN** `localStorage.setItem` 於 `persistPracticeSessions` 拋出 `QuotaExceededError`
- **THEN** 系統 SHALL 捕獲該例外並記錄 `console.error`（或安全提示）
- **AND** 不得使上層 React 事件處理崩潰

