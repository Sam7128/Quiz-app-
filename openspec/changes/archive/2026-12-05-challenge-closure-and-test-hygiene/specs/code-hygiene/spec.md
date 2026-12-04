# Delta Spec: Code Hygiene

## ADDED Requirements

### Requirement: Expired Knowledge Graph V2 dual-writes removed while preserving legacy read migration
`NodeEditPanel.tsx`, `useGraphStorage.ts`, `GraphEditor.tsx`, `GraphToolbar.tsx`, `ConceptNode.tsx`, `StickyNoteNode.tsx`, `graphUtils.ts`, and `types/graphTypes.ts` (including `DEFAULT_VIEW_STATE.bgOpacity`) SHALL stop dual-writing `fontWeight` and `viewState.bgOpacity` / node `bgOpacity`, while `services/graphStorage.ts` SHALL perform one-way legacy read migration from `fontWeight` to `bold` and `rawViewState.bgOpacity` to `backgroundOpacity`, omit `bgOpacity` and `fontWeight` from `normalizeViewState`/`normalizeGraphNode` outputs, and set `migrated: true` when legacy fields are detected.

#### Scenario: Legacy graph document migrates on load without re-emitting deprecated fields
- **WHEN** `services/graphStorage.ts` loads a legacy V2 graph containing `fontWeight: 'bold'` and `viewState.bgOpacity: 'opaque'`
- **THEN** the normalized graph SHALL have `migrated === true`, `node.data.bold === true`, `doc.backgroundOpacity === 'solid'`, `node.data.fontWeight === undefined`, and `doc.viewState.bgOpacity === undefined`
- **AND** subsequent serialized saves in `localStorage` SHALL NOT contain `fontWeight` or `viewState.bgOpacity`

### Requirement: Graduated betaFeatures flag, Knip-missed orphans, dead tokens, and orphan assets removed
The codebase SHALL remove `UserSettings.betaFeatures`, `AppHeader.getNavItems` wrapper, `betaFeatureToggle.test.ts`, the 6 Knip-missed orphan functions (`translateGraphWarning`, `renameNoteKey`, `resetClassicNodeColors`, `mergeImportedQuestions`, `analyzeImportQuestions`, `getGraphById`) along with their orphan test cases, the 11 unused `GraphErrorCode` aliases, `STORAGE_KEYS.SOUND_SETTINGS`, the 4 unused CSS `@theme` tokens in `index.css`, `src/__tests__/setup.test.ts`, `public/generated-monster-demo.svg`, and `public/sounds/attack_fireball.mp3`, and SHALL relocate `public/battle/hero.png` to `e2e/fixtures/hero.png`.

#### Scenario: Fixture relocation keeps E2E and asset validation green
- **WHEN** `public/battle/hero.png` is moved to `e2e/fixtures/hero.png` and `e2e/knowledge-graph.spec.ts` + `scripts/validateBattleAssets.ts` are updated
- **THEN** `public/` SHALL contain zero orphan assets and `npx tsx scripts/validateBattleAssets.ts` SHALL pass without `hero.png` ignore entries
