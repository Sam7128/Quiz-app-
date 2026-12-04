# Delta Spec: Test Infrastructure

## ADDED Requirements

### Requirement: Security E2E tests execute real assertions and skip explicitly when Supabase env is absent
`e2e/security_audit.spec.ts` and `e2e/security_hardening.spec.ts` SHALL NOT assert fake-green outcomes against the local Vite dev server or conditionally skip assertions via `if (await locator.isVisible())`. Real Supabase REST/RLS tests SHALL read `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` and call `test.skip` explicitly when absent.

#### Scenario: Security audit E2E never passes against Vite index.html fallback
- **WHEN** `e2e/security_audit.spec.ts` runs without `VITE_SUPABASE_URL` or `VITE_SUPABASE_ANON_KEY`
- **THEN** the Supabase REST RLS test cases SHALL explicitly skip via `test.skip` instead of passing on Vite's HTML fallback

#### Scenario: Security hardening Test 2 exercises challenge submission path without hardcoded project ref
- **WHEN** `e2e/security_hardening.spec.ts` Test 2 intercepts `**/auth/v1/user`, `**/rest/v1/challenges*`, `**/rest/v1/banks*`, `**/rest/v1/questions*`, `**/rest/v1/profiles*`, and `**/rpc/submit_challenge_score` with HTTP 500
- **THEN** the test SHALL drive a challenge quiz to completion without hardcoded project-ref storage keys, verify the RPC request was issued, verify zero `from('challenges').update` fallback requests, and verify an error/retry UI state is shown

#### Scenario: Security hardening retains Test 3 Battle V2 signature check and adds Test 5 UserSettings sanitization
- **WHEN** `e2e/security_hardening.spec.ts` runs
- **THEN** Test 3 SHALL remain the Battle V2 signed-state reload race check
- **AND** Test 5 SHALL validate sanitization of invalid `UserSettings` fields (`autoAdvanceOnCorrect`, `restBreakInterval`)

### Requirement: Dual-identity Supabase RLS and RPC verification gate
A standalone verification script (`scripts/verifyChallengeRlsRpc.mjs`) SHALL verify against staging Supabase using real challenger, opponent, and non-participant credentials that opponent bank/question reads succeed, non-participant reads are blocked, direct `PATCH /rest/v1/challenges` mutations on protected fields (`challenger_score`, `opponent_score`, `winner_id`, `current_turn`, `status='completed'`) are denied (`403`/`42501`) with unchanged rows, score boundaries (`0`, `10000` accepted; `-1`, `10001` rejected) are enforced, and `submit_challenge_score` enforces turn rotation, idempotent same-score replay, different-score duplicate rejection, and completion. In Staging/Release CI (`--require-staging`), missing credentials or skipped identities SHALL fail with a non-zero exit code.

#### Scenario: Dual-identity verification checks three roles, direct PATCH denial, boundaries, and replay
- **WHEN** `scripts/verifyChallengeRlsRpc.mjs --require-staging` executes with staging credentials
- **THEN** it SHALL verify challenger, opponent, and non-participant RLS boundaries, direct `PATCH` denial, `0`/`10000`/`-1`/`10001` score boundaries, and full two-turn RPC completion with idempotent same-score replay
- **AND** if staging credentials are missing under `--require-staging`, the script SHALL exit non-zero

### Requirement: Unit and E2E battle/social tests are non-vacuous and free of stale V1 keys
`src/__tests__/useBattleSystem.test.ts` SHALL assert real skill trigger/non-trigger events and seed non-zero state before `startBattle()` reset assertions; `e2e/battle-flow.spec.ts` SHALL clear `mindspark_battle_state_v2_sig`; `autoAdvance.test.tsx` and `quizAudio.test.tsx` SHALL remove stale V1 `error: undefined` mock fields; and `social.smoke.test.ts` RPC mock SHALL simulate `current_turn` rotation and `status = 'active'`.

#### Scenario: Battle system unit tests verify skill events and seeded resets
- **WHEN** `src/__tests__/useBattleSystem.test.ts` runs
- **THEN** the 5-streak test SHALL assert a skill trigger event, the 6-streak test SHALL assert no skill trigger event, and mid-chunk `startBattle()` tests SHALL seed non-zero `streak` and `questionsAnswered` before resetting
