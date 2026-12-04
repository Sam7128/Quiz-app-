import { test, expect } from '@playwright/test';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL?.replace(/\/$/, '') || '';
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY || '';
const TEST_USER_A_JWT = process.env.TEST_USER_A_JWT || '';

test.describe('Supabase RLS Security Verification', () => {
  test('should fail to fetch another user study session even if session_id is known', async ({ request }) => {
    test.skip(
      !SUPABASE_URL || !SUPABASE_ANON_KEY || !TEST_USER_A_JWT,
      '缺少 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY / TEST_USER_A_JWT，跳過真實 Supabase RLS 稽核'
    );

    const response = await request.get(
      `${SUPABASE_URL}/rest/v1/study_sessions?id=eq.b4c9e2c7-1c4c-5c2b-ac2b-2b3c4d5e6f7a`,
      {
        headers: {
          Authorization: `Bearer ${TEST_USER_A_JWT}`,
          apikey: SUPABASE_ANON_KEY,
        },
      }
    );

    expect([200, 401, 403]).toContain(response.status());
    if (response.status() === 200) {
      const contentType = response.headers()['content-type'] || '';
      expect(contentType).toContain('application/json');
      const data = await response.json();
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(0);
    }
  });

  test('should reject insert of a study_session for a different user_id', async ({ request }) => {
    test.skip(
      !SUPABASE_URL || !SUPABASE_ANON_KEY,
      '缺少 VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY，跳過真實 Supabase RLS 寫入稽核'
    );

    const authToken = TEST_USER_A_JWT || SUPABASE_ANON_KEY;
    const response = await request.post(`${SUPABASE_URL}/rest/v1/study_sessions`, {
      headers: {
        Authorization: `Bearer ${authToken}`,
        apikey: SUPABASE_ANON_KEY,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      data: {
        user_id: 'b4c9e2c7-1c4c-5c2b-ac2b-2b3c4d5e6f7a',
        questions_answered: 10,
        correct_count: 8,
      },
    });

    expect(response.status()).toBeGreaterThanOrEqual(400);
  });
});

test.describe('Client-side XSS & Storage Isolation Verification', () => {
  test('renders malicious HTML/script payloads in quiz questions as plain text without executing XSS', async ({ page }) => {
    await page.addInitScript(() => {
      const now = Date.now();
      const bankId = 'xss-audit-bank';
      const banks = [{ id: bankId, name: '<img src=x onerror="window.__XSS_BANK__=true">', questionCount: 1, createdAt: now }];
      const questions = [
        {
          id: 'xss-q1',
          question: '<img src=x onerror="window.__XSS_QUESTION__=true"> XSS Audit?',
          options: ['<script>window.__XSS_OPT__=true</script>Safe', 'Other'],
          answer: '<script>window.__XSS_OPT__=true</script>Safe',
          type: 'single',
          explanation: '<svg onload="window.__XSS_EXP__=true">',
        },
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

    await expect(page.getByText(/XSS Audit\?/)).toBeVisible({ timeout: 15000 });
    await page.locator('.space-y-1 button').first().click();

    const xssTriggered = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return Boolean(w.__XSS_BANK__ || w.__XSS_QUESTION__ || w.__XSS_OPT__ || w.__XSS_EXP__);
    });
    expect(xssTriggered).toBe(false);
  });
});
