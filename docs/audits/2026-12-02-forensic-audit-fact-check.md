# MindSpark 法醫審計「逐項真偽查核 + 可改進處」報告

- **查核日期**：`2026-12-02`
- **查核對象**：`docs/audits/2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md`
- **參考前次核實**：`docs/audits/2026-12-02-full-forensic-audit-verification.md`
- **查核方式**：直接閱讀目前工作樹的 `components/`、`hooks/`、`services/`、`types/`、`docs/migrations/`、`docs/sql/`、`e2e/` 與 `src/__tests__/`；以函式名與實際呼叫鏈為證據，不採信報告內的單方面描述。
- **本次實測基線**：
  - `npx tsc --noEmit` → **Exit 0，0 錯誤**
  - `npm test -- --run` → **72 個測試檔 / 522 項測試全數通過（12.48s）**

> **一句話結論**：原報告的**方向大致正確**，8 項 P0 中有 7 項可由現行程式碼直接證實，1 項（挑戰模式）「前端斷鏈 + RPC 缺陷」成立但「RLS 讀不到題」只能算 repo SQL 層的合理推論；P1～P3 與 VFX 多數成立，但有 **7 處事實錯誤或過度推論**需要修正。報告之外另有 **5 項未被發現的真實缺陷**，其中 2 項會直接影響學習統計與錯題複習的正確性。

---

## 一、判定總覽

| 等級 | 總項數 | 成立 | 部分成立 | 不成立 | 需線上／瀏覽器驗證 |
|---|---|---|---|---|---|
| P0 | 8 | 7 | 1（P0-03） | 0 | 1（挑戰 RLS） |
| P1 | 11 | 7 | 4（P1-07 / 09 / 10 / 11） | 0 | 0 |
| P2 | 7 | 4 | 3 | 0 | 0 |
| P3 | 3 | 1 | 1 | 0 | 1（P3-01 為清理候選） |
| VFX | 12 | 7 | 5 | 0 | 3（尺寸／毫秒實測） |

**判定原則**：
- **成立**＝在目前 source 中能指出完整觸發鏈（含「誰呼叫誰、錯誤怎麼被吞掉」）。
- **部分成立**＝核心機制存在，但原報告的範圍、嚴重度或因果描述有偏差。
- **需驗證**＝結論依賴正式 Supabase schema/RLS 或瀏覽器媒體時序，repo 內無法證明。

---

## 二、P0 逐項核實（8 項）

### `[P0-01]` SM-2 浮點寫入 + 重登歸零 → **成立（雙重缺陷，且互相掩護）**

**證據鏈（三段全部可讀出）**

1. `services/spacedRepetition.ts` → `calculateNextInterval()` 在 `repetitions >= 2` 時直接 `return interval * easinessFactor`，最後只有 `Math.min(MAX_INTERVAL_DAYS, nextIntervalRaw)`，**沒有 `Math.round`**。
   - EF 一旦因答錯降到 `1.96`，`6 × 1.96 = 11.76`，即為浮點數。
2. `docs/migrations/supabase_spaced_repetition_migration.sql` 將 `interval` 定為 `integer ... check (interval >= 0)`。
3. `services/cloudStorage.ts` → `saveCloudSpacedRepetition()` 把 `item.interval` 原樣 upsert，失敗時 `console.error` 後 **`return false`**（不拋錯）。
4. `services/cloudRepo.ts` → `saveSpacedRepetitionItem()` 先寫本地，再 `await saveCloudSpacedRepetition(item)`，**完全丟棄回傳值**。
5. `hooks/useQuizEngine.ts` → `handleAnswer()` 內 `void repository.saveSpacedRepetitionItem(updatedSrItem)`，**fire-and-forget**。

→ 因此 PostgreSQL 的 `22P02 invalid input syntax for type integer` 不會被任何一層看見，進階複習題的雲端 SM-2 進度是**靜默全滅**。

**重登歸零**：`handleAnswer()` 只呼叫 `repository.getSpacedRepetitionItem(questionId)`（`cloudRepo` 的註解明寫 `// Local fallback for synchronous access`，只讀 localStorage），查無資料就 `createSpacedRepetitionItem()` → `repetitions: 0, interval: 0`，下一次 upsert 會**覆蓋雲端既有曲線**。

**需要修正說法的細節**：不是「所有複習都失敗」，只有 `interval × EF` 產生小數時才會踩 `22P02`；`interval` 為整數（例如 `6 × 2.5 = 15`）時寫入是成功的。但因為 EF 幾乎必然因答錯變成非整數，實際覆蓋率極高。

**建議修法（兩者必須同時做，否則只是換一種壞法）**：
```ts
// spacedRepetition.ts
const nextInterval = Math.max(1, Math.round(Math.min(MAX_INTERVAL_DAYS, nextIntervalRaw)));
```
- Repository 端改為回傳明確結果（`Promise<{ ok: boolean; reason?: string }>`），雲端失敗要寫入本地 retry 佇列，而不是 `void`。
- 登入後用 `getCloudSpacedRepetition()` 做一次 local↔cloud 合併 hydrate（取 `nextReviewDate` 較大者、`repetitions` 較大者），再開放答題。

---

### `[P0-02]` 分階段練習熔斷黑洞 → **成立（而且前次「已經加了 try/catch」的修補救不到它）**

`services/cloudRepo.ts` 目前確實有：

```ts
async savePracticeSession(session) {
  try {
    await saveCloudPracticeSession(session);
    removeLocalPracticeSessionCache(session.id);   // ← 問題在這
  } catch (error) {
    saveLocalPracticeSession({ ...session, dirty: true, ... });
  }
}
```

但 `services/cloudStorage.ts` 的 `saveCloudPracticeSession()` 有兩條**正常 resolve**的路徑：

```ts
if (!isCloudPracticeAvailable) return;          // 熔斷後直接成功返回
...
if (checkIsTableMissingError(error)) {
  isCloudPracticeAvailable = false;
  return;                                       // 表不存在也直接成功返回
}
```

→ `try/catch` 不會觸發，接著 `removeLocalPracticeSessionCache()` 就把**唯一一份本地副本刪掉**。雲端沒寫、本地被刪，正是原報告所說的資料黑洞。**這是目前最該先修的一項。**

**其他附帶問題也成立**：
- `docs/migrations/PRACTICE_SESSIONS_MIGRATION.sql` 的 `bank_ids UUID[]` 對上 `services/storage.ts` legacy migration 建立的 `id: 'default'` 題庫，會產生 `22P02`。
- `mergeChunkedPracticeSessions()` 的 `mergedStatus` 用 `local.status === 'abandoned' && cloud.status === 'abandoned'` → **單邊放棄會被復活成 `active`**。
- `syncLocalPracticeSessions()` 在多次 `await` 後 `replaceAllPracticeSessions(updatedLocalSessions)`，以進入函式時的舊快照整包覆寫，**期間新增的 session 會消失**；且它不檢查「當前 user 是否仍是啟動同步的那個 user」，登出後仍會把資料寫回 localStorage。

**建議修法**：
1. `saveCloudPracticeSession` 改回傳 `Promise<'saved' | 'degraded' | 'failed'>`；只有 `'saved'` 才可 `removeLocalPracticeSessionCache`。
2. 熔斷時把 session 標 `dirty: true` 留在本地，並在 `isCloudPracticeAvailable` 恢復時重試。
3. `bank_ids` 改為 `TEXT[]`（或在建立 session 前把 legacy `'default'` 映射成真正的 UUID 並回寫本地 meta）。
4. 同步結尾改成「重新讀取目前 localStorage，再按 id 合併」而非整包覆寫；並在每次 `await` 後檢查 user generation token。

---

### `[P0-03]` 好友挑戰全鏈路 → **部分成立（前端斷鏈與 RPC 缺陷成立；RLS 需線上驗證；一處事實錯誤）**

| 子宣稱 | 判定 | 證據 |
|---|---|---|
| 前端零處呼叫 `submitScore` | **成立** | `components/Social.tsx` 從 `useChallenges()` 只解構 `challenges / loading / pendingCount / refresh / accept / decline`，**沒有 `submitScore`**；`QuizResult` 也沒有 `challengeId` prop。 |
| `onChallengeStart` 從未被傳入 | **成立** | `AppSessionContainer` 呼叫 `useQuizEngine({...})` 時沒有傳 `onChallengeStart`。 |
| 對手讀不到題（RLS） | **待驗證** | `docs/migrations/supabase_schema.sql` 的 `banks` / `questions` policy 以 `auth.uid() = user_id` 鎖定；若正式 DB 與 migration 一致，對手確實讀不到發起者題庫。但 repo SQL 不等於線上部署狀態。 |
| RPC 不輪轉 `current_turn` | **成立** | `docs/sql/submit_challenge_score.sql` 只更新分數／status／winner，**沒有任何 `current_turn` 更新**。 |
| RPC 的 `'completed'::challenge_status` 與 migration `varchar(20)` 衝突 | **成立** | `supabase_challenges_migration.sql` 定義 `status varchar(20)`，沒有 `challenge_status` enum。 |
| `startQuizByBank(bankId,'challenge')` 傳假 UUID | **成立但入口不成立**：`AppSessionContainer.startQuizByBank` 確實用 `crypto.randomUUID()`；但 **`Social` 走的是 `startChallengeQuiz(challenge.id, challenge.bankId)`，傳的是真 id**。Dashboard 只以 `'normal'` 呼叫 `startQuizByBank`，所以這顆地雷目前**沒有任何 UI 路徑會踩到**。 |
| 分數欄位預設 0 導致「首次提交即完成」 | **成立** | migration 兩個分數欄位 `default 0`，RPC 以 `opponent_score IS NOT NULL` 判斷完成 → 新列永遠非 NULL。 |

**建議修法**：先寫一個「參與者唯讀快照」政策（或把題目複製到 `challenge_questions`），再改 RPC（檢查 `current_turn`、`status='active'`、冪等、輪轉回合），最後才接前端提交。**順序反了會讓現在「還能玩假挑戰」變成「全部 500」**。

---

### `[P0-04]` `settleCurrentSession` 假成功／重入 → **成立**

- `services/analytics.ts` 的 `recordStudySession()` 回傳 `Promise<boolean>`，但 `services/cloudRepo.ts` 宣告 `Promise<void>` 並 `await recordStudySession(...)`，**回傳值被丟棄**。
- `hooks/useQuizEngine.ts` 的 `settleCurrentSession()` 只在 `catch` 時保持 `isSettledRef = false`；既然 `false` 不會拋錯，**失敗會被標記成已結算**。
- `if (isSettlingRef.current) return false;` → 第二次呼叫直接回 `false`，呼叫端會誤判為「儲存失敗」並跳警告（`AppContent` 的 chunk 繼續按鈕、`handleExitQuiz` 都會踩到）。
- 非 `chunked` 模式：`useEffect` 在 `quizState.isFinished` 時執行 `clearQuizSession()`，但**沒有自動結算 effect**；使用者在 `QuizResult` 直接關分頁，統計與成就永久遺失。此點成立。

**建議修法**：把 `settleCurrentSession` 改成單一 in-flight Promise（重入共用），並讓 repository 的回傳契約統一為 `{ ok: boolean }`；`isFinished && !chunked` 時主動觸發一次結算，並用 `sessionId` 當冪等鍵。

---

### `[P0-05]` 訪客點「登入」無反應 → **成立**

- `App.tsx` 傳 `onExitGuestMode`。
- `AppSessionContainer` 的 props 介面有 `onExitGuestMode?: () => void`，但**解構時只有 `{ user, guestMode, onSignOut }`**，函式內完全沒使用。
- `AppContent` 的登入按鈕是 `onLoginRedirect={() => actions.dispatch({ type: 'set_guest_mode', guestMode: false })}`，只改內層 reducer；真正決定要不要顯示 `<Login>` 的是外層 `App.tsx` 的 `guestMode`。

→ 點擊後畫面完全不動。**這是 O(1) 就能修的 P0**，但原報告把它列 P0、前次核實建議降 P1，我認為**維持 P0 合理**：它阻斷「訪客轉正式帳號 + `syncLocalToCloud`」這條核心轉換路徑。

**建議修法**：刪掉 `appReducer` 內的 `guestMode`（或把它變成純唯讀顯示），Header 的登入 callback 直接呼叫 `onExitGuestMode()`。

---

### `[P0-06]` 連按 Enter 越界 + 退出競態 → **成立（可由程式推導；未在瀏覽器重現）**

`QuizCard.handleNext()` 沒有任何同步前進鎖，`onNext` 直接指向 `useQuizEngine.nextQuestion()`：

```ts
const nextQuestion = useCallback(() => {
  isProcessingRef.current = false;
  if (quizState.currentQuestionIndex < quizState.totalQuestions - 1) {
    setQuizState(prev => ({ ...prev, currentQuestionIndex: prev.currentQuestionIndex + 1 }));
  } else {
    setQuizState(prev => ({ ...prev, isFinished: true }));
  }
}, [quizState]);
```

- 條件判斷用的是**閉包中的舊 `quizState`**，更新卻用 `prev`。
- 在倒數第二題連按兩次：兩次都通過 `index < total - 1`，`prev` 被加兩次 → `currentQuestionIndex === totalQuestions`。
- `AppContent` 接著把 `activeQuestions[currentIndex]`（`undefined`）傳給 `QuizCard`，`QuizCard` 內 `question.type`、`question.options` 立即 `TypeError`，被 `ErrorBoundary` 接住或白屏。

**退出競態**也成立：`handleExitQuiz()` 先 `await settleCurrentSession('exit')`，但 `QuizCard` 尚未卸載、`timerRef` 仍可能在 800ms 後觸發 `onNext()`；`chunked` 模式下會重新進入 `settleCurrentSession('chunk_complete')` 與 `onChunkComplete`。

**建議修法**：`nextQuestion` 改用 `useRef` 的 `advancingRef` + `currentIndexRef` 同步遞增；或在 `AppContent` 加 `question` 空值守衛；`handleExitQuiz` 先把 `isExitingRef` 設為 true 並取消所有 timer。

---

### `[P0-07]` Battle V1/V2 雙向錯位 → **成立**

- `useQuizEngine.startQuiz()` 仍執行 `localStorage.removeItem(STORAGE_KEYS.BATTLE_STATE)`（只刪 V1），沒有清 `mindspark_battle_state_v2` 與 `_sig`；`handlePracticeMistakes()` 和 `startChallengeQuiz()` **完全不清理**。
- `QuizCard` 的初始化 effect：
  ```ts
  if (hasChunkMeta) {
    resetForNewChunk();
  } else if (!battleState.isActive) {
    startBattle();
  }
  ```
  - 非 chunked：殘留 `isActive: true` → 跳過 `startBattle()` → **繼承上一場殘血與怪物**。
  - chunked 斷線恢復：`hasChunkMeta` 為 true → 無條件 `resetForNewChunk()` → **把剛從 V2 讀回的合法進度歸零**。
- `battlePersistence.clearV2()` 是同步 `removeItem`，但 `write()` 內含 `await signer.sign(...)` 的 `writeQueue`；清完後飛行中的舊 write 仍可能回寫。
- `saveGameMode` / 重新開啟遊戲模式可把 HP 刷滿 100（`startBattle()` 重建初始進度），原報告此點成立。

**建議修法**：`clearV2()` 排進同一條 `writeQueue`（`writeQueue = writeQueue.then(() => remove...)`），並把 V2 snapshot 綁定 `quizSessionId`；`QuizCard` 只在「sessionId 變了」時重置，`chunkIndex` 變了但 sessionId 相同時應保留或明確恢復。

---

### `[P0-08]` `dirty_banks` 失效 + `syncLocalToCloud` 缺陷 → **成立（描述需修正一處）**

- `CloudStorageRepository.saveQuestions()` 只 `await saveCloudQuestions(...)`，**不寫本地** `mindspark_bank_<id>`。雲端失敗留下 dirty 標記後，`retryCleanupDirtyBanks()` 讀本地快取。
- 修正原報告的說法：現在 `retryCleanupDirtyBanks()` **有防護**，本地快取不存在時是 `console.warn` + `continue`（不再全量刪雲端題目）。真正的問題是「**靜默放棄重試**」：該 bankId 不會被放進 `remaining`，函式結尾又把整個 dirty list 覆寫成 `remaining` → 這筆未同步的編輯永遠不會再被重試。
- `syncLocalToCloud()` 建立雲端 bank 時呼叫 `createCloudBank(bank.name, bank.description)`，**沒有傳 `folderId`**。
- 空題庫 `[]` 會走到 `saveCloudQuestions(cloudBankId, [], forceDeleteAll=false)`，被 `keepIds.length === 0` 的防護**拋錯**，留下一個雲端孤兒空庫。
- 非空題庫失敗時寫入的 dirty key 是新的 `cloudBankId`，但 retry 讀的是本地 `bank.id`，**永遠對不上**。

**建議修法**：`saveQuestions` 先寫本地再寫雲端（本地為 source of truth）；dirty queue 改用 `{ localId, cloudId }` 映射；`retryCleanupDirtyBanks` 結尾改成「重新讀取目前 dirty list，與 remaining 合併」；建立 bank 時帶 `folderId`；空題庫走明確的 `forceDeleteAll: true` 或延後建立。

---

## 三、P1 逐項核實（11 項）

| 編號 | 判定 | 核實重點 |
|---|---|---|
| **P1-01** 編輯題庫舊回應覆蓋 | **成立（限縮）** | `useAppDataLoader.loadQuizPool` 有 `loadVersionRef` 票據；`loadEditingQuestions` **沒有**，切換 A→B 時 A 的遲到回應會 `setEditingQuestions(A)`，而 `BankManager` 完全信任 `currentQuestions` prop，接著儲存就會把 B 洗成 A 的題目。`useChallenges.fetchChallenges`、`useStudyStats.fetchStats` 同樣沒有 ticket。 |
| **P1-02** 恢復測驗 index 越界 | **成立** | `restoreSession()` 過濾掉已刪題目後，直接 `currentQuestionIndex: session.currentIndex`，沒有 clamp。`totalQuestions` 卻改成過濾後的長度 → 另一種副作用：**`score` 保留但分母變小，`QuizResult` 可能顯示 >100%**。同時 `userAnswerMap: {}`，錯題回顧看不到原本選項。 |
| **P1-03** 登出與同步競態 | **成立** | `syncLocalPracticeSessions()` 讀完雲端後仍會 `replaceAllPracticeSessions(...)`；`AppSessionContainer` 的 `void syncLocalPracticeSessions().then(...)` 沒有 user token／取消守衛，登出後完成仍會寫回本地並在 Login 頁跳 toast。`AuthContext` 的 `getSession()` 與 `onAuthStateChange()` 也沒有序號守衛。 |
| **P1-04** 挑戰恢復遺失 `challengeId` | **成立** | `types/battleTypes.ts` 的 `SavedQuizProgress` 欄位只有 `bankIds / questionIds / currentIndex / score / wrongQuestionIds / savedAt / mode`，沒有 `challengeId`；`useQuizEngine` 存檔時也沒帶。 |
| **P1-05** 挑戰對手分數顯示反轉 | **成立** | `ChallengeList` 左欄 `formatScore(isChallenger ? challengerScore : opponentScore)`，標籤 `isChallenger ? '你' : '對手'`。對被挑戰者而言，左欄值是「自己的 `opponentScore`」卻標成「對手」，右欄是「對方的 `challengerScore`」卻標成「你」→ 分數與標籤張冠李戴。 |
| **P1-06** Streak 死寫入路徑 | **成立** | `useStreak()` 暴露 `updateStreak`，但全專案生產程式碼只有 `hooks/useStreak.ts` 內部呼叫 `repository.updateStreak()`；`StreakCard` 只讀 `streak`。repo 內也找不到任何 DB trigger 會更新 streak。 |
| **P1-07** 戰鬥事件與自動切題互撞 | **部分成立（時長數字需修正）** | 以 `BATTLE_MOTION_PROFILES` 實算：`hero_attack` 820ms、`monster_attack` 940ms、`skill_cast` 1520ms、`monster_defeat` 740ms、`monster_spawn` 740ms、`boss_entrance` 620ms。**單一擊殺 + 換怪約 1480ms，仍在 2000ms safety deadline 內**；真正會超過或被截斷的是「擊殺＋spawn＋boss 登場」串接（約 2100ms）與大招（1520ms）之後還有後續事件。原報告「2080–2880ms 必然腰斬」的統計**不準**，但「共用 2000ms 硬上限、且換題不呼叫 `cancelAll`、`restTimer` 被換題 effect 清掉」這三件事**都成立**。 |
| **P1-08** 壞 `gameMode`／草稿回退 | **成立** | `services/storage.ts` 的 `getGameMode()` 直接 `JSON.parse`，而 `reducers/appReducer.ts` 在 **module 頂層** `initialAppState.gameMode = getGameMode()` → JSON 損毀會在 `ErrorBoundary` 掛載前就 throw，整站白屏。`saveChunkDraft` 的 `isRewind`（時差 >1 小時反而允許舊草稿覆蓋）成立；`persistPracticeSessions` 無 try/catch 成立。 |
| **P1-09** `study_sessions` 並發 | **部分成立** | migration 只有非唯一索引，前端「先 SELECT 再 UPDATE/INSERT」確實可能重複列／lost update。但 `runWithSyncLock` **不是** analytics 的保護機制（analytics 完全沒用它），原報告把它們綁在一起當因果是錯的；`ifAvailable: true` 遇鎖即棄則是事實。 |
| **P1-10** UI 越層 | **部分成立** | 可證實的直接碰儲存／Supabase：`KnowledgeGraphWorkspace` 直接 `localStorage.getItem('mindspark_graphs')`／`removeItem`、並同步 `URL.revokeObjectURL(url)`（違反專案 1000ms 延遲釋放慣例）；`AppSessionContainer` 直接呼叫 `nukeAllBanks()`、`syncLocalPracticeSessions()`；`Login` 直接 `supabase.auth`。但「共 9 處」是清算式計數，其中「UI 呼叫 service」本身不違規，需逐處區分。 |
| **P1-11** 測試假綠燈 | **部分成立（原報告有一項明確錯誤）** | `e2e/security_audit.spec.ts`：request URL 是相對路徑（打本機 Playwright server），內容含 `expect(true).toBe(true)`，第三個 test 甚至沒有斷言 → 成立。`security_hardening.spec.ts` Test 2 只安裝 route 後 `expect(fallbackUpdateCalled).toBe(false)`，**從未觸發 RPC** → 成立。Test 4 訪客模式沒有真正登出流程，只驗 `sessionStorage` 某 key 為 null → 成立。`useBattleSystem.test.ts` 的 streak-6 測試連續兩次 `expect(streak).toBe(6)` → 成立。**但**原報告說「chunk reset 測試未播種非零資料」是**錯的**：該測試先 `triggerAnswer(true)` 並斷言 `streak === 1`、`questionsAnswered === 1`，再 `resetForNewChunk()`。 |

---

## 四、P2／P3 逐項核實

| 編號 | 判定 | 核實重點 |
|---|---|---|
| **P2-01** 無效 `quizPoolQuestions` + BankManager 卡 Loading | **大致成立** | `quizPoolQuestions` 只在 `useAppDataLoader → AppSessionContainer → AppContent` 之間傳遞，`AppContent` 只在 props 型別宣告，沒有實際消費（`docs/SPECIFICATION.md` 的說法已過期）。`BankManager.refreshBanks()`（`setLoading(true)` → `await repository.getBanks()` → `setLoading(false)`）沒有 try/finally，`getBanks()` 拋錯就永久 loading；`handleFileUpload` 的 `FileReader` 沒有 `onerror`。 |
| **P2-02** timer／全量序列化／音效預載 | **大致成立** | `QuizCard` 的 `useEffect([timerActive, timeLeft])` 每秒重建 `setInterval`；`FocusTimer` 同型；`useQuizEngine` 每次答題都 `saveQuizSession` 全量 `JSON.stringify`；`useSoundEffects` 在 mount 時 `initSounds()` 一次建立 BGM + 12 個 cue + 2 個 quiz feedback，且**非遊戲模式也會載入**。 |
| **P2-03** 多選／零題邊界 | **部分成立** | 快捷鍵只處理 `'1'..'4'`，5 選項題無法用鍵盤 → 成立。`QuizResult` 的 `Math.round((score / totalQuestions) * 100)` 與 `QuizCard` 的 `((currentIndex + 1) / totalQuestions) * 100` 都沒有 0 除防護 → 成立（但是否能由正常 UI 進入 0 題仍需確認）。「錯題重建漏 `type`」不必然出錯，`isMultipleAnswer` 會按答案形態判斷 → 這點**不成立**。 |
| **P2-04** pending 紅點／E2E key | **成立** | `pendingCount = challenges.filter(c => c.status === 'pending').length`，沒有排除 `challengerId === currentUserId`；`e2e/battle-flow.spec.ts` 清的是 `mindspark_battle_state_v2_signature`，真正的 suffix 是 `_sig`。 |
| **P2-05** 圖譜粗體相容雙寫 | **部分成立** | 讀取端（`ConceptNode` 等）仍消費舊 `bgOpacity: 'opaque'`，`graphStorage` 有 migration；直接刪舊寫入會破壞舊文件。需先確認 `NodeEditPanel` 的雙寫是否還有 `fontWeight` 消費端。 |
| **P2-06** `betaFeatures` 殘留 | **成立** | `types/battleTypes.ts` 仍有欄位；生產程式碼 0 引用；`betaFeatureToggle.test.ts` 只測序列化；`e2e/knowledge-graph.spec.ts` 仍在 seed。刪除時要同步清 fixture 與舊設定解析。 |
| **P2-07** 過度 Mock／固定等待／舊欄位 | **部分成立** | `knowledge-graph.spec.ts` 大量 `waitForTimeout`、`autoAdvance.test.tsx` mock 掉 `useBattleSystem` 都成立；`quizAudio.test.tsx` 的 V1 `error` 欄位則屬清理項，不影響行為。 |
| **P3-01** 僅測試引用／零引用 helper | **清理候選** | 需以 Knip + 動態引用檢查確認，不能只看 grep；原報告列出的函式確實多為零生產呼叫。 |
| **P3-02** 死 key／alias／成就 | **部分成立** | `STORAGE_KEYS.SOUND_SETTINGS` 只有宣告、零引用 → 成立；圖譜用自有 `'mindspark_graphs'` 字串，與 `STORAGE_KEYS.GRAPHS` 重複 → 成立。但「21 個死成就」本次未逐項對照 `constants/achievements.ts` 與白名單，**暫不宜直接刪**（前次核實的保留態度正確）。 |
| **P3-03** public 孤兒資產 | **成立（hero.png 例外）** | `public/generated-monster-demo.svg`（3,955 B）、`public/sounds/attack_fireball.mp3`（37,440 B）存在；`public/battle/hero.png`（115,152 B）仍被 `e2e/knowledge-graph.spec.ts` 當上傳 fixture。要先搬到 `e2e/fixtures/` 再刪。 |

---

## 五、戰鬥 VFX／音訊 12 項核實

| 編號 | 判定 | 核實摘要 |
|---|---|---|
| **VFX-01** 靜態 idle／切圖比例 | **部分成立** | `CharacterSprite` 的 idle 動畫確實是 `{}`（完全靜止）；切圖腳本以固定網格輸出，registry 的 `anchor` / `facing` 未被 `BattleArena` 消費。**各圖實際輸出的長寬比未在本次重新解析影像**。 |
| **VFX-02** `visualScale` 與 Motion transform 衝突 | **成立（結構性）** | `CharacterSprite` 同時吃 `style={{ transform: scale(...) }}` 與 `motion.div` 的 `animate`（`MONSTER_ATTACK_ANIMATION` 內含 scale/rotate）。Framer Motion 會寫 `transform`，覆蓋 inline style，Boss 一出手就會縮回 1.0x。實際縮水幅度需錄影確認。 |
| **VFX-03** 400ms 過渡長於所有 phase | **成立** | `CharacterSprite` 寫死 `transition={{ duration: 0.4 }}`；`hero_attack` 的 `anticipation 120ms`、`impact 180ms`、`hurt/settle 各 110ms`，任何動作都跑不完就被換掉。 |
| **VFX-04** 動作圖／VFX 零預載 | **部分成立** | 只預載「下一隻怪物的待機圖」；`BattleSkillOverlay` 的 `<video preload="none">`；動作圖與 12 張 VFX 無預載流程。實際解碼卡頓需在目標裝置量測。 |
| **VFX-05** 投射物半路蒸發 | **成立** | `BattleAttackEffect` 只在 `currentPhase === 'travel'` 時掛載（300ms），但球體 `transition.duration = 0.45`、傷害數字 `0.7` → 動畫未完就卸載。`skill_cast` 的 `impact` 也不顯示傷害數字（只有 `hero_attack` / `monster_attack` 有 `damage` 顯示條件）。 |
| **VFX-06** HP／勝利先於 impact | **成立** | `useBattleSystem.triggerAnswer()` 直接 `setBattleState(toBattleState(result.nextState))`，`BattleArena` 的 `monsterHp` 直接讀 durable state；`monsterHp <= 0` 的「勝利！」遮罩因此在動畫開始前就出現。需要 `displayHp` / `lagHp` 分離。 |
| **VFX-07** 欠缺 Game Feel | **部分成立（原文過度概括）** | 已有 shockwave、skill VFX、fog/embers、shake；但確實沒有 hit-stop、screen shake、白色延遲扣血條、斬擊弧光；受擊用 `bg-red-500/30` 的**矩形框**、怪物攻擊固定 `Zap` 圖示 → 這幾點成立。 |
| **VFX-08** `boss_entrance` 只跑 620ms | **成立** | `boss_entrance` 的 phases 是 `['entrance','settle']`，`getPhaseDuration` 只特判 `anticipation/travel/impact`，兩個 terminal phase 平分 `settleMs = 620` → 總長 620ms，`anticipation 180 + travel 520 + impact 320` 全被忽略。`BattleArena` 的紅幕 transition 是 800ms，滑一半就卸載。 |
| **VFX-09** 技能黑幕／WebM 生命週期 | **成立（數字需修正）** | overlay `z-50 bg-black/70 backdrop-blur-md` 蓋住整個舞台；粒子 6 顆在 `t=0` 同時啟動、`duration 0.8s`，到 `impact`（`220 + 520 = 740ms`）時已消失；`getSkillTierScale` 只映射 basic/intermediate/advanced，`ultimate/epic/legendary` 落到 `default: 1`（比 advanced 的 1.4 更小）；`<video muted>`，而 `skill_cast` 的 phase 總和 **1520ms**（不是硬編碼），6.7s 的 WebM 必被 `completeActiveEvent` 卸載；`void/holy/cosmic` 元素在 `mapEventToCue` 沒有對應 cue。 |
| **VFX-10** 音效尾音被截 | **成立** | `useSoundEffects` 是**單槽位**：`playBattleCue` 先 `stopBattleCue()`；`BattleArena` 在 `!currentEvent` 時 `stopBattleCue()`。`monster_defeat`、`skill_fire_impact`、`boss_entrance` 的尾音都會被下一事件或 idle 截斷。實際毫秒數未量測。 |
| **VFX-11** 台詞永遠 `lines[0]` | **成立** | `getDialogue()` 取 `lines[0]`，speaker 固定 `'monster'`；勇者對話氣泡在 `BattleArena` 只渲染 `speaker === 'monster'`。 |
| **VFX-12** 切換戰鬥模式無過場 | **部分成立** | battle event kind 沒有 `battle_start`；`QuizCard` 的模式切換沒有 `AnimatePresence` 進場。但「像設定表單」是體驗評價，不是靜態錯誤。 |

---

## 六、原報告／前次核實需要修正的 7 處

1. **P0-03「Social 挑戰入口傳假 UUID」→ 錯。** `Social` 傳的是 `challenge.id`；假 UUID 只在 `startQuizByBank(..., 'challenge')`，而該路徑目前沒有 UI 會以 `'challenge'` 呼叫。
2. **P0-03「RLS 讀題死鎖」→ 只能算 repo SQL 推論。** 正式 DB 是否套用這份 migration、是否有額外 policy，repo 內無法證明。
3. **P0-08「查無本地快取直接清除 dirty 標記（編輯永久蒸發）」→ 描述不精確。** 現在有防護、不會刪雲端資料；問題是「靜默放棄重試」。
4. **P1-07「2080–2880ms 必然腰斬」→ 統計不準。** 以 profile 實算，單次擊殺＋換怪約 1480ms；真正的風險是串接事件與 1520ms 大招。
5. **P1-09 把 `runWithSyncLock` 當成 analytics 的並發根因 → 因果錯誤。** analytics 完全沒用該鎖；問題在「先查再寫 + 缺唯一鍵」。
6. **P1-11「chunk reset 測試未播種非零資料」→ 錯。** 該測試有先答對一題並斷言 `streak === 1`。
7. **VFX-09「1520ms（22.5%）」→ 數字來源是 phase 總和，不是硬編碼。** 結論（6.7s 影片必被卸載）仍成立，但應改寫成「`skill_cast` 的 phase 總和 1520ms」。

前次核實文件（`...-verification.md`）整體質量較高，上述第 1、3、4、6 點它已修正；本次再補上第 2、5、7 點，並新增下列未被任何一份文件指出的問題。

---

## 七、本次額外發現（原報告未提及）

### `[NEW-01]` 恢復測驗後成績可能超過 100%
`restoreSession()` 用「過濾後題數」當 `totalQuestions`，卻沿用原本的 `score`。若使用者刪除了部分題目再恢復，`score` 可能大於 `totalQuestions`，`QuizResult` 會顯示 `>100%`。同時 `userAnswerMap: {}` 讓錯題回顧失去原本選項。
→ 建議：恢復時 `score = Math.min(score, restoredQuestions.length)`，並把 `userAnswerMap` 一併存入 `SavedQuizProgress`。

### `[NEW-02]` `settleCurrentSession` 的重入回 `false` 會被 UI 當成「儲存失敗」
`ChunkCompleteSummary` 的「繼續下一階段」與 `handleExitQuiz` 都會在結算進行中再呼叫一次；目前回 `false` → 使用者看到「學習統計儲存失敗，請重試結算」的假警告，即使第一次其實已成功。
→ 建議：回傳 in-flight Promise 而不是 `false`。

### `[NEW-03]` 恢復測驗重設 `sessionStartTime`，學習時長漏計
恢復測驗時 `setSessionStartTime(Date.now())`，先前花費的時間完全消失；中斷兩天後恢復，統計只記最後幾分鐘。
→ 建議：`SavedQuizProgress` 增加 `startedAt` / `accumulatedMs`。

### `[NEW-04]` 專案內混入無關的 OpenSpec 變更
`openspec/changes/remediate-cross-verification-defects/` 的 proposal／specs 全部是 **ZenTrade AI Simulator**（交易、股息、回測、Python 服務），與本專案無關，且為未追蹤檔案。它會污染 `openspec list`、審計與交接。
→ 建議：確認是否誤入，若是則移至 `openspec/archive/` 之外的暫存區或刪除（刪除前先確認沒有人正在使用）。

### `[NEW-05]` `void syncLocalPracticeSessions()` 的 `.then` 沒有 `.catch`
目前函式內部有 try/catch 不會 reject，所以不是立即 bug；但一旦未來改成 rethrow，`AppSessionContainer` 會產生 unhandled rejection 且 toast 永不顯示。屬於「契約脆弱點」，建議一併補 `.catch`。

---

## 八、可以更好的地方（依 ROI 排序）

### A. 立即做（1～2 天，低風險、高回報）

| # | 動作 | 影響 |
|---|---|---|
| A1 | `calculateNextInterval` 加 `Math.round`；`saveSpacedRepetitionItem` 檢查 `saveCloudSpacedRepetition` 回傳值 | 直接救回進階複習的雲端進度 |
| A2 | `saveCloudPracticeSession` 改回傳狀態；熔斷／缺表時**不刪本地** | 停止分階段練習資料黑洞 |
| A3 | `onExitGuestMode` 接上 Header 登入按鈕；移除 `appReducer` 的 `guestMode` | 訪客可轉正式帳號 |
| A4 | `getGameMode()` 包 try/catch + 型別守衛（`data === 'true'`） | 消除單一 key 損毀造成的全站白屏 |
| A5 | `nextQuestion` 加同步 advancing lock；`AppContent` 加 `question` 空值守衛 | 消除連按 Enter 白屏 |
| A6 | `useAppDataLoader.loadEditingQuestions` 加 `loadVersionRef`（沿用 `loadQuizPool` 寫法） | 消除跨題庫洗白 |
| A7 | `ChallengeList` 改成先算 `myScore` / `opponentScore` 再渲染 | 修正對手視角分數 |
| A8 | `pendingCount` 排除 `challengerId === currentUserId` | 紅點不再誤報 |

### B. 結構性修復（1～2 週，需要設計決策）

1. **統一錯誤契約**：`IStorageRepository` 的所有寫入改成 `Promise<WriteResult>`（`ok / degraded / failed` + reason），廢除 `Promise<void>` + 靜默 `return`。這是 P0-01/02/04/08 的共同根因。
2. **Session 生命週期 Token**：`quizSessionId` + `userGeneration` + `requestTicket` 三件套。`useQuizEngine` / `useAppDataLoader` / `battlePersistence` / `syncLocalPracticeSessions` 全部用它判斷「這個 async 結果還屬於當前 session 嗎」。
3. **挑戰模式前後端閉環**：先做「參與者唯讀題目快照」→ 再修 RPC（`current_turn`、`status='active'`、冪等、分數不可重複提交）→ 最後才接 `QuizResult` 的 `challengeId` 提交。順序不可顛倒。
4. **演出時間軸與資料解耦**：`useBattlePresentation` 已經有 phase/profile，缺的是「`displayHp` 只在 `impact` 推進」與「`onPresentationSettled` 驅動切題」。把 `QuizCard` 的 2000ms 硬上限改成「presenter 完成或使用者跳過」。
5. **音效改多軌**：`useSoundEffects` 目前是單槽位，改成 `Map<cue, soundId>` 或在 `Howl` 上開 `pool`，並移除 `!currentEvent` 的強制 stop。

### C. 測試與門禁（避免同類問題再穿透 CI）

- `security_audit.spec.ts`：改打真正的 Supabase URL，或明確標記為 `test.fixme` 並從 CI 移除；不要留 `expect(true).toBe(true)`。
- `security_hardening.spec.ts` Test 2：至少要真的點一次「開始挑戰 → 送出」，再斷言 RPC 被呼叫且 UI 顯示錯誤。
- 新增整合測試（不是 mock）：`useQuizEngine` + `useBattleSystem` 同時掛載，覆蓋「最後一題連按 Enter」「Esc 與 autoAdvance 同時觸發」「chunk resume 保留 HP」。
- 新增 repository 契約測試：雲端成功／失敗／熔斷／離線重試／並行 dirty 新增。
- E2E 清理 storage 時直接 import `BATTLE_STATE_V2_SIGNATURE_KEY`，避免 `_signature` / `_sig` 字串漂移。

### D. 低風險清理（可最後做）

- `quizPoolQuestions` 整條鏈路移除（loader → container → props）。
- `BankManager.refreshBanks` 加 `try/finally`；`FileReader` 加 `onerror`。
- `public/generated-monster-demo.svg`、`public/sounds/attack_fireball.mp3` 刪除；`hero.png` 先搬到 `e2e/fixtures/`。
- `STORAGE_KEYS.SOUND_SETTINGS`、`betaFeatures`、`NodeEditPanel` 過期雙寫，先確認讀取端再刪。
- 鍵盤快捷鍵支援 5～9（`'5'..'9'`），避免 5 選項題只能用滑鼠。

---

## 九、建議修復順序（與原報告的差異）

原報告的 Phase 1～5 大方向正確，但把「挑戰模式」與「VFX」排在資料修復之後是對的；我建議把 **P0-05（訪客登入）提前到第一批**，因為它是一個 callback 接線問題，修改成本極低，卻直接阻斷使用者轉換漏斗。

```text
Batch 0（今天，0.5 天）
  P0-05 訪客登入接線
  P0-01 interval 取整 + 檢查回傳值
  P1-08 getGameMode 防護

Batch 1（資料安全，2～3 天）
  P0-02 practice 熔斷不刪本地
  P0-08 本地優先 + dirty 映射 + folderId
  P0-04 結算結果契約 + in-flight Promise

Batch 2（Session 狀態機，3～5 天）
  P0-06 advancing lock / 退出取消 timer
  P0-07 clearV2 進 writeQueue + sessionId 綁定
  P1-01/02/03/04 ticket、clamp、user token、challengeId

Batch 3（挑戰模式，需 Supabase staging）
  參與者快照 → RPC 重寫 → 前端結算 → 兩視角測試

Batch 4（VFX，2～4 天）
  VFX-03/05/06/08/09/10 + P1-07 presenter 驅動切題

Batch 5（清理與門禁）
  P2/P3、測試改寫、孤兒資產
```

**地雷提醒（補充原報告）**：
- 不要只把 `clearV2()` 改成同步刪除就交差——飛行中的簽章 write 會回寫。
- 不要只把大招影片延長到 6.7s——`skill_cast` 的 phase 總和 1520ms 會先結束事件，必須先改 presenter 或支援 skip。
- 不要把 `saveCloudPracticeSession` 的 `return` 改成 `throw` 就結束——`syncLocalToSession` 與 `cloudRepo` 的呼叫端要一起改成處理新契約，否則會從「靜默遺失」變成「每個動作都跳錯誤」。

---

## 十、本次未驗證／未做的事項

- 未連線正式 Supabase，`banks` / `questions` / `challenges` 的**實際 RLS、schema、既有資料**均未檢查；P0-03 的 RLS 結論只代表 repo 內 SQL。
- 未用 `ffprobe` 或其他工具重新量測 WebM／OGG 的片長、音軌、實際截斷毫秒；VFX 的媒體數字沿用原報告，程式層結論則以 phase profile 實算。
- 未在瀏覽器重現 P0-06 的連按越界與 P1-07 的動畫互撞（結論由程式碼推導）。
- 未逐項核對「21 個死成就」與 `constants/achievements.ts` 的實作對照。
- 未修改任何應用程式碼、SQL、測試或正式資料；本文件與 `CHECKLIST.md`、`docs/DEVELOPMENT_LOG.md`、`docs/INDEX.md` 為本次唯一變更。
