import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useQuizEngine } from '../../hooks/useQuizEngine';
import { useChallenges } from '../../hooks/useChallenges';
import { sendChallenge, getMyChallenges } from '../../services/challenges';
import { getQuizSession, saveQuizSession } from '../../services/storage';
import { createSpacedRepetitionItem } from '../../services/spacedRepetition';
import type { IStorageRepository } from '../../services/repository';
import type { BankMetadata, Question } from '../../types';
import type { SavedQuizProgress } from '../../types/battleTypes';

const supabaseMocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('../../services/supabase', () => ({
  supabase: {
    auth: {
      getUser: supabaseMocks.getUser,
    },
    from: supabaseMocks.from,
    rpc: supabaseMocks.rpc,
  },
}));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockRepository(questionsByBank: Record<string, Question[]>): IStorageRepository {
  return {
    getBanks: vi.fn(async () => Object.keys(questionsByBank).map(id => ({ id, name: `Bank ${id}`, createdAt: 1, questionCount: questionsByBank[id].length }))),
    getQuestions: vi.fn(async (bankId: string) => questionsByBank[bankId] ?? []),
    saveBank: vi.fn(async () => {}),
    deleteBank: vi.fn(async () => {}),
    saveQuestions: vi.fn(async () => {}),
    getFolders: vi.fn(async () => []),
    saveFolders: vi.fn(async () => {}),
    getMistakeLog: vi.fn(() => ({})),
    logMistake: vi.fn(),
    removeMistake: vi.fn(),
    getRecentMistakeSessions: vi.fn(() => []),
    addRecentMistakeSession: vi.fn(),
    getSpacedRepetition: vi.fn(async () => ({})),
    getSpacedRepetitionItem: vi.fn((id: string) => createSpacedRepetitionItem(id)),
    saveSpacedRepetitionItem: vi.fn(async () => {}),
    recordStudySession: vi.fn(async () => ({ status: 'saved' as const })),
    updateStreak: vi.fn(async () => ({ currentStreak: 1, longestStreak: 1, lastStudyDate: '2026-12-03' })),
  } as unknown as IStorageRepository;
}

const sampleQuestions: Question[] = [
  {
    id: 'q1',
    question: '1 + 1 = ?',
    options: ['1', '2', '3', '4'],
    answer: '2',
  },
  {
    id: 'q2',
    question: '2 + 2 = ?',
    options: ['2', '3', '4', '5'],
    answer: '4',
  },
];

const sampleBanks: BankMetadata[] = [
  { id: 'bank-1', name: 'Math', createdAt: 1000, questionCount: 2 },
];

describe('Challenge Lifecycle Closure (Group 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    supabaseMocks.getUser.mockResolvedValue({ data: { user: { id: 'user-a' } } });
  });

  it('(a) restoreSession 保留 mode: challenge、challengeId 與 isFinished: true 待重試狀態，且不重複累加學習統計', async () => {
    const repo = createMockRepository({ 'bank-1': sampleQuestions });
    const trackQuizCompletion = vi.fn(async () => {});
    const onViewChange = vi.fn();

    const savedSnapshot: SavedQuizProgress = {
      bankIds: ['bank-1'],
      questionIds: ['q1', 'q2'],
      currentIndex: 1,
      score: 2,
      wrongQuestionIds: [],
      savedAt: Date.now() - 5000,
      mode: 'challenge',
      sessionId: 'session-finished-1',
      startedAt: Date.now() - 15000,
      accumulatedMs: 10000,
      userAnswerMap: { q1: '2', q2: '4' },
      challengeId: 'challenge-99',
      isFinished: true,
      challengeSubmitStatus: 'failed',
    };
    saveQuizSession(savedSnapshot);

    const { result } = renderHook(() =>
      useQuizEngine({
        banks: sampleBanks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange,
        loading: false,
        toast: { warning: vi.fn() },
        trackQuizCompletion,
      })
    );

    await waitFor(() => {
      expect(result.current.showResumePrompt).toBe(true);
    });

    await act(async () => {
      await result.current.restoreSession(savedSnapshot);
    });

    expect(result.current.quizState.mode).toBe('challenge');
    expect(result.current.quizState.challengeId).toBe('challenge-99');
    expect(result.current.quizState.isFinished).toBe(true);
    expect(result.current.quizState.score).toBe(2);
    expect(result.current.challengeSubmitStatus).toBe('failed');
    expect(onViewChange).toHaveBeenCalledWith('quiz');

    // 完賽快照還原後不得重複累加統計
    expect(repo.recordStudySession).not.toHaveBeenCalled();
    expect(trackQuizCompletion).not.toHaveBeenCalled();

    // 對照組：未完賽的挑戰進度還原後 isFinished 應為 false
    const inProgressSnapshot: SavedQuizProgress = {
      ...savedSnapshot,
      sessionId: 'session-active-2',
      currentIndex: 0,
      score: 1,
      isFinished: false,
      challengeSubmitStatus: 'idle',
    };
    await act(async () => {
      await result.current.restoreSession(inProgressSnapshot);
    });
    expect(result.current.quizState.isFinished).toBe(false);
    expect(result.current.quizState.challengeId).toBe('challenge-99');
    expect(result.current.challengeSubmitStatus).toBe('idle');
  });

  it('(b) onChallengeComplete reject 時正規化為 failed、無 Unhandled Rejection，且階段 A 失敗不阻斷階段 B', async () => {
    const repo = createMockRepository({ 'bank-1': [sampleQuestions[0]] });
    (repo.recordStudySession as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('DB stats down'));
    const onChallengeComplete = vi.fn<(challengeId: string, score: number) => Promise<boolean>>(async () => {
      throw new Error('HTTP 500 RPC unavailable');
    });
    const toastWarning = vi.fn();

    const { result } = renderHook(() =>
      useQuizEngine({
        banks: sampleBanks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange: vi.fn(),
        loading: false,
        toast: { warning: toastWarning },
        onChallengeComplete,
      })
    );

    await act(async () => {
      await result.current.startChallengeQuiz('challenge-500', 'bank-1');
    });

    act(() => {
      result.current.handleAnswer(true, '2');
    });
    act(() => {
      result.current.nextQuestion();
    });

    await waitFor(() => {
      expect(result.current.quizState.isFinished).toBe(true);
      expect(result.current.challengeSubmitStatus).toBe('failed');
    });

    // 階段 A 失敗不阻斷階段 B
    expect(repo.recordStudySession).toHaveBeenCalledTimes(1);
    expect(onChallengeComplete).toHaveBeenCalledTimes(1);
    expect(onChallengeComplete).toHaveBeenCalledWith('challenge-500', 1);
    // 失敗時保留完賽快照供重整恢復
    const saved = getQuizSession();
    expect(saved?.isFinished).toBe(true);
    expect(saved?.challengeId).toBe('challenge-500');
    expect(saved?.challengeSubmitStatus).toBe('failed');

    // 正向對照：階段 A 依然失敗但階段 B 成功時，challengeSubmitStatus 仍轉為 submitted 並清除 session
    onChallengeComplete.mockResolvedValueOnce(true);
    await act(async () => {
      const ok = await result.current.retryChallengeSubmission();
      expect(ok).toBe(true);
    });
    expect(result.current.challengeSubmitStatus).toBe('submitted');
    expect(getQuizSession()).toBeNull();
  });

  it('(c) 連點 retryChallengeSubmission 僅發 1 次 RPC、跨局切換忽略 stale 回調，成功後清除 session 且僅記帳 1 次', async () => {
    const repo = createMockRepository({ 'bank-1': [sampleQuestions[0]] });
    const firstDeferred = createDeferred<boolean>();
    const onChallengeComplete = vi
      .fn<(challengeId: string, score: number) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('Initial network drop'))
      .mockImplementationOnce(() => firstDeferred.promise);

    const { result } = renderHook(() =>
      useQuizEngine({
        banks: sampleBanks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange: vi.fn(),
        loading: false,
        toast: { warning: vi.fn() },
        onChallengeComplete,
      })
    );

    await act(async () => {
      await result.current.startChallengeQuiz('challenge-lock', 'bank-1');
    });
    act(() => {
      result.current.handleAnswer(true, '2');
    });
    act(() => {
      result.current.nextQuestion();
    });

    await waitFor(() => {
      expect(result.current.challengeSubmitStatus).toBe('failed');
    });
    expect(repo.recordStudySession).toHaveBeenCalledTimes(1);

    // 連點兩次 retryChallengeSubmission()，應只多發出 1 次 RPC（總計第 2 次）
    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.retryChallengeSubmission();
      p2 = result.current.retryChallengeSubmission();
    });

    expect(result.current.challengeSubmitStatus).toBe('submitting');
    expect(onChallengeComplete).toHaveBeenCalledTimes(2);

    await act(async () => {
      firstDeferred.resolve(true);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
    });

    expect(result.current.challengeSubmitStatus).toBe('submitted');
    expect(getQuizSession()).toBeNull();
    // 重試不得重複執行 recordStudySession
    expect(repo.recordStudySession).toHaveBeenCalledTimes(1);

    // 跨局 stale 回調測試：舊局還在 submitting 時切換到新局，舊局 reject 不得污染新局狀態
    const staleDeferred = createDeferred<boolean>();
    onChallengeComplete.mockImplementationOnce(() => staleDeferred.promise);

    await act(async () => {
      await result.current.startChallengeQuiz('challenge-old', 'bank-1');
    });
    act(() => {
      result.current.handleAnswer(true, '2');
    });
    act(() => {
      result.current.nextQuestion();
    });

    await waitFor(() => {
      expect(result.current.challengeSubmitStatus).toBe('submitting');
    });

    // 切換到新局
    await act(async () => {
      await result.current.startQuiz(1, 'random', undefined, ['bank-1']);
    });
    expect(result.current.challengeSubmitStatus).toBe('idle');

    // 舊局延遲 reject
    await act(async () => {
      staleDeferred.reject(new Error('late stale failure'));
      await Promise.resolve();
    });
    expect(result.current.challengeSubmitStatus).toBe('idle');
  });

  it('(d) sendChallenge 拒絕自我挑戰，且 useChallenges.pendingCount 不含自己發起的 pending 挑戰', async () => {
    const insertMock = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({ data: { id: 'new-ch-1' }, error: null }),
      }),
    });

    supabaseMocks.from.mockImplementation((table: string) => {
      if (table === 'challenges') {
        return {
          insert: insertMock,
          select: vi.fn().mockReturnValue({
            or: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: 'ch-self-sent',
                    challenger_id: 'user-a',
                    opponent_id: 'user-b',
                    bank_id: 'bank-1',
                    status: 'pending',
                    challenger_score: null,
                    opponent_score: null,
                    current_turn: 'user-b',
                    winner_id: null,
                    created_at: '2026-12-03T00:00:00Z',
                    updated_at: '2026-12-03T00:00:00Z',
                  },
                  {
                    id: 'ch-incoming-pending',
                    challenger_id: 'user-c',
                    opponent_id: 'user-a',
                    bank_id: 'bank-1',
                    status: 'pending',
                    challenger_score: null,
                    opponent_score: null,
                    current_turn: 'user-a',
                    winner_id: null,
                    created_at: '2026-12-03T00:01:00Z',
                    updated_at: '2026-12-03T00:01:00Z',
                  },
                  {
                    id: 'ch-active',
                    challenger_id: 'user-c',
                    opponent_id: 'user-a',
                    bank_id: 'bank-1',
                    status: 'active',
                    challenger_score: null,
                    opponent_score: null,
                    current_turn: 'user-a',
                    winner_id: null,
                    created_at: '2026-12-03T00:02:00Z',
                    updated_at: '2026-12-03T00:02:00Z',
                  },
                ],
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'profiles' || table === 'banks') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue({ data: [], error: null }),
          }),
        };
      }
      return {};
    });

    // 1. 負向：自我挑戰應回傳 null 且不呼叫 insert
    const selfRes = await sendChallenge('user-a', 'bank-1');
    expect(selfRes).toBeNull();
    expect(insertMock).not.toHaveBeenCalled();

    // 2. 正向：挑戰他人應成功呼叫 insert 並回傳 id
    const otherRes = await sendChallenge('user-b', 'bank-1');
    expect(otherRes).toBe('new-ch-1');
    expect(insertMock).toHaveBeenCalledTimes(1);

    // 3. pendingCount 僅計算 opponentId === 'user-a' 且 status === 'pending' 的挑戰 (1 筆)
    const { result } = renderHook(() => useChallenges(true, 'user-a'));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.challenges).toHaveLength(3);
    expect(result.current.pendingCount).toBe(1);

    // 4. 空挑戰列短路：不應觸發 profiles / banks .in('id', [])
    supabaseMocks.from.mockClear();
    supabaseMocks.from.mockImplementation((table: string) => {
      if (table === 'challenges') {
        return {
          select: vi.fn().mockReturnValue({
            or: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected query on table ${table} when challenges is empty`);
    });
    const emptyChallenges = await getMyChallenges();
    expect(emptyChallenges).toEqual([]);
  });

  it('(e) handleExitQuiz() 於挑戰完賽（submitted 或 failed 放棄）後不重發 RPC 且不復活 localStorage 快照', async () => {
    const repo = createMockRepository({ 'bank-1': [sampleQuestions[0]] });

    // 情境 1：已成功送分後呼叫 handleExitQuiz()
    const onChallengeCompleteOk = vi.fn<(challengeId: string, score: number) => Promise<boolean>>(async () => true);
    const { result: okHook } = renderHook(() =>
      useQuizEngine({
        banks: sampleBanks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange: vi.fn(),
        loading: false,
        toast: { warning: vi.fn() },
        onChallengeComplete: onChallengeCompleteOk,
      })
    );

    await act(async () => {
      await okHook.current.startChallengeQuiz('ch-submitted-exit', 'bank-1');
    });
    act(() => {
      okHook.current.handleAnswer(true, '2');
    });
    act(() => {
      okHook.current.nextQuestion();
    });

    await waitFor(() => {
      expect(okHook.current.challengeSubmitStatus).toBe('submitted');
    });
    expect(onChallengeCompleteOk).toHaveBeenCalledTimes(1);
    expect(getQuizSession()).toBeNull();

    await act(async () => {
      await okHook.current.handleExitQuiz();
    });

    expect(onChallengeCompleteOk).toHaveBeenCalledTimes(1);
    expect(getQuizSession()).toBeNull();
    expect(okHook.current.quizState.isFinished).toBe(false);
    expect(okHook.current.quizState.activeQuestions).toHaveLength(0);

    // 情境 2：送分失敗後使用者確認放棄並呼叫 handleExitQuiz()
    const onChallengeCompleteFail = vi.fn<(challengeId: string, score: number) => Promise<boolean>>(async () => false);
    const { result: failHook } = renderHook(() =>
      useQuizEngine({
        banks: sampleBanks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange: vi.fn(),
        loading: false,
        toast: { warning: vi.fn() },
        onChallengeComplete: onChallengeCompleteFail,
      })
    );

    await act(async () => {
      await failHook.current.startChallengeQuiz('ch-failed-exit', 'bank-1');
    });
    act(() => {
      failHook.current.handleAnswer(true, '2');
    });
    act(() => {
      failHook.current.nextQuestion();
    });

    await waitFor(() => {
      expect(failHook.current.challengeSubmitStatus).toBe('failed');
    });
    expect(onChallengeCompleteFail).toHaveBeenCalledTimes(1);
    expect(getQuizSession()?.challengeId).toBe('ch-failed-exit');

    await act(async () => {
      await failHook.current.handleExitQuiz();
    });

    expect(onChallengeCompleteFail).toHaveBeenCalledTimes(1);
    expect(getQuizSession()).toBeNull();
    expect(failHook.current.quizState.isFinished).toBe(false);
    expect(failHook.current.quizState.activeQuestions).toHaveLength(0);
  });
});
