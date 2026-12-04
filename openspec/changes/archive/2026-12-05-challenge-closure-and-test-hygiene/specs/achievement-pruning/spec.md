# Delta Spec: Achievement Pruning

## MODIFIED Requirements

### Requirement: ACHIEVEMENTS array preserved for future expansion
`constants/achievements.ts` 中的 `ACHIEVEMENTS` 陣列 SHALL 正式精簡至僅保留已由 `useAchievementTracker` 實作追蹤的 4 個核心成就（`perfect_score`、`first_question`、`night_owl`、`early_bird`），移除其餘 21 個未實作的死成就定義；`IMPLEMENTED_ACHIEVEMENT_IDS` 與 UI 元件（`AchievementsCard` 與 `AchievementsModal`）的白名單過濾機制 SHALL 繼續保留，以安全過濾使用者 `localStorage` 中可能殘留的舊版或無效成就 ID。

#### Scenario: ACHIEVEMENTS array contains only implemented achievements
- **WHEN** 開發者在 `constants/achievements.ts` 中查看 `ACHIEVEMENTS` 陣列
- **THEN** 陣列長度 SHALL 為 `4`，且每個項目 ID 皆存在於 `IMPLEMENTED_ACHIEVEMENT_IDS` 與 `TRACKED_ACHIEVEMENT_IDS`
- **AND** `src/__tests__/achievementPruning.test.tsx` SHALL 透過在 `localStorage` 播種含過時／無效 ID（如 `'ten_questions'`、`'first_boss_kill'`）的資料，驗證 UI 僅計數並顯示 4 個合法成就而不崩潰
