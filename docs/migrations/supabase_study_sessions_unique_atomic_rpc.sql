-- Study Sessions Unique Constraint & Atomic Upsert RPC Migration
-- Change: p0-data-sync-and-session-hardening (D5 / [P1-09])
-- NOTE: Requires isolated/disposable PostgreSQL verification before production apply.

-- 1. Merge existing duplicate (user_id, session_date) rows before adding UNIQUE constraint
WITH aggregated AS (
  SELECT
    MIN(id::text)::uuid AS keep_id,
    user_id,
    session_date,
    SUM(GREATEST(0, questions_answered)) AS total_questions,
    SUM(GREATEST(0, correct_count)) AS total_correct,
    SUM(GREATEST(0, duration_seconds)) AS total_duration
  FROM public.study_sessions
  GROUP BY user_id, session_date
  HAVING COUNT(*) > 1
),
updated_canonical AS (
  UPDATE public.study_sessions AS target
  SET
    questions_answered = agg.total_questions,
    correct_count = LEAST(agg.total_questions, agg.total_correct),
    duration_seconds = agg.total_duration
  FROM aggregated AS agg
  WHERE target.id = agg.keep_id
  RETURNING target.id
)
DELETE FROM public.study_sessions AS target
USING aggregated AS agg
WHERE target.user_id = agg.user_id
  AND target.session_date = agg.session_date
  AND target.id <> agg.keep_id;

-- 2. Add idempotent UNIQUE constraint on (user_id, session_date)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'uq_study_sessions_user_date'
      AND conrelid = 'public.study_sessions'::regclass
  ) THEN
    ALTER TABLE public.study_sessions
      ADD CONSTRAINT uq_study_sessions_user_date UNIQUE (user_id, session_date);
  END IF;
END
$$;

-- 3. Atomic additive RPC writing to real online column `duration_seconds`
CREATE OR REPLACE FUNCTION public.record_study_session_atomic(
  p_session_date date,
  p_questions_answered integer,
  p_correct_count integer,
  p_session_duration integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_questions integer;
  v_correct integer;
  v_duration integer;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  v_questions := GREATEST(0, COALESCE(p_questions_answered, 0));
  v_correct := LEAST(v_questions, GREATEST(0, COALESCE(p_correct_count, 0)));
  v_duration := LEAST(14400, GREATEST(0, COALESCE(p_session_duration, 0)));

  INSERT INTO public.study_sessions (
    user_id,
    session_date,
    questions_answered,
    correct_count,
    duration_seconds
  )
  VALUES (
    v_user_id,
    p_session_date,
    v_questions,
    v_correct,
    v_duration
  )
  ON CONFLICT (user_id, session_date)
  DO UPDATE SET
    questions_answered = public.study_sessions.questions_answered + EXCLUDED.questions_answered,
    correct_count = public.study_sessions.correct_count + EXCLUDED.correct_count,
    duration_seconds = public.study_sessions.duration_seconds + EXCLUDED.duration_seconds;
END;
$$;

GRANT EXECUTE ON FUNCTION public.record_study_session_atomic(date, integer, integer, integer) TO authenticated;

-- ============================================================================
-- ROLLBACK SQL (Executable manually if reverting this migration)
-- ============================================================================
-- REVOKE EXECUTE ON FUNCTION public.record_study_session_atomic(date, integer, integer, integer) FROM authenticated;
-- DROP FUNCTION IF EXISTS public.record_study_session_atomic(date, integer, integer, integer);
-- ALTER TABLE public.study_sessions DROP CONSTRAINT IF EXISTS uq_study_sessions_user_date;
