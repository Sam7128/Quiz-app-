#!/usr/bin/env node
/**
 * Staging / Release 雙真實身份 + 非參與者 Supabase Challenge RLS & RPC 整合驗證腳本
 *
 * 用法：
 *   node scripts/verifyChallengeRlsRpc.mjs
 *   node scripts/verifyChallengeRlsRpc.mjs --require-staging
 *
 * 環境變數：
 *   SUPABASE_URL (或 VITE_SUPABASE_URL)
 *   SUPABASE_ANON_KEY (或 VITE_SUPABASE_ANON_KEY)
 *   SUPABASE_SERVICE_ROLE_KEY (選填；用於清理使用 CHALLENGE_TEST_BANK_ID 時建立的測試挑戰列)
 *   CHALLENGE_TEST_CHALLENGER_EMAIL / CHALLENGE_TEST_CHALLENGER_PASSWORD
 *   CHALLENGE_TEST_OPPONENT_EMAIL   / CHALLENGE_TEST_OPPONENT_PASSWORD
 *   CHALLENGE_TEST_NON_PARTICIPANT_EMAIL / CHALLENGE_TEST_NON_PARTICIPANT_PASSWORD
 *   CHALLENGE_TEST_BANK_ID (選填；未提供時由 Challenger 建立臨時測試題庫並於結束後自動清理)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { createClient } from '@supabase/supabase-js';

const REQUIRE_STAGING = process.argv.includes('--require-staging');

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const CREDENTIALS = {
  challenger: {
    email: process.env.CHALLENGE_TEST_CHALLENGER_EMAIL || '',
    password: process.env.CHALLENGE_TEST_CHALLENGER_PASSWORD || '',
  },
  opponent: {
    email: process.env.CHALLENGE_TEST_OPPONENT_EMAIL || '',
    password: process.env.CHALLENGE_TEST_OPPONENT_PASSWORD || '',
  },
  nonParticipant: {
    email: process.env.CHALLENGE_TEST_NON_PARTICIPANT_EMAIL || '',
    password: process.env.CHALLENGE_TEST_NON_PARTICIPANT_PASSWORD || '',
  },
};

function findMissingEnv() {
  const missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL / VITE_SUPABASE_URL');
  if (!SUPABASE_ANON_KEY) missing.push('SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY');
  for (const [role, cred] of Object.entries(CREDENTIALS)) {
    if (!cred.email) missing.push(`CHALLENGE_TEST_${role.replace(/([A-Z])/g, '_$1').toUpperCase()}_EMAIL`);
    if (!cred.password) missing.push(`CHALLENGE_TEST_${role.replace(/([A-Z])/g, '_$1').toUpperCase()}_PASSWORD`);
  }
  return missing;
}

async function signInRole(roleName, { email, password }) {
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data?.user) {
    throw new Error(`[${roleName}] 登入失敗: ${error?.message || '未知錯誤'}`);
  }
  return { client, user: data.user };
}

async function fetchChallengeRow(client, challengeId) {
  const { data, error } = await client
    .from('challenges')
    .select('id, challenger_id, opponent_id, bank_id, status, challenger_score, opponent_score, current_turn, winner_id')
    .eq('id', challengeId)
    .single();
  if (error) {
    throw new Error(`讀取挑戰列失敗 (${challengeId}): ${error.message}`);
  }
  return data;
}

async function expectDirectPatchRejected(client, roleName, challengeId, payload, expectedSnapshot) {
  const { error } = await client
    .from('challenges')
    .update(payload)
    .eq('id', challengeId);

  assert.ok(error, `[${roleName}] 直連 PATCH ${JSON.stringify(payload)} 應該被拒絕，但卻成功了`);

  const after = await fetchChallengeRow(client, challengeId);
  assert.deepEqual(
    {
      status: after.status,
      challenger_score: after.challenger_score,
      opponent_score: after.opponent_score,
      current_turn: after.current_turn,
      winner_id: after.winner_id,
    },
    expectedSnapshot,
    `[${roleName}] 直連 PATCH 被拒後資料列不應被異動`
  );
}

async function main() {
  const missingEnv = findMissingEnv();
  if (missingEnv.length > 0) {
    const message = `[verifyChallengeRlsRpc] 缺少環境變數: ${missingEnv.join(', ')}`;
    if (REQUIRE_STAGING) {
      console.error(`FAIL (--require-staging): ${message}`);
      process.exit(1);
    }
    console.log(`SKIP (local): ${message}`);
    process.exit(0);
  }

  console.log('[verifyChallengeRlsRpc] 開始三角色登入...');
  const challenger = await signInRole('challenger', CREDENTIALS.challenger);
  const opponent = await signInRole('opponent', CREDENTIALS.opponent);
  const nonParticipant = await signInRole('nonParticipant', CREDENTIALS.nonParticipant);

  assert.notEqual(challenger.user.id, opponent.user.id, 'Challenger 與 Opponent 必須是不同帳號');
  assert.notEqual(challenger.user.id, nonParticipant.user.id, 'Non-Participant 必須是獨立帳號');
  assert.notEqual(opponent.user.id, nonParticipant.user.id, 'Non-Participant 必須是獨立帳號');

  const createdChallengeIds = [];
  let createdBankId = null;

  try {
    // 1. 準備測試題庫與題目
    let targetBankId = process.env.CHALLENGE_TEST_BANK_ID || null;
    if (!targetBankId) {
      const tempBankId = crypto.randomUUID();
      const { error: bankInsertError } = await challenger.client
        .from('banks')
        .insert({
          id: tempBankId,
          user_id: challenger.user.id,
          title: `__rls_verify_bank_${Date.now()}`,
        });
      if (bankInsertError) {
        throw new Error(`建立臨時測試題庫失敗: ${bankInsertError.message}`);
      }
      createdBankId = tempBankId;
      targetBankId = tempBankId;

      const { error: qInsertError } = await challenger.client
        .from('questions')
        .insert({
          id: crypto.randomUUID(),
          bank_id: targetBankId,
          question: 'RLS verification sample question?',
          options: ['A', 'B'],
          answer: 'A',
          type: 'single',
        });
      if (qInsertError) {
        throw new Error(`建立臨時測試題目失敗: ${qInsertError.message}`);
      }
    }

    // 1b. 驗證直連 INSERT 偽造 completed 勝場必須被拒絕
    const { data: forgedChallenge, error: forgedInsertErr } = await challenger.client
      .from('challenges')
      .insert({
        challenger_id: challenger.user.id,
        opponent_id: opponent.user.id,
        bank_id: targetBankId,
        status: 'completed',
        challenger_score: 100,
        opponent_score: 0,
        winner_id: challenger.user.id,
        current_turn: null,
      })
      .select('id')
      .maybeSingle();
    if (forgedChallenge?.id) {
      createdChallengeIds.push(forgedChallenge.id);
    }
    assert.ok(forgedInsertErr, '直連 INSERT 偽造 completed 勝局應被拒絕');

    // 2. Challenger 建立挑戰（pending, current_turn = opponent 對齊生產契約）
    const { data: challenge1, error: c1Err } = await challenger.client
      .from('challenges')
      .insert({
        challenger_id: challenger.user.id,
        opponent_id: opponent.user.id,
        bank_id: targetBankId,
        status: 'pending',
        current_turn: opponent.user.id,
      })
      .select()
      .single();
    assert.ifError(c1Err);
    assert.ok(challenge1?.id, '建立臨時挑戰失敗');
    createdChallengeIds.push(challenge1.id);

    // 2b. 驗證 Challenger 不可越權自接挑戰（pending -> active）
    const { error: selfAcceptErr } = await challenger.client
      .from('challenges')
      .update({ status: 'active' })
      .eq('id', challenge1.id);
    assert.ok(selfAcceptErr, 'Challenger 不應能自行將 pending 挑戰改為 active');

    // 3. 驗證 Opponent 可讀挑戰關聯之 banks 與 questions，Non-Participant 讀不到
    const { data: oppBanks, error: oppBankErr } = await opponent.client
      .from('banks')
      .select('id, title')
      .eq('id', targetBankId);
    assert.ifError(oppBankErr);
    assert.equal(oppBanks?.length, 1, 'Opponent 應該可以讀取挑戰關聯題庫');

    const { data: oppQuestions, error: oppQErr } = await opponent.client
      .from('questions')
      .select('id, bank_id')
      .eq('bank_id', targetBankId);
    assert.ifError(oppQErr);
    assert.ok((oppQuestions?.length ?? 0) >= 1, 'Opponent 應該可以讀取挑戰關聯題目');

    const { data: npBanks, error: npBankErr } = await nonParticipant.client
      .from('banks')
      .select('id')
      .eq('id', targetBankId);
    assert.ifError(npBankErr);
    assert.equal(npBanks?.length ?? 0, 0, 'Non-Participant 不應讀到他人挑戰題庫');

    const { data: npQuestions, error: npQErr } = await nonParticipant.client
      .from('questions')
      .select('id')
      .eq('bank_id', targetBankId);
    assert.ifError(npQErr);
    assert.equal(npQuestions?.length ?? 0, 0, 'Non-Participant 不應讀到他人挑戰題目');

    // 4. Opponent 接受挑戰（驗證合法狀態轉換 pending -> active 仍可透過 .update() 執行）
    const { error: acceptErr } = await opponent.client
      .from('challenges')
      .update({ status: 'active' })
      .eq('id', challenge1.id);
    assert.ifError(acceptErr);

    const activeSnapshot = {
      status: 'active',
      challenger_score: null,
      opponent_score: null,
      current_turn: opponent.user.id,
      winner_id: null,
    };

    // 5. 驗證 Challenger 與 Opponent 直連 PATCH 竄改分數/winner/current_turn/completed 與狀態倒退被拒
    await expectDirectPatchRejected(
      challenger.client,
      'challenger',
      challenge1.id,
      { challenger_score: 999 },
      activeSnapshot
    );
    await expectDirectPatchRejected(
      challenger.client,
      'challenger',
      challenge1.id,
      { status: 'pending' },
      activeSnapshot
    );
    await expectDirectPatchRejected(
      opponent.client,
      'opponent',
      challenge1.id,
      { opponent_score: 100, winner_id: opponent.user.id, status: 'completed', current_turn: null },
      activeSnapshot
    );

    // 6. 驗證 out-of-turn（非當前回合者 Challenger 搶先交分）被拒
    const { error: outOfTurnErr } = await challenger.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 5,
    });
    assert.ok(outOfTurnErr, '非當前回合者交分應被拒絕');

    // 7. 驗證分數邊界 -1 與 10001 被拒絕且資料列不變
    for (const invalidScore of [-1, 10001]) {
      const { error: invalidErr } = await opponent.client.rpc('submit_challenge_score', {
        p_challenge_id: challenge1.id,
        p_score: invalidScore,
      });
      assert.ok(invalidErr, `越界分數 ${invalidScore} 應被拒絕`);
      const row = await fetchChallengeRow(opponent.client, challenge1.id);
      assert.equal(row.opponent_score, null, `越界分數 ${invalidScore} 不得寫入`);
    }

    // 8. 驗證邊界 0 接受（第一回合 Opponent 送出 0 分）、輪轉至 Challenger、同分重放冪等、異分拒收
    const { error: oSubmitErr } = await opponent.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 0,
    });
    assert.ifError(oSubmitErr);

    let afterO = await fetchChallengeRow(opponent.client, challenge1.id);
    assert.equal(afterO.opponent_score, 0);
    assert.equal(afterO.status, 'active');
    assert.equal(afterO.current_turn, challenger.user.id);

    // 同分重放冪等對帳
    const { error: replayErr } = await opponent.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 0,
    });
    assert.ifError(replayErr);

    // 異分重送拒絕
    const { error: mismatchErr } = await opponent.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 3,
    });
    assert.ok(mismatchErr, '同用戶異分覆寫應被拒絕');

    // 9. 第二回合 Challenger 送出邊界上限 10000 分 -> 完賽 completed、current_turn = null、winner_id = challenger
    const { error: cSubmitErr } = await challenger.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 10000,
    });
    assert.ifError(cSubmitErr);

    const completedRow = await fetchChallengeRow(challenger.client, challenge1.id);
    assert.equal(completedRow.challenger_score, 10000);
    assert.equal(completedRow.status, 'completed');
    assert.equal(completedRow.current_turn, null);
    assert.equal(completedRow.winner_id, challenger.user.id);

    // 9b. 完賽後 Opponent 嘗試直連 PATCH cancelled 應被拒絕，維持 completed 與勝者
    await expectDirectPatchRejected(
      opponent.client,
      'opponent',
      challenge1.id,
      { status: 'cancelled' },
      {
        status: 'completed',
        challenger_score: 10000,
        opponent_score: 0,
        current_turn: null,
        winner_id: challenger.user.id,
      }
    );

    // 10. Non-Participant 呼叫 submit_challenge_score 應被拒絕
    const { error: npRpcErr } = await nonParticipant.client.rpc('submit_challenge_score', {
      p_challenge_id: challenge1.id,
      p_score: 1,
    });
    assert.ok(npRpcErr, 'Non-Participant 呼叫 RPC 應被拒絕');

    console.log('[verifyChallengeRlsRpc] PASS: 3 角色 RLS、直連 PATCH 阻斷、邊界 0/10000/-1/10001、同分重放與兩回合閉環驗證全部通過。');
  } finally {
    // 自動清理測試資料
    if (SUPABASE_SERVICE_ROLE_KEY && createdChallengeIds.length > 0) {
      const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error: delChallengesErr } = await adminClient
        .from('challenges')
        .delete()
        .in('id', createdChallengeIds);
      if (delChallengesErr) {
        console.warn('[verifyChallengeRlsRpc] service-role 清理 challenges 失敗:', delChallengesErr.message);
      }
    }

    if (createdBankId) {
      // 刪除臨時題庫會透過 ON DELETE CASCADE 一併清除關聯的測試挑戰列
      const { error: delBankErr } = await challenger.client.from('banks').delete().eq('id', createdBankId);
      if (delBankErr) {
        console.warn('[verifyChallengeRlsRpc] 清理臨時題庫失敗:', delBankErr.message);
      }
    } else if (!SUPABASE_SERVICE_ROLE_KEY && createdChallengeIds.length > 0) {
      for (const id of createdChallengeIds) {
        await challenger.client
          .from('challenges')
          .update({ status: 'cancelled' })
          .eq('id', id)
          .in('status', ['pending', 'active']);
      }
      console.warn(
        '[verifyChallengeRlsRpc] 注意：使用既有 CHALLENGE_TEST_BANK_ID 且未提供 SUPABASE_SERVICE_ROLE_KEY；' +
        '因 challenges 表無 DELETE RLS Policy，已嘗試將未完賽測試列標記為 cancelled，建議補上 SUPABASE_SERVICE_ROLE_KEY 以徹底清除。'
      );
    }

    await challenger.client.auth.signOut();
    await opponent.client.auth.signOut();
    await nonParticipant.client.auth.signOut();
  }
}

main().catch((err) => {
  console.error('[verifyChallengeRlsRpc] ERROR:', err);
  process.exit(1);
});
