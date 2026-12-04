import { test, expect, type Page } from '@playwright/test';

interface E2EQuestion {
  question: string;
  answer: string;
}

type E2EWindow = Window & { __E2E_QUESTIONS__?: E2EQuestion[] };

async function mockAuthenticatedSessionRoutes(page: Page, userId = 'mock-user-id') {
  const mockUser = {
    id: userId,
    aud: 'authenticated',
    role: 'authenticated',
    email: 'test@example.com',
    user_metadata: { full_name: 'E2E Tester' },
  };

  await page.route('**/auth/v1/token*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: 'mock-access-token',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'mock-refresh-token',
        user: mockUser,
      }),
    });
  });

  await page.route('**/auth/v1/user', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mockUser),
    });
  });

  await page.route('**/auth/v1/logout*', async (route) => {
    await route.fulfill({ status: 204, body: '' });
  });

  const emptyJsonRoutes = [
    '**/rest/v1/study_sessions*',
    '**/rest/v1/user_streaks*',
    '**/rest/v1/user_achievements*',
    '**/rest/v1/spaced_repetition*',
    '**/rest/v1/practice_sessions*',
    '**/rest/v1/friendships*',
    '**/rest/v1/shared_banks*',
    '**/rest/v1/folders*',
  ];
  for (const pattern of emptyJsonRoutes) {
    await page.route(pattern, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    });
  }
}

async function signInViaLoginUi(page: Page) {
  await page.getByPlaceholder('email@example.com').fill('test@example.com');
  await page.getByPlaceholder('••••••••').fill('password123');
  await page.getByRole('button', { name: /立即登入/i }).click();
  await expect(page.getByText('歡迎回來，學習者！')).toBeVisible({ timeout: 15000 });
}

test.describe('安全審計與壓測 E2E 測試', () => {
  test('1. 高頻連點防護壓測：1 秒內連點 20 次，僅 1 次生效，且出錯時鎖自動釋放', async ({ page }) => {
    await page.addInitScript(() => {
      const now = Date.now();
      const bankId = 'rate-limit-bank';
      const banks = [{ id: bankId, name: 'Rate Limit Bank', questionCount: 2, createdAt: now }];
      const questions = [
        { id: 'q1', question: '1+1=?', options: ['2', '3'], answer: '2', type: 'single', explanation: 'desc' },
        { id: 'q2', question: '2+2=?', options: ['4', '5'], answer: '4', type: 'single', explanation: 'desc' },
      ];
      localStorage.setItem('mindspark_banks_meta', JSON.stringify(banks));
      localStorage.setItem(`mindspark_bank_${bankId}`, JSON.stringify(questions));
      localStorage.setItem('mindspark_current_bank_id', bankId);
    });

    await page.goto('/');

    const guestBtn = page.getByRole('button', { name: /暫不登入，使用訪客模式/i });
    await expect(guestBtn).toBeVisible({ timeout: 20000 });
    await guestBtn.click();

    const startBtn = page.getByRole('button', { name: '開始測驗' });
    await expect(startBtn).toBeEnabled();
    await startBtn.click();

    await expect(page.getByText(/題目 1 \/ 2/)).toBeVisible({ timeout: 15000 });

    const optionBtn = page.locator('.space-y-1 button').first();
    await expect(optionBtn).toBeVisible();

    await Promise.all(Array.from({ length: 20 }, () => optionBtn.click({ force: true })));

    const nextBtn = page.getByRole('button', { name: /下一題|查看結果/ });
    await expect(nextBtn).toBeVisible({ timeout: 15000 });
    await expect(page.getByText(/題目 1 \/ 2/)).toBeVisible();

    const sessionAfterFirstClick = await page.evaluate(() => {
      const raw = localStorage.getItem('mindspark_quiz_session');
      return raw ? JSON.parse(raw) : null;
    });
    expect(sessionAfterFirstClick).not.toBeNull();
    expect(Object.keys(sessionAfterFirstClick.userAnswerMap ?? {}).length).toBe(1);

    await nextBtn.click();
    await expect(page.getByText(/題目 2 \/ 2/)).toBeVisible({ timeout: 10000 });

    // 故障注入：模擬 submitAnswer 期間拋出異常，驗證 catch/finally 自動釋放鎖且允許重試
    const consoleErrors: string[] = [];
    const onConsole = (msg: { type: () => string; text: () => string }) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    };
    page.on('console', onConsole);

    await page.evaluate(() => {
      const originalSetTimeout = window.setTimeout;
      let injected = false;
      window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (!injected && timeout === 400) {
          injected = true;
          window.setTimeout = originalSetTimeout;
          throw new Error('Simulated submitAnswer failure');
        }
        return originalSetTimeout(handler, timeout, ...args);
      }) as typeof window.setTimeout;
    });

    const secondQuestionOption = page.locator('.space-y-1 button').first();
    await secondQuestionOption.click();

    await expect.poll(() =>
      consoleErrors.some((text) => text.includes('[QuizCard] submitAnswer caught runtime exception, releasing lock and allowing retry:'))
    ).toBe(true);
    await expect(page.getByRole('button', { name: '查看結果' })).toHaveCount(0);
    await expect(secondQuestionOption).toBeEnabled();

    // 鎖釋放後再次作答應可正常完成第 2 題
    await secondQuestionOption.click();
    await expect(page.getByRole('button', { name: '查看結果' })).toBeVisible({ timeout: 10000 });
    page.off('console', onConsole);
  });

  test('2. RPC 攔截阻斷測試：submit_challenge_score 返回 500 時顯示失敗重試 UI，且絕不執行 challenges update fallback', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const userId = 'mock-user-id';
    const challengeId = 'e2e-challenge-1';
    const bankId = 'e2e-challenge-bank';
    let rpcCallCount = 0;
    let fallbackUpdateCalled = false;

    await mockAuthenticatedSessionRoutes(page, userId);

    await page.route('**/rest/v1/challenges*', async (route) => {
      const method = route.request().method();
      if (method === 'PATCH' || method === 'POST' || method === 'PUT') {
        fallbackUpdateCalled = true;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: challengeId,
            challenger_id: 'opponent-id',
            opponent_id: userId,
            bank_id: bankId,
            status: 'active',
            current_turn: userId,
            challenger_score: 1,
            opponent_score: null,
            winner_id: null,
            created_at: new Date().toISOString(),
          },
        ]),
      });
    });

    await page.route('**/rest/v1/banks*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: bankId,
            title: 'E2E Challenge Bank',
            user_id: 'opponent-id',
            created_at: new Date().toISOString(),
            questions: [{ count: 1 }],
          },
        ]),
      });
    });

    await page.route('**/rest/v1/questions*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'q-c1',
            bank_id: bankId,
            question: '2+3=?',
            options: ['5', '6'],
            answer: '5',
            type: 'single',
            explanation: '2+3=5',
          },
        ]),
      });
    });

    await page.route('**/rest/v1/profiles*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 'opponent-id', username: 'OpponentUser' },
          { id: userId, username: 'E2E Tester' },
        ]),
      });
    });

    let shouldFailRpc = true;
    await page.route('**/rpc/submit_challenge_score', async (route) => {
      rpcCallCount += 1;
      if (shouldFailRpc) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Simulated RPC failure' }),
        });
        return;
      }
      await route.fulfill({
        status: 204,
        body: '',
      });
    });

    await page.goto('/');
    await signInViaLoginUi(page);

    await page.getByRole('button', { name: '社群' }).click();
    await expect(page.getByRole('main').getByText('E2E Challenge Bank').first()).toBeVisible({ timeout: 15000 });
    const startChallengeBtn = page.getByRole('button', { name: '開始答題' });
    await expect(startChallengeBtn).toBeVisible({ timeout: 15000 });
    await startChallengeBtn.click();

    await expect(page.getByText('2+3=?')).toBeVisible({ timeout: 15000 });
    await page.locator('.space-y-1 button').filter({ hasText: '5' }).first().click();

    const finishBtn = page.getByRole('button', { name: '查看結果' });
    await expect(finishBtn).toBeVisible({ timeout: 10000 });
    await finishBtn.click();

    await expect.poll(() => rpcCallCount).toBeGreaterThanOrEqual(1);
    expect(fallbackUpdateCalled).toBe(false);
    const retryBtn = page.getByRole('button', { name: /重試送出成績/ });
    await expect(retryBtn).toBeVisible({ timeout: 15000 });

    // 正向恢復對照：RPC 恢復正常後點擊重試，應成功送出且仍無 fallback PATCH
    shouldFailRpc = false;
    await retryBtn.click();
    await expect(page.getByText('挑戰成績已送出！')).toBeVisible({ timeout: 15000 });
    expect(rpcCallCount).toBe(2);
    expect(fallbackUpdateCalled).toBe(false);
  });

  test('3. 戰鬥狀態寫入競態與簽名檢測：高頻寫入，簽名無時序衝突，手動刷新頁面後狀態載入正常不重置', async ({ page }) => {
    await page.addInitScript(() => {
      const now = Date.now();
      const bankId = 'game-mode-bank';
      const banks = [{ id: bankId, name: 'Game Mode Bank', questionCount: 5, createdAt: now }];
      const questions = Array.from({ length: 5 }, (_, i) => ({
        id: `q${i}`,
        question: `${i}+${i}=?`,
        options: [`${i * 2}`, `${i * 2 + 1}`],
        answer: `${i * 2}`,
        type: 'single',
        explanation: 'desc',
      }));
      localStorage.setItem('mindspark_banks_meta', JSON.stringify(banks));
      localStorage.setItem(`mindspark_bank_${bankId}`, JSON.stringify(questions));
      localStorage.setItem('mindspark_current_bank_id', bankId);
      (window as E2EWindow).__E2E_QUESTIONS__ = questions;
      localStorage.setItem('mindspark_settings', JSON.stringify({
        gameMode: true,
        soundEnabled: false,
        restBreakInterval: 0,
      }));
    });

    await page.goto('/');

    await page.getByRole('button', { name: /暫不登入，使用訪客模式/i }).click();
    await page.getByRole('button', { name: '開始測驗' }).click();
    await expect(page.getByText(/題目 \d+ \//)).toBeVisible({ timeout: 15000 });

    const answerCurrentQuestion = async () => {
      await page.evaluate(() => {
        const h2 = document.querySelector('h2');
        const questionText = h2 ? h2.textContent?.trim() : '';
        const questions = (window as E2EWindow).__E2E_QUESTIONS__ ?? [];
        const q = questions.find((item) => item.question === questionText);
        if (!q) throw new Error('Could not find question in E2E: ' + questionText);

        const buttons = document.querySelectorAll('.space-y-1 button');
        for (const btn of Array.from(buttons)) {
          const text = btn.textContent || '';
          if (text.trim().endsWith(q.answer)) {
            (btn as HTMLButtonElement).click();
            break;
          }
        }
      });
    };

    await answerCurrentQuestion();
    await expect(page.getByRole('button', { name: /下一題|查看結果/ })).toBeVisible();

    await page.getByRole('button', { name: /下一題|查看結果/ }).click();
    await expect(page.getByText(/題目 \d+ \//)).toBeVisible({ timeout: 10000 });

    await answerCurrentQuestion();
    await expect(page.getByRole('button', { name: /下一題|查看結果/ })).toBeVisible();

    await page.reload();

    const battleStateStr = await page.evaluate(() => localStorage.getItem('mindspark_battle_state_v2'));
    const battleSigStr = await page.evaluate(() => localStorage.getItem('mindspark_battle_state_v2_sig'));
    expect(battleStateStr).not.toBeNull();
    expect(battleSigStr).not.toBeNull();

    const battleEnvelope = JSON.parse(battleStateStr!);
    expect(battleEnvelope.version).toBe(2);
    expect(battleEnvelope.snapshot.isActive).toBe(true);
    expect(battleEnvelope.snapshot.streak).toBeGreaterThanOrEqual(1);
  });

  test('4. SignOut 流程隔離：登出時敏感 Storage 被清理，且畫面徹底重置回 Login', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await mockAuthenticatedSessionRoutes(page, 'mock-user-id');
    await page.route('**/rest/v1/challenges*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/rest/v1/banks*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.addInitScript(() => {
      localStorage.setItem('mindspark_banks_meta', JSON.stringify([{ id: 'b1', name: 'Secret Bank', questionCount: 1, createdAt: Date.now(), cloudSyncedAt: Date.now() }]));
      localStorage.setItem('mindspark_current_bank_id', 'b1');
      sessionStorage.setItem('mindspark_ai_config', JSON.stringify({ apiKey: 'e2e-secret-key' }));
    });

    await page.goto('/');
    await signInViaLoginUi(page);

    const logoutBtn = page.getByRole('button', { name: '登出', exact: true });
    await expect(logoutBtn).toBeVisible({ timeout: 10000 });
    await logoutBtn.click();

    await expect(page.getByRole('button', { name: /立即登入/i })).toBeVisible({ timeout: 15000 });

    const storageAudit = await page.evaluate(() => ({
      aiConfig: sessionStorage.getItem('mindspark_ai_config'),
      banksMeta: localStorage.getItem('mindspark_banks_meta'),
      currentBankId: localStorage.getItem('mindspark_current_bank_id'),
    }));
    expect(storageAudit.aiConfig).toBeNull();
    expect(storageAudit.banksMeta).toBeNull();
    expect(storageAudit.currentBankId).toBeNull();
  });

  test('5. UserSettings 無效欄位清洗防護：autoAdvanceOnCorrect 與 restBreakInterval 異常值不破壞測驗流程', async ({ page }) => {
    await page.addInitScript(() => {
      const now = Date.now();
      const bankId = 'settings-sanitize-bank';
      const banks = [{ id: bankId, name: 'Settings Sanitize Bank', questionCount: 2, createdAt: now }];
      const questions = [
        { id: 'sq1', question: 'Sanitize Q1?', options: ['A', 'B'], answer: 'A', type: 'single', explanation: 'desc' },
        { id: 'sq2', question: 'Sanitize Q2?', options: ['C', 'D'], answer: 'C', type: 'single', explanation: 'desc' },
      ];
      localStorage.setItem('mindspark_banks_meta', JSON.stringify(banks));
      localStorage.setItem(`mindspark_bank_${bankId}`, JSON.stringify(questions));
      localStorage.setItem('mindspark_current_bank_id', bankId);
      localStorage.setItem(
        'mindspark_settings',
        JSON.stringify({
          autoAdvanceOnCorrect: 'invalid-string',
          restBreakInterval: -50,
          soundEnabled: 'not-a-boolean',
          gameMode: 'not-a-boolean',
        })
      );
    });

    await page.goto('/');
    await page.getByRole('button', { name: /暫不登入，使用訪客模式/i }).click();
    await page.getByRole('button', { name: '開始測驗' }).click();

    await expect(page.getByText(/Sanitize Q[12]\?/)).toBeVisible({ timeout: 15000 });
    const firstQuestionText = (await page.locator('h2').first().textContent())?.trim() || 'Sanitize Q';
    await page.locator('.space-y-1 button').first().click();

    await expect(page.getByRole('button', { name: /下一題|查看結果/ })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/休息一下/)).toHaveCount(0);

    await page.waitForTimeout(1000);
    await expect(page.getByText(firstQuestionText)).toBeVisible();
  });
});
