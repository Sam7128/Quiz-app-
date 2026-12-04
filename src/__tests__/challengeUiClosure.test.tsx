import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ChallengeList } from '../../components/ChallengeList';
import { QuizResult } from '../../components/QuizResult';
import { QuizCard } from '../../components/QuizCard';
import { AppContent } from '../../components/AppContent';
import type { ChallengeWithDetails } from '../../services/challenges';
import type { Question } from '../../types';

const uiClosureMocks = vi.hoisted(() => ({
  confirmDialog: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user-1', email: 'test@example.com' },
    loading: false,
    signOut: vi.fn(),
  }),
}));

vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('../../components/ConfirmDialog', () => ({
  useConfirm: () => uiClosureMocks.confirmDialog,
}));

vi.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({
    theme: 'light',
    setTheme: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));

vi.mock('../../contexts/RepositoryContext', () => ({
  useRepository: () => ({}),
}));

vi.mock('../../hooks/useAchievements', () => ({
  useAchievements: () => ({
    unlockedIds: [],
    loading: false,
    unlockAchievement: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('../../hooks/useBattleSystem', () => ({
  useBattleSystem: () => ({
    battleState: {
      isActive: false,
      streak: 0,
      maxStreak: 0,
      monster: { id: 'slime', name: 'Slime', maxHp: 100, currentHp: 100, image: '' },
      playerHp: 100,
      maxPlayerHp: 100,
      totalDamageDealt: 0,
      questionsAnswered: 0,
      skillsUnlocked: [],
      pendingSkill: null,
      lastDamage: 0,
      isCritical: false,
    },
    activePresentationEvent: null,
    completePresentationEvent: vi.fn(),
    triggerAnswer: vi.fn(),
    startBattle: vi.fn(),
    endBattle: vi.fn(),
    resetForNewChunk: vi.fn(),
    resumeBattle: vi.fn(),
  }),
}));

describe('Challenge UI Closure (Group 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it('(a) 被挑戰者與發起者視角下 ChallengeList 左欄皆為「你」且分數與對方名稱完全對齊', () => {
    const completedChallenge: ChallengeWithDetails = {
      id: 'ch-1',
      challengerId: 'user-alice',
      opponentId: 'user-bob',
      bankId: 'bank-1',
      status: 'completed',
      challengerScore: 7,
      opponentScore: 9,
      currentTurn: null,
      winnerId: 'user-bob',
      createdAt: '2026-12-03T10:00:00Z',
      updatedAt: '2026-12-03T10:05:00Z',
      challengerName: 'Alice',
      opponentName: 'Bob',
      bankName: 'TypeScript 題庫',
    };

    // 1. 被挑戰者 (Bob) 視角：左欄「你」= 9，右欄「Alice」= 7
    const { rerender } = render(
      <ChallengeList
        challenges={[completedChallenge]}
        currentUserId="user-bob"
        onAccept={vi.fn()}
        onDecline={vi.fn()}
        onStartChallenge={vi.fn()}
      />
    );

    const vsRow = screen.getByText('vs').parentElement!;
    const columns = vsRow.querySelectorAll(':scope > div.text-center');
    expect(columns).toHaveLength(2);

    expect(within(columns[0] as HTMLElement).getByText('9')).toBeInstanceOf(HTMLElement);
    expect(within(columns[0] as HTMLElement).getByText('你')).toBeInstanceOf(HTMLElement);
    expect(within(columns[1] as HTMLElement).getByText('7')).toBeInstanceOf(HTMLElement);
    expect(within(columns[1] as HTMLElement).getByText('Alice')).toBeInstanceOf(HTMLElement);

    // 2. 正向對照：發起者 (Alice) 視角：左欄「你」= 7，右欄「Bob」= 9
    rerender(
      <ChallengeList
        challenges={[completedChallenge]}
        currentUserId="user-alice"
        onAccept={vi.fn()}
        onDecline={vi.fn()}
        onStartChallenge={vi.fn()}
      />
    );

    const vsRowAlice = screen.getByText('vs').parentElement!;
    const aliceColumns = vsRowAlice.querySelectorAll(':scope > div.text-center');
    expect(within(aliceColumns[0] as HTMLElement).getByText('7')).toBeInstanceOf(HTMLElement);
    expect(within(aliceColumns[0] as HTMLElement).getByText('你')).toBeInstanceOf(HTMLElement);
    expect(within(aliceColumns[1] as HTMLElement).getByText('9')).toBeInstanceOf(HTMLElement);
    expect(within(aliceColumns[1] as HTMLElement).getByText('Bob')).toBeInstanceOf(HTMLElement);
  });

  it('(b) QuizResult 於 failed 顯示重試並觸發 onRetryChallengeSubmit，於 submitted 顯示完成與返回好友挑戰按鈕', () => {
    const onRetryChallengeSubmit = vi.fn();
    const onReturnToSocial = vi.fn();

    // 1. 失敗態：顯示失敗警示與重試按鈕
    const { rerender } = render(
      <QuizResult
        score={8}
        totalQuestions={10}
        wrongQuestions={[]}
        onRetry={vi.fn()}
        onRestart={vi.fn()}
        onHome={vi.fn()}
        challengeId="ch-99"
        challengeSubmitStatus="failed"
        onRetryChallengeSubmit={onRetryChallengeSubmit}
        onReturnToSocial={onReturnToSocial}
      />
    );

    expect(screen.getByText('80%')).toBeInstanceOf(HTMLElement);
    expect(screen.getByText('挑戰成績送出失敗，請重試')).toBeInstanceOf(HTMLElement);
    const retryBtn = screen.getByRole('button', { name: /重試送出成績/ });
    fireEvent.click(retryBtn);
    expect(onRetryChallengeSubmit).toHaveBeenCalledTimes(1);

    // 2. 成功態：顯示完成提示與返回好友挑戰按鈕
    rerender(
      <QuizResult
        score={8}
        totalQuestions={10}
        wrongQuestions={[]}
        onRetry={vi.fn()}
        onRestart={vi.fn()}
        onHome={vi.fn()}
        challengeId="ch-99"
        challengeSubmitStatus="submitted"
        onRetryChallengeSubmit={onRetryChallengeSubmit}
        onReturnToSocial={onReturnToSocial}
      />
    );

    expect(screen.getByText('挑戰成績已送出！')).toBeInstanceOf(HTMLElement);
    expect(screen.queryByRole('button', { name: /重試送出成績/ })).toBeNull();
    const returnBtn = screen.getByRole('button', { name: /返回好友挑戰/ });
    fireEvent.click(returnBtn);
    expect(onReturnToSocial).toHaveBeenCalledTimes(1);

    // 3. 邊界與非挑戰對照：totalQuestions === 0 不顯示 NaN%，非挑戰局不顯示挑戰提示
    rerender(
      <QuizResult
        score={0}
        totalQuestions={0}
        wrongQuestions={[]}
        onRetry={vi.fn()}
        onRestart={vi.fn()}
        onHome={vi.fn()}
      />
    );
    expect(screen.getByText('0%')).toBeInstanceOf(HTMLElement);
    expect(screen.queryByText(/NaN%/)).toBeNull();
    expect(screen.queryByText(/挑戰成績/)).toBeNull();
    expect(screen.queryByRole('button', { name: /返回好友挑戰/ })).toBeNull();
  });

  it('(c) AppContent 挑戰交分失敗且有錯題時點擊「立即複習錯題」須觸發 confirmDialog（取消不覆寫、確認才進入 retry_session）', async () => {
    const startQuizMock = vi.fn(async () => {});
    const settleCurrentSessionMock = vi.fn(async () => true);
    const wrongQ: Question = {
      id: 'q1',
      question: '1 + 1 = ?',
      options: ['1', '2'],
      answer: '2',
    };

    const renderAppContent = () =>
      render(
        <AppContent
          user={{ id: 'user-1', email: 'test@example.com' } as never}
          loading={false}
          guestMode={false}
          state={{
            view: 'quiz',
            gameMode: false,
            isSettingsOpen: false,
            sharingBank: null,
            banks: [{ id: 'bank-1', name: 'Bank 1', createdAt: 1, questionCount: 1 }],
            folders: [],
            editingBankId: 'bank-1',
            selectedQuizBankIds: ['bank-1'],
            editingQuestions: [wrongQ],
            mistakeLog: {},
          }}
          actions={{
            dispatch: vi.fn(),
            signOut: vi.fn(),
            handleViewChange: vi.fn(),
            handleToggleGameMode: vi.fn(),
            handleSystemNuke: vi.fn(async () => {}),
            handleShare: vi.fn(),
            handleStartMistakes: vi.fn(),
            handlePracticeMistakes: vi.fn(),
            handleCreateFolder: vi.fn(),
            handleDeleteFolder: vi.fn(),
            handleBatchDelete: vi.fn(async () => {}),
            handleMoveBank: vi.fn(async () => {}),
            handleEditingBankChange: vi.fn(),
            handleToggleQuizBank: vi.fn(),
            handleSelectAll: vi.fn(),
            refreshBanksData: vi.fn(async () => []),
            setMistakeLog: vi.fn(),
          }}
          quizEngine={{
            quizState: {
              currentQuestionIndex: 0,
              score: 0,
              totalQuestions: 1,
              isFinished: true,
              activeQuestions: [wrongQ],
              mode: 'challenge',
              wrongQuestionIds: ['q1'],
              userAnswerMap: { q1: '1' },
              challengeId: 'ch-failed-retry',
            },
            quizSessionId: 'session-1',
            sessionStartTime: 1000,
            sessionBankIds: ['bank-1'],
            showResumePrompt: false,
            pendingSession: null,
            restoreSession: vi.fn(async () => {}),
            dismissResumePrompt: vi.fn(),
            startQuiz: startQuizMock,
            handleExitQuiz: vi.fn(async () => true),
            startChallengeQuiz: vi.fn(async () => {}),
            handleAnswer: vi.fn(),
            nextQuestion: vi.fn(),
            trackQuizCompletion: vi.fn(async () => {}),
            startQuizByBank: vi.fn(async () => {}),
            settleCurrentSession: settleCurrentSessionMock,
            challengeSubmitStatus: 'failed',
            retryChallengeSubmission: vi.fn(async () => false),
          }}
          challengesState={{
            challenges: [],
            loading: false,
            pendingCount: 0,
            refresh: vi.fn(async () => {}),
            accept: vi.fn(async () => true),
            decline: vi.fn(async () => true),
            submitScore: vi.fn(async () => false),
            createChallenge: vi.fn(async () => null),
          }}
          chunkedPractice={{
            activeSessions: [],
            chunkSizeOptions: [20, 50],
            isCreatingSession: false,
            summary: null,
            createSession: vi.fn(async () => {}),
            continueSession: vi.fn(async () => {}),
            abandonSession: vi.fn(async () => {}),
            continueFromSummary: vi.fn(async () => {}),
            dismissSummary: vi.fn(),
          }}
          repository={{} as never}
        />
      );

    renderAppContent();
    const retryWrongBtn = screen.getByRole('button', { name: /立即複習錯題/ });

    // 1. 負向：使用者取消確認對話框時不得呼叫 startQuiz 覆寫挑戰
    uiClosureMocks.confirmDialog.mockResolvedValueOnce(false);
    fireEvent.click(retryWrongBtn);
    await waitFor(() => {
      expect(uiClosureMocks.confirmDialog).toHaveBeenCalledTimes(1);
    });
    expect(startQuizMock).not.toHaveBeenCalled();

    // 2. 正向：使用者確認離開後才進入 retry_session
    uiClosureMocks.confirmDialog.mockResolvedValueOnce(true);
    fireEvent.click(retryWrongBtn);
    await waitFor(() => {
      expect(startQuizMock).toHaveBeenCalledWith(1, 'retry_session', ['q1'], ['bank-1']);
    });
  });

  it('(d) QuizCard 連點 20 次僅觸發 onAnswer 1 次，且 onAnswer 首次拋錯時鎖自動釋放允許重試作答', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onAnswer = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('Simulated runtime error');
      })
      .mockImplementation(() => {});

    const sampleQuestion: Question = {
      id: 'q-lock',
      question: 'What is 2+2?',
      options: ['4', '5'],
      answer: '4',
      type: 'single',
    };

    render(
      <QuizCard
        question={sampleQuestion}
        currentIndex={0}
        totalQuestions={2}
        onAnswer={onAnswer}
        onNext={vi.fn()}
        isLastQuestion={false}
        onExit={vi.fn()}
        gameMode={false}
        quizSessionId="session-lock-test"
      />
    );

    const optionBtn = screen.getByRole('button', { name: /4/ });

    // 1. 首次點擊拋錯：鎖應釋放，按鈕保持可點，不顯示「下一題」
    fireEvent.click(optionBtn);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect((optionBtn as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /下一題/ })).toBeNull();

    // 2. 鎖釋放後連點 20 次：應僅再觸發 1 次 onAnswer（共 2 次）並顯示「下一題」
    for (let i = 0; i < 20; i++) {
      fireEvent.click(optionBtn);
    }
    expect(onAnswer).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /下一題/ })).toBeInstanceOf(HTMLElement);
    });

    errorSpy.mockRestore();
  });
});
