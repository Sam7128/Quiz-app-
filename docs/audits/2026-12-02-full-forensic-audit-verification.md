# MindSpark 全專案法醫審計報告核實

- **核實日期**：2026-12-02
- **核實對象**：[原始審計與戰鬥升級計畫](./2026-12-02-full-forensic-audit-and-battle-upgrade-plan.md)
- **核實方式**：檢查當前工作樹中的 TypeScript、SQL migration、測試與素材引用；執行 Vitest 全套與 TypeScript 檢查。
- **範圍限制**：未連線正式 Supabase、未改動應用程式碼或正式使用者資料，也未執行瀏覽器視覺／音訊量測。SQL 結論只代表 repo 內的 migration 與 SQL 文件，不代表正式資料庫目前已部署的 schema、RLS 或 RPC。

## 結論摘要

原報告大方向可信：核心資料同步、測驗結算、挑戰流程與戰鬥演出確有多處可由現行程式碼直接確認的缺口；單元測試全綠不代表跨層流程正確。不過，原文有幾處把條件式風險寫成必然結果、把範圍有限的測試問題概括成全面假綠燈，亦有具體事實不符。

本次最重要的修正：

1. **資料安全類問題最值得優先處理**：SM-2 雲端寫入結果未被檢查、分階段練習熔斷時可能刪除唯一本地副本、學習統計把 `false` 當成功，以及題庫同步的空題庫／folder／dirty key 落差均有直接程式證據。
2. **挑戰模式問題大致成立，但需收窄描述**：repo 中的題庫 RLS 僅允許所有者讀取，RPC 文件缺少回合輪轉且與 migration 的 `varchar` 狀態定義不一致；但正式 DB 是否採用這些檔案、挑戰是否能讀取，必須在有代表性的 Supabase 環境驗證。`startQuizByBank(..., 'challenge')` 的隨機 UUID 是另一條入口的缺陷，不等於 Social 挑戰入口也使用假 ID。
3. **若按功能影響重排嚴重度**：挑戰全鏈路失效、訪客無法轉登入較適合 P1（功能級阻斷），不要與無法復原的資料遺失一概列為 P0。P0 應保留給可重現的資料損失、錯誤覆寫或常規操作即可造成的核心崩潰。
4. **原報告 P1-01 並非全錯**：`quizPool` 有版本票據，但 `loadEditingQuestions` 仍沒有；應表述為編輯題庫讀取競態，而不是所有載入路徑都缺保護。
5. **確認有測試假綠燈，但不是所有測試都無效**：`security_audit.spec.ts` 使用相對 URL 並容許 Vite HTML fallback；`security_hardening.spec.ts` 的 RPC 測試僅安裝 route 後即檢查旗標，沒有觸發 RPC。另一方面，`useBattleSystem.test.ts` 的 chunk reset 測試有先把計數器加至非零，原報告稱「未播種非零資料」不正確。
6. **戰鬥視覺缺陷有源碼支持，但量測數字尚未重現**：66 個素材檔共 6,576,145 bytes（約 6.27 MiB）與原報告相符；本次環境沒有 `ffprobe`，故未重新確認 WebM 尺寸、影格、片長、音軌與 OGG 截斷毫秒數。

### 本次品質基線

- `npm test -- --run`：**72 個測試檔、522 項測試通過**（14.21s）。
- `npx tsc --noEmit`：通過，退出碼 0。
- 這些只驗證現有測試集與型別檢查；它們不能推翻下列已從實作讀出的缺陷，也不能取代真實 RLS、同步競態與瀏覽器時序驗收。

## P0 核心風險逐項核實

| 編號 | 判定 | 核實結果與可改善處 |
|---|---|---|
| P0-01 SM-2 雲端 interval／hydrate | **成立（DB 型別依賴部署狀態）** | `calculateNextInterval` 回傳 `interval * easinessFactor`，未取整；migration 將 `interval` 定為 `integer`。答題時只同步讀 local item，缺少時從初始進度建立；repository 雖先寫本地，卻忽略 `saveCloudSpacedRepetition` 的 `false`，Hook 也 fire-and-forget。應明確決定 interval 採整數日或 DB numeric，登入時合併／hydrate 雲端進度，並讓雲端失敗能進入可觀測重試。參見 [spacedRepetition.ts](../../services/spacedRepetition.ts#L22)、[migration](../../docs/migrations/supabase_spaced_repetition_migration.sql#L8)、[cloudRepo.ts](../../services/cloudRepo.ts#L101)、[useQuizEngine.ts](../../hooks/useQuizEngine.ts#L420)。 |
| P0-02 分階段練習熔斷／dirty 狀態 | **成立** | `isCloudPracticeAvailable === false` 時雲端 save 正常 resolve；repository 隨即刪本地 session cache。這會使本地副本在沒有確認雲端持久化時被移除。合併狀態僅在 local 與 cloud 都是 abandoned 時才保留 abandoned，單邊放棄可回到 active。應讓 storage 回傳明確成功／降級結果，僅在雲端確認後移除本地副本；放棄狀態以單調終態合併，另為 legacy bank ID 做明確遷移。參見 [cloudStorage.ts](../../services/cloudStorage.ts#L643)、[cloudRepo.ts](../../services/cloudRepo.ts#L180)、[cloudStorage.ts](../../services/cloudStorage.ts#L795)。 |
| P0-03 好友挑戰 RLS／提交／回合 | **部分成立；線上狀態未驗證** | repo SQL 的 banks/questions policy 只允許題庫 owner；挑戰對手以對方身份讀發起者 bank，可能讀不到題目。`submit_challenge_score.sql` 未檢查 `current_turn`、未輪轉 turn，且以 `challenge_status` cast；repo migration 把 status 定為 `varchar(20)`。另 scores 欄位預設為 0，而 RPC 以「另一方 score 非 NULL」判斷是否完成；一般新列會令首次提交即可能被判為兩方都已交卷。`useChallenges.submitScore` 存在，但 Social 沒有接出提交分數路徑。修正方向是先在 staging 驗證真實 schema/RLS，再建立有 participant/turn/state/idempotency 檢查的 RPC 與可安全分享的題目快照。隨機 UUID 僅出現在 `startQuizByBank(..., 'challenge')` 這個替代入口；Social 的挑戰入口把實際 challengeId 傳給 `startChallengeQuiz`。參見 [supabase_schema.sql](../../docs/migrations/supabase_schema.sql#L38)、[submit_challenge_score.sql](../../docs/sql/submit_challenge_score.sql#L45)、[supabase_challenges_migration.sql](../../docs/migrations/supabase_challenges_migration.sql#L5)、[useChallenges.ts](../../hooks/useChallenges.ts#L58)、[AppSessionContainer.tsx](../../components/AppSessionContainer.tsx#L179)。 |
| P0-04 統計結算假成功／重入 | **成立** | `recordStudySession` 回傳 `boolean`，但 Cloud repository 宣告 `Promise<void>` 並丟棄回傳值；`settleCurrentSession` 只依賴 throw 判斷成功，因此 `false` 仍會標記 settled。結算進行中第二次呼叫直接回 `false`，而不是共用進行中的 Promise。若統計寫入已成功、後續成就追蹤失敗，整次結算仍判失敗；無 idempotency key 時重試又可能重複累加統計。一般測驗完成時先清 session，沒有完成即自動結算的路徑，離開結果頁／重整可能漏統計。應統一持久化結果契約、採用可冪等結算 ID、重入共用同一 Promise，並先保存可重試結算意圖再清 session。參見 [analytics.ts](../../services/analytics.ts#L18)、[cloudRepo.ts](../../services/cloudRepo.ts#L119)、[useQuizEngine.ts](../../hooks/useQuizEngine.ts#L71)。 |
| P0-05 訪客模式轉登入 | **成立；嚴重度可降為 P1** | `App.tsx` 傳 `onExitGuestMode`，但 `AppSessionContainer` 沒有解構／呼叫它；Header callback 只更新內部 reducer，而 `AppContent` 仍收到外層 `guestMode`。需要合併 guestMode 的單一狀態所有權，並測試「訪客點登入後顯示登入頁、訪客資料可繼續同步」的端到端流程。參見 [App.tsx](../../App.tsx#L41)、[AppSessionContainer.tsx](../../components/AppSessionContainer.tsx#L25)、[AppContent.tsx](../../components/AppContent.tsx#L326)。 |
| P0-06 快速 Enter／退出與自動切題 | **成立；競態應用整合測試重現** | `handleNext` 沒有同步前進鎖；防重只在答題時設置，換題後才由 effect 重置。`nextQuestion` 捕捉當次 `quizState`，連續呼叫可能重複以舊 index 前進。退出結算等待期間自動切題 timer 仍可能執行。應在 quiz engine 設同步 index/session guard，並在退出時同步取消切題與 presenter timers；以末題連按 Enter、退出與 timer 同時觸發測試覆蓋。參見 [QuizCard.tsx](../../components/QuizCard.tsx#L209)、[QuizCard.tsx](../../components/QuizCard.tsx#L314)、[useQuizEngine.ts](../../hooks/useQuizEngine.ts#L352)、[useQuizEngine.ts](../../hooks/useQuizEngine.ts#L462)。 |
| P0-07 Battle V1/V2 生命週期 | **成立** | 新局路徑只移除 V1 key，沒有清除 V2 key/signature；Battle V2 的 `clearV2` 是同步刪除，無法排序在非同步簽章 write queue 後。另一方面，QuizCard 有 chunkMeta 即重設新 chunk，未區分續練恢復。應以 quiz/session ID 綁定 V2 狀態，並把 reset/clear 排入 write queue；只在真正新 session/chunk 時重設，恢復草稿則保留快照。參見 [useQuizEngine.ts](../../hooks/useQuizEngine.ts#L317)、[QuizCard.tsx](../../components/QuizCard.tsx#L155)、[battlePersistence.ts](../../services/battle/battlePersistence.ts#L247)。 |
| P0-08 雲端題庫本地快取／dirty queue | **成立，含數個不同問題** | Cloud `saveQuestions` 只呼叫雲端；retry 從 local cache 讀值，快取不存在就移除 dirty 標記。`syncLocalToCloud` 建立雲端 bank 後才存題，空題庫會被 `forceDeleteAll=false` 門檻拒絕，可能留下空雲端 bank；建立時未傳 `folderId`。retry 完成後以起始快照覆寫 dirty list，也可能抹掉並行新增項目。建議新增本地寫入與雲端同步的原子／版本化協定、以 bank ID 映射追蹤 pending sync、對空庫提供明確建立流程、dirty queue 採合併式更新及補償刪除。參見 [cloudRepo.ts](../../services/cloudRepo.ts#L75)、[cloudStorage.ts](../../services/cloudStorage.ts#L263)、[cloudStorage.ts](../../services/cloudStorage.ts#L391)、[cloudStorage.ts](../../services/cloudStorage.ts#L490)。 |

## P1 邏輯／測試風險核實

| 編號 | 判定 | 核實結果 |
|---|---|---|
| P1-01 編輯題庫舊回應覆蓋 | **成立但描述需限縮** | `loadQuizPool` 有版本票據；`loadEditingQuestions` 沒有 stale-response guard。切換題庫後，舊 request 可把舊題目寫入新編輯畫面。修補時共用 request ticket，並確保依 bankId 綁定資料與保存目標。 |
| P1-02 恢復測驗 index 越界 | **成立** | `restoreSession` 過濾已刪題目後仍直接採用原 `currentIndex`，沒有 clamp 到新長度。要覆蓋刪題後恢復、空題庫、index 大於長度等狀況；過期 session 應安全重置並提示。 |
| P1-03 登出與同步競態 | **成立，影響取決於同步時序** | `syncLocalPracticeSessions` 讀取完雲端後仍會 `replaceAllPracticeSessions`；`AppSessionContainer` 未在登出時取消此 async 工作。Auth context 的 `getSession()` 與 `onAuthStateChange()` 也沒有序號／mounted 守衛。以 user-generation token 隔離每次登入，登出後拒絕舊工作提交本地狀態。 |
| P1-04 挑戰恢復遺失 challengeId | **成立** | `SavedQuizProgress` 欄位沒有 challengeId，保存／恢復流程因此不能保證挑戰關聯存續。新增欄位並維持舊 session 相容，或將挑戰結果關聯保存於獨立的 server-backed session。 |
| P1-05 挑戰對手分數顯示反轉 | **成立** | 完成卡片左欄分數與標籤使用同一組條件，但被挑戰者視角顯示欄位對不上。改為先產生 `myScore`、`opponentScore` 再渲染，並測 challenger/opponent 兩視角。 |
| P1-06 Streak 寫入未接線 | **成立（讀寫功能存在，消費端未接）** | `useStreak` 暴露 `updateStreak`，但實際元件只讀 streak，repo 內沒有呼叫此 callback 的生產路徑。先確定 streak 語義（每日學習 vs. 戰鬥連擊），再選擇在成功結算後呼叫；避免把戰鬥 streak 寫成每日 streak。 |
| P1-07 戰鬥事件與自動切題／休息計時 | **部分成立** | QuizCard 有 2000ms safety deadline；BattlePresenter 有事件 phase/profile 計時，動畫 transition 固定 400ms；答對後的 rest timer 在切題 effect 清除。故存在互相搶占風險，但原文的完整 `2080–2880ms` 統計與「必然腰斬」仍需逐事件瀏覽器量測。用 `presentationSettled` 控制自動切題，並讓休息提醒排程與換題 UI 解耦。 |
| P1-08 壞 gameMode／草稿回退 | **成立** | `getGameMode` 直接 `JSON.parse`；`persistPracticeSessions` 無防護；`saveChunkDraft` 在舊值超過一小時時反而允許較舊草稿覆蓋；恢復 quiz session 也重建空 `userAnswerMap`。修正前先定義 storage 錯誤契約與時間戳可信度，避免只加 catch 後靜默丟資料。 |
| P1-09 study_sessions 並發與 sync lock | **部分成立** | migration 只有非唯一索引，前端採先查後更新／插入，跨分頁可能重複列或 lost update。`runWithSyncLock` 確有 `ifAvailable` 與固定 timeout，但該鎖不是 analytics 寫入的保護措施；不要把它當成 study session 的併發根因。應以唯一鍵＋upsert/RPC 原子加總。 |
| P1-10 UI 與 service/storage 邊界 | **部分成立** | `Login` 直接用 `supabase.auth`、`ChallengeModal` 直接呼叫 service、`AppSessionContainer` 直接使用同步及清除函式、圖譜錯誤畫面直接讀寫 localStorage，與專案分層規範有落差。應先分清「UI 呼叫 service」與「UI 直接碰儲存／Supabase」兩種問題，不宜未確認呼叫責任就以固定 9 處一概判違規。 |
| P1-11 假綠燈測試 | **部分成立；有一項原報告錯誤** | `security_audit.spec.ts` request URL 相對於本機 Playwright server，非 Supabase 驗證，且有 `expect(true).toBe(true)`；`security_hardening.spec.ts` RPC route 安裝後沒有呼叫 RPC，單純驗旗標初始為 false。`autoAdvance` mock 掉 Battle hook，無法證明整合時序。但 `useBattleSystem` 的 chunk reset 測試確實先作答令 counters 非零，原文稱未播種非零不正確；其 streak-6 測試則重複斷言 streak，未驗技能事件。測試應驗證請求確實發生、回應造成的 UI/資料結果，以及負向控制。 |

## P2／P3 效能、清理與準確性

| 編號 | 判定 | 核實結果與建議 |
|---|---|---|
| P2-01 多餘 quizPool 與 BankManager Loading | **大致成立** | `quizPoolQuestions` 只在 loader、container 與 props 中傳遞，未見實際消費；`BankManager.refreshBanks` 的非同步錯誤可使 loading 未復原，FileReader 也未設 `onerror`。確認無效資料後可刪除全量載入，並以 `try/finally`／FileReader error handler 收斂 Loading。 |
| P2-02 timer、序列化、音效載入 | **大致成立** | QuizCard/FocusTimer 依賴 `timeLeft` 重建 interval；quiz state 改變時保存完整 session；`useSoundEffects` mount 時呼叫 `initSounds()`，批次建立並預載所有 cue。建議以絕對時間計時、縮小保存內容／頻率，音效採單一 cue lazy-load；先量測後再做 memo 化。 |
| P2-03 多選／零題邊界 | **部分成立** | 快捷鍵只映射 1–4；`QuizResult` 直接除以 `totalQuestions`，`QuizCard` progress 也直接除以總題數。是否可由正常 UI 進入零題結果狀態尚未證實；應防守顯示，同時測試而非先假設可達。錯題題目未複製 `type` 也不必然造成錯誤，因現有 helper 會按答案形狀判別多選。 |
| P2-04 pending 紅點／E2E storage key | **成立** | `pendingCount` 對所有 pending 挑戰計數，包含自己發起待回應者；E2E 清理 `_signature`，而 persistence 真實 suffix 是 `_sig`。紅點應按「收到的待接受挑戰」過濾；測試直接引用 registry key 避免字串漂移。 |
| P2-05 圖譜粗體相容雙寫 | **部分成立** | NodeEditPanel 還同時寫 `bold` 與 `fontWeight`，註解所述遷移期限已過；但讀取端仍消費舊欄位，直接刪除可能破壞舊文件。先補 schema migration／兼容測試，再移除舊寫入。 |
| P2-06 betaFeatures 殘留 | **成立（清理需涵蓋 fixture/schema）** | 知識圖 beta flag 在生產邏輯中無消費，主要殘留在型別、storage test、E2E fixture。刪除前更新 E2E seed、舊設定解析與 OpenSpec；不應只移除型別欄位。 |
| P2-07 mock／固定等待／舊 mock 欄位 | **部分成立** | `knowledge-graph.spec.ts` 有大量 `waitForTimeout`，且 QuizCard 整合測試 mock 掉 Battle hook；測試 mock 有 `error: undefined` 舊欄位。固定等待應優先改成條件式 locator，但動畫穩定等待需按場景替換，不能盲目全刪。 |
| P3-01 export-only／test-only helper | **成立為清理候選，不等同已證明 dead code** | `translateGraphWarning`、`renameNoteKey`、`resetClassicNodeColors`、question identity helper、`getGraphById` 有的只見測試引用，有的零生產呼叫。先檢查公開 API／動態引用，再由 Knip 與完整測試確認後移除。 |
| P3-02 dead keys／alias／成就計數 | **部分成立** | `SOUND_SETTINGS` 未見使用；圖譜以自有常數讀 `mindspark_graphs`，與 Storage key 定義重複；舊 alias/`fontWeight` 有相容用途。原文「21 個死成就」未在本次逐項對照實作與 migration，暫不建議直接刪除。 |
| P3-03 public 孤兒資產 | **部分成立** | `generated-monster-demo.svg`、`attack_fireball.mp3`、`hero.png` 檔案均存在；`hero.png` 由 `e2e/knowledge-graph.spec.ts` 當 upload fixture 使用，不是完全無引用。若要省正式包體，先將 fixture 移至 `e2e/fixtures/`，再以 build manifest 確認其餘兩項無運行期引用後刪除。 |

## 戰鬥 VFX／音訊 12 項核實

| 編號 | 判定 | 核實摘要 |
|---|---|---|
| VFX-01 靜態 idle／切圖比例 | **部分成立** | idle action 對應空動畫；切圖設定以固定網格取圖。原文列出的每張輸出尺寸與比例未由本次重新解析影像。 |
| VFX-02 visualScale 與 Motion transform | **部分成立** | 同一角色容器同時接收 transform style 與 Motion 的 scale animation，存在衝突風險；需用 computed-style／錄影重現才可證明實際縮水幅度。 |
| VFX-03 400ms transition 截斷 phase | **成立** | Sprite transition 固定 400ms，engine 的 attack phases 含 120/300/180ms 等較短階段，時序顯然未對齊。應按 phase duration 設 transition，或用同一 presenter 時鐘。 |
| VFX-04 動作圖／VFX 預載不足 | **部分成立** | BattleArena 明確預載下一隻怪物圖片；技能影片標為 `preload="none"`。未找到同等的 action/VFX 預載流程；實際解碼卡頓仍應在目標裝置量測。 |
| VFX-05 投射物生命週期 | **成立** | attack travel profile 為 300ms，而投射物動畫設定 450ms；若依 phase 換場卸載，視覺會被截斷。加上 phase-end 事件測試或讓投射物自己完成後通知 presenter。 |
| VFX-06 HP／勝利先於 impact | **成立** | battle state 先更新 durable HP，BattleArena 直接據該 state 顯示血條／結束狀態，presentation event 才播放。拆開 durable state 與 display HP，讓 impact frame 推進顯示值。 |
| VFX-07 Game Feel 缺漏 | **部分成立，原文過度概括** | 缺乏 hit-stop、screen shake、lag HP 等仍合理；但程式已有 shockwave、skill VFX、粒子／Zap 表現，不能說整體「沒有任何 Game Feel 語彙」。改善前先列出缺少的具體效果，再以 reduced-motion 和低階裝置做效能預算。 |
| VFX-08 Boss entrance 只跑 settle 時長 | **成立** | `boss_entrance` phases 是 `entrance` + `settle`，duration resolver 只特判 anticipation/travel/impact，兩個終端 phase 分攤 620ms settle，忽略 profile 的 anticipation/travel/impact。Arena overlay transition 為 800ms，故可能未完成就卸載。新增 entrance 專屬 duration mapping。 |
| VFX-09 技能黑幕／WebM 生命週期 | **部分成立** | overlay 使用 `z-50 bg-black/70`，video `muted`，而 presenter 的 event 有安全期限，未等待 video `ended` 前可能先卸載。原文所稱 1520ms、22.5% 未重現；`getSkillTierScale` 對未列出的 tier 回傳 1，也支持尺度遺漏疑慮。 |
| VFX-10 音效尾音被截 | **部分成立** | BattleArena 在 event 變 null 時停止 cue，play 新 cue 前也停止先前 cue，架構上是單槽而非混音；因此有截尾風險。實際各音效縮短多少毫秒未在本次量測。 |
| VFX-11 對話永遠取第一句 | **成立** | `getDialogue` 只取 `lines[0]` 並固定 speaker 為 monster；可用 event sequence/隨機但可重現索引輪換，並補勇者對話路徑。 |
| VFX-12 切戰鬥模式缺少進場過場 | **部分成立** | battle event kind 沒有 `battle_start`，可見戰鬥開場事件未建模；但「像設定表單」是體驗評價，不是靜態程式錯誤。需先定義最小進場動畫與可略過／reduced-motion 行為。 |

## 改善路線：比原計畫更安全的拆分

1. **Phase 0 — 重現與資料保全**：先以隔離 fixture 建立可重現測試；確認正式 Supabase schema/RLS/RPC 與 migration 漂移；為同步與測驗狀態建立快照／備份。不得直接在正式帳號執行破壞性驗證。
2. **Phase 1 — 本地副本與明確結果契約**：優先修 P0-01/02/04/08；repository 不可把「跳過雲端」回報成「已成功持久化」，本地唯一副本只有在雲端確認後才可清除；dirty queue 需避免 stale snapshot overwrite。
3. **Phase 2 — 測驗 session 狀態機**：處理 P0-05/06/07 與 P1-01/02/03/04；以 session generation/token 防舊 request 回寫，結算共用 in-flight promise，恢復 index 做 clamp，battle state 依 sessionId 管理。
4. **Phase 3 — 挑戰模式端到端**：獨立於資料修復後驗證真實 participant RLS、題目存取、分數提交、回合轉換與重複提交；建立資料庫整合測試，不把本機 Vite route 測試當成 RLS 證據。
5. **Phase 4 — VFX 時間軸**：優先修 VFX-03/05/06/08/09/10 與 P1-07；以 presenter 完成事件做切題依據，提供 skip/快轉與 reduced-motion；再評估新素材，不先新增昂貴素材或渲染層。
6. **Phase 5 — 整理低風險技術債**：P2/P3 依 bundle 分析、公開 API 使用證據與相容遷移逐項清理；fixtures 先搬移再刪 public assets。

## 建議驗收門檻

- 每項資料安全修復至少涵蓋：雲端成功、雲端錯誤、暫時不可用、離線後重試、同時新增 dirty item、登出／切帳號時舊請求完成。
- Quiz/Battle 整合測試需實際掛載 `useBattleSystem` 與 presenter，覆蓋最後一題連續 Enter、退出與 auto-advance 競態、死亡／擊殺／Boss 換場，以及 chunk resume 保留 HP。
- RLS/RPC 測試須有兩個真實測試身份，證明非參與者被拒、參與者只讀指定 snapshot、錯誤回合不能提交、重複提交不覆寫、回合確實輪轉。
- VFX 驗收記錄事件每階段時間、影片 `ended`/timeout/skip、音效實際播放時間與 desktop/mobile/reduced-motion 錄影；無法量測的數字不要寫成實測結果。
- 完成後維持 `tsc`、Vitest、build、lint；加測試應確認先前缺陷在未修版本會失敗，而非只驗現有 mock 的預期行為。

## 本次未做事項

- 未修程式碼、SQL、正式設定或素材；本文件與文件索引／開發紀錄／Checklist 為本次變更。
- 未更新原報告內容，避免覆蓋工作樹中已有的未提交文件。
- 未勾選現有 OpenSpec 實作 tasks：本任務是核實與報告，不是執行那些修復計畫。
