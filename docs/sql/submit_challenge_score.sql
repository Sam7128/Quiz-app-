-- 挑戰分數提交 RPC 安全函數 (v2 - 同步自 docs/migrations/supabase_challenge_rls_and_rpc_v2.sql)
-- 強制在資料庫端校驗 user_id、行鎖、狀態、回合歸屬、同分重放冪等對帳與防直連 PATCH 授權。

CREATE OR REPLACE FUNCTION public.submit_challenge_score(
    p_challenge_id UUID,
    p_score INT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER -- 使用定義者權限，確保可以更新 challenges 表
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
    -- 1. 取得當前認證的用戶 ID，前端不可信
    v_user_id := auth.uid();
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION '未授權的用戶訪問' USING ERRCODE = '42501';
    END IF;

    -- 2. 安全分數邊界校驗 (p_score 一律代表答對題數整數 0..10000)
    IF p_score IS NULL OR p_score < 0 OR p_score > 10000 THEN
        RAISE EXCEPTION '分數超出合理限制範圍' USING ERRCODE = '22003';
    END IF;

    -- 3. 獲取挑戰資訊並加上行級鎖，防止並發競態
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

    -- 4. 強制檢查當前用戶是否為該挑戰的參與者 (BOLA 防禦)
    IF v_user_id <> v_challenger_id AND v_user_id <> v_opponent_id THEN
        RAISE EXCEPTION '無權訪問或更新此挑戰分數' USING ERRCODE = '42501';
    END IF;

    -- 5. 同分重放冪等對帳／異分拒收
    v_existing_score := CASE
        WHEN v_user_id = v_challenger_id THEN v_challenger_score
        ELSE v_opponent_score
    END;

    IF v_existing_score IS NOT NULL THEN
        IF v_existing_score = p_score THEN
            RETURN;
        END IF;
        RAISE EXCEPTION '該挑戰分數已提交，不可修改為不同分數' USING ERRCODE = '22023';
    END IF;

    -- 6. 驗證挑戰狀態與當前回合持有者
    IF v_status <> 'active' THEN
        RAISE EXCEPTION '挑戰狀態必須為 active 才可提交分數' USING ERRCODE = '22023';
    END IF;

    IF v_current_turn IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION '目前尚未輪到您的回合' USING ERRCODE = '42501';
    END IF;

    -- 7. 啟用交易層級觸發器白名單並更新分數、回合與勝負
    PERFORM set_config('app.challenge_rpc_bypass', 'on', true);

    IF v_user_id = v_challenger_id THEN
        UPDATE public.challenges
        SET challenger_score = p_score,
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
                        ELSE NULL -- 平手
                    END
                ELSE winner_id
            END,
            updated_at = NOW()
        WHERE id = p_challenge_id;
    ELSE
        UPDATE public.challenges
        SET opponent_score = p_score,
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
                        ELSE NULL -- 平手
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
