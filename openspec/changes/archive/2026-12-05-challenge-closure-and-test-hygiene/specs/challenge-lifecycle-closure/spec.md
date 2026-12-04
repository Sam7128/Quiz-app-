# Delta Spec: Challenge Lifecycle Closure

## ADDED Requirements

### Requirement: Challenge score RPC enforces active status, turn ownership, idempotent same-score replay, and turn rotation
`public.submit_challenge_score(p_challenge_id UUID, p_score INT)` SHALL acquire a `FOR UPDATE` row lock on `public.challenges`, treat `p_score` strictly as the integer count of correct answers (`0 <= p_score <= 10000`), verify `status = 'active'` and `current_turn = auth.uid()`, treat an already-submitted identical score (`stored_score = p_score`) by the same participant as an idempotent success without mutating the row, reject a different-score overwrite (`stored_score <> p_score`), update `current_turn` to the other participant when only one score is present, and set `status = 'completed'`, `current_turn = NULL`, and `winner_id` (or `NULL` on tie) when both scores are present without using any invalid `::challenge_status` type cast.

#### Scenario: First participant submits score and turn rotates to the other participant
- **WHEN** a challenge has `status = 'active'`, `current_turn = opponent_id`, `challenger_score IS NULL`, and `opponent_score IS NULL`
- **AND** the opponent calls `submit_challenge_score(challenge_id, 8)` (8 correct answers)
- **THEN** `opponent_score` SHALL be set to `8`
- **AND** `current_turn` SHALL rotate to `challenger_id`
- **AND** `status` SHALL remain `'active'`

#### Scenario: Second participant submits score and challenge completes
- **WHEN** a challenge has `status = 'active'`, `current_turn = challenger_id`, and `opponent_score = 8`
- **AND** the challenger calls `submit_challenge_score(challenge_id, 9)` (9 correct answers)
- **THEN** `challenger_score` SHALL be set to `9`
- **AND** `status` SHALL transition to `'completed'` (as `varchar(20)`, without `::challenge_status` cast)
- **AND** `current_turn` SHALL be set to `NULL`
- **AND** `winner_id` SHALL be set to `challenger_id` (or `NULL` if scores are equal)

#### Scenario: Idempotent same-score replay succeeds while different-score or out-of-turn submission is rejected
- **WHEN** a participant calls `submit_challenge_score` after their score was already committed with the same `p_score` (e.g. due to dropped network response)
- **THEN** the RPC SHALL succeed idempotently without modifying the row or rotating `current_turn`
- **AND WHEN** a participant calls `submit_challenge_score` with a different score after submission, while `status <> 'active'`, or while `current_turn <> auth.uid()`
- **THEN** the RPC SHALL raise an explicit PostgreSQL exception (`42501` or `22023`) and SHALL NOT modify the row

### Requirement: Challenge participants have read-only access to challenge bank metadata and questions
`public.banks` and `public.questions` SHALL define `SELECT` RLS policies permitting authenticated participants (`challenger_id = auth.uid()` or `opponent_id = auth.uid()`) of a `pending`, `active`, or `completed` challenge to read the referenced `bank_id` row and its associated `questions` rows, while non-participants remain blocked.

#### Scenario: Opponent reads challenge bank title and questions
- **WHEN** an authenticated opponent queries `banks` or `questions` for a `bank_id` referenced by an `active` or `pending` challenge where `opponent_id = auth.uid()`
- **THEN** Supabase RLS SHALL return the challenge bank metadata (never `'未知'`) and its questions

#### Scenario: Non-participant is blocked from reading another user's bank or questions
- **WHEN** an authenticated user who is neither the owner nor a challenge participant queries that `banks` or `questions` row
- **THEN** Supabase RLS SHALL return zero rows

### Requirement: Frontend settles challenge scores end-to-end with concurrency guards, error isolation, reload recovery, and zero fake-UUID entrypoints
`useQuizEngine` and `AppSessionContainer` SHALL share a single `useChallenges` instance, invoke `submitChallengeScore(challengeId, score)` via isolated `try/catch` blocks when a quiz with `mode === 'challenge'` and a valid `challengeId` finishes (normalizing rejected promises and `false` returns into `'failed'` status without blocking on study-stats failures), guard submissions with `inFlightChallengeSubmitRef` and `quizSessionId` checks, display submission status (`submitting`, `submitted`, `failed`) with a retry action in `QuizResult`, warn before navigating away while unsubmitted, and SHALL NOT expose any fake-UUID `startQuizByBank(..., 'challenge')` entrypoint, self-challenge (`opponentId === user.id`), or zero-question bank challenge creation.

#### Scenario: Challenge completion submits score, isolates failures, and supports idempotent retry
- **WHEN** a user finishes a challenge quiz (`mode === 'challenge'`, valid `challengeId`) and `submitChallengeScore` rejects or returns `false`
- **THEN** `useQuizEngine` SHALL catch the rejection (zero unhandled rejections) and transition `challengeSubmitStatus` to `'failed'`
- **AND** `QuizResult` SHALL display the failure state and a retry button
- **AND** clicking retry SHALL re-invoke `submitChallengeScore(challengeId, score)` at most once while in-flight without duplicating `recordStudySession` or streak updates

#### Scenario: Fake-UUID challenge mode is removed from startQuizByBank
- **WHEN** inspecting `startQuizByBank` in `AppSessionContainer.tsx`, `AppContent.tsx`, and `contexts/QuizContext.tsx`
- **THEN** `startQuizByBank` SHALL only accept `(bankId: string) => Promise<void>` and SHALL NOT construct a synthetic `crypto.randomUUID()` `challengeId`

### Requirement: Challenge context and finished unsubmitted results survive page reload, and perspective UI labels match scores
`SavedQuizProgress` SHALL persist `challengeId?: string`, `isFinished?: boolean`, and `challengeSubmitStatus` across `saveQuizSession` and `restoreSession`; challenge sessions SHALL NOT call `clearQuizSession()` upon `isFinished === true` until `challengeSubmitStatus === 'submitted'`, restoring directly into `QuizResult` retry state on reload without re-settling study stats; `ChallengeList` SHALL label the left score column `'你'` (current user's score) and the right score column as the opponent's name/label (`opponentName || '對手'`); and the single `useChallenges` instance SHALL count `pendingCount` only for challenges where `status === 'pending' && opponentId === currentUserId`.

#### Scenario: Reloading after failed challenge submission restores QuizResult retry state
- **WHEN** a user finishes a challenge quiz, score submission fails, and the user reloads the page
- **THEN** `restoreSession` SHALL restore `mode === 'challenge'`, `challengeId`, `isFinished === true`, and `score` directly to `QuizResult` for retry without duplicating `recordStudySession`
- **AND** `clearQuizSession()` SHALL execute only after `challengeSubmitStatus === 'submitted'`

#### Scenario: Opponent views completed challenge scores and pending badge
- **WHEN** an opponent views a completed challenge in `ChallengeList`
- **THEN** the left column labeled `'你'` SHALL display `opponentScore` and the right column SHALL display `challengerScore`
- **AND** challenges initiated by the current user (`challengerId === currentUserId`) in `'pending'` status SHALL NOT increment `pendingCount`
