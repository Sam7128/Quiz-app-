# 獨立紅隊法醫審計報告：`p0-data-sync-and-session-hardening`

- **審計角色**：完全獨立第二位高階 AI 審計員（Project Inquisitor / 首席紅隊獵殺官，`ID: 7F3C`）
- **審計目標**：`openspec/changes/p0-data-sync-and-session-hardening/` 與現行 Git 工作樹（100% 唯讀審計 + 記憶體隔離實證）
- **審計日期**：2026-12-03
- **最終裁決**：🔴 **BLOCKED**（發現 **5 項程式碼／測試 Blocker**，含 1 處 100% 不可達死碼導致離線放棄復活、1 處分階段續練 V2 血量必洗白＋跨 Chunk 結算靜默漏算、1 處 PostgreSQL `42P01` 熔斷失效＋`BM-06` 偽綠燈測試、1 處登出後錯誤路徑跨帳號洩漏與單調終態漏傳、1 處 RPC 降級條件過寬）

---

## 1. 活躍目錄確認與全量基線閘門實測結果

已先透過 `openspec list` 確認 `p0-data-sync-and-session-hardening` 為真實活躍變更目錄（狀態：`Complete`），並完整實跑 5 項全量基線驗證命令（未取子集、未使用 `--collect-only`）：

| 基線閘門命令 | Exit Code | 實測結果摘要 |
|---|---|---|
| `npx tsc --noEmit` | `0` | 0 型別錯誤 |
| `npm test -- --run` | `0` | 75 個測試檔全過，562 個測試案例全過（耗時 15.58s） |
| `npx -y knip --reporter compact` | `0` | 0 未宣告／孤兒匯出 |
| `openspec validate p0-data-sync-and-session-hardening --strict` | `0` | `Change 'p0-data-sync-and-session-hardening' is valid` |
| `npm run build` | `0` | Vite v6.4.2 正式建置成功（13.82s，輸出至 `dist/`） |

> **審計結論註記**：儘管上述 5 項自動化閘門全綠，本獨立紅隊透過真實源碼追蹤與記憶體隔離 PoC 實證，仍獵殺出 **5 項確鑿 Blocker**（其中 2 項因測試案例偽綠燈或繞過真實流程而未被 562 個單元測試攔截）。

---

## 2. 程式碼與測試 Blockers（共 5 項）

### [BLOCKER-01] `CloudStorageRepository.getPracticeSessions()` 呼叫僅回傳 `active` 的本地查詢，造成不可達死碼與離線放棄／完賽會話「復活」

- **嚴重度**：🔴 Critical（資料正確性破壞 + 不可達死碼 + 違反 `design.md` D3 單調終態契約）
- **精確位置**：
  - [services/cloudRepo.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudRepo.ts#L177-L204)（特別是 `L179-L180` 與 `L192-L201`）
  - [services/storage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/storage.ts#L207-L209)
- **缺陷根因分析**：
  1. `services/cloudRepo.ts:35` 匯入 `getPracticeSessions as getLocalPracticeSessions`。然而 [services/storage.ts:207-209](file:///c:/Users/user/Desktop/Quiz-app-/services/storage.ts#L207-L209) 的實作為：
     ```ts
     export const getPracticeSessions = (): ChunkedPracticeSession[] => {
       return getAllPracticeSessions().filter((session) => session.status === 'active');
     };
     ```
  2. 因此 `cloudRepo.ts:179-180` 的 `localSessions` 與 `dirtyLocalSessions` **永遠只包含 `status === 'active'` 的項目**。
  3. 導致 `cloudRepo.ts:198-200` 的 `} else { mergedMap.delete(localDirty.id); }` 分支成為 **100% 不可達死碼**。
  4. 當登入使用者在離線或雲端異常時執行 `abandonPracticeSession()`（`cloudRepo.ts:242-253`，寫入 `{ status: 'abandoned', dirty: true }`）或完成最後一個 Chunk 呼叫 `savePracticeSession()`（寫入 `{ status: 'completed', dirty: true }`），下一次呼叫 `cloudRepo.getPracticeSessions()` 時，本地 dirty 終態紀錄會被 `getLocalPracticeSessions()` 過濾掉，雲端舊的 `status: 'active'` 紀錄於是**重新復活**並顯示於進行中列表。
- **隔離實證 PoC（`esbuild` 記憶體載入真實 `CloudStorageRepository`）**：
  - 前置：本地儲存 `{ id: 'sess-abandoned-1', status: 'abandoned', dirty: true, updatedAt: 2000 }`；Mock Supabase 回傳 `{ id: 'sess-abandoned-1', status: 'active', updated_at: 1500 }`。
  - 實測輸出：
    ```text
    PROOF_1_RESURRECTED_SESSION_IDS=["sess-abandoned-1:active"]
    ```
  - 預期應為 `[]`（本地 dirty `abandoned` 應從 `mergedMap` 剔除雲端舊 `active`），實際卻復活為 `active`。
- **修復指引**：
  - 於 `cloudRepo.ts:179-180` 改以 `getAllPracticeSessions()` 取得 `allLocalSessions`，再以 `allLocalSessions.filter((s) => s.dirty)` 建構 `dirtyLocalSessions`（包含 `abandoned` 與 `completed`）；僅於 `cloudSessions.length === 0 && dirtyLocalSessions.length === 0` 分支回傳 `allLocalSessions.filter((s) => s.status === 'active')`。
  - 補寫負向回歸測試：離線 `abandonPracticeSession` 後呼叫 `cloudRepo.getPracticeSessions()`，斷言該 `sessionId` 不再出現於回傳列表。

---

### [BLOCKER-02] `useQuizEngine.startQuiz()` 的 `nextSessionId` 派生不一致：導致分階段練習首次重整「必洗白 Battle V2 血量」且「跨 Chunk 續練靜默跳過統計與成就結算」

- **嚴重度**：🔴 Critical（核心狀態機錯誤 + 學習統計漏算 + 測試繞過真實生命週期）
- **精確位置**：
  - [hooks/useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L400-L426)（特別是 `L422-L425`）
  - [hooks/useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L95-L147)（兩階段冪等集合 `statsSettledSessionIdsRef` / `achievementsSettledSessionIdsRef`）
  - [hooks/useBattleSystem.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useBattleSystem.ts#L112-L127)（`L116` `matchesSession` 檢核）
  - [src/__tests__/battleQuizIntegration.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/battleQuizIntegration.test.tsx#L102-L158)（測試盲點）
- **缺陷根因分析**：
  - `hooks/useQuizEngine.ts:422-425` 實作為：
    ```ts
    const nextSessionId = (mode === 'chunked' && Boolean(draftState) && chunkMeta?.sessionId)
      ? chunkMeta.sessionId
      : crypto.randomUUID();
    updateQuizSessionId(nextSessionId);
    ```
  - **子缺陷 2A（首次重整必洗白 Battle V2 血量，直接違反 `design.md` D9）**：
    1. 使用者全新啟動 Chunk 0 時，`draftState` 為 `undefined`，因此 `nextSessionId` 為隨機 `crypto.randomUUID()`（例如 `"rand-uuid-0"`），**並非** `chunkMeta.sessionId`。
    2. 作答期間 `useBattleSystem({ quizSessionId: "rand-uuid-0" })` 將戰鬥進度寫入 `mindspark_battle_state_v2`，內含 `sessionId: "rand-uuid-0"`。
    3. 使用者於 Chunk 0 中途重整頁面並繼續練習時，`draftState` 存在（truthy），`startQuiz` 將 `nextSessionId` 設為 `chunkMeta.sessionId`（例如 `"practice-session-1"`）。
    4. `useBattleSystem` 載入 V2 後於 `useBattleSystem.ts:116` 比對 `loaded?.sessionId === quizSessionId`（`"rand-uuid-0" === "practice-session-1"` → `false`），**直接丟棄整個 V2 戰鬥進度並重置滿血**。
  - **子缺陷 2B（跨 Chunk 續練碰撞冪等鍵，靜默吞掉後續 Chunk 的學習統計、成就與連勝）**：
    1. 若使用者於 Chunk 0 續練完成，此時 `quizSessionId === chunkMeta.sessionId`（未包含 `chunkIndex`），`settleCurrentSession('chunk_complete')` 會將 `chunkMeta.sessionId` 加入 `statsSettledSessionIdsRef` 與 `achievementsSettledSessionIdsRef`（`useQuizEngine.ts:131, 135`）。
    2. 當同一 React 會話中進入 Chunk 1 並中途退出／續練（`draftState` 存在）時，`nextSessionId` 再次等於同一個裸 `chunkMeta.sessionId`。
    3. Chunk 1 完成觸發 `settleCurrentSession('chunk_complete')` 時，`alreadyStatsSettled && alreadyAchievementsSettled`（`useQuizEngine.ts:112`）命中舊紀錄直接 `return true`，**Chunk 1 的全部作答統計、成就與 `updateStreak()` 皆被靜默略過（0 筆寫入）**。
  - **偽綠燈／測試盲點原因**：[src/__tests__/battleQuizIntegration.test.tsx:102-158](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/battleQuizIntegration.test.tsx#L102-L158) 直接手動呼叫 `persistence.write({ ...damagedProgress, sessionId: 'chunk-session-restore-v2' })` 偽造 V2 狀態，跳過了「無 `draftState` 首次啟動 Chunk 0 → 作答寫入 V2 → 帶 `draftState` 恢復」的真實鏈路，因而完全未捕捉到 `nextSessionId` 不一致。
- **修復指引**：
  - 於 `hooks/useQuizEngine.ts:422-425` 將 `chunked` 模式的 `nextSessionId` 統一改為確定性 per-chunk 鍵（無論是否有 `draftState`）：
    ```ts
    const nextSessionId = (mode === 'chunked' && chunkMeta?.sessionId)
      ? `${chunkMeta.sessionId}:${chunkMeta.chunkIndex}`
      : crypto.randomUUID();
    ```
  - 同步更新並擴充 `battleQuizIntegration.test.tsx`：從真實「Chunk 0 無 draft 開局 → 扣血寫入 V2 → 帶 draft 重整恢復保留原血量 → 完賽結算 → Chunk 1 帶 draft 恢復仍能獨立結算不碰撞」端到端驗證。

---

### [BLOCKER-03] `checkIsTableMissingError` 未辨識 PostgreSQL `42P01`，且 `BM-06` 熔斷測試為典型「偽綠燈」

- **嚴重度**：🔴 High（熔斷器實質未對 PostgreSQL 缺表錯誤啟動 + 偽綠燈測試）
- **精確位置**：
  - [services/cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L135-L147)（`checkIsTableMissingError`）
  - [src/__tests__/practiceSessionStorage.test.ts](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/practiceSessionStorage.test.ts#L377-L407)（`BM-06` 測試案例）
- **缺陷根因分析**：
  1. `services/cloudStorage.ts:135-147` 僅匹配 `code === 'PGRST205'`、`msg.includes('practice_sessions') && msg.includes('not found')`、`msg.includes('schema cache')` 或 `hint.includes('study_sessions')`，**完全未匹配 PostgreSQL 標準缺表錯誤碼 `42P01`（`relation "practice_sessions" does not exist`）**。
  2. `src/__tests__/practiceSessionStorage.test.ts:385-387` 的 `BM-06` 測試模擬的錯誤正是 `{ code: '42P01', message: 'relation "practice_sessions" does not exist' }`。
  3. 由於 `checkIsTableMissingError` 回傳 `false`，`markCloudPracticeDegraded()` **從未被呼叫**，`saveCloudPracticeSession` 實際回傳 `'failed'` 而非 `'degraded'`，**60 秒半開熔斷器在該測試中自始至終處於關閉狀態**。
  4. 該測試之所以轉綠，是因為 `cloudRepo.savePracticeSession` 對 `'degraded'` 與 `'failed'` 都會設定 `dirty: true`，而測試僅斷言 `expect(savedLocal?.dirty).toBe(true)`，並直接快轉 61 秒測第二次成功，完全沒有驗證「熔斷是否觸發」及「60 秒冷卻期間第二次呼叫是否被短路」。
- **隔離實證 PoC（`esbuild` 記憶體載入真實 `saveCloudPracticeSession`）**：
  - 連續呼叫兩次 `saveCloudPracticeSession(session)`，Mock Supabase 回傳 `{ error: { code: '42P01', message: 'relation "practice_sessions" does not exist' } }`。
  - 實測輸出：
    ```text
    PROOF_3_RESULT_1=failed RESULT_2=failed UPSERT_CALLS=2 (expected degraded, degraded, 1)
    ```
  - 證實 `42P01` 未觸發熔斷，兩次皆打到 Supabase 且回傳 `'failed'`。
- **修復指引**：
  - 在 `services/cloudStorage.ts:135-147` 的 `checkIsTableMissingError` 補上 `code === '42P01'` 及 `(msg.toLowerCase().includes('practice_sessions') && msg.toLowerCase().includes('does not exist'))`。
  - 修正 `BM-06` 測試：斷言首次 `saveCloudPracticeSession` 回傳 `'degraded'`、`savedLocal?.lastSyncError === 'cloud degraded'`，且在 `baseTime + 30_000`（冷卻期內）再次呼叫時 `upsertMock` 呼叫次數仍維持 `1`（真正驗證短路），待 `baseTime + 61_000` 後才半開復原。

---

### [BLOCKER-04] `syncLocalPracticeSessions` 兩處同步缺口：Fetch 錯誤路徑登出後跨帳號寫回洩漏 + 單調 `abandoned` 終態漏傳雲端

- **嚴重度**：🔴 High（跨帳號資料洩漏 + 多裝置狀態分裂）
- **精確位置**：
  - [services/cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L950-L971)（子缺陷 4A：Fetch 錯誤路徑缺少帳號一致性與最新本地狀態守衛）
  - [services/cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L1063-L1085)（子缺陷 4B：`shouldUploadToCloud` 未偵測 `mergedSession.status !== cloudSession.status`）
- **缺陷根因分析**：
  - **子缺陷 4A（跨帳號洩漏）**：
    - `syncLocalPracticeSessions` 在成功路徑（`L1110-L1114`）已補上 `supabase.auth.getUser()` 複驗，防止飛行中登出或 A→B 切換帳號後將舊帳號資料寫回 `localStorage`。
    - 但在 **select 失敗路徑**（`L963-L970`），若帳號 A 登入同步期間 `select('*')` 發生非 Abort、非缺表之瞬態錯誤，且錯誤返回前帳號 A 已登出（`clearUserDataOnSignOut()` 已清空 `localStorage`）或切換至帳號 B，`L969` 仍無條件呼叫 `replaceAllPracticeSessions(dirtySessions)`，**將帳號 A 的舊 `localSessions` 重新寫入 `localStorage`**。
  - **子缺陷 4B（單調 `abandoned` 終態漏傳雲端）**：
    - `mergeChunkedPracticeSessions`（`L905`）雖已將 `abandoned` 實作為單調終態（`local.status === 'abandoned' || cloud.status === 'abandoned'`），但 `shouldUploadToCloud`（`L1063-L1072`）只檢查 chunk 完成數、分數、進度與 `localSession.updatedAt > cloudSession.updatedAt`。
    - 若裝置 A 離線放棄會話（`local.status === 'abandoned'`），但雲端 `updatedAt` 較新（時鐘微偏或裝置 B 剛更新／完成更多 chunk），`shouldUploadToCloud` 會判定為 `false`，導致 `abandoned` **永遠不會上傳至雲端**，其他裝置持續看到該會話為 `active`。
- **隔離實證 PoC（`esbuild` 記憶體載入真實 `syncLocalPracticeSessions`）**：
  - 4A 情境：帳號 A 發起同步，`select` 飛行中登出並清空 `localStorage`，隨後 `select` 回傳 `{ code: '500', message: 'transient network error' }`。
    ```text
    PROOF_4A_LEAKED_AFTER_LOGOUT=["sess-userA-secret"]
    ```
  - 4B 情境：本地 `{ id: 'sess-mono-1', status: 'abandoned', updatedAt: 1000 }`，雲端 `{ id: 'sess-mono-1', status: 'active', updatedAt: 2000 }`。
    ```text
    PROOF_4B_ABANDONED_UPLOADED=0 UPSERT_CALLS=0 (expected 1, 1)
    ```
- **修復指引**：
  - 針對 4A：於 `cloudStorage.ts:963` 寫回前同樣執行 `supabase.auth.getUser()` 複驗 `latestUser?.id === user.id`，不符時立即回傳 `EMPTY_SYNC_RESULT` 不寫回。
  - 針對 4B：於 `cloudStorage.ts:1063-1072` 加入 `const hasStatusTransition = mergedSession.status !== cloudSession.status;`，並納入 `shouldUploadToCloud` 判斷條件。

---

### [BLOCKER-05] `services/analytics.ts` 的 `isMissingAtomicRpcError` 降級判斷過寬，違反 D5 Fail-Fast 契約

- **嚴重度**：🟠 Medium-High（SQL 錯誤語義與應用層降級邊界分裂）
- **精確位置**：[services/analytics.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/analytics.ts#L30-L37)
- **缺陷根因分析**：
  - `design.md` D5 明確規範：「前端偵測 RPC 缺失 `PGRST202`/`42883` 時安全降級」，其他錯誤應顯式拋錯（Fail-Fast）。
  - 現行實作（`services/analytics.ts:30-37`）為：
    ```ts
    const isMissingAtomicRpcError = (error: { code?: string; message?: string } | null | undefined): boolean => {
      if (!error) return false;
      return (
        error.code === 'PGRST202' ||
        error.code === '42883' ||
        (typeof error.message === 'string' && error.message.includes('record_study_session_atomic'))
      );
    };
    ```
  - `L35` 僅憑 `error.message.includes('record_study_session_atomic')` 就判定為 RPC 缺失。任何真實 RPC 存在但執行失敗的 PostgreSQL 錯誤（如 `42501 permission denied for function record_study_session_atomic`、參數型別錯誤或函式內部例外提及函式名），都會被誤判為「未部署 RPC」而靜默退回非原子 `select -> update/insert` 路徑，重新暴露多開分頁併發覆寫或 `23505` unique constraint 衝突風險。
- **隔離實證 PoC（`esbuild` 記憶體載入真實 `recordStudySession`）**：
  - Mock `supabase.rpc` 回傳 `{ error: { code: '42501', message: 'permission denied for function record_study_session_atomic' } }`。
  - 實測輸出：
    ```text
    PROOF_5_PERM_DENIED_RETURNED=true FALLBACK_SELECT_CALLED=true (expected throw, false)
    ```
- **修復指引**：
  - 將 `isMissingAtomicRpcError` 收斂為僅匹配 `error.code === 'PGRST202' || error.code === '42883'`（若須兼顧文字訊息，應同時要求包含 `'Could not find the function'` 或 `'does not exist'`）。

---

## 3. 正向合規過濾清單（已驗證安全免報）

經實讀全數 `git diff` 涉及檔案，以下實作符合本專案鐵規與 `design.md` 安全設計，判定為**合規免報**：

1. **型別安全與防禦守衛**：本次變更零 `any` 型別；`getGameMode()`（[services/storage.ts:403-412](file:///c:/Users/user/Desktop/Quiz-app-/services/storage.ts#L403-L412)）、`isChunkedPracticeSession`、`isChunkDraftState`、`battlePersistence.ts` 的 `isProgressSnapshot`/`canonicalize` 均以 `unknown` + 嚴格型別守衛處理。
2. **SQL Migration 欄位與 RLS 對齊**：[docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql#L1-L103) 與既定表結構 [docs/migrations/supabase_study_sessions_migration.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_study_sessions_migration.sql#L4-L25) 100% 一致（`id uuid`、`session_date date not null`、`questions_answered/correct_count/session_duration integer default 0 not null`、具備 `INSERT` 與 `UPDATE` RLS Policy，故 `SECURITY INVOKER` + `ON CONFLICT (user_id, session_date)` 語義成立）。
3. **Battle Persistence 序列化清除**：[services/battle/battlePersistence.ts:247-341](file:///c:/Users/user/Desktop/Quiz-app-/services/battle/battlePersistence.ts#L247-L341) 的 `getSharedBattlePersistence`、`generation` 計數器與 `clearV2()` 排入同一 `writeQueue`，有效阻斷飛行中 HMAC `sign()` 完成後復活已清除的 V2 狀態。
4. **鎖租約心跳續期**：[services/cloudStorage.ts:48-133](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L48-L133) 的 `runWithSyncLock` fallback 採用 `${timestamp}:${ownerId}` 格式、10s 心跳驗主續期、`finally` 驗主釋放與 `clearInterval`，且保留 `parseInt` 向下相容。
5. **Auth 序號與跨帳號隔離**：[contexts/AuthContext.tsx:25-82](file:///c:/Users/user/Desktop/Quiz-app-/contexts/AuthContext.tsx#L25-L82) 的 `authSeqRef`、`isMounted`、`lastUserIdRef` 偵測 A→B 直切主動執行 `clearUserDataOnSignOut()` + `resetCloudPracticeAvailability()`，且 `getSession()` 補齊 `.catch`。
6. **Loader Stale Guard 與 `BankManager` 防跨庫寫入**：[hooks/useAppDataLoader.ts:48-78](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useAppDataLoader.ts#L48-L78)、[components/BankManager.tsx:281-285](file:///c:/Users/user/Desktop/Quiz-app-/components/BankManager.tsx#L281-L285)、[hooks/useBankManager.ts:44-106](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useBankManager.ts#L44-L106) 及 `useChunkedPractice`/`useStudyStats`/`useChallenges` 請求序號保護均實作到位。
7. **`// ponytail:` 過渡墊片退場條件**：全數 4 處相容墊片（`useBattleSystem.ts:79`、`QuizCard.tsx:30, 186, 194`、`BankManager.tsx:22`）及既定 `storage.ts:37` 均已正確標註退場條件。
8. **SM-2 整數化與草稿版本守衛**：[services/spacedRepetition.ts:40](file:///c:/Users/user/Desktop/Quiz-app-/services/spacedRepetition.ts#L40) `Math.round()` 與 [services/storage.ts:300-317](file:///c:/Users/user/Desktop/Quiz-app-/services/storage.ts#L300-L317) 移除 `isRewind` 繞過均合規。

---

## 4. 工作區與交付提醒（非程式碼 Blocker，獨立列管）

以下事項不計入上述程式碼 Blocker，但於正式合併與上線前須由人類確認處理：

1. **SQL Migration Staging 實測待辦**：`docs/migrations/supabase_study_sessions_unique_atomic_rpc.sql` 目前為未追蹤檔案，檔頭已註明須先於隔離／可丟棄之 PostgreSQL 環境實測（含既有重複 `(user_id, session_date)` 列聚合合併、約束建立與 `record_study_session_atomic` 併發壓測）後方可套用至正式 Supabase。
2. **未提交／未追蹤與無關工作區變更**：目前 Git 工作樹混雜多項非本變更範圍之改動（包括 `.agents/skills/*`、`.agents/workflows/*`、`.codex/config.toml`、`.cursor/mcp.json`、`.gemini/settings.json`、`.mcp.json`、`.memory-index/index.json`、`.project-memory/`、已刪除之舊變更目錄 `openspec/changes/p1-runtime-hardening-final/` 與 `openspec/changes/p1-tech-debt-and-data-optimization/`，以及未追蹤之 `docs/audits/2026-12-02-*.md`、`.agents/pitfalls.jsonl` 等）。建議提交前依 Group 拆分暫存區，避免無關檔案混入正式 commit。
3. **Vite Bundle 體積提示**：`npm run build` 通過但維持既有 `vendor-ui-core` chunk 超過 500 kB（1,295.89 kB）與 esbuild CSS `[file:line]` 警告（既有狀況，非本變更引入）。
