# 獨立紅隊審計報告：`challenge-closure-and-test-hygiene` (Inquisitor `Q7M9`)

- **審計目標**：`openspec/changes/challenge-closure-and-test-hygiene/` 及當前 Git 工作樹
- **審計角色**：獨立第二位高階 AI 審計員（Project Inquisitor / 首席紅隊獵殺官）
- **審計原則**：100% 唯讀調查與隔離 PoC 證偽；零修改專案源碼、測試或設定檔；未偷看 `audit_reports/` 既有報告
- **最終裁決**：🔴 **BLOCKED**（發現 **5** 項實質 Blocker：4 項 `P0` 正確性／安全契約缺口，1 項 `P1` 偽綠燈安全測試）

---

## 1. 基線驗證與隔離實測結果

以下基線門禁皆於未更動工作樹之情況下實測執行完成：

| 驗證項目 | 執行指令 | 結果 | 備註 |
|---|---|---|---|
| TypeScript 型別檢查 | `npx tsc --noEmit` | ✅ Exit 0 | 0 錯誤 |
| 單元測試全量套件 | `npm test -- --run` | ✅ Exit 0 | 76 檔 / 575 tests 全數通過 |
| 生產建置 | `npm run build` | ✅ Exit 0 | Vite 打包通過（含 Tailwind CSS v4） |
| 死碼／孤兒檢查 | `npx -y knip --reporter compact` | ✅ Exit 0 | 0 孤兒報錯 |
| 戰鬥資產驗證 | `npx tsx scripts/validateBattleAssets.ts` | ✅ Exit 0 | 79 項資產通過（已移除 `/battle/hero.png` 豁免） |
| Staging 驗證腳本語法 | `node --check scripts/verifyChallengeRlsRpc.mjs` | ✅ Exit 0 | 僅語法檢查；**未連線真實 Supabase**（見 BLOCKER-03） |
| OpenSpec 嚴格驗證 | `openspec validate challenge-closure-and-test-hygiene --strict` | ✅ Exit 0 | 規格結構驗證通過 |
| Playwright 安全 E2E（隔離輸出） | `npx playwright test e2e/security_audit.spec.ts e2e/security_hardening.spec.ts --project=chromium --reporter=line --output=...` | ⚠️ 6 passed / 2 skipped | `security_audit.spec.ts` 兩條真實 RLS 測試因缺環境變數跳過；`security_hardening.spec.ts` Test 1 存偽綠燈（見 BLOCKER-05） |
| 隔離記憶體 PoC 證偽 | `npx vitest run --config .../scratch/vitest.poc.config.ts` | 🔴 成功復現 2 項 P0 缺陷 | 輸出 `PROOF_EXIT_ON_*` 與 `PROOF_RETRY_WRONG_*`（見 BLOCKER-01、BLOCKER-02） |

---

## 2. 紅隊獵殺發現（Blockers）

### [BLOCKER-01] `P0` — `handleExitQuiz()` 未重置 `quizState` 導致離開已完賽挑戰時重複觸發 `submit_challenge_score` RPC 並復活已放棄／已結算快照

- **命中紅線**：`PIT-022`、`PIT-004`
- **精確位置**：
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L172-L201)（自動存檔 `useEffect`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L306-L345)（`auto_finish` `useEffect`）
  - [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L597-L639)（`handleExitQuiz`）
  - [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L162-L168), [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L200-L204), [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L232-L236)
- **缺陷機制與穿透路徑**：
  1. 在挑戰局完賽後，`QuizResult` 的「返回首頁」（`onHome`）、「返回好友挑戰」（`onReturnToSocial`）以及頁首導覽（`handleHeaderNavigate`）均會呼叫 `await quizEngine.handleExitQuiz()`。
  2. `handleExitQuiz()` 在 [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L614-L628) 中將 `sessionStartTime` 設為 `null`（L617）、將 `challengeSubmitStatus` 重設為 `'idle'`（L624）並以 `updateQuizSessionId(crypto.randomUUID())` 派發全新 `quizSessionId`（L625），**但全程未重設 `quizState`**（`quizState.mode === 'challenge'`、`quizState.challengeId`、`quizState.isFinished === true`、`quizState.activeQuestions` 仍全部保留）。
  3. 由於 `sessionStartTime` 位於 `auto_finish` `useEffect` 的依賴陣列（L341），`setSessionStartTime(null)` 觸發該 effect 再次執行；此時 `quizSessionIdRef.current` 已變為新 UUID，與 `lastAutoSettledSessionIdRef.current`（舊 UUID）不相等，因而穿透 L309 的冪等檢查。Stage A 因 `if (sessionStartTime)`（L318）略過，**但 Stage B（L331）無任何離開／時間戳守衛，遂在用戶離開時再次呼叫 `submitChallengeResult`（發出多餘的 `submit_challenge_score` RPC）**：
     - **情境 A（已成功送分後離開）**：對已成功交分並執行過 `clearQuizSession()` 的挑戰，於點擊「返回首頁」或「返回好友挑戰」時無故重複發送一次 RPC。
     - **情境 B（送分失敗、用戶明確點擊確認放棄後離開）**：用戶在 `confirmLeaveUnsubmittedChallenge()` 選擇「確定離開」並呼叫 `handleExitQuiz()` 後，Stage B 仍於背景多打一次 RPC；當該次請求同樣失敗時，狀態再被設為 `'failed'`，隨即觸發 L172–L201 的持久化 `useEffect`，**將用戶明確確認放棄的挑戰快照重新寫回 `localStorage['mindspark_quiz_session']`**，造成下次重載時幽靈彈出「恢復未完成測驗」。
- **隔離對抗 PoC 實證**（於暫存目錄以 Vitest 實測 [useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts)）：
  - `PROOF_EXIT_ON_SUBMITTED_RPC_CALLS: 2`（單次完賽已送分，呼叫 `handleExitQuiz()` 後 `onChallengeComplete` 總呼叫次數跳升至 2）
  - `PROOF_EXIT_ON_FAILED_RPC_CALLS: 2`
  - `PROOF_EXIT_ON_FAILED_STORAGE: {"bankIds":["bank-1"],"questionIds":["q1"],"currentIndex":0,"score":1,"wrongQuestionIds":[],"savedAt":1796310394461,"mode":"challenge","sessionId":"c5a44481-d160-4169-bd7f-53c27f9b4c87","accumulatedMs":0,"userAnswerMap":{"q1":"2"},"challengeId":"ch-failed-abandon","isFinished":true,"challengeSubmitStatus":"failed"}`
- **修復指引**：
  - 在 `handleExitQuiz()`（[useQuizEngine.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useQuizEngine.ts#L622-L628)）於重置 `challengeSubmitStatus` 與 `quizSessionId` 時，必須同步清理 `quizState`（例如重置為 `{ currentQuestionIndex: 0, score: 0, totalQuestions: 0, isFinished: false, activeQuestions: [], mode: 'random', wrongQuestionIds: [], userAnswerMap: {} }`，並視情境決定是否明確 `clearQuizSession()`），確保離開後不再滿足 `auto_finish` 與自動存檔條件。
  - 若需保留「未確認放棄前不清除」語義，則至少需於 `isExitingRef` 或重置 `quizState` 後阻斷 `auto_finish` Stage B 與自動存檔 effect；並為 `handleExitQuiz()` 補上正／負向測試驗證退出後不再重發 RPC 與不再復活 `localStorage` 快照。

---

### [BLOCKER-02] `P0` — `QuizResult`「立即複習錯題」(`onRetry`) 漏接 `confirmLeaveUnsubmittedChallenge()`，可直接覆寫並銷毀未送出挑戰成績

- **命中紅線**：`PIT-022`
- **精確位置**：
  - [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L205-L217)（`onRetry` 未呼叫確認守衛）
  - 對照同檔 [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L164), [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L201), [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L219), [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L233)
  - [QuizResult.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizResult.tsx#L94-L101)
- **缺陷機制與穿透路徑**：
  1. 當挑戰測驗答錯至少 1 題且送分失敗（`challengeSubmitStatus === 'failed'`）或提交中（`'submitting'`）時，`QuizResult` 仍渲染「立即複習錯題 (N)」按鈕（[QuizResult.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/QuizResult.tsx#L94-L101)）。
  2. `AppContent.tsx` 在 `handleHeaderNavigate`（L164）、`onReturnToSocial`（L201）、`onRestart`（L219）、`onHome`（L233）皆已接上 `if (!await confirmLeaveUnsubmittedChallenge()) return;`，**唯獨 `onRetry`（L205–L217）遺漏此守衛**。
  3. 使用者誤點「立即複習錯題」會直接執行 `startQuiz(..., 'retry_session', ...)`，立刻將 `quizState.mode` 切換為 `'retry_session'`、`challengeId` 變為 `undefined`，並於下一輪 render 覆寫 `localStorage['mindspark_quiz_session']`，無聲銷毀尚未送出的挑戰成績與重試機會。
- **隔離對抗 PoC 實證**（透過 `AppContent` 真實 UI 入口渲染失敗挑戰並點擊「立即複習錯題」）：
  - `PROOF_RETRY_WRONG_CONFIRM_CALLS: 0`（完全未觸發確認對話框）
  - `PROOF_RETRY_WRONG_SAVED_SESSION: {"bankIds":["bank-1"],"questionIds":["q1"],"currentIndex":0,"score":0,"wrongQuestionIds":[],"savedAt":1796310395471,"mode":"retry_session","sessionId":"d37c1b16-64ca-46cd-814d-9b6b4036e4fc","startedAt":1796310395464,"accumulatedMs":7,"userAnswerMap":{},"isFinished":false,"challengeSubmitStatus":"idle"}`（原 `challengeId: "ch-failed-retry-1"` 已被永久覆寫消失）
- **修復指引**：
  - 於 [AppContent.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AppContent.tsx#L205-L217) `onRetry` 開頭補上 `if (!await confirmLeaveUnsubmittedChallenge()) return;`（或於未送出挑戰結果頁停用非挑戰流程按鈕並保留統一離開確認）。

---

### [BLOCKER-03] `P0` — Staging 驗證腳本 `scripts/verifyChallengeRlsRpc.mjs` 存在真實 Schema 欄位與回合初值契約漂移，無法於真實 Supabase 執行

- **精確位置**：
  - [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L131-L157), [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L167), [verifyChallengeRlsRpc.mjs](file:///c:/Users/user/Desktop/Quiz-app-/scripts/verifyChallengeRlsRpc.mjs#L176-L181)
  - 對照真實 Schema 與前端服務：[supabase_schema.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_schema.sql#L26-L35), [supabase_schema.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_schema.sql#L52-L62)、[cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L196-L202), [cloudStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/cloudStorage.ts#L296-L310)、[challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L44), [challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L172)
- **缺陷機制與契約漂移實證**：
  1. **`banks` 欄位漂移**：`supabase_schema.sql:29`、`cloudStorage.ts:198` 與 `challenges.ts:172` 均定義並讀寫 `banks.title`；然而 `verifyChallengeRlsRpc.mjs:136` 插入 `{ name: ... }`、L178 查詢 `.select('id, name')`。在真實 Supabase 執行必拋 `column "name" does not exist`（`42703` / `PGRST204`）。
  2. **`questions` 欄位漂移**：`supabase_schema.sql:55-56` 與 `cloudStorage.ts:303-306` 定義並讀寫 `questions.question` 與 `questions.type`；然而 `verifyChallengeRlsRpc.mjs:149-152` 插入 `{ question_text: ..., question_type: 'single' }`。在真實 Supabase 執行必因未知欄位失敗。
  3. **回合初值漂移**：生產代碼 `sendChallenge`（[challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L44)）明確設定 `current_turn: opponentId // Opponent goes first`，由 Opponent 先手；`verifyChallengeRlsRpc.mjs:167` 卻建表為 `current_turn: challenger.user.id`，導致其測試流程（Challenger 先手、Opponent 被視為 out-of-turn）與線上真實產品回合順序相反。
  4. `tasks.md` 任務 `1.2` 與 `7.1` 已標記為 `[x]`，但實務上僅執行過 `node --check` 語法檢查，從未在真實 Staging 環境實跑，致使該腳本的欄位錯誤未曾曝光。
- **修復指引**：
  - 將 `verifyChallengeRlsRpc.mjs` 修正為 `banks.title`、`questions.question` / `questions.type`，並改為對齊生產契約 `current_turn: opponent.user.id`（驗證 Challenger 先交分被拒為 out-of-turn、Opponent 第一回合先手交分、輪轉至 Challenger、Challenger 第二回合交分完賽），再於 Staging 實跑 `node scripts/verifyChallengeRlsRpc.mjs --require-staging` 取得真實通過證據。

---

### [BLOCKER-04] `P0` — `guard_challenges_direct_update()` 觸發器與 `challenges` INSERT RLS 仍留有狀態機竄改繞過面

- **命中紅線**：`PIT-021`
- **精確位置**：
  - [supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L104-L134)（`guard_challenges_direct_update`）
  - 既有政策對照：[supabase_challenges_migration.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenges_migration.sql#L25-L29)、[supabase_security_hardening_audit_2026.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_security_hardening_audit_2026.sql#L50-L55)
  - 前端呼應：[challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L60-L96)
- **缺陷機制與攻擊面**：
  1. **直連 REST `PATCH` 可溯及竄改已終結之 `completed` 挑戰與非法狀態轉換**：
     `guard_challenges_direct_update()`（[supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L117-L130)）僅檢查 `OR NEW.status = 'completed'`，**未檢查 `OLD.status` 與合法狀態轉換／操作者角色**：
     - **已完賽溯及作廢**：當 `OLD.status = 'completed'`（勝敗與分數已定案），敗方或任一參與者可直接發送 REST `PATCH /rest/v1/challenges?id=eq.<id>` 帶入 `{ "status": "cancelled" }`（或 `"active"` / `"pending"`）通過觸發器，將已結束對戰改寫為作廢。
     - **發起方越權自接挑戰**：`pending` 狀態下，`challenger` 可直連 `PATCH { "status": "active" }` 繞過前端 `acceptChallenge` 的 `.eq('opponent_id', user.id)`（[challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L71)）強行開賽。
     - **已取消復辟／進行中倒退**：任一方可直連 `PATCH` 將 `active`（甚至第一回合已交分）倒退回 `pending`，或將 `cancelled` 改回 `active`。
  2. **`INSERT` RLS 缺乏初始欄位約束**：
     現行 `"Users can insert challenges."` policy 僅檢查 `auth.uid() = challenger_id`。惡意發起者可直接透過 Supabase REST `POST /rest/v1/challenges` 寫入 `{ challenger_id: me, opponent_id: victim, bank_id: my_bank, status: 'completed', challenger_score: 100, opponent_score: 0, winner_id: me }`，在對手不知情且未接受的狀態下偽造已完賽勝場紀錄。
- **修復指引**：
  - 在 `guard_challenges_direct_update()` 加入終態與轉換白名單硬守衛：當未帶 `app.challenge_rpc_bypass = 'on'` 且 `auth.uid() IS NOT NULL` 時，若 `OLD.status IN ('completed', 'cancelled')` 一律拒絕任何更新（`42501`）；僅允許以下轉換：
    - `OLD.status = 'pending' AND NEW.status = 'active'` 且 `auth.uid() = OLD.opponent_id`（接受挑戰）；
    - `OLD.status IN ('pending', 'active') AND NEW.status = 'cancelled'` 且 `(auth.uid() = OLD.challenger_id OR auth.uid() = OLD.opponent_id)`（若需禁止已交第一回合分數後惡意退賽，建議進一步限制僅 `pending` 或 `OLD.challenger_score IS NULL AND OLD.opponent_score IS NULL` 可取消）。
  - 補齊 `challenges` `INSERT` policy 或 `BEFORE INSERT` trigger，強制 `status = 'pending'`、`challenger_score IS NULL`、`opponent_score IS NULL`、`winner_id IS NULL`。

---

### [BLOCKER-05] `P1` — `e2e/security_hardening.spec.ts` Test 1 存在「標題／任務宣稱與實測斷言不符」的偽綠燈測試

- **命中紅線**：`PIT-008`（錯誤鎖釋放回歸驗證缺位）
- **精確位置**：
  - [security_hardening.spec.ts](file:///c:/Users/user/Desktop/Quiz-app-/e2e/security_hardening.spec.ts#L74-L111)（Test 1）
  - [security_hardening.spec.ts](file:///c:/Users/user/Desktop/Quiz-app-/e2e/security_hardening.spec.ts#L155)（Test 2 Mock 欄位漂移）
  - 規格要求對照：[tasks.md](file:///c:/Users/user/Desktop/Quiz-app-/openspec/changes/challenge-closure-and-test-hygiene/tasks.md#L143)
- **缺陷機制**：
  1. Test 1 標題明確宣告 `1. 高頻連點防護壓測：1 秒內連點 20 次，僅 1 次生效，且出錯時鎖自動釋放`，且 [tasks.md](file:///c:/Users/user/Desktop/Quiz-app-/openspec/changes/challenge-closure-and-test-hygiene/tasks.md#L143) 任務 `5.1` 明確要求「Test 1 驗證連點僅提交一次且模擬錯誤後鎖釋放」。
  2. 然而 [security_hardening.spec.ts](file:///c:/Users/user/Desktop/Quiz-app-/e2e/security_hardening.spec.ts#L74-L111) 全程僅建立正常本地 2 題題庫、對選項按鈕連點 20 次並點擊「下一題」，**完全未模擬／注入任何 runtime 異常，也完全未驗證出錯後提交鎖釋放並允許重試作答**。此測試雖能跑過（綠燈），卻未覆蓋其宣告的關鍵安全恢復路徑。
  3. 附帶觀察：Test 2（L155）mock `banks` 回傳 `name: 'E2E Challenge Bank'` 而非生產 `services/challenges.ts:172` 讀取的 `title` 欄位，導致該測試執行時介面其實顯示 `題庫：未知`（建議同步修正為 `title` 以真實對齊契約）。
- **修復指引**：
  - 在 Test 1 補入負向錯誤對照情境（例如透過無效／觸發例外的路徑或受控故障注入驗證 `isSubmittingRef` / `isAnsweredRef` 在 `catch`/`finally` 釋放後，使用者可再次正常作答同一題並推進至下一題），若該路徑無法從 E2E 安全注入則應拆至對應整合測試並修正 E2E Test 1 標題與斷言範圍，避免誤導性綠燈。

---

## 3. 正向合規豁免清單（已核實安全實作，免報）

經實際核對源碼與測試執行結果，以下項目實作嚴謹合規，不列為缺陷：

1. **`submit_challenge_score` RPC 核心鎖定與防 BOLA 邏輯**（[supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L146-L281)、[submit_challenge_score.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/sql/submit_challenge_score.sql#L4-L136)）：正確使用 `SECURITY DEFINER` + `SET search_path = public, pg_temp` + `SELECT ... FOR UPDATE` 行鎖 + `auth.uid()` 校驗 + 參與者 check + `status = 'active'` + `current_turn IS NOT DISTINCT FROM v_user_id` + 同分重放冪等返回／異分拒收（`22023`）+ 移除無效 `::challenge_status` 轉型 + `0..10000`（含 `0` 分合法值）校驗 + `REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO authenticated`。
2. **`banks` / `questions` 挑戰參與者唯讀 RLS**（[supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql#L51-L83)）：同時核對 `c.bank_id = banks.id`、`c.challenger_id = banks.user_id`、`c.status IN ('pending', 'active', 'completed')` 與 `(c.challenger_id = auth.uid() OR c.opponent_id = auth.uid())`，避免越權讀取他人非挑戰題庫或發起方冒用他人 `bank_id`。
3. **`useChallenges` 相容墊片退場標記與空陣列短路**（[hooks/useChallenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useChallenges.ts#L88-L91)、[services/challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L32-L35), [services/challenges.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/challenges.ts#L166)）：`!currentUserId` 降級分支已清楚標註 `// ponytail:` 退場條件；`AppSessionContainer.tsx:90` 已改由單一實例傳入 `(!!user, user?.id)`；`sendChallenge` 攔截自我挑戰；`getMyChallenges` 於 `rows.length === 0` 短路。
4. **`useCloudSessionSync` 跨帳號柵欄與 StrictMode 防護**（[useCloudSessionSync.ts](file:///c:/Users/user/Desktop/Quiz-app-/hooks/useCloudSessionSync.ts#L19-L85)、[crossAccountIsolation.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/crossAccountIsolation.test.tsx#L160-L263)）：僅依賴 `[userId]`，以 `ref` 持有回調與 `toast`，保留 `expectedUserId` 與 `isCancelled` 柵欄，並於 cleanup 未完成同步時清除 `syncedUserIdRef` 以相容 StrictMode 雙掛載。
5. **`KnowledgeGraphWorkspace` 1000ms 延遲釋放與定時器清理**（[KnowledgeGraphWorkspace.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx#L77-L85), [KnowledgeGraphWorkspace.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx#L284-L310)、[crossLayerCompliance.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/crossLayerCompliance.test.tsx#L238-L290)）：採 `Set<ReturnType<typeof setTimeout>>` 追蹤多筆下載定時器，延遲 `1000ms` 執行 `URL.revokeObjectURL(url)` 並於卸載全部 `clearTimeout`。
6. **KG V2 單向遷移與序列化淨化**（[graphStorage.ts](file:///c:/Users/user/Desktop/Quiz-app-/services/graphStorage.ts#L327-L426)、[graphStorage.test.ts](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/graphStorage.test.ts#L316-L365)）：保留舊資料 `fontWeight` → `bold` 與 `viewState.bgOpacity` → `backgroundOpacity` 單向遷移與 `migrated` 偵測，輸出 V3 JSON 不含殘留舊欄位。
7. **成就精簡與白名單兼容**（[achievements.ts](file:///c:/Users/user/Desktop/Quiz-app-/constants/achievements.ts#L1-L45)、[AchievementsCard.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AchievementsCard.tsx#L12-L16)、[AchievementsModal.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/AchievementsModal.tsx#L13-L20)、[achievementPruning.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/achievementPruning.test.tsx#L39-L93)）：保留 4 項已實作成就並以 `IMPLEMENTED_ACHIEVEMENT_IDS` 過濾舊資料中的過時成就 ID。
8. **`ChallengeList` 對手視角欄位與其餘新測試**（[ChallengeList.tsx](file:///c:/Users/user/Desktop/Quiz-app-/components/ChallengeList.tsx#L65-L125)、[challengeUiClosure.test.tsx](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/challengeUiClosure.test.tsx)、[challengeLifecycleClosure.test.ts](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/challengeLifecycleClosure.test.ts)、[useBattleSystem.test.ts](file:///c:/Users/user/Desktop/Quiz-app-/src/__tests__/useBattleSystem.test.ts)）：使用公開 API 斷言（符合 `RefClean`），具備非零播種與正／負向對照；`ChallengeList` 左欄 `'你'` 與右欄 `opponentName || '對手'` 分數在雙方視角下均對齊無誤。

---

## 4. 工作區與交付提醒（非程式碼 Blocker，獨立追蹤）

1. **Git 工作區尚未提交**：整個 `challenge-closure-and-test-hygiene` 變更（含 `openspec/changes/challenge-closure-and-test-hygiene/`、`docs/migrations/supabase_challenge_rls_and_rpc_v2.sql`、`hooks/useCloudSessionSync.ts`、`hooks/useUserSettings.ts`、`e2e/fixtures/` 及多項修改檔）目前仍處於未提交工作樹狀態，無殘留 `playwright-report/` 或 `test-results/` 污染。
2. **Staging DB Migration 與 Pre-flight 檢查待辦**：
   - [supabase_challenge_rls_and_rpc_v2.sql](file:///c:/Users/user/Desktop/Quiz-app-/docs/migrations/supabase_challenge_rls_and_rpc_v2.sql) Section 0 唯讀快照尚未於真實 Staging/Production Supabase 執行；部署前須確認 `challenges.challenger_score` 與 `opponent_score` 已去除 `DEFAULT 0`（已套用 `supabase_challenges_score_nullable_migration.sql`），否則 `0` 預設值會導致第一回合即被誤判為已交分。
   - 修正 `BLOCKER-03` 後，須於 Staging 環境實跑 `node scripts/verifyChallengeRlsRpc.mjs --require-staging` 並確認非零跳過防護與全流程通過。
3. **真實 Supabase E2E 跳過項目**：`e2e/security_audit.spec.ts:8-56` 兩條跨帳號 RLS 驗證因本機未提供 `VITE_SUPABASE_URL`、`VITE_SUPABASE_ANON_KEY`、`TEST_USER_A_JWT` 而執行 `test.skip()`，需於 Staging/CI 環境補齊憑證實跑。
