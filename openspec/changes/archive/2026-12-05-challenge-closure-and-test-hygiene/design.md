# Design: 好友挑戰全鏈路閉環、跨層解耦與測試／代碼淨化 (`challenge-closure-and-test-hygiene`)

## Context & Architectural Principles

本設計建立於 Phase 1（`2026-12-03-p0-data-sync-and-session-hardening`）已奠定的 `WriteResult`、統一 `quizSessionId` 與冪等 `settleCurrentSession` 底座之上，嚴格遵守以下架構原則：

1. **Zero Orphan APIs（端到端消費閉環）**：所有新增或修改之 SQL RPC、Service helper、Domain Hook 方法與 UI props，必須在同一變更內配對明確生產端調用者。
2. **Live Schema != Repo Migration**：不可將 repo 內歷史 SQL migration 視為線上 Supabase 實際狀態的保證真相；任何既有表 RLS 或 RPC 變更必先提供預檢 SQL、完整 Rollback SQL 與 staging 雙身份驗證門禁。
3. **Non-Vacuous Testing & Evidence Gate**：消除所有打向 Vite 的假綠燈 E2E、條件跳過漏洞與重複／空播種單元測試；測試必須播種非零前置狀態、驗證真實事件與失敗路徑。
4. **Backward Compatibility & Sunset Policy**：所有為既有呼叫端保留的可選參數或過渡分支，必須標註 `// ponytail: [退場觸發條件]`，嚴禁無期滯留。

---

## Key Architectural Decisions (D1–D8)

### D1 (`[P0-03]`): Supabase 挑戰 RLS 與 `submit_challenge_score` RPC 契約修復
- **策略選擇**：採用**「新增 `banks`/`questions` 挑戰參與者唯讀 SELECT RLS policy + `BEFORE UPDATE` trigger 封鎖 `challenges` 直接竄改欄位 + 強化 `submit_challenge_score` RPC」**，不變更 `challenges` 既有表欄位結構。
- **Migration 設計**（`docs/migrations/supabase_challenge_rls_and_rpc_v2.sql`，並同步 `docs/sql/submit_challenge_score.sql`）：
  1. **Pre-flight 檢查與實機快照區段**（唯讀查詢）：先於目標環境擷取 `pg_get_functiondef('public.submit_challenge_score(uuid,integer)'::regprocedure)`、`pg_policies`（涵蓋 `challenges`/`banks`/`questions`）、`information_schema.role_routine_grants`（確認 `EXECUTE` 權限），並確認線上 `challenges.status` 型別（`varchar(20)`）、`challenger_score` / `opponent_score` 是否已 nullable、以及是否存在 `challenger_id = opponent_id` 歷史異常列。Rollback SQL 必須與此實機快照綁定。
  2. **參與者唯讀 SELECT RLS 與複合索引**：
     - `public.banks`：新增冪等 policy（`DROP POLICY IF EXISTS ...; CREATE POLICY "Challenge participants can view challenge banks" ON public.banks FOR SELECT USING (...)`），允許 `EXISTS (SELECT 1 FROM public.challenges c WHERE c.bank_id = banks.id AND c.challenger_id = banks.user_id AND c.status IN ('pending', 'active', 'completed') AND (c.challenger_id = auth.uid() OR c.opponent_id = auth.uid()))`。
     - `public.questions`：新增冪等 policy `"Challenge participants can view challenge questions"`，檢查 `EXISTS (SELECT 1 FROM public.challenges c JOIN public.banks b ON b.id = c.bank_id WHERE b.id = questions.bank_id AND c.challenger_id = b.user_id AND c.status IN ('pending', 'active', 'completed') AND (c.challenger_id = auth.uid() OR c.opponent_id = auth.uid()))`。
     - 複合索引：新增 `CREATE INDEX IF NOT EXISTS idx_challenges_bank_status ON public.challenges(bank_id, status);`，避免 `banks`/`questions` RLS 子查詢退化為全表掃描。
  3. **封鎖 `challenges` 直接 `PATCH` 旁路（`D6-001`）與禁止自我挑戰（`D1-001`）**：
     - 新增 `BEFORE UPDATE` trigger 函式 `public.guard_challenges_direct_update()` 與 trigger `trg_guard_challenges_direct_update`：若 `current_setting('app.challenge_rpc_bypass', true) IS DISTINCT FROM 'on'` 且 `auth.uid() IS NOT NULL`（即非 `SECURITY DEFINER` RPC 透過 `SET LOCAL app.challenge_rpc_bypass = 'on'` 授權的一般使用者 REST `PATCH`），嚴格禁止修改 `challenger_id`、`opponent_id`、`bank_id`、`challenger_score`、`opponent_score`、`current_turn`、`winner_id`，且禁止將 `status` 設為 `'completed'`（拋出 `42501` 例外）。同時保留既有 `acceptChallenge`（`pending -> active`）與 `cancelChallenge`（`pending/active -> cancelled`）直接 `.update()` 路徑，確保與 `social.smoke.test.ts:287-308` 相容。
     - 禁止自我挑戰：Pre-flight 確認無 `challenger_id = opponent_id` 髒列後，新增 `ALTER TABLE public.challenges ADD CONSTRAINT chk_challenges_distinct_participants CHECK (challenger_id <> opponent_id);`（冪等 `DO $$` 包裹）。
  4. **強化 `public.submit_challenge_score(p_challenge_id UUID, p_score INT)`（含同分重放冪等對帳 `D4-001`）**：
     - **分數語意定調**：`p_score` 一律定義為**答對題數**（`quizState.score`，非負整數 `0 <= p_score <= 10000`；非百分比）。
     - `SELECT challenger_id, opponent_id, status, current_turn, challenger_score, opponent_score INTO ... FROM public.challenges WHERE id = p_challenge_id FOR UPDATE;`（行鎖防並發競態）。
     - 驗證 `v_user_id = v_challenger_id OR v_user_id = v_opponent_id`（否則 `42501`）。
     - **同分重放冪等對帳**：若呼叫者之分數欄已非 `NULL`（`v_existing_score IS NOT NULL`），若 `v_existing_score = p_score`（例如 RPC 已提交但網路回應遺失後的重試），視為冪等成功直接 `RETURN;`（不重複修改資料列、不重複輪轉回合）；若 `v_existing_score <> p_score`，拋出 `RAISE EXCEPTION '該挑戰分數已提交，不可修改為不同分數' USING ERRCODE = '22023'`。
     - 驗證 `v_status = 'active'`（否則 `22023`）與 `v_current_turn IS NOT DISTINCT FROM v_user_id`（否則 `42501`）。
     - 執行更新前設定 `PERFORM set_config('app.challenge_rpc_bypass', 'on', true);`，移除無效 `'completed'::challenge_status` 轉型，改寫純文字 `'completed'`；當對方分數仍為 `NULL` 時，保留 `status = 'active'` 並將 `current_turn` 設為另一方；當對方分數已非 `NULL` 時，設 `status = 'completed'`、`current_turn = NULL` 並依分數比較設定 `winner_id`（平手 `NULL`）。
     - 保留既有函式名稱、參數名（`p_challenge_id`, `p_score`）、`SECURITY DEFINER`、`SET search_path = public, pg_temp` 與分數範圍 `0..10000` 校驗。
  5. **完整 Rollback SQL**：於檔案末尾附 `DROP TRIGGER IF EXISTS`、`DROP FUNCTION IF EXISTS public.guard_challenges_direct_update()`、`ALTER TABLE ... DROP CONSTRAINT IF EXISTS chk_challenges_distinct_participants`、`DROP INDEX IF EXISTS idx_challenges_bank_status`、`DROP POLICY IF EXISTS` 與還原實機快照之先前 RPC 定義，並明確標示 staging 3 角色（challenger / opponent / non-participant）驗證門禁。

### D2 (`[P0-03]`, `[P1-04]`, `[P1-05]`, `[P2-04]`): 前端挑戰生命週期閉環、斷線恢復與視角修正
- **持久化與完賽待交分恢復 (`[P1-04]`, `D7-001`)**：
  - `types/battleTypes.ts:368-380`：`SavedQuizProgress` 新增 `challengeId?: string`、`isFinished?: boolean`、`challengeSubmitStatus?: 'idle' | 'submitting' | 'submitted' | 'failed'`。
  - `hooks/useQuizEngine.ts`：
    - `saveQuizSession` 寫入 `challengeId: quizState.challengeId`、`isFinished: quizState.isFinished`（僅當 `mode === 'challenge' && isFinished` 時持續保存，非挑戰模式完賽仍立即 `clearQuizSession()`）；挑戰模式下僅於 `challengeSubmitStatus === 'submitted'` 時才呼叫 `clearQuizSession()`。
    - `restoreSession` 還原 `challengeId: session.challengeId`；若 `session.mode === 'challenge' && session.isFinished && session.challengeId`，直接還原為 `isFinished: true`（`currentQuestionIndex`、`score`、`wrongQuestionIds`、`userAnswerMap` 完整還原）進入 `QuizResult` 待重試狀態，且將該還原後之 `quizSessionId` 預先標記於 `statsSettledSessionIdsRef` / `achievementsSettledSessionIdsRef`（避免重整後重複累加學習統計）。
  - `components/AppContent.tsx`：挑戰局處於 `isFinished && challengeSubmitStatus !== 'submitted'` 時，於 `onRestart`、`onHome` 與 `handleHeaderNavigate` 離開前透過 `confirmDialog` 警示「挑戰分數尚未送出，確定要離開嗎？」，防止使用者誤觸導致未交分。
- **挑戰分數提交、契約正規化與並發鎖 (`[P0-03]`, `D4-001`, `D5-001`, `D5-002`)**：
  - 保留 `services/challenges.ts:submitChallengeScore` 失敗時 `throw` 契約（維持 `src/__tests__/challenges.test.ts:41-53` 通過）；並於 `sendChallenge` 拒絕 `opponentId === user.id`（回傳 `null` 並記錄錯誤）。
  - `hooks/useQuizEngine.ts`：新增可選 option `onChallengeComplete?: (challengeId: string, score: number) => Promise<boolean>`、獨立 `inFlightChallengeSubmitRef`（防連點重試重複發送）與 `quizSessionId` 比對守衛（防跨局 stale 回調覆寫新局狀態）。
  - **階段 A / 階段 B 故障隔離 (`D5-002`) 與 `throw` 正規化 (`D5-001`)**：學習統計結算（階段 A：`settleCurrentSession`）與挑戰分數提交（階段 B）分別以獨立 `try/catch` 包裹；階段 A 失敗不阻斷階段 B 執行。無論 `onChallengeComplete` 回傳 `false` 或 reject（throw），皆捕捉轉為 `challengeSubmitStatus = 'failed'`，絕不產生 Unhandled Rejection 或永久卡死 `'submitting'`；重試由 `retryChallengeSubmission()` 驅動，僅重打階段 B 不重複累加統計。
  - **單一 `useChallenges` 實例 (`D4-001`)**：由 `AppSessionContainer.tsx` 作為唯一實例化擁有者呼叫 `useChallenges(!!user, user?.id)`，將 `submitScore` 包裝為 `onChallengeComplete` 傳給 `useQuizEngine`，並將 `challenges`、`loading`、`pendingCount`、`refresh`、`accept`、`decline`、`createChallenge` 透過 `AppContent` 傳入 `Social.tsx`，移除 `Social.tsx:30-37` 的獨立 `useChallenges` 呼叫，確保交分或接受挑戰後列表與紅點同步刷新。
  - `components/QuizResult.tsx`：新增可選挑戰 props（`challengeId?`, `challengeSubmitStatus?`, `onRetryChallengeSubmit?`, `onReturnToSocial?`），於挑戰局顯示提交進度／成功提示或失敗重試按鈕與「返回好友挑戰」按鈕（並於 `totalQuestions > 0` 防護百分比計算）。
  - **移除假 UUID 地雷**：移除 `AppSessionContainer.tsx:222-229`、`AppContent.tsx:88`、`contexts/QuizContext.tsx:4, 13` 中 `startQuizByBank` 的 `mode: 'challenge' | 'normal'` 與 `crypto.randomUUID()` 分支，收斂為 `startQuizByBank(bankId: string): Promise<void>`。
- **視角與計數修正 (`[P1-05]`, `[P2-04]`)**：
  - `components/ChallengeList.tsx:116-123`：左欄顯示當前使用者分數並固定標籤為 `'你'`；右欄顯示對方分數並標籤為 `opponentName || '對手'`。
  - `hooks/useChallenges.ts:20, 75`：擴充為 `useChallenges(isAuthenticated: boolean, currentUserId?: string)`，`pendingCount` 過濾 `c.status === 'pending' && (!currentUserId || c.opponentId === currentUserId)`（標註 `// ponytail: 移除 !currentUserId 降級分支，當所有呼叫端均傳入 currentUserId 後清理`）。
  - `services/challenges.ts:163`：`if (rows.length === 0) return [];` 短路避免空陣列 `.in('id', [])` 查詢。

### D3 (`[P1-10]`): 跨層邊界違規收斂
- **`Login.tsx` × `AuthContext.tsx`**：`AuthContextType` 擴充 `signInWithPassword(email, password)` 與 `signUp(email, password, username)`；`Login.tsx` 移除 `import { supabase }` 改由 `useAuth()` 呼叫。
- **`ChallengeModal.tsx` × `Social.tsx` × `useChallenges.ts`（YAGNI 減法）**：`useChallenges` 暴露 `createChallenge(opponentId, bankId)`（失敗時記錄並回傳 `null`）；`Social.tsx` 將已載入且過濾 `status === 'accepted'` 的 `friends` 陣列與來自單一 `useChallenges` 實例的 `onCreateChallenge` 直接透過 props 傳給 `ChallengeModal.tsx`（不另建冗餘 `useSocialFriends.ts`）。`ChallengeModal.tsx` 移除 `services/challenges` 與 `services/socialService` 匯入、過濾自己帳號選項、禁用 `questionCount === 0` 的空題庫，並在 `onCreateChallenge` 回傳 `null` 或拋錯時顯示 Toast 錯誤提示。
- **`AppSessionContainer.tsx` & `QuizCard.tsx`**：
  - 抽離 `hooks/useCloudSessionSync.ts`（封裝登入後 `hydrateCloudSpacedRepetition`、`retryDirtySpacedRepetition`、`syncLocalPracticeSessions`，完整保留 Phase 1 的 `expectedUserId`、`isCancelled` 與 `.catch` 防護）。
  - 抽離 `hooks/useUserSettings.ts`（封裝 `getUserSettings` 與 `saveGameMode`，供 `QuizCard.tsx:328` 與 `AppSessionContainer.tsx:233` 呼叫；內部仍呼叫 `services/storage` 以維持測試 spy 相容性）。
  - `AppSessionContainer.tsx:249` 的 `nukeAllBanks()` 改由 `useBankManager` 暴露的 `clearAllBanks` 執行，移除 `AppSessionContainer.tsx` 對 `services/storage` 與 `services/cloudStorage` 的直接匯入。
- **`KnowledgeGraphWorkspace.tsx` × `services/graphStorage.ts`**：
  - `services/graphStorage.ts:5` 改用 `STORAGE_KEYS.GRAPHS`（來自 `services/storage.ts`），並匯出 `getRawGraphsBackup(): string` 與 `clearAllGraphsStorage(): void`（透過 `useGraphStorage` 呼叫）。
  - `KnowledgeGraphWorkspace.tsx:269, 284` 移除直接 `localStorage.getItem` / `removeItem`，並將 L276 同步 `URL.revokeObjectURL(url)` 改為 `1000ms` `setTimeout`，使用 `useRef<Set<ReturnType<typeof setTimeout>>>(new Set())` 追蹤所有排程中之 timer（執行完自 Set 移除），於 unmount 時一次全部 `clearTimeout` 防止連點洩漏。

### D4 (`[P1-11]`, `[P2-04]`, `[P2-07]`): 假綠燈安全 E2E 與核心單元測試重寫
- **`e2e/security_audit.spec.ts`**：移除對 Vite dev server 相對路徑 `/rest/v1/study_sessions` 與 `index.html` 的假綠燈斷言及 L60-67 空殼測試；真實 Supabase REST/RLS 斷言以 `process.env.VITE_SUPABASE_URL` 與 `VITE_SUPABASE_ANON_KEY` 驅動，未配置時明確 `test.skip()`，同時保留真實用戶端儲存隔離／XSS 防護驗證。
- **`e2e/security_hardening.spec.ts`**：
  - Test 1：驗證連點提交只觸發 1 次計算／推進，且於模擬錯誤時鎖定正確釋放。
  - Test 2：移除硬編碼 `sb-aotvcbfrgsxibemsogoh-auth-token`（改用動態匹配或環境無關 key `sb-e2e-auth-token` 搭配攔截），明確攔截 `**/auth/v1/user`、`**/rest/v1/challenges*`、`**/rest/v1/banks*`、`**/rest/v1/questions*`、`**/rest/v1/profiles*` 5 條路由與 `**/rpc/submit_challenge_score` (500)，真實走完挑戰或觸發送分，斷言 RPC 確有發送、無 `from('challenges').update` fallback 且畫面顯示失敗／重試 UI。
  - **Test 3（完整保留既有防護）**：保留既有「戰鬥狀態寫入競態與簽名檢測」（高頻作答後重整頁面，斷言 `mindspark_battle_state_v2` 與簽名一致且不重置）。
  - Test 4：移除 `if (await logoutBtn.isVisible())` 跳過漏洞，確保登入態或可登出路徑真實執行登出並斷言返回 Login 畫面與清除 `mindspark_` key。
  - **Test 5（新增）**：針對真實 `UserSettings` 欄位（`autoAdvanceOnCorrect`、`restBreakInterval`）測試無效值清洗與防護。
- **雙真實身份 RLS/RPC 整合驗證與 Release 門禁**：新增 `scripts/verifyChallengeRlsRpc.mjs`，依序以 Challenger、Opponent、Non-Participant 三種真實身份登入 staging Supabase，驗證：(1) 讀寫題庫/題目權限；(2) Challenger 與 Opponent 直接 REST `PATCH /rest/v1/challenges` 竄改分數/`winner_id`/`current_turn`/終態被拒絕（403/`42501`）且資料列不變；(3) 分數邊界 `0` 與 `10000` 接受、`-1` 與 `10001` 拒絕且資料列不變；(4) 兩回合 `submit_challenge_score` 完整閉環、同分重放冪等對帳成功、異分重送拒絕與 out-of-turn 拒收。本地開發缺憑證可明示跳過，但 Staging / Release CI 門禁缺憑證或任一角色跳過必回傳非零 exit code。
- **單元與既有測試修正**：
  - `src/__tests__/useBattleSystem.test.ts`：修復 5 連擊測試驗證技能事件、6 連擊測試驗證未觸發技能（移除重複 `expect(streak).toBe(6)`）、mid-chunk `startBattle()` 測試先播種非零 `streak`/`questionsAnswered`/`monsterHp`。
  - `e2e/battle-flow.spec.ts:53`：修正清除 key 為 `'mindspark_battle_state_v2_sig'`。
  - `src/__tests__/autoAdvance.test.tsx:40` 與 `src/__tests__/quizAudio.test.tsx:53`：移除過時 V1 `error: undefined` 欄位並補齊 `resumeBattle`。
  - `src/__tests__/social.smoke.test.ts:68-90`：RPC mock 補齊 `status = 'active'`、`current_turn` 輪轉與完賽設 `NULL` 模擬。

### D5 (`[P2-05]`): 知識圖譜 V2 過期墊片清理（單向遷移）
- **`fontWeight` 清理**：`NodeEditPanel.tsx:266-268` 停止寫入 `fontWeight`（僅讀寫 `bold`）；移除 `types/graphTypes.ts:55`、`ConceptNode.tsx:46`、`StickyNoteNode.tsx:10`、`graphUtils.ts:56, 253` 的 `fontWeight`；在 `services/graphStorage.ts:395` `normalizeGraphNode()` 保留一次性舊資料讀取遷移（若 `rawData.bold === undefined && rawData.fontWeight === 'bold'` 則設 `bold: true`，**不輸出 `fontWeight` 欄位**）。
- **`bgOpacity` 清理**：停止 `hooks/useGraphStorage.ts:74` 與 `GraphEditor.tsx:181` 對 `viewState.bgOpacity` 與節點 `bgOpacity` 的雙寫；移除 `types/graphTypes.ts:86, 110` 的 `bgOpacity`（含 `DEFAULT_VIEW_STATE.bgOpacity`）與 `ConceptNode.tsx:20, 43` 的舊屬性 fallback；`services/graphStorage.ts:372-379` `normalizeViewState()` **不再回傳 `bgOpacity`**，保留 L337 讀取 `rawViewState.bgOpacity` 遷移至 `GraphDocument.backgroundOpacity`，並於 `migrated` 旗標納入 `rawViewState.bgOpacity !== undefined` 與節點含 `fontWeight !== undefined` 之偵測；同步更新 `src/__tests__/graphStorage.test.ts:339, 356` 斷言 `migrated.backgroundOpacity === 'solid'`、`migrated.viewState.bgOpacity === undefined` 及序列化寫回 `localStorage` 不含 `fontWeight` 與 `viewState.bgOpacity`。

### D6 (`[P2-06]`, `[P3-01]`, `[P3-02]`): 死代碼與 21 個未實作成就清理
- **`betaFeatures`**：移除 `types/battleTypes.ts:432-434`、簡化 `AppHeader.tsx:28-30, 64` 直接使用 `BASE_NAV_ITEMS`、刪除 `src/__tests__/betaFeatureToggle.test.ts`、移除 `e2e/knowledge-graph.spec.ts:11-16` 的 `betaFeatures` seed。
- **Knip 漏抓孤兒函式**：刪除 `translateGraphWarning`（`KnowledgeGraphWorkspace.tsx:68`）、`renameNoteKey`（`GraphNotesPanel.tsx:13` + `graphStorage.test.ts:649-671`）、`resetClassicNodeColors`（`utils/graphColorHelper.ts:61` + `graphColorHelper.test.ts:3, 9-21`）、`mergeImportedQuestions` & `analyzeImportQuestions`（`utils/questionIdentity.ts:236, 243` + `questionIdentity.test.ts:5, 7, 40, 57, 80`）、`getGraphById`（`services/graphStorage.ts:70` + `graphStorage.test.ts:4, 236-243, 605, 636-637`）。
- **死別名 / Key / CSS / 空測試**：移除 `types/graphTypes.ts:145-169` 的 11 個未使用 `GraphErrorCode` 別名、`services/storage.ts:20` 的 `SOUND_SETTINGS`、`index.css:21, 23, 28, 30` 的 4 個零引用 `@theme` token、刪除 `src/__tests__/setup.test.ts`。
- **21 個未實作成就（依決策）**：將 `constants/achievements.ts` 精簡為僅含 4 個已實作成就（`perfect_score`, `first_question`, `night_owl`, `early_bird`），並將 `src/__tests__/achievementPruning.test.tsx` 更新為播種含過時／無效 `unlockedIds` 的 `localStorage` 驗證白名單過濾與 UI 計數。

### D7 (`[P3-03]`): `public/` 孤兒資產清理與 Fixture 搬移
- 先建立 `e2e/fixtures/` 並將 `public/battle/hero.png` 搬移至 `e2e/fixtures/hero.png`，更新 `e2e/knowledge-graph.spec.ts:75` 路徑並清理 `scripts/validateBattleAssets.ts:38` 的 `ignoredMedia`。
- 刪除 `public/generated-monster-demo.svg` 與 `public/sounds/attack_fireball.mp3`。

### D8: 延後項目與無沙箱殘留說明
- 依決策，`e2e/knowledge-graph.spec.ts` 中 47 處 `waitForTimeout` 延後至獨立 E2E 穩定化任務，不在本階段修改。
- 本階段無先前探索原型或沙箱檔案需額外刪除。

---

## 全生命週期數據流追溯 (Data Flow Tracing)

### 1. 好友挑戰分數與回合生命週期
`Social.tsx / ChallengeList.tsx`（點擊「開始答題」）
→ `useQuizEngine.startChallengeQuiz(challengeId, bankId)`（經由修復後之 `banks`/`questions` 參與者唯讀 RLS 取得題目）
→ `saveQuizSession`（寫入 `localStorage` `SavedQuizProgress` 含 `challengeId`、`isFinished`、`challengeSubmitStatus`，斷線重整由 `restoreSession` 還原）
→ 題目作答完畢 `isFinished = true`（保留待交分快照，不立即呼叫 `clearQuizSession()`）
→ `settleCurrentSession`（階段 A：獨立 `try/catch` 冪等結算 `recordStudySession`、`trackQuizCompletion`、`updateStreak`，設 `statsSettledSessionIdsRef`；階段 B：獨立 `try/catch` 執行 `onChallengeComplete` → `submitChallengeScore(challengeId, score)`，搭配 `inFlightChallengeSubmitRef` 與 `quizSessionId` 守衛，將 reject 或 `false` 正規化為 `'failed'`）
→ Supabase RPC `submit_challenge_score`（入口驗證：`FOR UPDATE` 行鎖、同分重放冪等對帳成功、異分拒收、`status = 'active'`、`current_turn = auth.uid()`、分數 `0..10000` 答對題數；並由 `guard_challenges_direct_update()` trigger 阻擋直連 `PATCH`）
→ 若通過：更新分數、輪轉 `current_turn` 或設為 `completed` + `winner_id`，前端設 `'submitted'` 並呼叫 `clearQuizSession()`；若失敗：RPC 拋錯不修改 DB，前端 `QuizResult` 顯示 `failed` 狀態與重試按鈕（重試僅重打 RPC，不重複執行階段 A 統計；離開未交分結果頁前以 `confirmDialog` 警示）。

### 2. 跨層狀態與設定數據流
- **認證**：`Login.tsx` → `useAuth()`（`AuthContext`）→ `supabase.auth.signInWithPassword` / `signUp` → `onAuthStateChange` 序號守衛。
- **挑戰建立**：`Social.tsx`（消費來自 `AppSessionContainer` 單一 `useChallenges` 實例的狀態與操作）→ `ChallengeModal.tsx`（接收 `friends` 與 `onCreateChallenge` props，無獨立 service/hook 匯入）→ `services/challenges.ts` → 失敗回傳 `null` 時 Toast 提示。
- **登入同步與設定**：`AppSessionContainer.tsx` / `QuizCard.tsx` → `useCloudSessionSync` / `useUserSettings` / `useBankManager` → `services/cloudStorage.ts` / `services/storage.ts`。
- **圖譜備份與釋放**：`KnowledgeGraphWorkspace.tsx` → `services/graphStorage.ts`（統一使用 `STORAGE_KEYS.GRAPHS`）→ Blob 下載後延遲 `1000ms` 呼叫 `URL.revokeObjectURL`（以 `Set` 追蹤計時器並於 unmount 全部 `clearTimeout`）。

### 3. 知識圖譜 V2 舊檔單向遷移流
`localStorage['mindspark_graphs']`（可能含舊版 `fontWeight` / `viewState.bgOpacity`）
→ `services/graphStorage.ts`（`normalizeGraphNode` 將 legacy `fontWeight === 'bold'` 轉入 `bold: true`；`normalizeViewState` 將 legacy `bgOpacity: 'opaque'` 轉入 `GraphDocument.backgroundOpacity: 'solid'`）
→ 記憶體與元件僅消費規範欄位 `bold` 與 `backgroundOpacity`
→ 存檔僅寫入規範欄位，不再輸出 `fontWeight` 或 `viewState.bgOpacity`。

---

## Blast Radius 與既有測試衝突盤點 (Read-Existing-Tests-Before-Propose)

### Category ①：須同步對齊舊斷言／搬移 fixture／刪除死測試的既有測試
| 測試檔與精確行號 | 衝突原因 | 處理方式 |
|---|---|---|
| `src/__tests__/graphStorage.test.ts:4, 236-243, 339, 356, 605, 636-637, 649-671` | L356 斷言 `migrated.viewState.bgOpacity === 'solid'`；L236-243, 605, 636-637 測死函式 `getGraphById`；L649-671 測死函式 `renameNoteKey` | L356 改測 `migrated.backgroundOpacity === 'solid'` 與 `migrated.viewState.bgOpacity === undefined`；移除 `getGraphById` 與 `renameNoteKey` 測試案例 |
| `src/__tests__/betaFeatureToggle.test.ts:1-51` | 整檔僅測試已移除的 `UserSettings.betaFeatures` | 刪除整檔 |
| `src/__tests__/graphColorHelper.test.ts:3, 9-21` | 測試死函式 `resetClassicNodeColors` | 移除該測試區塊 |
| `src/__tests__/questionIdentity.test.ts:5, 7, 40, 57, 80` | 測試死函式 `mergeImportedQuestions` 與 `analyzeImportQuestions` | 移除對應測試區塊 |
| `src/__tests__/achievementPruning.test.tsx:33-35, 74-75` | 原斷言依賴 `ACHIEVEMENTS` 內含未實作成就來驗 `queryByText === null` | 改為播種含過時 ID 的 `localStorage` 資料，驗證白名單過濾與計數仍為 4 |
| `src/__tests__/setup.test.ts:1-11` | `1 + 1 === 2` 空殼測試 | 刪除整檔 |
| `src/__tests__/useBattleSystem.test.ts:113-150, 168-189` | 假綠燈（重複 `streak === 6`、未驗技能事件、未播種非零資料） | 重寫斷言實測技能事件與播種非零狀態後重置 |
| `src/__tests__/social.smoke.test.ts:68-90, 287-308` | L68-90 RPC mock 未模擬 `current_turn` 與 `status = 'active'`；L287-308 `.update().eq().then()` 未實作 `.select()` | 補齊 RPC mock 的 `current_turn` 輪轉與 `status = 'active'` 檢查；保持 `acceptChallenge`/`cancelChallenge` `.update()` 相容不新增 `.select()` |
| `src/__tests__/autoAdvance.test.tsx:40` & `quizAudio.test.tsx:53` | Mock `useBattleSystem` 含過時 V1 `error: undefined` 且缺 `resumeBattle`；spy `storageModule.getUserSettings` | 移除 `error: undefined` 並補 `resumeBattle: vi.fn()`；`useUserSettings` 內部呼叫 `storageModule.getUserSettings` 保持 spy 相容 |
| `src/__tests__/guestModeExit.test.tsx` | Mock `useAuth` 僅回傳 `{ user, loading, signOut }` | 同步擴充 mock（或採 Category ② 向下相容）確保編譯與執行通過 |
| `e2e/knowledge-graph.spec.ts:11-16, 75` | `beforeEach` seed `betaFeatures`；L75 上傳 `public/battle/hero.png` | 移除 `betaFeatures` seed；L75 改為 `e2e/fixtures/hero.png`（47 處 `waitForTimeout` 不動） |
| `e2e/battle-flow.spec.ts:53` | 清除錯誤簽名 key `mindspark_battle_state_v2_signature` | 修正為 `mindspark_battle_state_v2_sig` |
| `e2e/security_audit.spec.ts` & `e2e/security_hardening.spec.ts` | 全檔假綠燈或含跳過漏洞 | 全檔重寫 |

### Category ②：透過可選參數 + `// ponytail:` 向下相容的既有簽章與保留契約
- `hooks/useChallenges.ts`: `useChallenges(isAuthenticated: boolean, currentUserId?: string)` — 保留 `currentUserId` 為可選參數，並加註 `// ponytail: 移除 !currentUserId 降級分支，當所有呼叫端均傳入 currentUserId 後清理`。
- `hooks/useQuizEngine.ts`: `onChallengeComplete?: (challengeId: string, score: number) => Promise<boolean>` — 可選參數，不破壞既有 `useQuizEngine` 測試。
- `components/QuizResult.tsx`: `challengeId?`, `challengeSubmitStatus?`, `onRetryChallengeSubmit?`, `onReturnToSocial?` — 全部可選，不破壞既有 `QuizResult` 測試。
- `contexts/AuthContext.tsx`: `signInWithPassword` 與 `signUp` 若於 `AuthContextType` 擴充時同步更新 `guestModeExit.test.tsx` mock，則無須非空斷言。
- **嚴格保留契約**：`src/__tests__/challenges.test.ts:33-61` 驗證之 `supabase.rpc('submit_challenge_score', { p_challenge_id, p_score })`、錯誤訊息 `/Score submission failed: RPC unavailable/` 與嚴禁 `from('challenges').update` fallback 契約必須 100% 維持不變。
