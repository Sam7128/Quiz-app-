# Delta Spec: Social Service Layer

## ADDED Requirements

### Requirement: UI components delegate auth, settings, sync, and graph storage operations to Contexts and Domain Hooks
UI components (`Login.tsx`, `ChallengeModal.tsx`, `AppSessionContainer.tsx`, `QuizCard.tsx`, and `KnowledgeGraphWorkspace.tsx`) SHALL NOT directly call `supabase.auth`, `localStorage`, or raw `storage`/`cloudStorage` functions, and SHALL delegate through `AuthContext`, `useChallenges` (via `Social` props for `ChallengeModal`), `useCloudSessionSync`, `useUserSettings`, `useBankManager`, and `graphStorage` helpers.

#### Scenario: Login.tsx authenticates through AuthContext
- **WHEN** a user signs in or signs up in `Login.tsx`
- **THEN** `Login.tsx` SHALL call `signInWithPassword` or `signUp` exposed by `AuthContext`
- **AND** `Login.tsx` SHALL NOT import `supabase` directly

#### Scenario: ChallengeModal.tsx delegates through Social props and handles null result
- **WHEN** `ChallengeModal.tsx` displays friends or sends a challenge
- **THEN** it SHALL receive `friends` and `onCreateChallenge` from `Social.tsx` (backed by the single `useChallenges` instance) rather than importing `sendChallenge` or `getFriendsAndInbox` directly, filter out self-challenges, and disable zero-question banks
- **AND** when challenge creation returns `null` or fails, it SHALL display an error toast to the user

#### Scenario: AppSessionContainer and QuizCard use domain hooks for sync, settings, and nuke
- **WHEN** `AppSessionContainer.tsx` runs login cloud sync, toggles game mode, or performs system nuke, or `QuizCard.tsx` reads user settings
- **THEN** they SHALL delegate via `useCloudSessionSync`, `useUserSettings`, and `useBankManager`/repository instead of importing `services/cloudStorage` or `services/storage` directly

### Requirement: KnowledgeGraphWorkspace delegates raw backup/clear to graphStorage and delays Blob URL revocation
`KnowledgeGraphWorkspace.tsx` SHALL use `services/graphStorage.ts` helpers (backed by `STORAGE_KEYS.GRAPHS`) for raw JSON backup export and storage reset, and SHALL delay `URL.revokeObjectURL` by `1000ms` tracking all scheduled timers in a `Set` with unmount `clearTimeout` cleanup.

#### Scenario: Fatal error backup download revokes Blob URL after 1000ms without timer leaks
- **WHEN** a user triggers the raw backup export repeatedly in `KnowledgeGraphWorkspace.tsx` and unmounts the component
- **THEN** the workspace SHALL read raw data via `graphStorage` helper (not `localStorage.getItem`)
- **AND** each `URL.revokeObjectURL(url)` SHALL be scheduled via `setTimeout(..., 1000)` tracked in a `Set` and all pending timers SHALL be cleared on component unmount
