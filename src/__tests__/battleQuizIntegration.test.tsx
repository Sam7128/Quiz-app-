import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'crypto';
import { QuizCard } from '../../components/QuizCard';
import { useQuizEngine } from '../../hooks/useQuizEngine';
import {
  BATTLE_STATE_V2_KEY,
  BATTLE_STATE_V2_SIGNATURE_KEY,
  getSharedBattlePersistence,
} from '../../services/battle/battlePersistence';
import { createInitialBattleProgress, DEFAULT_BATTLE_REGISTRY } from '../../services/battle/battleEngine';
import { IStorageRepository } from '../../services/repository';
import { BankMetadata, MistakeLog, Question } from '../../types';
import { ChunkedPracticeSession, RecentMistakeSession } from '../../types/battleTypes';

vi.mock('../../hooks/useSoundEffects', () => ({
  useSoundEffects: () => ({
    playQuizFeedback: vi.fn(),
    playBattleCue: vi.fn(),
    isSfxEnabled: false,
    toggleSfx: vi.fn(),
  }),
}));

vi.mock('../../hooks/useAchievements', () => ({
  useAchievements: () => ({
    unlockedIds: [],
  }),
}));

vi.mock('../../components/BattleArena', () => ({
  BattleArena: ({ battleState }: { battleState: { heroHp: number } }) => (
    <div data-testid="battle-hero-hp">{battleState.heroHp}</div>
  ),
}));

beforeAll(() => {
  if (typeof window !== 'undefined' && !window.crypto.subtle) {
    Object.defineProperty(window, 'crypto', {
      value: webcrypto,
      configurable: true,
      writable: true,
    });
  }
});

const questions: Question[] = [
  { id: 'q-1', question: 'Q1', options: ['A', 'B'], answer: 'A', type: 'single' },
  { id: 'q-2', question: 'Q2', options: ['C', 'D'], answer: 'C', type: 'single' },
];

const banks: BankMetadata[] = [
  { id: 'bank-1', name: 'Bank 1', createdAt: 0, questionCount: 2 },
];

const createMockRepository = (): IStorageRepository => {
  const mistakeLog: MistakeLog = {};
  return {
    getBanks: async () => banks,
    createBank: async () => banks[0],
    deleteBank: async () => {},
    updateBankFolder: async () => {},
    syncLocalToCloud: async () => ({ successIds: [], failed: [] }),
    getQuestions: async () => questions,
    saveQuestions: async () => {},
    deleteQuestionArtifacts: async () => {},
    getMistakeLog: () => mistakeLog,
    logMistake: () => {},
    removeMistake: () => {},
    clearMistakes: () => {},
    getSpacedRepetition: async () => [],
    saveSpacedRepetitionItem: async () => {},
    getSpacedRepetitionItem: () => null,
    clearSpacedRepetition: () => {},
    recordStudySession: async () => {},
    getStudyStats: async () => ({ studyDays: 0, totalQuestions: 0, totalCorrect: 0, accuracyRate: 0, totalDurationSeconds: 0 }),
    getDailyStats: async () => [],
    getAchievements: async () => [],
    unlockAchievement: async () => {},
    getStreak: async () => ({ currentStreak: 0, longestStreak: 0, lastStudyDate: null }),
    updateStreak: async () => {},
    getRecentMistakeSessions: (): RecentMistakeSession[] => [],
    addRecentMistakeSession: () => {},
    clearRecentMistakeSession: () => {},
    clearAllRecentMistakes: () => {},
    getPracticeSessions: async (): Promise<ChunkedPracticeSession[]> => [],
    savePracticeSession: async () => {},
    deletePracticeSession: async () => {},
    abandonPracticeSession: async () => {},
  };
};

describe('BattlePersistence × useBattleSystem × useQuizEngine × QuizCard Integration', () => {
  beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    await getSharedBattlePersistence(window.localStorage).clearV2();
  });

  it('BM-01 & D9: chunked 首次開局→帶 draft 重整保留 V2 血量與 userAnswerMap，跨 Chunk 續練獨立結算，新局清除 V2', async () => {
    const persistence = getSharedBattlePersistence(window.localStorage);
    const sessionId = 'chunk-session-restore-v2';
    const recordStudySessionMock = vi.fn().mockResolvedValue(undefined);
    const repo = {
      ...createMockRepository(),
      recordStudySession: recordStudySessionMock,
    };
    const { result } = renderHook(() =>
      useQuizEngine({
        banks,
        selectedQuizBankIds: ['bank-1'],
        repository: repo,
        setMistakeLog: vi.fn(),
        onViewChange: vi.fn(),
        loading: false,
        toast: { warning: vi.fn() },
      })
    );

    // 1. Fresh start of Chunk 0 (no draftState) MUST produce deterministic `${sessionId}:0`
    await act(async () => {
      await result.current.startQuiz(
        2,
        'chunked',
        ['q-1', 'q-2'],
        ['bank-1'],
        { sessionId, chunkIndex: 0, totalChunks: 2 }
      );
    });

    const chunk0SessionId = `${sessionId}:0`;
    expect(result.current.quizSessionId).toBe(chunk0SessionId);

    // Persist damaged V2 battle state under the real fresh chunk0SessionId
    const damagedProgress = {
      ...createInitialBattleProgress(DEFAULT_BATTLE_REGISTRY),
      sessionId: result.current.quizSessionId,
      heroHp: 45,
      streak: 3,
      isActive: true,
    };
    await persistence.write(damagedProgress);
    expect(localStorage.getItem(BATTLE_STATE_V2_KEY)).not.toBeNull();

    // 2. Chunked resume with draftState MUST preserve same quizSessionId, V2 HP, and userAnswerMap
    await act(async () => {
      await result.current.startQuiz(
        2,
        'chunked',
        ['q-1', 'q-2'],
        ['bank-1'],
        { sessionId, chunkIndex: 0, totalChunks: 2 },
        {
          currentQuestionIndex: 1,
          score: 1,
          wrongQuestionIds: [],
          userAnswerMap: { 'q-1': 'A' },
        }
      );
    });

    expect(result.current.quizSessionId).toBe(chunk0SessionId);
    expect(result.current.quizState.userAnswerMap).toEqual({ 'q-1': 'A' });
    const loadedAfterResume = await persistence.load();
    expect(loadedAfterResume?.heroHp).toBe(45);
    expect(loadedAfterResume?.sessionId).toBe(chunk0SessionId);

    // Settle Chunk 0
    await act(async () => {
      await result.current.settleCurrentSession('chunk_complete');
    });
    expect(recordStudySessionMock).toHaveBeenCalledTimes(1);

    // 3. Resume Chunk 1 with draftState MUST get `${sessionId}:1` and settle independently (no idempotency collision)
    await act(async () => {
      await result.current.startQuiz(
        2,
        'chunked',
        ['q-1', 'q-2'],
        ['bank-1'],
        { sessionId, chunkIndex: 1, totalChunks: 2 },
        {
          currentQuestionIndex: 1,
          score: 1,
          wrongQuestionIds: [],
          userAnswerMap: { 'q-1': 'A' },
        }
      );
    });

    expect(result.current.quizSessionId).toBe(`${sessionId}:1`);
    await act(async () => {
      await result.current.settleCurrentSession('chunk_complete');
    });
    expect(recordStudySessionMock).toHaveBeenCalledTimes(2);

    // 4. Starting a brand-new standard quiz MUST clear V2 via shared persistence
    await act(async () => {
      await result.current.startQuiz(2, 'random', undefined, ['bank-1']);
    });

    expect(localStorage.getItem(BATTLE_STATE_V2_KEY)).toBeNull();
    expect(localStorage.getItem(BATTLE_STATE_V2_SIGNATURE_KEY)).toBeNull();
  });

  it('BM-09 QuizCard 整合: chunked 帶同 sessionId 重整保留原 HP，且 gameMode OFF→ON 恢復原 HP 不刷滿血', async () => {
    const persistence = getSharedBattlePersistence(window.localStorage);
    const sessionId = 'quizcard-session-hp-preserve';
    const base = createInitialBattleProgress(DEFAULT_BATTLE_REGISTRY);
    const damagedHp = Math.max(10, base.heroMaxHp - 35);
    await persistence.write({
      ...base,
      sessionId,
      heroHp: damagedHp,
      streak: 2,
      isActive: true,
    });

    const { rerender, getByTestId, unmount } = render(
      <QuizCard
        question={questions[0]}
        currentIndex={0}
        totalQuestions={2}
        onAnswer={vi.fn()}
        onNext={vi.fn()}
        isLastQuestion={false}
        onExit={vi.fn()}
        gameMode={true}
        chunkMeta={{ sessionId, chunkIndex: 0, totalChunks: 2 }}
        quizSessionId={sessionId}
      />
    );

    await waitFor(() => {
      expect(getByTestId('battle-hero-hp').textContent).toBe(String(damagedHp));
    });

    // Toggle gameMode OFF
    rerender(
      <QuizCard
        question={questions[0]}
        currentIndex={0}
        totalQuestions={2}
        onAnswer={vi.fn()}
        onNext={vi.fn()}
        isLastQuestion={false}
        onExit={vi.fn()}
        gameMode={false}
        chunkMeta={{ sessionId, chunkIndex: 0, totalChunks: 2 }}
        quizSessionId={sessionId}
      />
    );

    // Toggle gameMode back ON within same quizSessionId -> MUST keep damagedHp
    rerender(
      <QuizCard
        question={questions[0]}
        currentIndex={0}
        totalQuestions={2}
        onAnswer={vi.fn()}
        onNext={vi.fn()}
        isLastQuestion={false}
        onExit={vi.fn()}
        gameMode={true}
        chunkMeta={{ sessionId, chunkIndex: 0, totalChunks: 2 }}
        quizSessionId={sessionId}
      />
    );

    await waitFor(() => {
      expect(getByTestId('battle-hero-hp').textContent).toBe(String(damagedHp));
    });
    unmount();
  });
});
