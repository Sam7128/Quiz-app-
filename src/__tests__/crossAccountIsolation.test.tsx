import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

// Hoisted mocks for Supabase auth
const mocks = vi.hoisted(() => {
  let authStateCallback: ((event: string, session: unknown) => void) | null = null;
  return {
    getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    onAuthStateChange: vi.fn().mockImplementation((cb: (event: string, session: unknown) => void) => {
      authStateCallback = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    }),
    signOut: vi.fn().mockResolvedValue({ error: null }),
    getAuthStateCallback: () => authStateCallback,
  };
});

vi.mock('../../services/supabase', () => ({
  supabase: {
    auth: {
      getSession: mocks.getSession,
      onAuthStateChange: mocks.onAuthStateChange,
      signOut: mocks.signOut,
    },
  },
}));

const mockCloudStorage = vi.hoisted(() => ({
  getCloudBanks: vi.fn().mockResolvedValue([]),
  getCloudQuestions: vi.fn().mockResolvedValue([]),
  getCloudBankMeta: vi.fn().mockResolvedValue([]),
  getCloudPracticeSessions: vi.fn().mockResolvedValue([]),
  syncLocalPracticeSessions: vi.fn().mockResolvedValue({ uploaded: 0, dirty: 0 }),
  hydrateCloudSpacedRepetition: vi.fn().mockResolvedValue(0),
  retryDirtySpacedRepetition: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../services/cloudStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cloudStorage')>();
  return {
    ...actual,
    getCloudBanks: mockCloudStorage.getCloudBanks,
    getCloudQuestions: mockCloudStorage.getCloudQuestions,
    getCloudBankMeta: mockCloudStorage.getCloudBankMeta,
    getCloudPracticeSessions: mockCloudStorage.getCloudPracticeSessions,
    syncLocalPracticeSessions: mockCloudStorage.syncLocalPracticeSessions,
    hydrateCloudSpacedRepetition: mockCloudStorage.hydrateCloudSpacedRepetition,
    retryDirtySpacedRepetition: mockCloudStorage.retryDirtySpacedRepetition,
  };
});

import App from '../../App';
import { AuthProvider } from '../../contexts/AuthContext';
import { ThemeProvider } from '../../contexts/ThemeContext';
import { ToastProvider } from '../../contexts/ToastContext';
import { ToastContainer } from '../../components/ToastContainer';
import { ConfirmProvider } from '../../components/ConfirmDialog';
import { RepositoryProvider } from '../../contexts/RepositoryContext';

describe('Cross-Account Memory Isolation (C1 Fix)', () => {
  const secretQuestionA = 'CONFIDENTIAL_QUESTION_OF_USER_A_XYZ123';
  const userA = { id: 'user-a-123', email: 'userA@test.com', user_metadata: { full_name: 'User A' } };
  const userB = { id: 'user-b-456', email: 'userB@test.com', user_metadata: { full_name: 'User B' } };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();

    mockCloudStorage.getCloudBanks.mockImplementation(async () => [
      { id: 'bank-user-a', name: 'User A Private Bank', questionCount: 1, createdAt: Date.now() }
    ]);
    mockCloudStorage.getCloudQuestions.mockImplementation(async (bankId: string) => {
      if (bankId === 'bank-user-a') {
        return [{ id: 'q-secret-a', question: secretQuestionA, options: ['Option 1', 'Option 2'], answer: 'Option 1' }];
      }
      return [];
    });
    mockCloudStorage.getCloudPracticeSessions.mockResolvedValue([]);
    mockCloudStorage.syncLocalPracticeSessions.mockResolvedValue({ uploaded: 0, dirty: 0 });
  });

  const renderApp = () => {
    return render(
      <AuthProvider>
        <ThemeProvider>
          <RepositoryProvider>
            <ToastProvider>
              <ConfirmProvider>
                <App />
                <ToastContainer />
              </ConfirmProvider>
            </ToastProvider>
          </RepositoryProvider>
        </ThemeProvider>
      </AuthProvider>
    );
  };

  it('hard-asserts that User A confidential question stems never leak to User B after sign-out', async () => {
    // 1. Initial state: User A is logged in
    mocks.getSession.mockResolvedValueOnce({
      data: { session: { user: userA } }
    });

    renderApp();

    const authCb = mocks.getAuthStateCallback();
    expect(authCb).toBeDefined();

    await act(async () => {
      authCb?.('SIGNED_IN', { user: userA });
    });

    // Verify User A Dashboard loaded
    expect(await screen.findByText('歡迎回來，學習者！')).toBeDefined();

    // User A starts quiz containing the secret question
    const startQuizBtn = await screen.findByRole('button', { name: '開始測驗' });
    await act(async () => {
      fireEvent.click(startQuizBtn);
    });

    // Verify User A is actively in Quiz and seeing the confidential question
    expect(await screen.findByText(secretQuestionA)).toBeDefined();

    // 2. User A signs out while in the middle of active quiz
    await act(async () => {
      authCb?.('SIGNED_OUT', null);
    });

    // Verify Login page is rendered and confidential question is already gone from DOM
    const loginButtons = await screen.findAllByText(/登入/i);
    expect(loginButtons.length).toBeGreaterThan(0);
    expect(screen.queryByText(secretQuestionA)).toBeNull();

    // 3. User B logs in (User B has a different bank)
    mockCloudStorage.getCloudBanks.mockResolvedValue([
      { id: 'bank-user-b', name: 'User B Public Bank', questionCount: 1, createdAt: Date.now() }
    ]);
    mockCloudStorage.getCloudQuestions.mockImplementation(async (bankId: string) => {
      if (bankId === 'bank-user-b') {
        return [{ id: 'q-public-b', question: 'USER_B_BENIGN_QUESTION', options: ['A', 'B'], answer: 'A' }];
      }
      return [];
    });

    await act(async () => {
      authCb?.('SIGNED_IN', { user: userB });
    });

    // Verify User B is mounted fresh on Dashboard
    expect(await screen.findByText('歡迎回來，學習者！')).toBeDefined();

    // HARD ASSERTION: User A's question stem MUST NOT exist anywhere in DOM or memory
    expect(screen.queryByText(secretQuestionA)).toBeNull();
  });

  it('BM-08: 同步飛行中登出後，遲到 resolve 的 syncLocalPracticeSessions 不得彈出幽靈 Toast', async () => {
    let resolveSync!: (value: { uploaded: number; skipped: number; failed: number; dirty: number }) => void;
    mockCloudStorage.syncLocalPracticeSessions.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveSync = resolve;
      })
    );

    const userA = { id: 'user-a-sync', email: 'a-sync@test.com' };
    mockCloudStorage.getCloudBanks.mockResolvedValue([]);
    mocks.getSession.mockResolvedValueOnce({
      data: { session: { user: userA } }
    });

    renderApp();

    await screen.findByText('歡迎回來，學習者！');
    expect(mockCloudStorage.syncLocalPracticeSessions).toHaveBeenCalledTimes(1);

    // Sign out while syncLocalPracticeSessions is still in-flight
    await act(async () => {
      mocks.getAuthStateCallback()?.('SIGNED_OUT', null);
    });

    // Resolve the stale in-flight sync after logout
    await act(async () => {
      resolveSync({ uploaded: 3, skipped: 0, failed: 0, dirty: 1 });
      await Promise.resolve();
    });

    expect(screen.queryByText(/已同步 3 筆分階段練習到雲端/)).toBeNull();
    expect(screen.queryByText(/待重試同步/)).toBeNull();
  });

  it('BM-08: A→B 直切帳號期間，A 飛行中的 syncLocalPracticeSessions 遲到 resolve 不彈幽靈 Toast 且 B 不殘留 A 髒資料', async () => {
    let resolveSyncA!: (value: { uploaded: number; skipped: number; dirty: number }) => void;
    mockCloudStorage.syncLocalPracticeSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSyncA = resolve;
          })
      )
      .mockResolvedValueOnce({ uploaded: 0, skipped: 0, dirty: 0 });

    mocks.getSession.mockResolvedValueOnce({
      data: { session: { user: userA } }
    });
    mockCloudStorage.getCloudBanks.mockResolvedValue([]);

    renderApp();
    await screen.findByText('歡迎回來，學習者！');
    expect(mockCloudStorage.syncLocalPracticeSessions).toHaveBeenCalledTimes(1);

    localStorage.setItem('mindspark_dirty_sr', JSON.stringify(['q-dirty-a']));
    localStorage.setItem('mindspark_dirty_banks', JSON.stringify(['bank-dirty-a']));

    // Direct A->B switch via onAuthStateChange without intermediate SIGNED_OUT
    await act(async () => {
      mocks.getAuthStateCallback()?.('SIGNED_IN', { user: userB });
    });

    await screen.findByText('歡迎回來，學習者！');
    expect(localStorage.getItem('mindspark_dirty_sr')).toBeNull();
    expect(localStorage.getItem('mindspark_dirty_banks')).toBeNull();

    // Resolve A's stale sync after switching to B
    await act(async () => {
      resolveSyncA({ uploaded: 4, skipped: 0, dirty: 2 });
      await Promise.resolve();
    });

    expect(screen.queryByText(/已同步 4 筆分階段練習到雲端/)).toBeNull();
    expect(screen.queryByText(/待重試同步/)).toBeNull();
  });

  it('BM-08 正向掛載: 正常登入不會因 useChunkedPractice re-render 自我取消 hydrate 與同步 Toast', async () => {
    let isHydrateCancelled: (() => boolean) | undefined;
    mockCloudStorage.hydrateCloudSpacedRepetition.mockImplementationOnce(
      async (opts?: { isCancelled?: () => boolean }) => {
        isHydrateCancelled = opts?.isCancelled;
        await new Promise((r) => setTimeout(r, 20));
        return opts?.isCancelled?.() ? 0 : 1;
      }
    );
    mockCloudStorage.retryDirtySpacedRepetition.mockResolvedValueOnce(1);
    mockCloudStorage.syncLocalPracticeSessions.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { uploaded: 2, skipped: 0, dirty: 0 };
    });

    mocks.getSession.mockResolvedValueOnce({
      data: { session: { user: userA } }
    });
    mockCloudStorage.getCloudBanks.mockResolvedValue([]);

    renderApp();
    await screen.findByText('歡迎回來，學習者！');

    await screen.findByText(/已同步 2 筆分階段練習到雲端/);
    expect(isHydrateCancelled?.()).toBe(false);
    expect(mockCloudStorage.retryDirtySpacedRepetition).toHaveBeenCalledTimes(1);
  });
});
