# 變更提案：好友挑戰全鏈路閉環、跨層解耦與測試／代碼淨化 (`challenge-closure-and-test-hygiene`)

## Why

2026-12-02 全專案深度法醫審計（[2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md](file:///c:/Users/user/Desktop/Quiz-app-/docs/audits/2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md)）揭露：Phase 1（`2026-12-03-p0-data-sync-and-session-hardening`，已歸檔）已完成 `WriteResult` 錯誤契約與統一 `quizSessionId` 結算匯流排底座，但好友挑戰模式仍存在前後端契約斷裂、對手無法讀取題庫與題目、RPC 永不輪轉回合與錯誤型別轉型、假綠燈安全測試掩護真實漏洞，以及多處 UI 跨層直觸與過期墊片／死代碼／孤兒資產殘留。

本變更為四份 OpenSpec 路線圖的**第 2 份（挑戰閉環與測試／代碼淨化）**，聚焦原審計報告 **Phase 2** 範圍，打通好友挑戰端到端流程（Supabase RLS/RPC → Service/Hook → 前端結算與斷線恢復）、收斂跨層邊界違規、重寫假綠燈 E2E 與退化單元測試，並安全清理過期 KG V2 墊片、已畢業 Feature Flag、Knip 漏抓孤兒函式、21 個未實作死成就與 `public/` 孤兒資產。

---

## 問題與證據（Phase 2 嚴格對應）

> 以下每項缺陷 ID 與現行實碼行號均經 Phase 1 歸檔後 100% 唯讀實碼核實，嚴格鎖定於原報告 Phase 2 範圍，未納入 Phase 3／Phase 4 項目。

| 缺陷 ID | 現行實碼證據（精確檔案與行號） | 核心根因與影響 |
|---|---|---|
| **`[P0-03]`** | `docs/sql/submit_challenge_score.sql:24-81`、`docs/migrations/supabase_schema.sql:39-40, 67-70`、`docs/migrations/supabase_challenges_migration.sql:4-29`、`docs/migrations/supabase_challenges_score_nullable_migration.sql:5-17`、`hooks/useQuizEngine.ts:101-165, 521-558`、`components/AppSessionContainer.tsx:97-108, 222-229`、`components/AppContent.tsx:84, 88, 159-198`、`components/QuizResult.tsx:7-15, 61-73`、`contexts/QuizContext.tsx:3-6, 12-13`、`components/Dashboard.tsx:72, 444` | (1) DB 層：`banks`/`questions` SELECT RLS 鎖定 `auth.uid() = user_id`，對手無法讀取挑戰題庫名稱（顯示 `題庫：未知`）與題目（回傳 `[]` 提示「該題庫沒有題目！」）；`submit_challenge_score` 含無效 `'completed'::challenge_status` 轉型（建表為 `varchar(20)`）、從未更新 `current_turn`（永遠卡在 `opponent_id`）、缺少 `status = 'active'` / `current_turn = v_user_id` / 防重複提交 / `FOR UPDATE` 守衛。(2) 前端層：全專案無任何生產代碼呼叫 `useChallenges().submitScore` 或 `submitChallengeScore`；`AppSessionContainer` 未傳挑戰結算回調；`QuizResult` 無挑戰結果與重試 UI；`AppSessionContainer.tsx:222-229` 的 `startQuizByBank(bankId, 'challenge')` 傳入 `crypto.randomUUID()` 假挑戰 ID 地雷。 |
| **`[P1-04]`** | `types/battleTypes.ts:368-380`、`hooks/useQuizEngine.ts:167-188, 246-306` | `SavedQuizProgress` 缺少 `challengeId?: string`，`saveQuizSession`（L172-184）與 `restoreSession`（L275-284）皆未持久化／還原 `challengeId`，挑戰賽中途重整後 `mode === 'challenge'` 但 `challengeId === undefined`，成為無法結算的孤兒挑戰局。 |
| **`[P1-05]`** | `components/ChallengeList.tsx:65, 67, 113-125` | 已完成挑戰卡左欄分數固定取「自己分數」（`isChallenger ? challengerScore : opponentScore`），但 L117 標籤卻寫 `isChallenger ? '你' : '對手'`；右欄固定取「對手分數」，但 L122 標籤卻寫 `isChallenger ? '對手' : '你'`。對手視角雙方分數與標籤完全張冠李戴。 |
| **`[P1-10]`** | `components/QuizCard.tsx:4-6, 328`、`components/ChallengeModal.tsx:6-7, 35, 48-63`、`components/AppSessionContainer.tsx:4, 14-18, 140-185, 233, 249`、`components/Login.tsx:2, 32-40, 45-48`、`contexts/AuthContext.tsx:7-12`、`components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx:4, 11-17, 269, 271-276, 284` | **跨層邊界違規**：(1) `QuizCard.tsx:328` 直接呼叫 `getUserSettings()`（備註：已無直接 `localStorage` 存取）；(2) `ChallengeModal.tsx:35, 52` 直接呼叫 `getFriendsAndInbox` 與 `sendChallenge`（且回傳 `null` 無錯誤提示）；(3) `AppSessionContainer.tsx:140-185, 233, 249` 直接呼叫 `hydrateCloudSpacedRepetition`、`retryDirtySpacedRepetition`、`syncLocalPracticeSessions`、`saveGameMode`、`nukeAllBanks`；(4) `Login.tsx:32-48` 直接呼叫 `supabase.auth.signUp` / `signInWithPassword`；(5) `KnowledgeGraphWorkspace.tsx:269, 284` 直接讀刪 `localStorage['mindspark_graphs']`，且 L276 同步 `URL.revokeObjectURL(url)` 違反 1000ms 延遲釋放規範。 |
| **`[P1-11]`** | `e2e/security_audit.spec.ts:10-67`、`e2e/security_hardening.spec.ts:12-102, 190-225`、`src/__tests__/useBattleSystem.test.ts:113-150, 168-189` | **假綠燈安全與核心測試**：(1) `security_audit.spec.ts` 打向本地 Vite dev server 相對路徑 `/rest/v1/study_sessions`，遇 `index.html` 直接 `expect(true).toBe(true)`，L60-67 為空殼；(2) `security_hardening.spec.ts` Test 1 未驗證單次提交與錯誤解鎖、Test 2 僅 `goto('/')` 未觸發挑戰送分、Test 4 用 `if (isVisible)` 跳過登出；(3) `useBattleSystem.test.ts:113-150` 未斷言技能事件、L148-149 重複兩次 `expect(streak).toBe(6)`、L168-189 未播種非零狀態屬 vacuous 測試。 |
| **`[P2-04]`** | `hooks/useChallenges.ts:20, 75`、`e2e/battle-flow.spec.ts:53`、`services/battle/battlePersistence.ts:11` | (1) `useChallenges` 未接收 `currentUserId`，`pendingCount` 將自己發起等待對手的挑戰也計入紅點徽章；(2) `e2e/battle-flow.spec.ts:53` 清除錯誤簽名 key `'mindspark_battle_state_v2_signature'`（實際為 `'mindspark_battle_state_v2_sig'`）。 |
| **`[P2-05]`** | `components/KnowledgeGraph/NodeEditPanel.tsx:266-268`、`types/graphTypes.ts:55, 86, 110`、`components/KnowledgeGraph/ConceptNode.tsx:20, 43, 46`、`components/KnowledgeGraph/StickyNoteNode.tsx:10`、`components/KnowledgeGraph/graphUtils.ts:56, 253`、`hooks/useGraphStorage.ts:34, 53-56, 71, 74, 135`、`components/KnowledgeGraph/GraphEditor.tsx:67, 74, 181-182, 192, 251`、`components/KnowledgeGraph/GraphToolbar.tsx:36, 69, 146-157`、`services/graphStorage.ts:337, 340, 377-378, 396`、`src/__tests__/graphStorage.test.ts:339, 356` | 知識圖譜 V2 過期墊片仍持續雙寫：`fontWeight`（與規範 `bold` 雙寫）及 `viewState.bgOpacity` / 節點 `bgOpacity`（與規範 `backgroundOpacity` 雙寫）。清理寫入端時須保留 `services/graphStorage.ts` 對舊格式 JSON 的單向讀取遷移，並同步更新 `graphStorage.test.ts:356`。 |
| **`[P2-06]`** | `types/battleTypes.ts:432-434`、`components/AppHeader.tsx:28-30, 64`、`src/__tests__/betaFeatureToggle.test.ts:1-51`、`e2e/knowledge-graph.spec.ts:11-16` | 已畢業 Feature Flag `UserSettings.betaFeatures` 在生產邏輯零消費，僅殘留型別、`AppHeader.getNavItems` 空殼包裝、序列化測試與 E2E seed。 |
| **`[P2-07]`** | `src/__tests__/social.smoke.test.ts:68-90`、`src/__tests__/autoAdvance.test.tsx:40`、`src/__tests__/quizAudio.test.tsx:53` | `social.smoke.test.ts` RPC mock 未模擬 `current_turn` 輪轉與 `status = 'active'` 守衛；`autoAdvance.test.tsx:40` 與 `quizAudio.test.tsx:53` 殘留已廢棄 V1 `error: undefined` 欄位且缺 `resumeBattle`。（註：`e2e/knowledge-graph.spec.ts` 47 處 `waitForTimeout` 依決策延後至獨立 E2E 穩定化任務。） |
| **`[P3-01]`** | `components/KnowledgeGraph/KnowledgeGraphWorkspace.tsx:68`、`components/KnowledgeGraph/GraphNotesPanel.tsx:13`、`utils/graphColorHelper.ts:61`、`utils/questionIdentity.ts:236, 243`、`services/graphStorage.ts:70` | 6 個 Knip 漏抓孤兒函式（生產呼叫數 0）：`translateGraphWarning`、`renameNoteKey`、`resetClassicNodeColors`、`mergeImportedQuestions`、`analyzeImportQuestions`、`getGraphById`，除 `translateGraphWarning` 外皆僅被單元測試引用。 |
| **`[P3-02]`** | `types/graphTypes.ts:145-169`、`services/storage.ts:20, 24`、`services/graphStorage.ts:5`、`constants/achievements.ts:16-193`、`src/__tests__/achievementPruning.test.tsx:33-35, 74-75`、`index.css:21, 23, 28, 30`、`src/__tests__/setup.test.ts:1-11` | 11 個零引用 `GraphErrorCode` deprecated 別名；死 key `STORAGE_KEYS.SOUND_SETTINGS`；`STORAGE_KEYS.GRAPHS` 未與 `graphStorage.ts` 統一；21 個未實作死成就（依使用者決策正式移除並改寫 `achievementPruning.test.tsx`）；4 個零引用 CSS `@theme` 變數（`--color-accent-700`, `--color-accent-400`, `--background-image-dungeon`, `--background-image-glass-gradient`）；無實質意義的 `setup.test.ts`。 |
| **`[P3-03]`** | `public/generated-monster-demo.svg`、`public/sounds/attack_fireball.mp3`、`public/battle/hero.png`、`e2e/knowledge-graph.spec.ts:75`、`scripts/validateBattleAssets.ts:38` | `generated-monster-demo.svg` 與 `attack_fireball.mp3` 全倉 0 引用卻隨建置打包；`public/battle/hero.png` 僅被 `e2e/knowledge-graph.spec.ts:75` 當上傳 fixture 與 `validateBattleAssets.ts:38` 白名單忽略，須搬移至 `e2e/fixtures/hero.png`。 |

---

## What Changes

- **好友挑戰前後端全鏈路閉環 (`[P0-03]`, `[P1-04]`, `[P1-05]`, `[P2-04]`)**：
  - 新增冪等 Supabase migration（含預檢快照與對應 Rollback SQL）：為 `banks` 與 `questions` 補齊挑戰參與者唯讀 `SELECT` RLS policy，並新增 `challenges(bank_id, status)` 複合索引；新增 `BEFORE UPDATE` trigger `guard_challenges_direct_update()` 鎖定 `challenger_score`、`opponent_score`、`winner_id`、`current_turn`、`challenger_id`、`opponent_id`、`bank_id` 與終態 `completed`，阻擋繞過 RPC 的直連 `PATCH`（保留既有 `acceptChallenge`/`cancelChallenge` 狀態轉換）；禁止自我挑戰（`CHECK (challenger_id <> opponent_id)`）；強化 `submit_challenge_score` RPC（`FOR UPDATE` 行鎖、`status = 'active'`、`current_turn = auth.uid()`、同分重放冪等對帳／異分拒絕覆寫、`current_turn` 輪轉或完賽清為 `NULL`、移除無效 `::challenge_status` 轉型、明確定調 `p_score` 為答對題數 `0..10000`）。
  - 擴充 `SavedQuizProgress` 支援 `challengeId?: string`、`isFinished?: boolean` 與 `challengeSubmitStatus`；挑戰完賽在 `challengeSubmitStatus === 'submitted'` 前保留待交分快照，重整還原直接進入 `QuizResult` 待重試狀態，且離開未交分結果頁前提示警示；接通挑戰結算回調至 `QuizResult`（含 `inFlightChallengeSubmitRef` 與 `quizSessionId` stale 守衛、獨立 try/catch 不阻斷／不重複累加學習統計、失敗重試、返回好友頁面）；移除 `startQuizByBank(..., 'challenge')` 假 UUID 地雷。
  - 修正 `ChallengeList` 對手視角分數與標籤對應、將 `useChallenges` 單一實例提升至 `AppSessionContainer` 向下共享（消除與 `Social.tsx` 雙實例分裂）、`useChallenges.pendingCount` 僅計入被挑戰方待處理請求、`services/challenges.ts` 禁止自我挑戰並對空陣列查詢短路。
- **跨層邊界違規收斂 (`[P1-10]`)**：
  - `AuthContext` 暴露 `signInWithPassword` 與 `signUp`，重構 `Login.tsx`。
  - `useChallenges` 封裝 `createChallenge(opponentId, bankId)`，並由 `Social.tsx` 將已載入之 `friends`（已過濾 `accepted`）與 `onCreateChallenge` prop 傳入 `ChallengeModal.tsx`（YAGNI：不另建 `useSocialFriends`），重構 `ChallengeModal.tsx` 禁用 0 題空題庫與自身選項並補齊失敗 Toast 提示。
  - 抽離 `useCloudSessionSync` 與 `useUserSettings`，重構 `AppSessionContainer.tsx`（含 `nukeAllBanks` 路由）與 `QuizCard.tsx`。
  - `services/graphStorage.ts` 統一使用 `STORAGE_KEYS.GRAPHS` 並提供備份／清空 helper，重構 `KnowledgeGraphWorkspace.tsx` 並將同步 `URL.revokeObjectURL` 修正為 `1000ms` 延遲釋放（以 `Set` 追蹤多計時器並於 unmount 全部 `clearTimeout`）。
- **測試真實化與衛生清理 (`[P1-11]`, `[P2-04]`, `[P2-07]`)**：
  - 重寫 `e2e/security_audit.spec.ts` 與 `e2e/security_hardening.spec.ts`（無真實 Supabase 環境時明確 `test.skip`，杜絕打向 Vite 的假綠燈；保留 Test 3 戰鬥狀態簽名檢測並將 `UserSettings` 清洗獨立為 Test 5；移除 Test 2 硬編碼 project ref 並補齊 5 條攔截路由）；新增雙真實身份 RLS/RPC 驗證腳本（Staging/Release 門禁不可跳過，含直連 `PATCH` 拒絕、分數邊界 `0/10000/-1/10001` 與同分重放對帳）。
  - 修復 `useBattleSystem.test.ts` 假綠燈與 vacuous 測試、修正 `e2e/battle-flow.spec.ts` 錯誤簽名 key、清理過時 V1 mock 欄位並更新 `social.smoke.test.ts` RPC mock。
- **過期墊片、死代碼與孤兒資產清理 (`[P2-05]`, `[P2-06]`, `[P3-01]`, `[P3-02]`, `[P3-03]`)**：
  - 停止 KG V2 `fontWeight` 與 `bgOpacity` 雙寫（含移除 `DEFAULT_VIEW_STATE.bgOpacity` 與 `normalizeViewState`/`normalizeGraphNode` 輸出舊別名，保留 `graphStorage.ts` 舊檔單向讀取遷移與 `migrated` 偵測）；移除 `betaFeatures`、6 個孤兒函式、11 個未用 Enum 別名、死 Storage Key、4 個未用 CSS token、21 個未實作死成就、`setup.test.ts` 與 `public/` 孤兒資產（`hero.png` 搬移至 `e2e/fixtures/hero.png`）。

---

## Capabilities

### New Capabilities
- `challenge-lifecycle-closure`: 好友挑戰全鏈路閉環，涵蓋 `submit_challenge_score` 回合輪轉與狀態守衛、挑戰參與者題庫/題目唯讀 RLS、`SavedQuizProgress.challengeId` 斷線恢復、`QuizResult` 挑戰結算與重試、`ChallengeList` 視角標籤與 `pendingCount` 修正，以及假 UUID 入口清理。

### Modified Capabilities
- `supabase-security-hardening`: 強化 `submit_challenge_score` RPC（`FOR UPDATE`、狀態與回合守衛、移除 `::challenge_status` 轉型）並新增 `banks`/`questions` 挑戰參與者唯讀 RLS，附 Rollback SQL 與 staging 雙身份驗證門禁。
- `social-service-layer`: 收斂 `ChallengeModal`、`Login`、`AppSessionContainer`、`QuizCard`、`KnowledgeGraphWorkspace` 的跨層直接存取，確保元件僅透過 Context / Domain Hooks 與 Repository 互動，並遵守 `URL.revokeObjectURL` 1000ms 延遲釋放規範。
- `test-infrastructure`: 消滅 `security_audit` / `security_hardening` / `useBattleSystem` 假綠燈，提供雙身份 Supabase RLS/RPC 驗證腳本，對齊 `battle-flow` 簽名 key 與移除過時 V1 mock。
- `code-hygiene`: 清理 KG V2 `fontWeight`/`bgOpacity` 過期雙寫、`betaFeatures`、Knip 漏抓孤兒函式、未用 `GraphErrorCode` 別名、死 Storage Key、未用 CSS `@theme` token 及 `public/` 孤兒資產。
- `achievement-pruning`: 依產品裁決將 `constants/achievements.ts` 正式精簡至 4 個已實作成就，並將 `achievementPruning.test.tsx` 更新為非空洞的白名單過濾驗證。

---

## Goals & Non-Goals

### Goals
1. 100% 閉環 Phase 2 共 12 項缺陷（`[P0-03]`、`[P1-04]`、`[P1-05]`、`[P1-10]`、`[P1-11]`、`[P2-04]`、`[P2-05]`、`[P2-06]`、`[P2-07]`、`[P3-01]`、`[P3-02]`、`[P3-03]`），且所有新增／修改 API 皆有明確生產端消費者（Zero Orphan APIs）。
2. 所有既有測試同步對齊或補齊非空洞負向回歸驗證，消滅假綠燈。
3. 所有資料庫 RLS/RPC 變更皆附 Rollback SQL 與 staging 雙身份驗證門禁；絕不將 repo 舊 migration 視為線上保證真相。

### Non-Goals（明確排除）
- **排除 Phase 3（`battle-presentation-engine-v3`）**：戰鬥動畫時間軸解耦（`[P1-07]`）、`displayHp`/`lagHp`、Canvas 2D VFX、4 軌混音（`[VFX-01..12]`）。
- **排除 Phase 4（`battle-assets-spritesheet-and-audio-v2`）**：Sprite Sheet 序列幀、寬幅背景、WebM 剪輯、`FocusTimer`/`QuizCard` `setInterval` 與 memo 效能調校（`[P2-02]`、`[P2-03]`）。
- **排除 `e2e/knowledge-graph.spec.ts` 47 處 `waitForTimeout` 重構**：依決策，本階段僅處理該檔的 `betaFeatures` seed 與 `hero.png` fixture 路徑，47 處 `waitForTimeout` 延後至獨立 E2E 穩定化任務以控管 Blast Radius。

---

## Blast Radius 與高危地雷摘要

- **受影響模組**：`docs/migrations/`、`docs/sql/`、`types/{battleTypes,graphTypes}.ts`、`constants/achievements.ts`、`contexts/AuthContext.tsx`、`contexts/QuizContext.tsx`、`services/{challenges,storage,graphStorage}.ts`、`hooks/{useQuizEngine,useChallenges,useGraphStorage,useCloudSessionSync,useUserSettings}.ts`、`components/{AppSessionContainer,AppContent,AppHeader,ChallengeList,ChallengeModal,QuizResult,QuizCard,Login}.tsx`、`components/KnowledgeGraph/{KnowledgeGraphWorkspace,NodeEditPanel,GraphEditor,GraphToolbar,ConceptNode,StickyNoteNode,GraphNotesPanel,graphUtils}.ts(x)`、`utils/{graphColorHelper,questionIdentity}.ts`、`index.css`、`public/`、`scripts/validateBattleAssets.ts`、`src/__tests__/`、`e2e/`。
- **地雷 A 防護（`[P0-03]`）**：嚴禁未修 Supabase RLS/RPC 就先接通前端送分；須先於 staging 核對線上 `challenges` / `banks` / `questions` 現況並部署 RLS/RPC，清理 `startQuizByBank(..., 'challenge')` 假 UUID，再接通前端結算與 `QuizResult` UI。
- **地雷 D 防護（`[P3-02]` / `[P3-03]`）**：嚴禁直接刪除 `public/battle/hero.png` 或未更新測試就刪成就；須先建立 `e2e/fixtures/` 搬移 `hero.png` 並更新 `e2e/knowledge-graph.spec.ts:75` 與 `scripts/validateBattleAssets.ts:38`，並同步更新 `achievementPruning.test.tsx`。

---

## Acceptance Criteria

1. `openspec validate challenge-closure-and-test-hygiene --strict` 通過（Exit Code 0）。
2. 實作階段完成後，`npx tsc --noEmit`（0 錯誤）、`npm test -- --run`（全量通過）、`npx -y knip --reporter compact`（0 孤兒報錯）、`npm run build`（Exit Code 0）、`npx tsx scripts/validateBattleAssets.ts`（通過）。
3. Staging／雙真實身份（challenger / opponent / 非參與者）Supabase RLS 與 `submit_challenge_score` RPC 整合驗證通過，且安全性 E2E 測試無假綠燈。
