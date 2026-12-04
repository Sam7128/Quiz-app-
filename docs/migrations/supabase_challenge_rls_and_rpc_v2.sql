-- ============================================================================
-- Challenge RLS Hardening, Direct PATCH Guard Trigger & submit_challenge_score v2
-- Change: challenge-closure-and-test-hygiene (D1 / [P0-03])
--
-- IMPORTANT / STAGING VERIFICATION REMINDER:
--   1. Never assume historical repo migrations match live Supabase schema.
--   2. Run the Pre-flight Snapshot queries below in Supabase SQL Editor BEFORE
--      applying this migration, and save the output for rollback binding.
--   3. After applying to staging, verify with:
--      node scripts/verifyChallengeRlsRpc.mjs --require-staging
-- ============================================================================

-- ============================================================================
-- SECTION 0: Pre-flight Read-Only Inspection & Live Snapshot
-- (Run these SELECTs first and archive the results before executing DDL)
-- ============================================================================
/*
-- 0.1 Snapshot live submit_challenge_score definition
SELECT pg_get_functiondef('public.submit_challenge_score(uuid,integer)'::regprocedure);

-- 0.2 Snapshot live RLS policies on challenges, banks, questions
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('challenges', 'banks', 'questions')
ORDER BY tablename, policyname;

-- 0.3 Snapshot routine EXECUTE grants
SELECT grantee, privilege_type, routine_schema, routine_name
FROM information_schema.role_routine_grants
WHERE routine_schema = 'public'
  AND routine_name = 'submit_challenge_score';

-- 0.4 Verify challenges.status data type & score nullability
SELECT column_name, data_type, udt_name, character_maximum_length, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'challenges'
  AND column_name IN ('status', 'challenger_score', 'opponent_score', 'current_turn', 'winner_id');

-- 0.5 Check for any legacy self-challenge dirty rows before adding CHECK constraint
SELECT id, challenger_id, opponent_id, status, created_at
FROM public.challenges
WHERE challenger_id = opponent_id;
*/

-- ============================================================================
-- SECTION 0.5: Idempotent Schema Column Alignment & Score Nullable Guard
-- ============================================================================

ALTER TABLE public.challenges
  ADD COLUMN IF NOT EXISTS current_turn UUID REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS winner_id UUID REFERENCES public.profiles(id),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL;

ALTER TABLE public.challenges
  ALTER COLUMN challenger_score DROP DEFAULT,
  ALTER COLUMN opponent_score DROP DEFAULT;

UPDATE public.challenges
SET challenger_score = NULL
WHERE status IN ('pending', 'active') AND challenger_score = 0;

UPDATE public.challenges
SET opponent_score = NULL
WHERE status IN ('pending', 'active') AND opponent_score = 0;

ALTER TABLE public.challenges
  DROP CONSTRAINT IF EXISTS challenges_status_check;

UPDATE public.challenges SET status = 'active' WHERE status = 'accepted';
UPDATE public.challenges SET status = 'cancelled' WHERE status = 'declined';

ALTER TABLE public.challenges
  ADD CONSTRAINT challenges_status_check
  CHECK (status IN ('pending', 'active', 'completed', 'cancelled'));

-- ============================================================================
-- SECTION 1: Composite Index & Participant Read-Only SELECT RLS Policies
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_challenges_bank_status
  ON public.challenges(bank_id, status);

DROP POLICY IF EXISTS "Challenge participants can view challenge banks" ON public.banks;
CREATE POLICY "Challenge participants can view challenge banks"
  ON public.banks
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.challenges c
      WHERE c.bank_id = banks.id
        AND c.challenger_id = banks.user_id
        AND c.status IN ('pending', 'active', 'completed')
        AND (c.challenger_id = auth.uid() OR c.opponent_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS "Challenge participants can view challenge questions" ON public.questions;
CREATE POLICY "Challenge participants can view challenge questions"
  ON public.questions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.challenges c
      JOIN public.banks b ON b.id = c.bank_id
      WHERE b.id = questions.bank_id
        AND c.challenger_id = b.user_id
        AND c.status IN ('pending', 'active', 'completed')
        AND (c.challenger_id = auth.uid() OR c.opponent_id = auth.uid())
    )
  );

-- ============================================================================
-- SECTION 2: Distinct Participants Constraint & Direct PATCH Guard Trigger
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_challenges_distinct_participants'
      AND conrelid = 'public.challenges'::regclass
  ) THEN
    ALTER TABLE public.challenges
      ADD CONSTRAINT chk_challenges_distinct_participants
      CHECK (challenger_id <> opponent_id);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.guard_challenges_direct_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('app.challenge_rpc_bypass', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF NEW.status IS DISTINCT FROM 'pending'
      OR NEW.challenger_score IS NOT NULL
      OR NEW.opponent_score IS NOT NULL
      OR NEW.winner_id IS NOT NULL
      OR NEW.current_turn IS DISTINCT FROM NEW.opponent_id
    THEN
      RAISE EXCEPTION '建立挑戰時僅允許 pending 狀態、空成績與對手先手'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_challenges_direct_insert ON public.challenges;
CREATE TRIGGER trg_guard_challenges_direct_insert
  BEFORE INSERT ON public.challenges
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_challenges_direct_insert();

CREATE OR REPLACE FUNCTION public.guard_challenges_direct_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Allow trusted SECURITY DEFINER RPCs that explicitly enable the transaction-local bypass
  IF current_setting('app.challenge_rpc_bypass', true) = 'on' THEN
    RETURN NEW;
  END IF;

  -- Block authenticated client REST PATCH attempts on protected score/turn/result/identity fields
  -- and enforce strict state-machine transitions for acceptChallenge / cancelChallenge.
  IF auth.uid() IS NOT NULL THEN
    IF NEW.challenger_id IS DISTINCT FROM OLD.challenger_id
      OR NEW.opponent_id IS DISTINCT FROM OLD.opponent_id
      OR NEW.bank_id IS DISTINCT FROM OLD.bank_id
      OR NEW.challenger_score IS DISTINCT FROM OLD.challenger_score
      OR NEW.opponent_score IS DISTINCT FROM OLD.opponent_score
      OR NEW.current_turn IS DISTINCT FROM OLD.current_turn
      OR NEW.winner_id IS DISTINCT FROM OLD.winner_id
    THEN
      RAISE EXCEPTION '不可直接修改挑戰成績、回合或參與者，請透過 submit_challenge_score RPC'
        USING ERRCODE = '42501';
    END IF;

    IF OLD.status IN ('completed', 'cancelled') THEN
      RAISE EXCEPTION '已結束或已取消的挑戰不可再修改'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (
        (OLD.status = 'pending' AND NEW.status = 'active' AND auth.uid() = OLD.opponent_id)
        OR (
          OLD.status IN ('pending', 'active')
          AND NEW.status = 'cancelled'
          AND (auth.uid() = OLD.challenger_id OR auth.uid() = OLD.opponent_id)
        )
      ) THEN
        RAISE EXCEPTION '不合法的挑戰狀態轉換或無權執行此狀態變更'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_challenges_direct_update ON public.challenges;
CREATE TRIGGER trg_guard_challenges_direct_update
  BEFORE UPDATE ON public.challenges
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_challenges_direct_update();

-- ============================================================================
-- SECTION 3: Hardened submit_challenge_score RPC (Idempotent Replay + FOR UPDATE)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.submit_challenge_score(
  p_challenge_id UUID,
  p_score INT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_challenger_id UUID;
  v_opponent_id UUID;
  v_status VARCHAR(20);
  v_current_turn UUID;
  v_challenger_score INT;
  v_opponent_score INT;
  v_existing_score INT;
BEGIN
  -- 1. Verify authenticated caller
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION '未授權的用戶訪問' USING ERRCODE = '42501';
  END IF;

  -- 2. Validate score semantics (integer count of correct answers: 0..10000)
  IF p_score IS NULL OR p_score < 0 OR p_score > 10000 THEN
    RAISE EXCEPTION '分數超出合理限制範圍' USING ERRCODE = '22003';
  END IF;

  -- 3. Acquire row-level lock to serialize concurrent turn submissions
  SELECT
    challenger_id,
    opponent_id,
    status,
    current_turn,
    challenger_score,
    opponent_score
  INTO
    v_challenger_id,
    v_opponent_id,
    v_status,
    v_current_turn,
    v_challenger_score,
    v_opponent_score
  FROM public.challenges
  WHERE id = p_challenge_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION '挑戰不存在' USING ERRCODE = 'P0002';
  END IF;

  -- 4. BOLA / Participant check
  IF v_user_id <> v_challenger_id AND v_user_id <> v_opponent_id THEN
    RAISE EXCEPTION '無權訪問或更新此挑戰分數' USING ERRCODE = '42501';
  END IF;

  -- 5. Idempotent same-score replay reconciliation / reject conflicting overwrite
  v_existing_score := CASE
    WHEN v_user_id = v_challenger_id THEN v_challenger_score
    ELSE v_opponent_score
  END;

  IF v_existing_score IS NOT NULL THEN
    IF v_existing_score = p_score THEN
      -- Replay of an already-committed submission (e.g. dropped network response)
      RETURN;
    END IF;
    RAISE EXCEPTION '該挑戰分數已提交，不可修改為不同分數' USING ERRCODE = '22023';
  END IF;

  -- 6. Active status & turn ownership checks
  IF v_status <> 'active' THEN
    RAISE EXCEPTION '挑戰狀態必須為 active 才可提交分數' USING ERRCODE = '22023';
  END IF;

  IF v_current_turn IS DISTINCT FROM v_user_id THEN
    RAISE EXCEPTION '目前尚未輪到您的回合' USING ERRCODE = '42501';
  END IF;

  -- 7. Authorize update through trigger bypass and persist score/turn/winner
  PERFORM set_config('app.challenge_rpc_bypass', 'on', true);

  IF v_user_id = v_challenger_id THEN
    UPDATE public.challenges
    SET
      challenger_score = p_score,
      status = CASE
        WHEN v_opponent_score IS NOT NULL THEN 'completed'
        ELSE 'active'
      END,
      current_turn = CASE
        WHEN v_opponent_score IS NOT NULL THEN NULL
        ELSE v_opponent_id
      END,
      winner_id = CASE
        WHEN v_opponent_score IS NOT NULL THEN
          CASE
            WHEN p_score > v_opponent_score THEN v_challenger_id
            WHEN v_opponent_score > p_score THEN v_opponent_id
            ELSE NULL
          END
        ELSE winner_id
      END,
      updated_at = NOW()
    WHERE id = p_challenge_id;
  ELSE
    UPDATE public.challenges
    SET
      opponent_score = p_score,
      status = CASE
        WHEN v_challenger_score IS NOT NULL THEN 'completed'
        ELSE 'active'
      END,
      current_turn = CASE
        WHEN v_challenger_score IS NOT NULL THEN NULL
        ELSE v_challenger_id
      END,
      winner_id = CASE
        WHEN v_challenger_score IS NOT NULL THEN
          CASE
            WHEN v_challenger_score > p_score THEN v_challenger_id
            WHEN p_score > v_challenger_score THEN v_opponent_id
            ELSE NULL
          END
        ELSE winner_id
      END,
      updated_at = NOW()
    WHERE id = p_challenge_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_challenge_score(UUID, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_challenge_score(UUID, INT) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- SECTION 4: ROLLBACK SQL (Bound to Pre-flight Live Snapshot)
-- ============================================================================
/*
-- Step R1: Drop direct-INSERT/PATCH guard triggers and functions
DROP TRIGGER IF EXISTS trg_guard_challenges_direct_insert ON public.challenges;
DROP FUNCTION IF EXISTS public.guard_challenges_direct_insert();
DROP TRIGGER IF EXISTS trg_guard_challenges_direct_update ON public.challenges;
DROP FUNCTION IF EXISTS public.guard_challenges_direct_update();

-- Step R2: Drop distinct participants constraint & composite index
ALTER TABLE public.challenges DROP CONSTRAINT IF EXISTS chk_challenges_distinct_participants;
DROP INDEX IF EXISTS public.idx_challenges_bank_status;

-- Step R3: Drop participant read-only RLS policies
DROP POLICY IF EXISTS "Challenge participants can view challenge banks" ON public.banks;
DROP POLICY IF EXISTS "Challenge participants can view challenge questions" ON public.questions;

-- Step R4: Restore previous submit_challenge_score definition & grants captured
-- in Pre-flight Section 0.1 and 0.3 (paste the exact live pg_get_functiondef output
-- and GRANT/REVOKE statements from your pre-flight snapshot here before running).
*/
