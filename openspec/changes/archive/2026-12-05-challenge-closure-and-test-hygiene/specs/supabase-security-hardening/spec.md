# Delta Spec: Supabase Security Hardening

## MODIFIED Requirements

### Requirement: Challenge score determination via server-side RPC
聯賽分數提交 SHALL 強制使用 Supabase RPC 函數 `submit_challenge_score(p_challenge_id, p_score)` 來提交分數並由後端判定勝負。不允許 any 前端 fallback 判定，以防止繞過安全機制。
- **後端安全要求**：
  - **IDOR 防禦**：RPC 必須驗證呼叫者身份（`auth.uid()`），僅允許該挑戰的參與者（`challenger_id` 或 `opponent_id`）且為當前回合持有者（`current_turn = auth.uid()`）提交分數。
  - **防直連 PATCH 保護鎖（`BEFORE UPDATE` Trigger）**：`public.challenges` SHALL 建立 `guard_challenges_direct_update()` trigger，阻擋未經 `SECURITY DEFINER` RPC（`app.challenge_rpc_bypass = 'on'`）之一般角色直接 `PATCH` 修改 `challenger_score`、`opponent_score`、`winner_id`、`current_turn`、`challenger_id`、`opponent_id`、`bank_id` 或將 `status` 設為 `'completed'`，同時保留既有 `acceptChallenge` / `cancelChallenge` 狀態轉換與 `CHECK (challenger_id <> opponent_id)` 約束。
  - **行鎖、同分重放冪等對帳與防重覆守衛**：RPC 必須使用 `SELECT ... FOR UPDATE` 鎖定該挑戰列，驗證 `status = 'active'`；若參與者分數欄已非 `NULL` 且 `stored_score = p_score`，視為同次請求網路遺失重放並冪等成功返回；若 `stored_score <> p_score` 則拋出 `22023` 拒絕覆寫。
  - **回合輪轉與合法狀態型別**：第一方提交後 SHALL 將 `current_turn` 輪轉給另一方；雙方皆提交後 SHALL 將 `status` 更新為 `'completed'`（使用 `varchar(20)` 純文字，嚴禁無效的 `::challenge_status` 轉型）並將 `current_turn` 設為 `NULL`。
  - **數值校驗與語意**：`p_score` 一律代表答對題數整數，RPC 必須進行合理上限校驗（`0 <= p_score <= 10000`），防止送出惡意偽造高分。
  - **題庫與題目唯讀 RLS 與索引**：`public.banks` 與 `public.questions` SHALL 新增挑戰參與者唯讀 `SELECT` RLS policy，允許 `pending` / `active` / `completed` 挑戰的參與者讀取該挑戰指定的 `bank_id` 與其題目，並建立 `idx_challenges_bank_status` 複合索引；所有 DB migration 必先透過 `pg_get_functiondef` / `pg_policies` / `role_routine_grants` 擷取實機快照，並附與實機快照綁定之完整 Rollback SQL 與 staging 雙身份驗證門禁。

#### Scenario: RPC available - submit score
- **WHEN** 用戶提交聯賽分數
- **AND** Supabase RPC `submit_challenge_score` 可用且 `status = 'active'` 及 `current_turn = auth.uid()`
- **THEN** 系統 SHALL 呼叫 RPC 函數傳入 `p_challenge_id` 和 `p_score`
- **AND** 系統 SHALL NOT 在前端計算 `winner_id`
- **AND** 系統 SHALL 依據後端輪轉或結算結果更新 UI

#### Scenario: RPC failure - fail-fast
- **WHEN** 用戶提交聯賽分數
- **AND** Supabase RPC 呼叫失敗（函數不存在、狀態不符或網路錯誤）
- **THEN** 系統 SHALL 拋出明確錯誤並中斷提交操作
- **AND** 系統 SHALL NOT 回退至前端 `from('challenges').update` 判定邏輯
