# MindSpark 全專案深度法醫審計報告與分階段戰鬥重造計劃

- **審計日期**：`2026-12-02`
- **二次交叉核實修訂日期**：`2026-12-02`（整合 `2026-12-02-full-forensic-audit-verification.md` 與 `2026-12-02-forensic-audit-fact-check.md` 經實碼證實之修正與新增缺陷）
- **審計模式**：100% 唯讀實碼與二進位標頭取證（零修改任何程式碼、設定檔或測試檔）
- **核實邊界聲明**：所有 Supabase schema / RLS / RPC 結論皆以 repo 內 `docs/migrations/` 與 `docs/sql/` 靜態取證為準，線上正式 DB 實際部署狀態須於 **Phase 0** 連線 staging／正式環境先行核對；WebM／OGG 媒體長度與瀏覽器動畫時序須於 Phase 3／4 實機錄影驗證。
- **自動化基線實測**：
  - `npx tsc --noEmit`：**0 錯誤**（Exit Code 0）
  - `npx -y knip --reporter compact`：**0 靜態孤兒報錯**（Exit Code 0）
  - `npm test -- --run`：**72 個測試檔 / 522 項測試全數通過**（15.49s）

> ⚠️ **法醫總評**：儘管 `tsc`、`knip`、`vitest` 全數綠燈，本次四維度深挖仍揭露出 **8 項 P0 系統性／資料遺失／流程癱瘓漏洞**、**11 項 P1 邏輯衝突與測試假綠燈**、**7 項 P2 效能／邊界／冗餘問題**、**4 項 P3 死代碼／孤兒資源／誤入目錄**，以及 **12 項戰鬥視覺與 Game Feel 技術根因**。核心矛盾在於：**「靜態檢查與孤立單元 Mock 綠燈」遮蔽了「跨模組契約斷裂、靜默吞錯、與前後端 Schema 脫鉤」**。

---

# 第一部分：《MindSpark 全專案深度法醫審計報告》

## 一、P0 系統性／資料遺失／競態高危（8 項）

### `[P0-01]` SM-2 間隔重複 `interval` 浮點數寫入 PostgreSQL `INTEGER` 必敗 + 重登／換機記憶曲線歸零覆蓋
- **精確檔案與行號**：
  - `services/spacedRepetition.ts`（L40, L82, L89）
  - `docs/migrations/supabase_spaced_repetition_migration.sql`（L10）
  - `services/cloudStorage.ts`（L1077-L1100）
  - `services/cloudRepo.ts`（L101-L117）
  - `hooks/useQuizEngine.ts`（L421-L430）
- **觸發路徑與根因剖析**：
  1. **浮點寫入整數欄必敗**：`calculateNextInterval` 在 `repetitions >= 2` 回傳未取整的 `interval * easinessFactor`。僅當乘積為整數（如 `6 × 2.5 = 15`）時可成功寫入；一旦產生小數（例如連對第 4 次 `15 × 2.5 = 37.5` 或錯後重練第 3 次 `6 × 1.96 = 11.76`），`saveCloudSpacedRepetition` 將浮點數直接 upsert 至 PostgreSQL `interval integer` 欄位，觸發 `22P02: invalid input syntax for type integer`。因錯誤被吞成 `return false` 且 `useQuizEngine.ts:430` 為 fire-and-forget，而答錯後 EF 幾乎必然為小數，實務上高頻觸發**進階複習題目的雲端 SM-2 進度靜默寫入失敗**。
  2. **重登／換機記憶曲線歸零**：登入時「到期複習」讀雲端，但答題時 `handleAnswer`（`L421`）同步呼叫 `cloudRepo.getSpacedRepetitionItem()`，該方法**只讀未 hydrate 的 `localStorage`**。登出重登（`clearUserDataOnSignOut` 清空本地）或換機答題查無本地紀錄 → 重建 `repetitions: 0, interval: 0` → 直接 upsert **把雲端累積的記憶曲線歸零覆蓋**。
- **裙帶影響**：關聯 `useQuizEngine`、`cloudRepo`、`cloudStorage`、`clearUserDataOnSignOut`。若只修 `Math.round()` 而不補雲端 hydrate，重登仍會歸零覆蓋；若只補 hydrate 而不修 `Math.round()`，進階複習仍會在 DB 報 `22P02`。

### `[P0-02]` 分階段練習（`practice_sessions`）熔斷後變「靜默資料黑洞」+ 非 UUID 題庫卡死 + 單邊放棄復活
- **精確檔案與行號**：
  - `services/cloudStorage.ts`（L643-L664 `saveCloudPracticeSession`, L797, L835, L1029）
  - `services/cloudRepo.ts`（L172-L223）
  - `services/storage.ts`（L518）
  - `docs/migrations/PRACTICE_SESSIONS_MIGRATION.sql`（L7）
- **觸發路徑與根因剖析**：
  1. **熔斷資料黑洞**：一旦 `isCloudPracticeAvailable` 因暫時性 `schema cache` 錯誤設為 `false`，`saveCloudPracticeSession`（`L644, L660`）**不拋錯直接 `return`**；`cloudRepo.ts:182-183` 誤認雲端儲存成功，緊接著呼叫 `removeLocalPracticeSessionCache(session.id)` **刪除本地快取**。結果雲端沒寫、本地被刪，所有新建或推進的分階段練習 100% 蒸發。
  2. **非 UUID 題庫永久拒收**：舊遷移預設題庫 ID 為 `'default'`（`storage.ts:518`），對上 `bank_ids UUID[]` 遭 PostgreSQL `22P02` 永久拒絕並卡死 dirty queue。
  3. **多項合併斷裂**：`cloudRepo.ts:174` 雲端非空時完全忽略本地 `dirty: true` 離線進度；`cloudStorage.ts:797` 用 `&&` 判定 `abandoned` 使單邊放棄的練習合併後復活為 `active`；`syncLocalPracticeSessions:1029` 以同步開頭舊快照整包覆寫 `localStorage`。
- **裙帶影響**：與 `AppSessionContainer` 登入同步、`useChunkedPractice`、`clearUserDataOnSignOut` 深度糾纏。

### `[P0-03]` 好友挑戰模式（Challenge）全鏈路雙層癱瘓：前端零結算提交 + Supabase RLS 讀題死鎖 + RPC 永不輪轉回合
- **精確檔案與行號**：
  - 前端斷鏈：`hooks/useQuizEngine.ts`（L377-L407）、`components/AppSessionContainer.tsx`（L86-L97, L179-L186）、`components/AppContent.tsx`（L148-L188）、`hooks/useChallenges.ts`（L58-L64）、`components/Social.tsx`（L30-L37）
  - 資料庫層死鎖：`docs/migrations/supabase_schema.sql`（L39-L40, L67-L70）、`docs/sql/submit_challenge_score.sql`（L45-L81）、`docs/migrations/supabase_challenges_migration.sql`（L9-L12）
- **觸發路徑與根因剖析**：
  1. **RLS 讀題死鎖（基於 repo `supabase_schema.sql` 靜態推論，須於 Phase 0 驗證線上實際 RLS policy）**：挑戰使用發起者（`challenger_id`）的 `bank_id` 並指定 `current_turn = opponentId`，但 repo 中 `banks`/`questions` SELECT RLS 均鎖定 `auth.uid() = user_id`。若線上環境與 migration 一致，對手在列表看到「`題庫：未知`」，點「開始答題」回傳空陣列並跳 `該題庫沒有題目！`。
  2. **前端零提交**：全專案非測試代碼**零處呼叫 `useChallenges().submitScore` 或 `submitChallengeScore`**，`AppSessionContainer` 未傳 `onChallengeStart`，`QuizResult` 未接收 `challengeId`。另須釐清：`Social.tsx:266` 走的是 `startChallengeQuiz(challengeId, bankId)`（傳真實 `challenge.id`）；而傳入隨機假 UUID 的 `startQuizByBank(bankId, 'challenge')`（`AppSessionContainer.tsx:179-186`）目前僅由 `Dashboard.tsx:442` 以預設 `'normal'` 呼叫，屬潛在死口地雷而非現行 Social 主路徑，清理時應移除該假挑戰分支。
  3. **RPC 與 Schema 四重缺陷**：`submit_challenge_score.sql:45-81` 完全未更新 `current_turn`（永遠不換人）、強制轉型 `'completed'::challenge_status`（與建表 `varchar(20)` 衝突）、缺少 `status = 'active'` / `current_turn = v_user_id` / 防重複覆寫守衛；且 `supabase_challenges_migration.sql:10-11` 將 `challenger_score` / `opponent_score` 設為 `integer default 0`，但 RPC 第 49、67 行以 `opponent_score IS NOT NULL` / `challenger_score IS NOT NULL` 判斷雙方完賽，導致新列第一方交卷即被誤判為 `completed`（應改為 `default NULL` 或明確狀態旗標）。
- **裙帶影響**：挑戰模式端到端實質不可用；且連帶影響 `[P1-04]`（重整丟 `challengeId`）與 `[P1-05]`（對手視角分數反轉）。

### `[P0-04]` `settleCurrentSession` 錯誤吞噬架空重試防禦 + 並發結算誤報失敗 + 非分階段模式關頁遺失統計
- **精確檔案與行號**：
  - `hooks/useQuizEngine.ts`（L71-L108, L124-L126, L144-L166）
  - `services/cloudRepo.ts`（L119-L121）、`services/analytics.ts`（L18-L85, L172-L216）
  - `hooks/useAchievementTracker.ts`（L23-L50）
  - `components/AppContent.tsx`（L163-L184）
- **觸發路徑與根因剖析**：
  1. `useQuizEngine.ts:91-104` 依賴 `recordStudySession` 失敗拋例外以維持 `isSettledRef = false`，但雲端 `analytics.ts` 吞錯回傳 `false`（`cloudRepo.ts:120` 丟棄回傳值）、本地 `analytics.ts:211-215` 與 `useAchievementTracker.ts:47-49` 均以 `try/catch` 吞錯。結果無論斷網或 DB 異常，`settleCurrentSession` 恆回傳 `true`，學習統計靜默遺失。此外，若 `recordStudySession` 已寫入成功但後續 `useAchievementTracker` 失敗，缺少冪等結算鍵（`sessionId`）時重試將造成統計重複累加；修補須同步引入「單一 in-flight Promise 複用 + 冪等結算 ID」。
  2. `useQuizEngine.ts:73` 遇 `isSettlingRef.current === true` 直接回傳 `false` 而非複用 in-flight Promise，導致 `chunk_complete` 尚未結束時點擊「繼續下一階段」誤彈失敗警告。
  3. 非 `chunked` 模式在 `isFinished` 時 `L124-L126` 立刻 `clearQuizSession()`，但沒有自動結算 `useEffect`，若使用者在 `QuizResult` 直接關分頁／重整，統計與成就永久遺失。
- **裙帶影響**：架空了先前 OPUS_X7R2 結算韌性修補，並使 `useStudyStats`、`useAchievementTracker` 失真。

### `[P0-05]` 訪客模式「點擊登入」狀態機雙重所有權斷裂，導致無法返回登入頁
- **精確檔案與行號**：
  - `App.tsx`（L9, L26-L43）
  - `components/AppSessionContainer.tsx`（L18-L37, L224-L228）
  - `components/AppContent.tsx`（L144, L326）
- **觸發路徑與根因剖析**：
  - `App.tsx:41` 傳入 `onExitGuestMode={() => setGuestMode(false)}`，但 `AppSessionContainer.tsx:25-29` 解構時**完全忽略該 prop**，且 `L227` 將外層 `guestMode` prop 傳給 `AppContent`。訪客點擊 Header「登入」時，`AppContent.tsx:326` 僅 `dispatch({ type: 'set_guest_mode', guestMode: false })` 修改內層 `appReducer`，外層 `guestMode` 永遠維持 `true`，按鈕完全無反應。
- **裙帶影響**：直接阻斷訪客轉正式帳號並觸發 `syncLocalToCloud` 的轉換主流程。

### `[P0-06]` `QuizCard` 快速連按 Enter 跳題／越界崩潰 + `handleExitQuiz` × `autoAdvanceOnCorrect` 競態
- **精確檔案與行號**：
  - `components/QuizCard.tsx`（L164-L166, L184-L226, L314-L334）
  - `hooks/useQuizEngine.ts`（L144-L166, L352-L375, L462-L469）
- **觸發路徑與根因剖析**：
  1. `handleNext()` 未加同步 advancing lock，須等下個 render 的 `useEffect([question])` 才歸零 `isAnsweredRef`。答題後快速連按 `Enter` 會對舊閉包 `quizState` 重複呼叫 `nextQuestion()`，倒數第二題連按會把 `currentQuestionIndex` 推至 `totalQuestions` 越界，導致 `QuizCard.tsx:165` 讀取 `question.type` 觸發 `TypeError` 白屏。
  2. 答對最後一題後 800ms 內按 `Esc` 執行 `handleExitQuiz`（`await settleCurrentSession('exit')`）期間，`QuizCard` 尚未卸載且 `timerRef` 未清；800ms 到期觸發 `onNext()` → `isFinished: true` → `chunked` 模式重入 `settleCurrentSession('chunk_complete')` 與 `onChunkComplete`。
- **裙帶影響**：連帶引發 `useBattlePresentation` 佇列殘留與 `RestBreakModal` 1500ms 計時器被 800ms 自動切題清除吞噬。

### `[P0-07]` V1 / V2 Battle Persistence 雙向錯位：非分階段新局繼承殘血，分階段重整反遭歸零
- **精確檔案與行號**：
  - `hooks/useQuizEngine.ts`（L317, L322-L350, L377-L407）
  - `services/battle/battlePersistence.ts`（L9-L11, L251-L296）
  - `components/QuizCard.tsx`（L140-L161）
- **觸發路徑與根因剖析**：
  1. `useQuizEngine.ts:317` 仍只刪 V1 key `STORAGE_KEYS.BATTLE_STATE`（違反 V1 唯讀與 Service Layer 規範），未清 V2 key `mindspark_battle_state_v2` 與 `_sig`；`handlePracticeMistakes` 與 `startChallengeQuiz` 更是完全未清。非 chunked 新局開局時 `QuizCard.tsx:158` 見到殘留 `isActive: true` 跳過 `startBattle()`，**繼承上一場殘血與怪物**。
  2. 反之，chunked 斷線重整恢復草稿時，`QuizCard.tsx:156-L157` 見 `hasChunkMeta === true` 無條件呼叫 `resetForNewChunk()`，**直接銷毀剛從 V2 讀回的合法戰鬥進度**。
  3. 測驗中關閉再開 `gameMode` 可把血量無條件刷滿 100 HP；且 `battlePersistence.ts:254-271` 含非同步 `signer.sign()`，若只同步清除 V2，飛行中的舊 `writeQueue` 會回寫復活舊狀態。
- **裙帶影響**：挑戰賽、一般測驗、錯題複習、分階段續練的戰鬥生命週期全面錯位。

### `[P0-08]` 登入改題未寫本地快取使 `mindspark_dirty_banks` 失效 + `syncLocalToCloud` 空題庫炸裂與漏傳 `folderId`
- **精確檔案與行號**：
  - `services/cloudRepo.ts`（L75-L77）
  - `services/cloudStorage.ts`（L263-L389 `retryCleanupDirtyBanks`, L431, L490-L547 `syncLocalToCloud`）
- **觸發路徑與根因剖析**：
  1. `CloudStorageRepository.saveQuestions` 未同步寫入 `localStorage[mindspark_bank_<bankId>]`。雲端失敗留下 `dirty_banks` 後，`retryCleanupDirtyBanks`（`L278-L281`）在本地快取為 `null` 時**有防護，不會刪除雲端題目**，而是 `continue` 並自 `dirty_banks` 移除，導致該筆未同步編輯**靜默放棄重試**；若殘留的是**過期本地快取**，則會以舊資料覆蓋雲端並把新題當 orphan 刪除。
  2. `retryCleanupDirtyBanks`（`L265, L381-L385`）在多趟 `await` 後整包覆寫 `mindspark_dirty_banks`，抹除並行新增的 dirty bank。
  3. `syncLocalToCloud`（`L510-L518`）漏傳 `bank.folderId`；空題庫 `[]` 呼叫 `saveCloudQuestions`（`forceDeleteAll=false`）在 `L431` 必拋錯留下雲端孤兒空庫並下次登入重複建庫；非空庫於 `L517` 失敗時寫入的 dirty key 是新 `cloudBankId` 而非本地 `bank.id`，永遠無法重試。
- **裙帶影響**：直接威脅核心題庫資產完整度。

---

## 二、P1 邏輯衝突、競態與測試假綠燈（11 項）

| 編號 | 精確檔案與行號 | 觸發路徑與根因剖析 | 裙帶影響 |
|---|---|---|---|
| **`[P1-01]`** | `hooks/useAppDataLoader.ts:49-88`<br>`components/BankManager.tsx:364-376, 529-549` | `loadQuizPool`（L50, L59）已有 `loadVersionRef` 票據保護，但 `loadEditingQuestions`（L72-84）缺少 stale-response 票據保護，且 `BankManager` 完全信任 props `currentQuestions`。快速從題庫 A 切至 B 時，A 的遲到回應會覆寫 `editingQuestions`，隨後在 B 編輯／匯入即執行 `saveQuestions(B, A的題目)` **洗白題庫 B**（修補可直接沿用 `loadVersionRef` 模式並綁定 `bankId`）。同理 `useChallenges`/`useChunkedPractice`/`useStudyStats` 皆在 `finally` 無條件 `setLoading(false)`。 | 跨題庫資料覆寫；多處 loading 狀態錯亂。 |
| **`[P1-02]`** | `hooks/useQuizEngine.ts:168-204, 221-320` | `restoreSession`（`L180-194`）未對 `session.currentIndex` 做越界 clamp；若刪除題目後恢復測驗，`activeQuestions[currentIndex]` 為 `undefined` 立刻白屏。另存在兩項副作用：(a) `totalQuestions` 採過濾後長度但 `score` 未 clamp，刪題恢復後可能出現 `score > totalQuestions`（`>100%`）且 `userAnswerMap` 歸零 `{}`；(b) `setSessionStartTime(Date.now())` 重設起算時間導致先前學習時長漏計（建議 `SavedQuizProgress` 補 `startedAt`/`accumulatedMs` 與 `userAnswerMap`）。且 `startQuiz`/`restoreSession`/`startChallengeQuiz` 均無 Request Ticket 防連點覆蓋。 | 題目刪除後恢復舊進度即崩潰、成績超過 100% 與時長漏計。 |
| **`[P1-03]`** | `components/AppSessionContainer.tsx:125-142`<br>`hooks/useBankManager.ts:46-95`<br>`contexts/AuthContext.tsx:25-52` | (1) 登入後 `syncLocalPracticeSessions()` 無取消守衛，飛行中登出觸發 `clearUserDataOnSignOut()` 後仍會 `replaceAllPracticeSessions` 回寫已登出帳號資料並於 Login 頁彈出幽靈 Toast；且 `AppSessionContainer.tsx:133` 的 `void syncLocalPracticeSessions().then(...)` 缺 `.catch(...)` 契約脆弱點（同步層未來改拋錯將產生 unhandled rejection）；(2) `useBankManager.refreshBanksData` 持有 `isRefreshingRef` 等待 `confirmDialog` 期間，並行呼叫直接 `return []`；(3) `AuthContext` 並發 `getSession()` 與 `onAuthStateChange()` 缺序號守衛。 | 共用裝置多租戶資料殘留、登入初始化空白。 |
| **`[P1-04]`** | `types/battleTypes.ts:363-371`<br>`hooks/useQuizEngine.ts:115-123` | `SavedQuizProgress` 未保存 `challengeId`。挑戰賽中途重整恢復後 `mode === 'challenge'` 但 `challengeId === undefined`，成為無法結算的孤兒挑戰局。 | 即使修好 `[P0-03]`，重整挑戰局仍無法送分。 |
| **`[P1-05]`** | `components/ChallengeList.tsx:65, 76, 113-125` | 已完成挑戰卡左欄分數永遠取「自己」但標籤寫 `isChallenger ? '你' : '對手'`，右欄反之。被挑戰者視角雙方分數與標籤完全張冠李戴，與外層勝負色塊矛盾。 | 對手視角戰績顯示錯亂。 |
| **`[P1-06]`** | `hooks/useStreak.ts:13-55`<br>`services/analytics.ts:18-85`<br>`docs/migrations/supabase_streak_migration.sql` | 兩套 Streak 語義混淆（戰鬥連擊 vs. 每日連續學習天數），且經核對前端與所有 SQL migration（無任何 DB trigger），`updateStreak` / `updateLocalStreak` / `updateCloudStreak` **全專案 100% 零呼叫（死寫入路徑）**。 | `StreakCard` 永遠顯示 `0 天連續學習`。 |
| **`[P1-07]`** | `components/QuizCard.tsx:118-132, 184-207, 305-334`<br>`hooks/useBattlePresentation.ts:53-103, 240-257` | (1) 戰鬥擊殺＋換怪/Boss 演出鏈長達 `2080ms～2880ms`（實碼拆解：`hero_attack(820) + monster_defeat(740) + monster_spawn(520, 同樣忽略 impactMs) = 2080ms`、`skill_cast(1520) + monster_defeat(740) + boss_entrance(620) = 2880ms`；單純普攻未擊殺 `820ms` 不超時），擊殺換場鏈必然撞上 `QuizCard` 硬寫的 `2000ms` 自動切題上限並遭腰斬（實際視覺截斷仍以瀏覽器時序實測為準）；(2) 換題未呼叫 `cancelAll` 致舊遮罩蓋在下題上；(3) `autoAdvanceOnCorrect`（800ms/1220ms）切題清空 `restModalTimerRef`（1500ms），吞噬護眼休息提醒；(4) 主角陣亡（1700ms 後）`<BattleArena />` 瞬間消失，且後續每題答對因無事件回傳被迫卡滿 `2000ms`。 | 戰鬥動畫、大招影片、休息提醒全面互撞。 |
| **`[P1-08]`** | `services/storage.ts:175-177, 298-311, 400-403`<br>`reducers/appReducer.ts:13` | `getGameMode()` 無 `try/catch` 且於 `appReducer.ts:13` 頂層執行，`mindspark_game_mode` 損毀將在 `ErrorBoundary` 掛載前直接全站白屏；`persistPracticeSessions` 無 `try/catch`；`saveChunkDraft` 的 `isRewind` 在時差 >1 小時反而允許舊草稿覆蓋新草稿，且還原草稿漏還原 `userAnswerMap`。 | 單一設定鍵損毀致整站崩潰。 |
| **`[P1-09]`** | `docs/migrations/supabase_study_sessions_migration.sql:4-12`<br>`services/cloudStorage.ts:39-84` | 兩項獨立並發問題：(a) `study_sessions` 缺 `UNIQUE (user_id, session_date)`，前端「先查再加法更新」於多開分頁下產生重複列與 Lost Update（須改為唯一鍵 + 原子 upsert/RPC）；(b) `runWithSyncLock` 本身採 `ifAvailable: true` 遇鎖即棄無重試，且 fallback 鎖 30 秒靜態逾時無續租（註：`analytics.ts` 並未使用此鎖，該鎖僅影響題庫／練習同步重入）。 | 多開分頁統計漏算與大型同步重入。 |
| **`[P1-10]`** | `components/QuizCard.tsx:305`, `ChallengeModal.tsx:35-55`, `AppSessionContainer.tsx:133-206`, `Login.tsx:32-48`, `KnowledgeGraphWorkspace.tsx:269-284` | **跨層邊界違規（分層界定）**：(a) UI 直接存取 `localStorage` / `supabase.auth` 違反架構紅線（`KnowledgeGraphWorkspace.tsx`、`Login.tsx`、`QuizCard.tsx`）；(b) 容器／UI 直接呼叫高階 Service 而未經領域 Hook（`AppSessionContainer.tsx` 直接呼叫 `nukeAllBanks()`/`syncLocalPracticeSessions()`、`ChallengeModal.tsx` 直接呼叫 `sendChallenge()`）；且 `KnowledgeGraphWorkspace.tsx:276` 同步 `revokeObjectURL` 違反 1000ms 延遲釋放規範。 | 繞過 Repository 與領域 Hook，形成雙套狀態來源。 |
| **`[P1-11]`** | `e2e/security_audit.spec.ts:10-67`<br>`e2e/security_hardening.spec.ts:54-225`<br>`src/__tests__/useBattleSystem.test.ts:112-188` | **安全與核心測試假綠燈**：(1) `security_audit.spec.ts` 3 項全打向本地 Vite dev server 或 0 斷言空殼；(2) `security_hardening.spec.ts` Test 2 未觸發 RPC、Test 4 訪客無登出鈕永不執行 `signOut()`（`ai_config` 為 `null` 是因播種畸形 JSON 缺 `model` 觸發 schema 自刪！）、Test 3 寫入不存在的 `UserSettings` 欄位；(3) `useBattleSystem.test.ts` 中 `L151` `resetForNewChunk` 測試有播種非零資料（`streak === 1`），但 `L167-188` 兩項 mid-chunk `startBattle()` 重置測試未播種非零資料，且 `L112-149` 5/6 連擊測試退化成只驗 `streak`（`L147-148` 重複兩次 `expect(streak).toBe(6)`）；(4) `autoAdvance.test.tsx` 完全 mock `useBattleSystem` 放過 `[P1-07]`。 | 虛假安全感，導致所有 P0/P1 跨模組缺陷穿過 CI 綠燈。 |

---

## 三、P2 效能與準確性優化（7 項）

- **`[P2-01]` 無效全量撈取 `quizPoolQuestions` + `BankManager` 異常永久卡 Loading**：`hooks/useAppDataLoader.ts:49-70` 每次勾選題庫就從 Supabase 撈取全部題目寫入 `quizPoolQuestions`，但 `components/AppContent.tsx:40` 全文零消費（純浪費頻寬與記憶體）；`components/BankManager.tsx:55-75, 276-281, 315-335` 缺 `try/finally` 與 `reader.onerror`，出錯即永久鎖死 loading。
- **`[P2-02]` 計時器每秒拆裝 `setInterval` 與答題全量序列化**：`components/QuizCard.tsx:85-95` 與 `components/FocusTimer.tsx:40-72` 依賴 `timeLeft` 每秒重建 `setInterval` 造成漂移；`useQuizEngine` 每次答題同步全量 `JSON.stringify` 且 `handleAnswer`/`nextQuestion` 依賴整個 `[quizState]` 破壞 `React.memo(QuizCard)`；`AppSessionContainer.tsx:228-275` 每次 render 重建聚合對象；`hooks/useSoundEffects.ts:92-154` 在非遊戲模式／靜音時仍無條件預載 15 個 Howl 音檔。
- **`[P2-03]` 單／多選與零題邊界缺口**：`hooks/useKeyboardShortcuts.ts:35-43` 僅支援 1~4 鍵；`hooks/useQuizEngine.ts:322-330` 錯題重建漏 `type`（因 `isMultipleAnswer` 會依答案形態判斷，漏 `type` 不必然破壞多選作答，但仍建議顯式補齊 `type` 以符合 `isQuestion` 的 `type × answer` 型別契約）；`components/QuizResult.tsx:27` 與 `QuizCard.tsx:407` 未防護 `totalQuestions === 0`（`NaN%`）。
- **`[P2-04]` `useChallenges.pendingCount` 紅點誤報與 E2E 清錯簽名 Key**：`hooks/useChallenges.ts:70` 未排除 `challengerId === currentUserId` 致發起者自己也看紅點；`e2e/battle-flow.spec.ts:53` 清除錯誤 key `mindspark_battle_state_v2_signature`（實際為 `mindspark_battle_state_v2_sig`）。
- **`[P2-05]` 知識圖譜 V2 過期墊片雙寫**：`components/KnowledgeGraph/NodeEditPanel.tsx:266-268` 過期窗口（2026-10-01）後仍雙寫 `fontWeight` 與 `@deprecated bgOpacity`（刪除前須先核對所有讀取端如 `ConceptNode` 與舊檔遷移測試，避免破壞既有圖譜文件）。
- **`[P2-06]` 已畢業 Feature Flag `betaFeatures` 殘留**：`types/battleTypes.ts:422-424` 生產代碼 0 引用、`components/AppHeader.tsx:28-30` 多餘包裝、`src/__tests__/betaFeatureToggle.test.ts` 僅測死欄位序列化。
- **`[P2-07]` 過度 Mock 與過期 V1 BattleState Mock**：`src/__tests__/social.smoke.test.ts:63-92` 自建假 DB RPC 驗證 Mock 自身；`e2e/knowledge-graph.spec.ts:78` 含 47 處 `waitForTimeout`；`src/__tests__/autoAdvance.test.tsx:40` 與 `src/__tests__/quizAudio.test.tsx:53` 殘留已廢棄的 V1 `error: undefined` 欄位。

---

## 四、P3 舊產物、死代碼、孤兒資產與誤入目錄清理（4 項）

- **`[P3-01]` Knip 漏抓之「僅測試引用／零引用」孤兒函式**：`translateGraphWarning`（`KnowledgeGraphWorkspace.tsx:68-75`，0 引用）、`renameNoteKey`（`GraphNotesPanel.tsx:13-25`）、`resetClassicNodeColors`（`utils/graphColorHelper.ts:61-103`）、`mergeImportedQuestions`/`analyzeImportQuestions`（`utils/questionIdentity.ts:236-249`）、`getGraphById`（`services/graphStorage.ts:70`）。
- **`[P3-02]` 零引用 Enum 別名、死 Storage Keys、21 個死成就與死 CSS 變數**：`types/graphTypes.ts:145-169`（11 個重複別名）、`services/storage.ts:19, 23`（`SOUND_SETTINGS` 零引用、`GRAPHS` 未統一引用）、`constants/achievements.ts:6, 16-193`（21 個未實作死成就，係依 `DEC-017` 白名單過濾；須先確認產品決策並同步更新 `achievementPruning.test.tsx` 才可移除）、`index.css:28, 30`（2 個零引用變數）、`src/__tests__/setup.test.ts`（`1+1=2` 空殼）。
- **`[P3-03]` `public/` 孤兒靜態資產隨建置打包（合計 153 KB）**：`public/generated-monster-demo.svg`（3.9 KB，0 引用）、`public/sounds/attack_fireball.mp3`（36.6 KB，0 引用）、`public/battle/hero.png`（112.5 KB，僅 `e2e/knowledge-graph.spec.ts:75` 當上傳 fixture，應移至 `e2e/fixtures/`）。
- **`[P3-04]` 誤入無關專案之 OpenSpec 變更目錄**：`openspec/changes/remediate-cross-verification-defects/` 的 proposal／specs 內容全屬 ZenTrade AI Simulator（與本專案無關且為未追蹤檔案），污染 `openspec list` 與交接；確認無人使用後移出或刪除。

---

## 五、UX / VFX 戰鬥動畫與遊戲感診斷（12 大技術根因，含二進位實測）

> **現有素材實測總覽**：`public/battle/` 共 **66 檔（6.27 MB）**（Registry 共 79 筆註冊），其中 62 張 WebP 全為 **`anim: false` 單張靜態圖**；3 部終極大招 `.webm`（3.98 MB）皆為 **`1280×720` VP8 無音軌，實測片長 `6726～6732ms`**；`public/sounds/battle/` 12 檔 OGG（114.6 KB）實測片長 `115ms～1444ms`。

1. **`[VFX-01]` 零待機動態 + 切圖長寬比暴衝**：`BattleArena.tsx:256-266` `idle` 回傳 `{}` 100% 靜止；`scripts/prepareBattleVisualAssets.ts:26-85` 均分 `6×1` 切格未補正方畫布，導致勇者待機 `500×500 (1:1)` 切換動作瞬間變 `320×819 (1:2.56)`、炎龍待機 `500×500` 變 `362×724 (1:2)`、骷髏巫師待機 `677×369 (1.83:1)` 變 `362×362 (1:1)`，且 `BattleArena` 完全無視 registry 的 `anchor` 與 `facing`。
2. **`[VFX-02]` `style.transform` 與 Framer Motion `animate.scale` 衝突，Boss 攻擊瞬間縮水**：`BattleArena.tsx:637-646` 將 `visualScale`（1.25x～1.8x）寫在與 `MONSTER_ATTACK_ANIMATION` 共用的 `<motion.div>`，動畫啟動即覆蓋 inline `transform`，Boss 一出手瞬間縮回 `1.0x`。
3. **`[VFX-03]` 角色動畫過渡 `400ms` 長於所有單一 Phase，每個動作必遭腰斬抽搐**：`BattleArena.tsx:276` 寫死 `duration: 0.4`（400ms），但 `hero_attack` 各階段僅 `120 / 300 / 180 / 110 / 110ms`（`useBattlePresentation.ts:96-102`），任何動作永遠跑不完就被打斷。
4. **`[VFX-04]` 動作圖與 VFX 零預載 + `CharacterSprite` 1 幀狀態延遲**：`BattleArena.tsx:235-241, 497-507` 僅預載下一隻怪物的待機圖，動作圖與 12 張 VFX 零預載，搭配 `hurt (110ms)` 首次出招圖還沒解碼完就結束。
5. **`[VFX-05]` 投射物半路蒸發、傷害數字未中先扣、技能無數字**：`BattleArena.tsx:109-123, 399-401` 僅於 `travel (300ms)` 掛載飛行 `450ms` 的 CSS 圓球與 `700ms` 傷害數字，球飛到 67% 即卸載；`skill_cast` 時不顯示任何傷害數字。
6. **`[VFX-06]` HP 血條與「🏆 勝利！」遮罩在 `t=0ms` 搶先結算**：`useBattleSystem.ts:174-175` 先提交最終扣血再入列動畫，致死時勇者尚未揮刀，`BattleArena.tsx:670-688` 就先蓋上勝利遮罩。
7. **`[VFX-07]` 欠缺關鍵 RPG Game Feel 語彙與怪物專屬彈道**：已有 `shockwave`、技能 VFX、霧氣/餘燼與局部抖動，但欠缺關鍵 RPG Game Feel 語彙（Hit-stop 頓幀、全場 Screen Shake、白色延遲扣血殘影條、斬擊弧光與怪物專屬彈道）；受擊用 `bg-red-500/30` 暴露圖片矩形框（`L304-L312`）；所有怪物攻擊寫死射出黃色 Lucide `<Zap>` 圖示（`L314-L324`）。
8. **`[VFX-08]` `boss_entrance` 縮水為 `620ms` + 實心 `z-50` 幕布遮死火龍登場圖**：`useBattlePresentation.ts:62-65` 忽略 `boss_entrance` 的 `anticipation/travel/impact` 時長，而 `BattleArena.tsx:709-727` 的實心 `bg-red-950` 幕布滑動需 `800ms`，滑一半就卸載且蓋死 `dragon_fire_entrance.webp`。
9. **`[VFX-09]` `BattleSkillOverlay` 黑幕遮死主舞台 + 終極大招 WebM 100% 在 22.5% 處腰斬且靜音**：`BattleSkillOverlay.tsx:192-212` 的 `z-50 bg-black/70 backdrop-blur-md` 貫穿 5 階段遮死角色；6 顆黃色粒子在 `t=0ms` 就放完、到 `impact (740ms)` 已消失；`getSkillTierScale` 給 `ultimate/epic/legendary` 回傳 `1`（小於 `advanced` 的 `1.4`）；三部 `6.73s` 無音軌 `.webm` 在 `1520ms`（22.5%，來自 `skill_cast` 5 個 phase 時長總和 `220+520+360+210+210`，並非硬寫 timeout）即被強制卸載，且 `void/holy/cosmic` 音效對應為 `null`。
10. **`[VFX-10]` 音效遭 `idle` 與單槽位雙重腰斬**：`BattleArena.tsx:489-495` 在事件結束歸 `null` 時強制 `stopBattleCue()`，實測把 `monster_defeat.ogg`（1444ms→520ms）、`skill_fire_impact.ogg`（1063ms→780ms）、`boss_entrance.ogg`（699ms→620ms）尾音全數掐斷；普攻前兩段無聲、無連擊 pitch 升調。
11. **`[VFX-11]` 台詞永遠只唸 `lines[0]` + 勇者對話氣泡為死碼**：`BattleArena.tsx:73-87` 寫死 `lines[0]` 與 `speaker: 'monster'`，數十句台詞永不輪換。
12. **`[VFX-12]` 切換挑戰／戰鬥模式零遊戲級過場**：`QuizCard.tsx:449-455` 無 `AnimatePresence` 展開動畫，`useBattleSystem.ts:127-138` 開戰不發射 `battle_start` 事件，切換模式像開關設定表單而非進入副本。

---

## 六、因果裙帶關係圖（Cascade Graph）與根因槓桿分析

```mermaid
flowchart TD
    R1["萬惡之源 R1: 錯誤吞噬與無契約同步層\n(cloudStorage/analytics 回傳 false 或靜默 return)"]
    R2["萬惡之源 R2: 測驗×戰鬥×挑戰缺乏統一生命週期 Token\n(無 quizSessionId / 無 Ticket / 跨層直觸 localStorage)"]
    R3["萬惡之源 R3: 戰鬥呈現層與資料提交／切題計時器硬耦合\n(先寫最終 HP + 硬寫 2000ms/400ms + 單槽位切音)"]
    R4["萬惡之源 R4: 挑戰賽前後端契約未閉環\n(RLS 鎖 user_id + RPC 漏輪轉 + 前端零呼叫)"]
    R5["萬惡之源 R5: 測試過度 Mock 與假綠燈門禁\n(E2E 打本地 Vite + 單元測試 Mock 掉真實交接)"]

    R1 --> P01["P0-01: SM-2 浮點 22P02 靜默失敗 + 重登歸零"]
    R1 --> P02["P0-02: practice_sessions 熔斷黑洞 + 離線蒸發"]
    R1 --> P04["P0-04: settleCurrentSession 假成功 + 統計遺失"]
    R1 --> P08["P0-08: dirty_banks 失效 + 雲端題庫覆寫"]

    R2 --> P05["P0-05: 訪客點登入無反應 (雙重 guestMode)"]
    R2 --> P06["P0-06: 連按 Enter 越界 + Exit/AutoAdvance 競態"]
    R2 --> P07["P0-07: Battle V2 非分階段繼承殘血 / 分階段反歸零"]
    R2 --> P11["P1-01/02/03: BankManager 跨庫洗白 + 登出回寫殘留"]

    R3 --> P17["P1-07: 2000ms 硬砍 2880ms 演出 + 吞噬休息提醒"]
    R3 --> VFXA["VFX-03/05/06: 400ms 抽搐 + 投射物蒸發 + 搶先勝利"]
    R3 --> VFXB["VFX-09/10: 大招 22.5% 腰斬 + 3 檔 OGG 尾音截斷"]

    R4 --> P03["P0-03: 挑戰賽對手讀不到題 + 永不結算/不換人"]
    R4 --> P14["P1-04/05: 重整丟 challengeId + 對手視角分數反轉"]

    R5 -. "遮蔽放行" .-> P01
    R5 -. "遮蔽放行" .-> P03
    R5 -. "遮蔽放行" .-> P07
    R5 -. "遮蔽放行" .-> P17
```

### 【萬惡之源（Root Leverage Points）】根因槓桿排序表

| 槓桿排序 | 根因節點 | 修好這 1 處可連帶自動解除的下游問題（3～5 項） |
|---|---|---|
| **#1（最高槓桿）** | **統一 Repository 錯誤契約 + 補齊雲端寫入本地快取對稱性**（`cloudStorage` / `cloudRepo` / `analytics` 改回傳明確 `Result` 或 Fail-Fast 拋錯，熔斷時改走本地保留而非刪快取） | 一次解除 **`[P0-01]`**（SM-2 靜默失敗）、**`[P0-02]`**（熔斷資料黑洞）、**`[P0-04]`**（`settleCurrentSession` 假成功）、**`[P0-08]`**（`dirty_banks` 失效），並讓離線重試機制真正生效。 |
| **#2** | **引入統一 `quizSessionId` + `RequestTicket` + 統一 `QuizSession` 結算匯流排**（收斂 `App` / `useQuizEngine` / `useAppDataLoader` / `battlePersistence` 狀態所有權） | 一次解除 **`[P0-05]`**（訪客登入斷裂）、**`[P0-06]`**（連按越界與退出競態）、**`[P0-07]`**（Battle V2 雙向錯位）、**`[P1-01/02]`**（跨庫洗白與 `restoreSession` 越界）、**`[P1-06]`**（`useStreak` 串接點統一歸位）。 |
| **#3** | **重建「資料狀態 vs. 演出時間軸」解耦管線（Timeline-Driven Battle Presenter）**（由 Presenter 統一驅動 `displayHp`、動態 Phase Duration、不遮罩特效層、多軌混音與 `onPresentationSettled` 切題訊號） | 一次解除 **`[P1-07]`**（2000ms 切題互撞與休息提醒被吞）、**`[VFX-03/05/06/08/09/10]`**（400ms 抽搐、投射物蒸發、搶先勝利、大招 22.5% 腰斬、3 檔 OGG 截斷），奠定遊戲級手感底座。 |
| **#4** | **補齊挑戰賽前後端契約（Supabase RLS + RPC + `SavedQuizProgress`）** | 一次解除 **`[P0-03]`**（對手讀題死鎖、前端零提交、RPC 不換人）、**`[P1-04]`**（重整丟 `challengeId`）、**`[P1-05]`**（對手視角分數反轉）、**`[P2-04]`**（紅點誤報）。 |

### 【高危地雷（Blast Traps）】局部硬修反爆警示

1. **地雷 A：只修「前端接上 `submitChallengeScore`」而不先修 Supabase RLS 與 RPC（`[P0-03]`）**
   - **引爆後果**：一旦接通前端提交，對手連題庫都因 RLS 讀不到；即使繞過讀題，`submit_challenge_score` 寫入 `'completed'::challenge_status` 會因 DB 缺該 enum 直接 500 報錯，且不更新 `current_turn` 讓挑戰永久鎖死；同時 `startQuizByBank(bankId, 'challenge')` 的假 UUID 會立刻觸發 `P0002` 異常。
   - **正確拆彈順序**：先核對/修補線上 Supabase RLS（允許挑戰參與者唯讀該挑戰題庫或建立題目快照）與 RPC → 清理假 UUID 入口 → 最後接通前端結算與 `SavedQuizProgress.challengeId`。
2. **地雷 B：只把 `useQuizEngine.ts:317` 改成同步 `battlePersistence.clearV2()`（`[P0-07]`）**
   - **引爆後果**：(1) `battlePersistence.ts:254-271` 內含非同步 HMAC 簽章 `writeQueue`，同步清除後舊實例飛行中的 `write()` 會回寫復活舊血量；(2) 若未區分「開新局」與「chunked 斷線重整恢復」，會誤殺合法的續練戰鬥進度。
   - **正確拆彈順序**：在 `battlePersistence` 實作 `await clearV2()`（排入同一 `writeQueue` 確保串行順序）並以 `quizSessionId` 綁定 V2 快照，僅在 `sessionId` 變更時重置。
3. **地雷 C：只延長大招 `.webm` 播放時間至 6.73 秒而不先修 `QuizCard` 自動切題與快節奏搶占（`[VFX-09]` × `[P1-07]`）**
   - **引爆後果**：開啟 `autoAdvanceOnCorrect` 時 `QuizCard.tsx:326` 的 2000ms 硬上限會把大招強制切題打斷；且若玩家快速答題，6.73 秒大招不支援「點擊／Enter 跳過或加速搶占」會讓刷題節奏徹底卡死。
   - **正確拆彈順序**：先將 `QuizCard` 自動切題改由 `onPresentationSettled` 事件驅動並支援「按 Enter / 點擊快轉結算當前演出」→ 再將大招影片剪輯至 2.2~2.8 秒精華版並補上 OGG 音軌。
4. **地雷 D：直接刪除 `public/battle/hero.png` 或 21 個死成就（`[P3-02/03]`）**
   - **引爆後果**：會立即炸毀 `e2e/knowledge-graph.spec.ts:75`（使用 `hero.png` 作為上傳 fixture）與 `src/__tests__/achievementPruning.test.tsx:33-35, 74-75`。
   - **正確拆彈順序**：先搬移 fixture 至 `e2e/fixtures/` 並更新測試斷言，再刪孤兒資源與死定義。
5. **地雷 E：只把 `saveCloudPracticeSession` 的 `return` 改成 `throw` 而不改動呼叫端（`[P0-02]`）**
   - **引爆後果**：會導致 `cloudRepo`、`syncLocalPracticeSessions` 與缺 `.catch` 的 `AppSessionContainer.tsx:133` 從「靜默丟資料」變成「每步跳錯或 unhandled rejection」。
   - **正確拆彈順序**：統一改回傳明確 `WriteResult`（`'saved' | 'degraded' | 'failed'`），所有呼叫端同步適配並補齊 `.catch`。

---

# 第二部分：《分階段初步改進與戰鬥重造計劃》

## 一、遊戲級戰鬥重造的可行性路線比較

要達成「**打開挑戰／戰鬥模式就像玩真正的 RPG 遊戲**」且**不犧牲刷題流暢度**，推薦採用 **「三層混合輕量管線（Framer Motion 物理彈簧 + Canvas 2D VFX 疊層 + Sprite Sheet 序列幀）」**，不建議導入 PixiJS/WebGL（包體 +400KB~1MB 且與 React/DOM 整合成本過高）或 Lottie（與高清像素美術割裂）。

| 設計課題 | 現行問題 | 升級架構方案 |
|---|---|---|
| **動作狀態機與動畫管線解耦** | `useBattleSystem` 提前寫入最終 HP；`BattleArena` 400ms 動畫與 Phase 時長互打 | 導入 **Visual State Snapshot（`displayHeroHp` / `displayMonsterHp` + `lagHp` 白色殘影條）**：引擎提交 `durableState` 作為唯一真相存檔，但視覺層僅在每個事件的 `impact` 幀推進 `displayHp`；所有 Framer Motion `transition.duration` 直接讀取該 Phase 毫秒數。 |
| **快節奏連續答題的動畫隊列搶占／融合** | 舊事件殘留蓋在下題上，或被迫乾等 2000ms～6732ms | 實作 **3 級隊列搶占策略（Preemption & Coalescing）**：<br>1. **一般切題**：換題時若前一題仍在 `settle` 或次要演出，自動快轉至結尾並即時同步 `displayHp`。<br>2. **連擊加速（Combo Speedup）**：佇列深度 `>= 2` 時，自動將後續非 Boss 演出倍率加速至 `1.6x` 並合併多餘 `monster_spawn`。<br>3. **大招／Boss 過場**：支援按 `Enter` / 點擊畫面即時 Skip 至 `impact` 結算幀，絕不鎖死刷題節奏。 |
| **音畫對齊與多軌混音** | 單槽位 `stopBattleCue()` 掐斷 3 檔 OGG 尾音；答題音搶拍 | 升級 `useSoundEffects` 為 **4 軌並發混音池（Polyphony Pool）**，移除 `idle` 時的強制停音；普攻 `travel` 播 `hero_swing.ogg`、`impact` 才播 `hit_*.ogg` 並隨連擊數遞增 `rate`（`1.0 → 1.25`）製造節奏升調爽感。 |

---

## 二、分階段施工藍圖（防連鎖崩潰最佳順序）

### Phase 0：前置核對、備份與 O(1) 快速止血（0.5 天，零依賴高回報）
- **目標範圍**：先於有代表性的 Supabase 環境確認線上實際 schema/RLS/RPC 與 repo migration 差異並建立本地備份，同時立即止血 4 項零依賴 O(1) 高回報問題。
- **施工項目**：
  1. **線上 DB 與備份核對**：連線 staging／正式 Supabase 核對 `spaced_repetition`、`study_sessions`、`challenges`、`banks`/`questions` 實際 schema／RLS／RPC，並為本地 `localStorage` 建立快照備份（嚴禁直接對正式帳號執行破壞性測試）。
  2. **`[P0-05]` 訪客點擊登入接線**：`AppSessionContainer` 解構並傳遞 `onExitGuestMode` 至 Header 登入按鈕，收斂單一 `guestMode` 所有權，恢復訪客轉正式帳號主路徑。
  3. **`[P0-01]` SM-2 取整止血**：`calculateNextInterval` 補上 `Math.round()`，立即止住進階複習題目的 `22P02` 寫入失敗。
  4. **`[P1-08]` `getGameMode()` 崩潰防護**：補上 `try/catch` 與型別守衛，消除單一損毀設定鍵導致的全站白屏。
  5. **`[P3-04]` 清理誤入的 OpenSpec 目錄**：確認無人使用後移出或刪除 `openspec/changes/remediate-cross-verification-defects/`。

---

### Phase 1：資料安全、狀態機與同步止血（核心底座修復）
- **目標範圍**：徹底消滅所有資料遺失、靜默吞錯、跨庫洗白、連按崩潰與 Battle V2 雙向錯位。
- **依賴前置條件**：Phase 0 完成（已確認線上 DB 表結構與完成 `localStorage` 備份）。
- **預計改動模組**：
  - `services/spacedRepetition.ts`、`services/cloudRepo.ts`（SM-2 登入 hydrate 與明確 `WriteResult`、雲端失敗納入重試、`saveQuestions` 同步本地快取、`savePracticeSession` 熔斷保留本地不刪快取）、`services/cloudStorage.ts`（`saveCloudPracticeSession` 改回傳 `'saved' | 'degraded' | 'failed'`、放棄狀態單調終態合併、dirty queue 原子更新、`syncLocalToCloud` 傳 `folderId` 與空庫處理）
  - `services/analytics.ts`（失敗明確回傳/拋錯）、`hooks/useQuizEngine.ts`（引入 `quizSessionId` 與 `RequestTicket`、`settleCurrentSession` 冪等鍵與 in-flight Promise 複用、非 chunked `isFinished` 自動結算、串接 `useStreak.updateStreak()`、`restoreSession` 越界與 `score` clamp + `accumulatedMs` + `userAnswerMap`、移除 `L317` 直刪 V1）、`services/battle/battlePersistence.ts`（`writeQueue` 內建 `clearV2()` 與 `sessionId` 綁定）
  - `App.tsx` / `components/AppSessionContainer.tsx` / `components/AppContent.tsx`（登出取消進行中同步、`syncLocalPracticeSessions().then` 補 `.catch`、`useAppDataLoader` 移除無效 `quizPoolQuestions` 並為 `loadEditingQuestions` 補 `loadVersionRef` 票據）
  - `components/QuizCard.tsx`（`handleNext` advancing lock、退出清除所有 timer）
- **風險回滾策略**：每次儲存層變更均維持 V2 key 向後相容讀取；DB migration 採冪等 `CREATE OR REPLACE` 與非破壞性欄位調整。
- **建議拆分 OpenSpec 變更**：
  1. `openspec: p0-data-sync-and-session-hardening`（SM-2 雲端 hydrate 與重試、practice_sessions 熔斷黑洞、dirty_banks 與 `study_sessions` 原子化、統一 `quizSessionId` 與結算冪等 Promise、`restoreSession` 防護、Enter 越界與自動結算、Battle V2 單一生命週期與 `useStreak` 接通）

---

### Phase 2：好友挑戰全鏈路閉環、跨層解耦與死代碼／假綠燈清理
- **目標範圍**：打通好友挑戰端到端流程（含 Supabase RLS/RPC）、修復所有假綠燈安全測試、清理過期 V2 墊片與孤兒資產。
- **依賴前置條件**：Phase 1 完成（具備穩定的 `quizSessionId` 結算匯流排與錯誤契約）。
- **預計改動模組**：
  - `docs/sql/submit_challenge_score.sql` & 新 Supabase RLS migration（修正 `current_turn` 輪轉、移除 `::challenge_status` 錯誤轉型、修正 `challenges` 分數欄位預設 `0` 與 `IS NOT NULL` 完賽誤判、加上 `status='active'` 與防重複提交鎖、允許挑戰參與者唯讀指定題庫或建立題目快照）
  - `hooks/useQuizEngine.ts`、`types/battleTypes.ts`（`SavedQuizProgress.challengeId`）、`components/AppSessionContainer.tsx`（移除假 UUID `startQuizByBank(..., 'challenge')` 死口）、`components/QuizResult.tsx`、`components/ChallengeList.tsx`（修正對手視角分數標籤）、`hooks/useChallenges.ts`（修正 `pendingCount`）
  - 跨層違規收斂：`ChallengeModal.tsx`、`Login.tsx`、`KnowledgeGraphWorkspace.tsx`、`QuizCard.tsx` 改走 Hook/Service
  - 測試與死代碼清理：重寫 `e2e/security_audit.spec.ts`、`e2e/security_hardening.spec.ts`、`src/__tests__/useBattleSystem.test.ts`（並於雙真實身份 challenger / opponent / 非參與者完成 Supabase RLS/RPC 整合驗收）；搬移 `public/battle/hero.png` 至 `e2e/fixtures/`；移除 2 個孤兒檔、`betaFeatures`、Knip 漏抓孤兒函式與核對 V2 讀取端後清過期雙寫。
- **風險回滾策略**：挑戰 RLS/RPC 先於 staging 或本地測試帳號驗證雙向對戰後再上線；死代碼刪除前逐項以 `npm test` + `npx tsc --noEmit` + `npm run build` 驗證。
- **建議拆分 OpenSpec 變更**：
  2. `openspec: challenge-closure-and-test-hygiene`（RLS + RPC + 前端結算與斷線恢復 + UI 標籤修復、跨層收斂、假綠燈測試重寫、死代碼與孤兒資產清理）

---

### Phase 3：挑戰模式與戰鬥動畫引擎重造（0 新美術依賴即可質變 70%）
- **目標範圍**：重造戰鬥演出引擎，徹底消除抽搐、縮水、截斷與靜音，導入物理彈簧、Hit-stop、Screen Shake、Canvas 2D 粒子疊層與遊戲級進場轉場。
- **依賴前置條件**：Phase 1 完成（`BattleArena` 與 `QuizCard` 計時器生命週期已解耦）。
- **預計改動模組**：
  - `hooks/useBattlePresentation.ts` & `services/battle/battleEngine.ts`（修正 `boss_entrance`/`monster_spawn` 時長、導入 `displayHp`/`lagHp` 延遲扣血、3 級快節奏搶占與加速、透傳 `reducedMotion`、新增 `battle_start` 開場事件）
  - `components/BattleArena.tsx`（拆離 `visualScale` 容器、動態 phase `transition.duration`、待機呼吸／懸浮彈簧、Hit-stop 與戰場 Screen Shake、預載動作圖與 VFX、修復台詞輪換與勇者氣泡、半透明快閃 Boss 橫幅取代實心黑幕）
  - 新增 `components/BattleVfxCanvas.tsx`（輕量 ~200 行 HTML5 Canvas 2D 粒子／斬擊弧光／光尾／地下城浮塵層，0 外部依賴）
  - `components/BattleSkillOverlay.tsx`（移除全程黑幕改為不遮擋角色的技能聚焦層、修正粒子時序與 `getSkillTierScale`、大招影片支援 Skip 與 `onEnded` 同步）
  - `components/QuizCard.tsx`（移除 2000ms 硬砍改為 `onPresentationSettled` 驅動、修復 `RestBreakModal` 被吞噬）
  - `hooks/useSoundEffects.ts`（4 軌並發混音、移除 `idle` 強制停音、連擊 pitch 升調、靜音時懶載入）
- **風險回滾策略**：以 feature flag 或獨立 `BattleVfxCanvas` 可降級設計（低階機／`reducedMotion` 自動退回輕量 CSS），並補上「非 Mock `useBattleSystem`」的 `QuizCard × BattleArena` 整合測試。
- **建議拆分 OpenSpec 變更**：
  3. `openspec: battle-presentation-engine-v3`（時間軸解耦、物理彈簧/Hit-stop/Shake、Canvas 2D VFX、多軌混音與搶占隊列）

---

### Phase 4：高品質視覺／音效素材重製、替換與效能調校
- **目標範圍**：突破「單幀紙片人」視覺天花板，將主角、怪物、背景與大招音效全面升級至獨立像素 JRPG 水準，並同步優化計時器與 memo 效能。
- **依賴前置條件**：Phase 3 完成（`BattleAssetEntry` 已擴充支援 `spriteSheet: { frames, fps, loop }` 與 `anchor`/`facing`）。
- **預計改動模組**：
  - `types/battleTypes.ts`、`constants/battleAssetRegistry.ts`、`scripts/prepareBattleVisualAssets.ts`、`scripts/validateBattleAssets.ts`（新增長寬比一致性與 Sprite Sheet 驗證門禁）
  - `public/battle/`、`public/sounds/battle/`
  - 效能收尾：`QuizCard.tsx` / `FocusTimer.tsx` 計時器重構（不再每秒重建 `setInterval`）、`AppSessionContainer` memo 穩定化。

#### 明確素材需求清單（需重新製作／AI 生成／網搜替換）

| 優先級 | 類別 | 具體項目 | 規格要求 | 來源／製作策略 |
|---|---|---|---|---|
| **P0** | **統一 1:1 畫布重切** | 勇者 4 動作、炎龍 4 動作、骷髏巫師待機圖 | 統一 **`512×512` (1:1)** 透明 WebP，腳底基準線 `anchor.y = 0.85` | 自 `assets-prep/production-source-v2/` 重切自動 trim+padding，或 AI 重繪對齊 |
| **P1** | **角色像素序列幀 Sprite Sheet** | 勇者 + 7 隻怪物（優先：勇者、史萊姆、炎龍、骷髏巫師）之 `idle` (4 幀)、`attack` (4~6 幀)、`hurt` (2 幀)、`defeat` (4 幀) | 橫向 Strip WebP（單幀 `256×256`，4 幀 `1024×256`），alpha 透明，單檔 `< 150 KB` | PixelLab / Aseprite + AI 補間，或授權高清像素 RPG 素材包 |
| **P1** | **寬幅三層視差背景** | 遠景石拱牆、中景火把柱與地板透視、前景暗角（取代 `1024×1024` `dungeon_bg.webp`） | 寬幅 **16:5（`1280×400`）** WebP；全頁背景改無縫紋理或深色漸層 | AI 生成寬幅像素地下城分層去背 |
| **P1** | **終極大招精華剪輯與專屬 SFX** | 1. 將 3 部 `6.73s` `.webm` 剪輯為 **`2.2~2.8s`** 高潮精華版<br>2. 新增 `skill_{void,holy,cosmic}_{cast,impact}.ogg`、`hero_swing.ogg`、`hero_defeat.ogg`、`battle_start.ogg`<br>3. 升格 `assets-prep` 現成 `battle_victory.ogg` | WebM 720p `< 600 KB`；OGG Vorbis 44.1kHz `< 40 KB`，響度統一 `-14 LUFS` | FFmpeg 剪輯現有 WebM；OGG 採 Kenney / Freesound CC0 / AI SFX 生成 |
| **P2** | **盤活現有庫存切圖** | 升格 `assets-prep/sliced/` 6 張已切未用圖（`hero:victory`、`skeleton_wizard:cast`、`dragon_fire:fire-breath`、`rubble/ice-motes/sparks`） | 檢驗去背毛邊並統一 1:1 畫布後升格至 `public/battle/` | 零繪圖成本直接轉檔升格 |

- **建議拆分 OpenSpec 變更**：
  4. `openspec: battle-assets-spritesheet-and-audio-v2`（Sprite Sheet 管線、寬幅視差背景、大招剪輯與完整 OGG 音庫、計時器與 render 效能調校）

---

## 三、初步四份 OpenSpec 拆分總覽（滾動調整基準）

> **規劃原則**：本表為初步拆分路線圖，**每一份 OpenSpec 完成並通過實測驗收後，將依當時最新代碼狀態滾動微調下一份的具體任務清單**，不在此過度鎖死實作細節，但確保每階段的核心目標與門禁邊界清晰可控。所有新增測試均須遵循「**負向回歸驗證**」原則：先確認於未修版本必敗，禁止只測 Mock 自身。

| 順序 | OpenSpec 名稱 | 核心目標 | 必解核心項目（做什麼） | 前置依賴 | 驗收關鍵門禁 |
|---|---|---|---|---|---|
| **#1** | `p0-data-sync-and-session-hardening` | **資料安全與狀態機止血** | 銜接 Phase 0 止血成果（訪客登入、`Math.round`、`getGameMode`、清理 ZenTrade 誤入目錄）；修復 SM-2 登入 hydrate 與雲端重試；消除 `practice_sessions` 熔斷資料黑洞與跨庫洗白；補齊 `dirty_banks` 與 `study_sessions` 原子化；統一 `quizSessionId`、結算冪等 Promise、`restoreSession` clamp/時長保留、`syncLocalPracticeSessions` `.catch`、Enter 越界與 Battle V2 單一生命週期。 | Phase 0 完成（核對線上 DB 表結構與本地備份） | `tsc`/`build`/Vitest 全過，且新增 SM-2、熔斷保留、Enter 越界與 V2 生命週期負向回歸測試（於未修版必敗）。 |
| **#2** | `challenge-closure-and-test-hygiene` | **挑戰閉環與測試／代碼淨化** | 打通好友挑戰 Supabase RLS + `submit_challenge_score` RPC（含回合輪轉、狀態鎖與修正 `default 0`/`IS NOT NULL` 完賽誤判）+ 前端結算與斷線恢復 + 對手視角標籤修復；重寫假綠燈 E2E 與退化單元測試；收斂跨層直觸並清理過期墊片、死代碼與孤兒資產。 | `#1` 完成 | 雙真實身份（challenger / opponent / 非參與者）Supabase RLS/RPC 整合驗證通過；安全 E2E 無假綠燈；`public/` 零孤兒資源。 |
| **#3** | `battle-presentation-engine-v3` | **戰鬥演出引擎重造** | 解耦資料 HP 與視覺 `displayHp`/`lagHp`；修正 Phase 時長與 `visualScale` 縮水；導入待機動態、物理彈簧、Hit-stop、Screen Shake 與 Canvas 2D VFX 疊層；解除 `BattleSkillOverlay` 黑幕遮罩；改為 `onPresentationSettled` 自動切題與 3 級快節奏搶占；升級 4 軌混音並修復 3 檔 OGG 截斷；加入挑戰模式進場過場。 | `#1` 完成 | 非 Mock 整合測試驗證攻擊→擊殺→換怪不搶先勝利、不撞 2000ms 切題上限、快轉搶占流暢且低階機可降級。 |
| **#4** | `battle-assets-spritesheet-and-audio-v2` | **美術序列幀與音效升級 + 效能收尾** | 統一角色圖 `512×512` 1:1 畫布與驗證門禁；導入主角／核心怪物 Sprite Sheet 序列幀與寬幅三層視差背景；剪輯 3 部大招 `.webm` 至 2.2~2.8s 並補齊缺失 OGG 音庫；重構計時器 `setInterval` 與 `AppSessionContainer` memo 穩定化。 | `#3` 完成 | `validateBattleAssets` 通過長寬比與 Sprite Sheet 檢查；Playwright 桌面/行動視口視覺與音效無截斷、無接縫。 |
