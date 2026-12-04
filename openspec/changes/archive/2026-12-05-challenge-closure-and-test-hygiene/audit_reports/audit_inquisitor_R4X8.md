# 獨立紅隊法醫審計報告 (`challenge-closure-and-test-hygiene`)

- **審計角色**：第二位獨立高階 AI 審計員（Project Inquisitor / 首席紅隊獵殺官）
- **報告識別碼**：`audit_inquisitor_R4X8`
- **審計日期**：2026-12-04
- **目標變更目錄**：`openspec/changes/challenge-closure-and-test-hygiene/`（已以 `openspec list` 確認為真實活躍目錄）
- **審計模式**：100% 唯讀（零修改專案源碼、測試、設定檔；未讀取既有歷史審計報告）
- **最終裁決**：🔴 **BLOCKED**（發現 **4 項實證程式碼／安全 Blocker**：3 項 P0、1 項 P1）

---

## 一、全量基線驗證與隔離 PoC 實測結果

| 驗證項目 | 指令 | 結果 | 備註 |
|---|---|---|---|
| TypeScript 型別檢查 | `npx tsc --noEmit` | PASS (`exit 0`) | 零錯誤 |
| 全量單元測試 | `npm test -- --run` | PASS (`exit 0`) | 76 files / 575 tests 全綠（18.54s） |
| 生產編譯 | `npm run build` | PASS (`exit 0`) | 7.56s 產出 `dist/` |
| 孤兒代碼檢查 | `npx -y knip --reporter compact` | PASS (`exit 0`) | 零報錯 |
| 戰鬥資產檢查 | `npx tsx scripts/validateBattleAssets.ts` | PASS (`exit 0`) | 79 registered assets |
| 驗證腳本語法 | `node --check scripts/verifyChallengeRlsRpc.mjs` | PASS (`exit 0`) | 僅語法通過，真實 schema 存在致命欄位漂移（見 BLK-02） |
| OpenSpec 嚴格校驗 | `openspec validate challenge-closure-and-test-hygiene --strict` | PASS (`exit 0`) | Spec 結構有效 |
| 隔離對抗 PoC（暫存目錄） | `npx vitest run --config .../scratch/vitest.poc.config.mjs` | **REPRODUCED** | 成功證偽 `handleExitQuiz()` 離頁缺陷（見 BLK-01） |

---

## 二、Blocker 缺陷清單（Code & Security Observations === Blockers）

### [BLK-01] `P0` — `handleExitQuiz()` 離頁時輪換 `quizSessionId` 與重設 `challengeSubmitStatus` 但未重置 `quizState`，觸發「幽靈第 2 次交分 RPC」與 `localStorage` 完賽快照復活

- **精確位置**：
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L172-L201)（持久化 `useEffect`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L306-L345)（自動完賽結算 `useEffect`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L597-L639)（`handleExitQuiz`，特別是 L617、L624–L625）
- **漏洞與根因分析**：
  1. 挑戰賽完賽且交分成功（`challengeSubmitStatus === 'submitted'`）後，系統已將原 `sessionId`（`S1`）加入 `challengeSubmittedSessionIdsRef` 並執行 `clearQuizSession()` 清空 `localStorage`。
  2. 使用者點擊「返回好友挑戰」或「返回首頁」觸發 `handleExitQuiz()`：
     - L617 執行 `setSessionStartTime(null)`；
     - L624 執行 `setChallengeSubmitStatus('idle')`；
     - L625 執行 `updateQuizSessionId(crypto.randomUUID())`，將 `quizSessionIdRef.current` 切換為全新 UUID（`S2`）；
     - **但全程未重置 `quizState`**，`quizState` 仍保留 `{ mode: 'challenge', challengeId: '...', isFinished: true, activeQuestions: [...] }`。
  3. React 隨即因 `sessionStartTime`、`challengeSubmitStatus` 與 `quizSessionId` 變動重新渲染：
     - **自動完賽 Effect（L306–L345）重跑**：因 `sessionStartTime` 在依賴陣列中且變為 `null`，`lastAutoSettledSessionIdRef.current`（`S1`）不等於新 `quizSessionIdRef.current`（`S2`），且 `challengeSubmittedSessionIdsRef.has(S2)` 為 `false`，導致系統於離頁後**非預期發出第 2 次 `onChallengeComplete(challengeId, score)` RPC 呼叫**。
     - **持久化 Effect（L172–L201）重跑**：`keepPendingChallengeSnapshot`（L176–L179）因 `challengeSubmitStatus` 被重設為 `'idle' !== 'submitted'` 而再度成立，**立即將已結束的挑戰快照復活寫回 `localStorage`（`mindspark_quiz_session`）**。若該幽靈 RPC 失敗（例如離線或過期），`localStorage` 將殘留 `isFinished: true, challengeSubmitStatus: 'failed'`，下次重整將錯誤彈出恢復提示。
     - 同樣問題亦發生於使用者明確確認放棄「交分失敗」的挑戰後點擊離頁：離頁後仍會背景偷打 RPC 並將快照重寫回 `localStorage`。
- **隔離對抗 PoC 實證輸出（零污染工作樹）**：
  ```text
  PROOF_EXIT_PHANTOM_RPC_CALLS=2
  PROOF_EXIT_RESURRECTED_SESSION={"challengeId":"ch-proof-1","isFinished":true,"challengeSubmitStatus":"failed"}
  ```
- **修復指引**：
  1. 於 `handleExitQuiz()` 切換回 `dashboard` 前，將 `quizState` 重置為非完賽空狀態（至少 `activeQuestions: []`、`isFinished: false`、`challengeId: undefined`），並於離頁時明確 `clearQuizSession()`（使用者既已提交或已透過確認對話框放棄未提交成績）。
  2. 於 `src/__tests__/challengeLifecycleClosure.test.ts` 補上回歸測試：挑戰完賽提交成功後執行 `handleExitQuiz()`，斷言 `onChallengeComplete` 維持 1 次且 `getQuizSession()` 保持 `null`。
  3. 附帶穩定性修補：[AppSessionContainer.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppSessionContainer.tsx#L92-L94) 的 `handleChallengeComplete` 依賴陣列為 `[challengesState]`（每次 render 皆為新物件），應收斂為 `[challengesState.submitScore]` 以免非必要重建 `submitChallengeResult` 與 `retryChallengeSubmission`。

---

### [BLK-02] `P0` — `scripts/verifyChallengeRlsRpc.mjs` 與真實 Supabase `banks` / `questions` Schema 欄位契約嚴重漂移，且 `challenges.delete()` 在 RLS 下靜默洩漏測試資料

- **精確位置**：
  - [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L131-L156)（建立臨時題庫與題目）
  - [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L176-L180)（Opponent 查詢題庫）
  - [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L301-L307)（`finally` 清理區塊）
  - 對照真實 Schema 與生產寫入：[supabase_schema.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_schema.sql#L26-L35)、[supabase_schema.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_schema.sql#L52-L62)、[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L175-L203)、[challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L172)
- **漏洞與根因分析**：
  1. **欄位名契約漂移（實機 Staging 必炸）**：
     - `public.banks` 真實欄位為 `title`，但腳本 L136 `.insert({ id: tempBankId, user_id: ..., name: ... })` 與 L178 `.select('id, name')` 皆誤寫為 `name`。
     - `public.questions` 真實欄位為 `question` 與 `type`，但腳本 L149/L152 誤寫為 `question_text` 與 `question_type`。
     - 在任何真實 Supabase Staging 環境執行 `node scripts/verifyChallengeRlsRpc.mjs --require-staging` 必於 Step 1（或提供 `CHALLENGE_TEST_BANK_ID` 時於 Step 3 L178）因 `PGRST204` / `42703 column does not exist` 立即失敗。
  2. **清理路徑在 RLS 下靜默洩漏**：
     - `public.challenges` 在現有 migration 中僅定義 `SELECT`、`INSERT`、`UPDATE` 三條 RLS Policy，**不存在 `DELETE` Policy**。
     - 當呼叫端提供 `CHALLENGE_TEST_BANK_ID`（因此 `createdBankId === null`，不觸發 `banks` 刪除的 `ON DELETE CASCADE`）時，L302–L304 的 `challenger.client.from('challenges').delete().eq('id', id)` 在 PostgREST 下不會報錯，但實際刪除 0 筆，導致每次驗證皆在 Staging 遺留孤兒測試挑戰列。
- **修復指引**：
  1. 將 `banks` 欄位修正為 `title`（L136、L178），將 `questions` 欄位修正為 `question` 與 `type`（L149、L152）。
  2. 清理測試挑戰列時，若 `createdBankId` 為 `null`（使用既有題庫），不可依賴無 RLS `DELETE` 權限的 anon/user client 刪除；應支援選用 `SUPABASE_SERVICE_ROLE_KEY` 進行清理，或至少將測試挑戰更新為 `status: 'cancelled'` 並明確檢查回傳的 `error` 與受影響列數。

---

### [BLK-03] `P0` — `public.challenges` 資料庫層存在直連 REST `INSERT` 偽造勝局與 `UPDATE` 狀態機破壞漏洞

- **精確位置**：
  - [supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L104-L140)（`guard_challenges_direct_update` 僅攔截 `BEFORE UPDATE`）
  - [supabase_security_hardening_audit_2026.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_security_hardening_audit_2026.sql#L50-L55)（`INSERT` 與 `UPDATE` RLS Policy）
  - [challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L85-L104)（`cancelChallenge` 未限制僅能取消 `pending`/`active`）
- **漏洞與根因分析**：
  1. **直連 `POST /rest/v1/challenges` 偽造完賽勝場（BOLA / 業務規則繞過）**：
     - `public.challenges` 的 `INSERT` RLS 僅檢查 `WITH CHECK (auth.uid() = challenger_id)`，且新 migration 未設置 `BEFORE INSERT` Trigger。
     - 任意已登入用戶可直接發送 REST `POST` 寫入：
       `{ challenger_id: auth.uid(), opponent_id: <victim>, bank_id: <ownBank>, status: 'completed', challenger_score: 100, opponent_score: 0, winner_id: auth.uid(), current_turn: null }`
       完全繞過對手接受與 `submit_challenge_score` RPC，直接寫入偽造勝局。
  2. **直連 `PATCH /rest/v1/challenges` 破壞終態與角色狀態機**：
     - `guard_challenges_direct_update()`（L117–L130）只檢查分數／回合／身分欄位與 `NEW.status = 'completed'`，**未檢查 `OLD.status` 與發起者角色**：
       - **終態竄改**：挑戰已為 `'completed'` 後，落敗參與者可直接 `PATCH { status: 'cancelled' }`（或 `'active'`／`'pending'`）抹除勝負結果（前端 `cancelChallenge` L89–L96 亦未限制 `.in('status', ['pending', 'active'])`）。
       - **強制替對手接受**：挑戰尚為 `'pending'` 時，`challenger` 本人可直接 `PATCH { status: 'active' }` 繞過對手同意（Trigger 未強制 `NEW.status = 'active'` 僅能由 `auth.uid() = OLD.opponent_id` 從 `'pending'` 轉換）。
- **修復指引**：
  1. 於 `docs/migrations/supabase_challenge_rls_and_rpc_v2.sql` 新增 `BEFORE INSERT` Trigger（當 `auth.uid() IS NOT NULL` 時強制 `NEW.status = 'pending'`、`NEW.challenger_score IS NULL`、`NEW.opponent_score IS NULL`、`NEW.winner_id IS NULL`、`NEW.current_turn = NEW.opponent_id`）。
  2. 強化 `guard_challenges_direct_update()` 狀態機：
     - `OLD.status IN ('completed', 'cancelled')` 時，禁止任何由一般 `auth.uid()` 發起之 `UPDATE`；
     - `NEW.status = 'active'` 時，必須滿足 `OLD.status = 'pending' AND auth.uid() = OLD.opponent_id`；
     - `NEW.status = 'cancelled'` 時，必須滿足 `OLD.status IN ('pending', 'active')`。
  3. 同步於 [challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L89-L96) 的 `cancelChallenge` 補上 `.in('status', ['pending', 'active'])`，並於 Rollback SQL 同步涵蓋新 `BEFORE INSERT` Trigger，以及在 `verifyChallengeRlsRpc.mjs` 補入「偽造 completed INSERT 被拒」與「completed 後 PATCH cancelled 被拒」測項。

---

### [BLK-04] `P1` — 未送出挑戰成績離頁防護遺漏：`QuizResult`「立即複習錯題」（`onRetry`）繞過 `confirmLeaveUnsubmittedChallenge()` 並覆寫本地快照

- **精確位置**：
  - [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L205-L217)（`QuizResult` 的 `onRetry` callback）
  - 對照已受保護路徑：[AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L162-L168)（`handleHeaderNavigate`）、[AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L200-L204)（`onReturnToSocial`）、[AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L218-L231)（`onRestart`）、[AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L232-L236)（`onHome`）
- **漏洞與根因分析**：
  - 當挑戰賽完賽且有錯題（`wrongQuestions.length > 0`），而挑戰交分失敗（`challengeSubmitStatus === 'failed'`）或仍在提交中（`'submitting'`）時，[QuizResult.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizResult.tsx#L94-L101) 會顯示「立即複習錯題」按鈕。
  - 點擊該按鈕會執行 `AppContent.tsx:205-217` 的 `onRetry`，**未呼叫 `confirmLeaveUnsubmittedChallenge()`**，直接進入 `quizEngine.startQuiz(..., 'retry_session', ...)`，隨即覆寫 `quizState` 與 `localStorage` 中的 `mindspark_quiz_session` 完賽快照，違反 `PIT-022`（未確認交分前不可靜默遺失唯一可恢復挑戰成績）。
- **修復指引**：
  - 於 `components/AppContent.tsx:205` `onRetry` 開頭補上 `if (!await confirmLeaveUnsubmittedChallenge()) return;`，並新增 UI 測試覆蓋挑戰交分失敗時點擊「立即複習錯題」須先彈出確認對話框且取消時保留原快照。

---

## 三、正向合規豁免清單（經實測／源碼驗證為合規安全）

1. **`submit_challenge_score` RPC 核心交易安全**（[supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L146-L281) & [submit_challenge_score.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/sql/submit_challenge_score.sql)）：
   - 兩份檔案定義一致，已正確使用 `SECURITY DEFINER`、`SET search_path = public, pg_temp`、`SELECT ... FOR UPDATE`、`auth.uid()` 參與者 BOLA 校驗、`0..10000` 邊界（含 `0` 分合法）、同分重放冪等 `RETURN`／異分拒收 `22023`、狀態 `'active'` 與 `current_turn` 校驗、`REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO authenticated`。
   - `banks` / `questions` 參與者唯讀 RLS Policy 正確要求 `c.challenger_id = banks.user_id`（防止以他人 `bank_id` 發起挑戰竊取題庫）與 `c.status IN ('pending', 'active', 'completed')`。
2. **跨帳號雲端同步柵欄**（[useCloudSessionSync.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useCloudSessionSync.ts#L1-L85)）：
   - Effect 僅依賴 `[userId]`，以 ref 持有 `toast`/`onSynced`/`activeUserId`（符合 `PIT-015`）；StrictMode 雙掛載與切帳號 ABA 皆有局部閉包 `cancelled` + `expectedUserId` 雙重柵欄（符合 `PIT-016`）。
3. **標註退場條件之相容墊片**（[useChallenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useChallenges.ts#L88-L91)）：
   - `!currentUserId` 降級分支已明確標註 `// ponytail: 移除 !currentUserId 降級分支，當所有呼叫端均傳入 currentUserId 後清理`，且 `AppSessionContainer` 單一實例已傳入 `user?.id`。
4. **Blob URL 1000ms 延遲釋放與卸載清理**（[KnowledgeGraphWorkspace.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx#L77-L85)、[L292-L296](file:///c:/Users/user/Desktop/Quiz-app-/components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx#L292-L296)）：
   - `revokeTimersRef` 使用 `Set` 追蹤多次點擊產生之所有 timer，執行完畢自刪並於 unmount 全量 `clearTimeout`，符合 `PIT-010`。
5. **KG V2→V3 單向遷移與成就白名單**（[graphStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/graphStorage.ts#L348-L420)、[constants/achievements.ts](file:///c:/Users/user/Desktop/Quiz-app-/constants/achievements.ts)）：
   - V2 遷移序列化後已完全移除 `fontWeight` 與 `viewState.bgOpacity` 並保留 `bold` / `backgroundOpacity`；4 項成就白名單與 `useAchievementTracker.ts` 對齊且正確過濾舊髒資料。
6. **新增／重寫單元測試品質（RefClean）**：
   - `challengeLifecycleClosure.test.ts`、`challengeUiClosure.test.tsx`、`crossLayerCompliance.test.tsx`、`useBattleSystem.test.ts`、`achievementPruning.test.tsx` 皆透過公開 API 驗證、具備正／負向對照、無私有 `_` 屬性讀取或空轉斷言。

---

## 四、工作區與交付提醒（非程式碼 Blocker）

- **Staging DB 實機驗證待辦**：`openspec/changes/challenge-closure-and-test-hygiene/tasks.md` 任務 `1.2` 與 `7.1` 已勾選 `[x]`，但須於修復 **BLK-02** 與 **BLK-03** 後，在真實 Staging Supabase 執行 Pre-flight Snapshot（Section 0）、套用 `supabase_challenge_rls_and_rpc_v2.sql`，並實跑 `node scripts/verifyChallengeRlsRpc.mjs --require-staging` 取得實機通過證據。
- **Git 工作樹狀態**：目前工作樹含 57 個已修改檔與未追蹤變更檔（皆為本次 `challenge-closure-and-test-hygiene` 交付物），尚未 commit；請於 Blocker 修復並覆驗通過後再行提交。
