import { Dispatch, SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { AppView, BankMetadata, MistakeLog, Question, QuizMode, QuizState } from '../types';
import { createSpacedRepetitionItem, getDueQuestions, updateSpacedRepetition } from '../services/spacedRepetition';
import { clearQuizSession, getQuizSession, saveQuizSession } from '../services/storage';
import { getSharedBattlePersistence } from '../services/battle/battlePersistence';
import { IStorageRepository } from '../services/repository';
import { ChallengeSubmitStatus, ChunkMeta, MistakeDetail, RecentMistakeSession, SavedQuizProgress } from '../types/battleTypes';

const clearSharedBattleV2 = async (): Promise<void> => {
  let storage: Storage | null = null;
  try {
    storage = typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    storage = null;
  }
  await getSharedBattlePersistence(storage).clearV2();
};

const shuffleArray = <T,>(array: T[]): T[] => {
  const newArray = [...array];
  for (let i = newArray.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [newArray[i], newArray[j]] = [newArray[j], newArray[i]];
  }
  return newArray;
};

const toBoundedInt = (value: unknown, min: number, max: number, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
};

interface UseQuizEngineOptions {
  banks: BankMetadata[];
  selectedQuizBankIds: string[];
  repository: IStorageRepository;
  setMistakeLog: Dispatch<SetStateAction<MistakeLog>>;
  onViewChange: (view: AppView) => void;
  loading: boolean;
  toast: { warning: (message: string) => void };
  onChallengeStart?: (challengeId: string) => void;
  onChallengeComplete?: (challengeId: string, score: number) => Promise<boolean>;
  onChunkComplete?: (payload: { chunkMeta: ChunkMeta; score: number; wrongQuestionIds: string[] }) => Promise<void> | void;
  onChunkDraftUpdate?: (payload: {
    currentQuestionIndex: number;
    score: number;
    wrongQuestionIds: string[];
    userAnswerMap?: Record<string, string | string[]>;
  }) => void;
  trackQuizCompletion?: (data: { score: number; totalQuestions: number }) => Promise<void>;
}

export const useQuizEngine = ({
  banks,
  selectedQuizBankIds,
  repository,
  setMistakeLog,
  onViewChange,
  loading,
  toast,
  onChallengeStart,
  onChallengeComplete,
  onChunkComplete,
  onChunkDraftUpdate,
  trackQuizCompletion
}: UseQuizEngineOptions) => {
  const [quizState, setQuizState] = useState<QuizState>({
    currentQuestionIndex: 0,
    score: 0,
    totalQuestions: 0,
    isFinished: false,
    activeQuestions: [],
    mode: 'random',
    wrongQuestionIds: [],
    userAnswerMap: {}
  });
  // Bank IDs actually used by the current active quiz session.
  // This must stay consistent even when dashboard selection changes.
  const [sessionBankIds, setSessionBankIds] = useState<string[]>(selectedQuizBankIds);
  const [sessionStartTime, setSessionStartTime] = useState<number | null>(null);
  const [currentSessionMistakes, setCurrentSessionMistakes] = useState<MistakeDetail[]>([]);
  const [showResumePrompt, setShowResumePrompt] = useState(false);
  const [pendingSession, setPendingSession] = useState<SavedQuizProgress | null>(null);
  const lastChunkCompletionRef = useRef<string | null>(null);
  const lastAutoSettledSessionIdRef = useRef<string | null>(null);
  const lastAnsweredQuestionIndexRef = useRef<number | null>(null);
  const isProcessingRef = useRef(false);
  const [quizSessionId, setQuizSessionId] = useState<string>(() => crypto.randomUUID());
  const quizSessionIdRef = useRef<string>(quizSessionId);
  const statsSettledSessionIdsRef = useRef<Set<string>>(new Set());
  const achievementsSettledSessionIdsRef = useRef<Set<string>>(new Set());
  const inFlightSettlementRef = useRef<{ sessionId: string; promise: Promise<boolean> } | null>(null);
  const requestTicketRef = useRef(0);
  const accumulatedMsRef = useRef(0);
  const isExitingRef = useRef(false);
  const inFlightExitRef = useRef<Promise<boolean> | null>(null);
  const [challengeSubmitStatus, setChallengeSubmitStatus] = useState<ChallengeSubmitStatus>('idle');
  const inFlightChallengeSubmitRef = useRef<{ sessionId: string; promise: Promise<boolean> } | null>(null);
  const challengeSubmittedSessionIdsRef = useRef<Set<string>>(new Set());

  const updateQuizSessionId = useCallback((nextId: string) => {
    quizSessionIdRef.current = nextId;
    setQuizSessionId(nextId);
  }, []);

  const settleCurrentSession = useCallback(async (reason: string = 'finish'): Promise<boolean> => {
    if (!sessionStartTime) return false;
    const currentSessionId = quizSessionIdRef.current;

    if (inFlightSettlementRef.current && inFlightSettlementRef.current.sessionId === currentSessionId) {
      return inFlightSettlementRef.current.promise;
    }

    const answeredCount = quizState.isFinished
      ? quizState.totalQuestions
      : (quizState.score + quizState.wrongQuestionIds.length);
    const correctCount = quizState.score;

    const alreadyStatsSettled = statsSettledSessionIdsRef.current.has(currentSessionId);
    const needsAchievements = answeredCount > 0 && Boolean(trackQuizCompletion);
    const alreadyAchievementsSettled = !needsAchievements || achievementsSettledSessionIdsRef.current.has(currentSessionId);

    if (alreadyStatsSettled && alreadyAchievementsSettled) {
      return true;
    }

    const settlementPromise = (async (): Promise<boolean> => {
      const elapsedMs = accumulatedMsRef.current + Math.max(0, Date.now() - sessionStartTime);
      const durationSeconds = Math.max(1, Math.round(elapsedMs / 1000));

      // Quiz touch filter: If 0 questions answered and duration < 5 seconds, skip recording safely
      if (answeredCount === 0 && durationSeconds < 5) {
        statsSettledSessionIdsRef.current.add(currentSessionId);
        achievementsSettledSessionIdsRef.current.add(currentSessionId);
        return true;
      }

      // Record study session and track quiz completion with two-phase idempotency
      try {
        if (!statsSettledSessionIdsRef.current.has(currentSessionId)) {
          await repository.recordStudySession(answeredCount, correctCount, durationSeconds, 'quiz');
          statsSettledSessionIdsRef.current.add(currentSessionId);
        }
        if (answeredCount > 0 && trackQuizCompletion && !achievementsSettledSessionIdsRef.current.has(currentSessionId)) {
          await trackQuizCompletion({ score: correctCount, totalQuestions: answeredCount });
          achievementsSettledSessionIdsRef.current.add(currentSessionId);
        }
        if (answeredCount > 0) {
          try {
            await repository.updateStreak();
          } catch (streakErr) {
            console.warn(`[QuizEngine] settleCurrentSession (${reason}) updateStreak error (fault-isolated):`, streakErr);
          }
        }
        return true;
      } catch (storageErr) {
        console.warn(`[QuizEngine] settleCurrentSession (${reason}) storage error (fault-isolated):`, storageErr);
        return false;
      }
    })();

    inFlightSettlementRef.current = { sessionId: currentSessionId, promise: settlementPromise };
    try {
      return await settlementPromise;
    } finally {
      if (inFlightSettlementRef.current?.promise === settlementPromise) {
        inFlightSettlementRef.current = null;
      }
    }
  }, [quizState.isFinished, quizState.score, quizState.totalQuestions, quizState.wrongQuestionIds.length, repository, sessionStartTime, trackQuizCompletion]);

  useEffect(() => {
    if (quizState.mode === 'chunked' || isExitingRef.current) {
      return;
    }
    const keepPendingChallengeSnapshot =
      quizState.mode === 'challenge' &&
      Boolean(quizState.challengeId) &&
      challengeSubmitStatus !== 'submitted';

    if (quizState.activeQuestions.length > 0 && (!quizState.isFinished || keepPendingChallengeSnapshot)) {
      saveQuizSession({
        bankIds: sessionBankIds,
        questionIds: quizState.activeQuestions.map(q => String(q.id)),
        currentIndex: quizState.currentQuestionIndex,
        score: quizState.score,
        wrongQuestionIds: quizState.wrongQuestionIds,
        savedAt: Date.now(),
        mode: quizState.mode,
        sessionId: quizSessionId,
        startedAt: sessionStartTime ?? undefined,
        accumulatedMs: accumulatedMsRef.current + (sessionStartTime ? Math.max(0, Date.now() - sessionStartTime) : 0),
        userAnswerMap: quizState.userAnswerMap,
        challengeId: quizState.challengeId,
        isFinished: quizState.isFinished,
        challengeSubmitStatus,
      });
    } else if (quizState.isFinished) {
      clearQuizSession();
    }
  }, [challengeSubmitStatus, quizSessionId, quizState, sessionBankIds, sessionStartTime]);

  useEffect(() => {
    if (
      quizState.mode === 'chunked' &&
      quizState.chunkMeta &&
      !quizState.isFinished &&
      quizState.activeQuestions.length > 0
    ) {
      onChunkDraftUpdate?.({
        currentQuestionIndex: quizState.currentQuestionIndex,
        score: quizState.score,
        wrongQuestionIds: quizState.wrongQuestionIds,
        ...(quizState.userAnswerMap && Object.keys(quizState.userAnswerMap).length > 0
          ? { userAnswerMap: quizState.userAnswerMap }
          : {}),
      });
    }
  }, [onChunkDraftUpdate, quizState]);

  useEffect(() => {
    if (!onChunkComplete) return;
    if (quizState.mode !== 'chunked' || !quizState.chunkMeta || !quizState.isFinished) return;
    const completionId = `${quizState.chunkMeta.sessionId}:${quizState.chunkMeta.chunkIndex}`;
    if (lastChunkCompletionRef.current === completionId) return;
    lastChunkCompletionRef.current = completionId;

    const chunkMeta = quizState.chunkMeta;
    void (async () => {
      // ✅ C-02: Chunk 答完單一擁有點，先結算學習統計，再觸發 Chunk 完成狀態更新
      const settled = await settleCurrentSession('chunk_complete');
      if (!settled) {
        toast?.warning?.('分階段學習統計儲存失敗，請重試結算');
        lastChunkCompletionRef.current = null; // 允許重試
        return;
      }
      await onChunkComplete({
        chunkMeta,
        score: quizState.score,
        wrongQuestionIds: quizState.wrongQuestionIds,
      });
    })();
  }, [onChunkComplete, quizState, settleCurrentSession, toast]);

  const submitChallengeResult = useCallback(async (
    targetSessionId: string,
    challengeId: string,
    score: number
  ): Promise<boolean> => {
    if (!onChallengeComplete) return false;
    if (challengeSubmittedSessionIdsRef.current.has(targetSessionId)) {
      if (quizSessionIdRef.current === targetSessionId) {
        setChallengeSubmitStatus('submitted');
      }
      return true;
    }
    if (inFlightChallengeSubmitRef.current && inFlightChallengeSubmitRef.current.sessionId === targetSessionId) {
      return inFlightChallengeSubmitRef.current.promise;
    }

    if (quizSessionIdRef.current === targetSessionId) {
      setChallengeSubmitStatus('submitting');
    }

    const submitPromise = (async (): Promise<boolean> => {
      try {
        const ok = await onChallengeComplete(challengeId, score);
        if (ok) {
          challengeSubmittedSessionIdsRef.current.add(targetSessionId);
          if (quizSessionIdRef.current === targetSessionId) {
            setChallengeSubmitStatus('submitted');
            clearQuizSession();
          }
          return true;
        }
        if (quizSessionIdRef.current === targetSessionId) {
          setChallengeSubmitStatus('failed');
        }
        return false;
      } catch (err) {
        console.warn('[QuizEngine] submitChallengeResult failed (fault-isolated):', err);
        if (quizSessionIdRef.current === targetSessionId) {
          setChallengeSubmitStatus('failed');
        }
        return false;
      }
    })();

    inFlightChallengeSubmitRef.current = { sessionId: targetSessionId, promise: submitPromise };
    try {
      return await submitPromise;
    } finally {
      if (inFlightChallengeSubmitRef.current?.promise === submitPromise) {
        inFlightChallengeSubmitRef.current = null;
      }
    }
  }, [onChallengeComplete]);

  const retryChallengeSubmission = useCallback(async (): Promise<boolean> => {
    if (quizState.mode !== 'challenge' || !quizState.isFinished || !quizState.challengeId) {
      return false;
    }
    return submitChallengeResult(quizSessionIdRef.current, quizState.challengeId, quizState.score);
  }, [quizState.challengeId, quizState.isFinished, quizState.mode, quizState.score, submitChallengeResult]);

  useEffect(() => {
    if (isExitingRef.current || quizState.mode === 'chunked' || !quizState.isFinished) return;
    const currentSessionId = quizSessionIdRef.current;
    if (lastAutoSettledSessionIdRef.current === currentSessionId) return;
    lastAutoSettledSessionIdRef.current = currentSessionId;

    const isChallengeSession = quizState.mode === 'challenge' && Boolean(quizState.challengeId);
    const challengeId = quizState.challengeId;
    const score = quizState.score;

    void (async () => {
      // Stage A: Study statistics settlement (fault-isolated from Stage B)
      if (sessionStartTime) {
        try {
          const settled = await settleCurrentSession('auto_finish');
          if (!settled) {
            toast?.warning?.('學習統計儲存失敗，請點擊「返回主頁」或「再試一次」補結算');
          }
        } catch (err) {
          console.warn('[QuizEngine] auto_finish stage A unexpected error:', err);
          toast?.warning?.('學習統計儲存失敗，請點擊「返回主頁」或「再試一次」補結算');
        }
      }

      // Stage B: Challenge score submission
      if (isChallengeSession && challengeId && onChallengeComplete) {
        await submitChallengeResult(currentSessionId, challengeId, score);
      }
    })();
  }, [
    onChallengeComplete,
    quizState.challengeId,
    quizState.isFinished,
    quizState.mode,
    quizState.score,
    sessionStartTime,
    settleCurrentSession,
    submitChallengeResult,
    toast
  ]);

  const restoreSession = useCallback(async (session: SavedQuizProgress) => {
    const ticket = ++requestTicketRef.current;
    try {
      const poolPromises = session.bankIds.map(id => repository.getQuestions(id));
      const pools = await Promise.all(poolPromises);
      if (requestTicketRef.current !== ticket) return;
      const allQuestions = pools.flat();

      const restoredQuestions = session.questionIds
        .map(id => allQuestions.find(q => String(q.id) === id))
        .filter((q): q is Question => !!q);

      if (restoredQuestions.length > 0) {
        setSessionBankIds(session.bankIds);
        const maxIndex = Math.max(restoredQuestions.length - 1, 0);
        const safeIndex = toBoundedInt(session.currentIndex, 0, maxIndex, 0);
        const safeScore = toBoundedInt(session.score, 0, restoredQuestions.length, 0);
        const restoredIdSet = new Set(restoredQuestions.map(q => String(q.id)));
        const safeWrongIds = Array.isArray(session.wrongQuestionIds)
          ? session.wrongQuestionIds.filter(id => restoredIdSet.has(id))
          : [];
        const restoredAnswerMap = session.userAnswerMap ?? {};
        const restoredAccumulatedMs =
          typeof session.accumulatedMs === 'number' && Number.isFinite(session.accumulatedMs)
            ? Math.max(0, session.accumulatedMs)
            : typeof session.startedAt === 'number' && Number.isFinite(session.startedAt)
              ? Math.max(0, session.savedAt - session.startedAt)
              : 0;

        const restoredSessionId = session.sessionId ?? crypto.randomUUID();
        const isRestoredChallengeFinished =
          session.mode === 'challenge' &&
          Boolean(session.isFinished) &&
          Boolean(session.challengeId);

        setQuizState({
          currentQuestionIndex: safeIndex,
          score: safeScore,
          totalQuestions: restoredQuestions.length,
          isFinished: isRestoredChallengeFinished,
          activeQuestions: restoredQuestions,
          mode: session.mode ?? 'random',
          wrongQuestionIds: safeWrongIds,
          challengeId: session.challengeId,
          userAnswerMap: restoredAnswerMap
        });
        accumulatedMsRef.current = restoredAccumulatedMs;
        isExitingRef.current = false;
        lastAnsweredQuestionIndexRef.current = null;
        isProcessingRef.current = false;
        if (isRestoredChallengeFinished) {
          statsSettledSessionIdsRef.current.add(restoredSessionId);
          achievementsSettledSessionIdsRef.current.add(restoredSessionId);
          lastAutoSettledSessionIdRef.current = restoredSessionId;
          setChallengeSubmitStatus(session.challengeSubmitStatus === 'submitted' ? 'submitted' : 'failed');
        } else {
          lastAutoSettledSessionIdRef.current = null;
          setChallengeSubmitStatus('idle');
        }
        updateQuizSessionId(restoredSessionId);
        setSessionStartTime(Date.now());
        onViewChange('quiz');
      } else {
        clearQuizSession();
      }
    } catch (e) {
      if (requestTicketRef.current !== ticket) return;
      console.error("Failed to restore session", e);
      clearQuizSession();
    } finally {
      if (requestTicketRef.current === ticket) {
        setShowResumePrompt(false);
        setPendingSession(null);
      }
    }
  }, [onViewChange, repository, updateQuizSessionId]);

  useEffect(() => {
    if (loading) return;
    const session = getQuizSession();
    if (session && session.questionIds.length > 0 && quizState.activeQuestions.length === 0) {
      setPendingSession(session);
      setShowResumePrompt(true);
    }
  }, [loading, quizState.activeQuestions.length]);

  const dismissResumePrompt = useCallback(() => {
    clearQuizSession();
    setShowResumePrompt(false);
    setPendingSession(null);
  }, []);

  const startQuiz = useCallback(async (
    count?: number,
    mode: QuizMode = 'random',
    specificIds?: string[],
    overrideBankIds?: string[],
    chunkMeta?: ChunkMeta,
    draftState?: {
      currentQuestionIndex: number;
      score: number;
      wrongQuestionIds: string[];
      userAnswerMap?: Record<string, string | string[]>;
    }
  ) => {
    if (mode === 'chunked' && !chunkMeta) {
      throw new Error('chunked 模式必須提供 chunkMeta');
    }

    const ticket = ++requestTicketRef.current;
    let pool: Question[] = [];

    if (mode === 'spaced_due') {
      const allBanks = await repository.getBanks();
      if (requestTicketRef.current !== ticket) return;
      const allBankIds = allBanks.map(b => b.id);

      const questionPromises = allBankIds.map(id => repository.getQuestions(id));
      const questionArrays = await Promise.all(questionPromises);
      if (requestTicketRef.current !== ticket) return;
      const allSelectedQuestions = questionArrays.flat();

      const srData = await repository.getSpacedRepetition();
      if (requestTicketRef.current !== ticket) return;
      setSessionBankIds(allBankIds);
      const allSrItems = Array.isArray(srData) ? srData : Object.values(srData);
      const dueItems = getDueQuestions(allSrItems);

      // Urgency sort: ascending nextReviewDate (longest overdue first)
      dueItems.sort((a, b) => a.nextReviewDate - b.nextReviewDate);

      const questionMap = new Map(allSelectedQuestions.map((question) => [String(question.id), question]));
      pool = dueItems
        .map((item) => questionMap.get(item.questionId))
        .filter((question): question is Question => Boolean(question));

      if (pool.length === 0) {
        toast.warning('目前沒有到期的複習題目！');
        return;
      }
    } else {
      const effectiveBankIds = overrideBankIds && overrideBankIds.length > 0
        ? overrideBankIds
        : selectedQuizBankIds;

      const questionPromises = effectiveBankIds.map(id => repository.getQuestions(id));
      const questionArrays = await Promise.all(questionPromises);
      if (requestTicketRef.current !== ticket) return;
      setSessionBankIds(effectiveBankIds);
      const allSelectedQuestions = questionArrays.flat();

      if (mode === 'mistake') {
        const log = repository.getMistakeLog();
        const mistakeIds = Object.keys(log);
        pool = allSelectedQuestions.filter(q => mistakeIds.includes(String(q.id)));
      } else if ((mode === 'retry_session' || mode === 'chunked') && specificIds) {
        const questionMap = new Map(allSelectedQuestions.map((question) => [String(question.id), question]));
        pool = specificIds
          .map((id) => questionMap.get(id))
          .filter((question): question is Question => Boolean(question));
      } else {
        pool = allSelectedQuestions;
      }

      if (pool.length === 0) {
        toast.warning("目前選擇的範圍沒有題目！");
        return;
      }
    }

    const finalQuestions = (mode === 'retry_session' || mode === 'chunked' || mode === 'spaced_due')
      ? (count ? pool.slice(0, count) : pool)
      : shuffleArray(pool).slice(0, count);

    const maxIndex = Math.max(finalQuestions.length - 1, 0);
    const safeIndex = toBoundedInt(draftState?.currentQuestionIndex, 0, maxIndex, 0);
    const safeScore = toBoundedInt(draftState?.score, 0, finalQuestions.length, 0);
    const validFinalIdSet = new Set(finalQuestions.map(q => String(q.id)));
    const safeWrong = Array.isArray(draftState?.wrongQuestionIds)
      ? draftState.wrongQuestionIds.filter(id => validFinalIdSet.has(id))
      : [];

    if (!(mode === 'chunked' && Boolean(draftState))) {
      await clearSharedBattleV2();
      if (requestTicketRef.current !== ticket) return;
    }

    setQuizState({
      currentQuestionIndex: safeIndex,
      score: safeScore,
      totalQuestions: finalQuestions.length,
      isFinished: false,
      activeQuestions: finalQuestions,
      mode: mode,
      wrongQuestionIds: safeWrong,
      chunkMeta,
      userAnswerMap: draftState?.userAnswerMap ?? {},
    });
    accumulatedMsRef.current = 0;
    isExitingRef.current = false;
    lastChunkCompletionRef.current = null;
    lastAutoSettledSessionIdRef.current = null;
    lastAnsweredQuestionIndexRef.current = null;
    isProcessingRef.current = false;
    setChallengeSubmitStatus('idle');
    const nextSessionId = (mode === 'chunked' && chunkMeta?.sessionId)
      ? `${chunkMeta.sessionId}:${chunkMeta.chunkIndex}`
      : crypto.randomUUID();
    updateQuizSessionId(nextSessionId);
    setSessionStartTime(Date.now());
    setCurrentSessionMistakes([]);

    onViewChange(mode === 'mistake' ? 'mistakes' : 'quiz');
  }, [onViewChange, repository, selectedQuizBankIds, toast, updateQuizSessionId]);

  const handlePracticeMistakes = useCallback((mistakes: MistakeDetail[]) => {
    const questions: Question[] = mistakes.map(m => ({
      id: m.questionId,
      question: m.questionText,
      options: m.options,
      answer: m.correctAnswer,
      explanation: "（來自錯題回顧）"
    }));

    if (questions.length === 0) return;

    requestTicketRef.current += 1;
    accumulatedMsRef.current = 0;
    isExitingRef.current = false;
    void clearSharedBattleV2();
    setQuizState({
      currentQuestionIndex: 0,
      score: 0,
      totalQuestions: questions.length,
      isFinished: false,
      activeQuestions: questions,
      mode: 'mistake',
      wrongQuestionIds: [],
      userAnswerMap: {}
    });
    lastAnsweredQuestionIndexRef.current = null;
    isProcessingRef.current = false;
    lastAutoSettledSessionIdRef.current = null;
    setChallengeSubmitStatus('idle');
    updateQuizSessionId(crypto.randomUUID());
    setSessionStartTime(Date.now());
    setCurrentSessionMistakes([]);
    onViewChange('quiz');
  }, [onViewChange, updateQuizSessionId]);

  const handleExitQuiz = useCallback(async (): Promise<boolean> => {
    if (inFlightExitRef.current) {
      return inFlightExitRef.current;
    }

    isExitingRef.current = true;
    const exitPromise = (async (): Promise<boolean> => {
      if (currentSessionMistakes.length > 0) {
        const session: RecentMistakeSession = {
          sessionId: crypto.randomUUID(),
          timestamp: Date.now(),
          bankNames: banks.filter(b => sessionBankIds.includes(b.id)).map(b => b.name),
          mistakes: currentSessionMistakes
        };
        repository.addRecentMistakeSession(session);
      }

      const settled = await settleCurrentSession('exit');
      if (settled) {
        accumulatedMsRef.current = 0;
        setSessionStartTime(null);
      } else {
        toast?.warning?.('學習統計儲存失敗，請檢查儲存空間或稍後重試');
      }

      lastAnsweredQuestionIndexRef.current = null;
      isProcessingRef.current = false;
      setChallengeSubmitStatus('idle');
      updateQuizSessionId(crypto.randomUUID());
      if (quizState.isFinished) {
        clearQuizSession();
        setQuizState({
          currentQuestionIndex: 0,
          score: 0,
          totalQuestions: 0,
          isFinished: false,
          activeQuestions: [],
          mode: 'random',
          wrongQuestionIds: [],
          userAnswerMap: {}
        });
      }
      onViewChange('dashboard');
      setCurrentSessionMistakes([]);
      return settled;
    })();

    inFlightExitRef.current = exitPromise;
    try {
      return await exitPromise;
    } finally {
      if (inFlightExitRef.current === exitPromise) {
        inFlightExitRef.current = null;
      }
    }
  }, [banks, currentSessionMistakes, onViewChange, quizState.isFinished, repository, sessionBankIds, settleCurrentSession, toast, updateQuizSessionId]);

  const startChallengeQuiz = useCallback(async (challengeId: string, bankId: string) => {
    const ticket = ++requestTicketRef.current;
    const questions = await repository.getQuestions(bankId);
    if (requestTicketRef.current !== ticket) return;

    if (questions.length === 0) {
      toast.warning("該題庫沒有題目！");
      return;
    }

    onChallengeStart?.(challengeId);
    setSessionBankIds([bankId]);

    await clearSharedBattleV2();
    if (requestTicketRef.current !== ticket) return;

    const shuffled = shuffleArray(questions);

    accumulatedMsRef.current = 0;
    isExitingRef.current = false;
    setQuizState({
      currentQuestionIndex: 0,
      score: 0,
      totalQuestions: shuffled.length,
      isFinished: false,
      activeQuestions: shuffled,
      mode: 'challenge',
      wrongQuestionIds: [],
      challengeId: challengeId,
      userAnswerMap: {}
    });
    lastAnsweredQuestionIndexRef.current = null;
    isProcessingRef.current = false;
    lastAutoSettledSessionIdRef.current = null;
    setChallengeSubmitStatus('idle');
    updateQuizSessionId(crypto.randomUUID());
    setSessionStartTime(Date.now());
    onViewChange('quiz');
  }, [onChallengeStart, onViewChange, repository, toast, updateQuizSessionId]);

  const handleAnswer = useCallback((isCorrect: boolean, selectedAnswer: string | string[]) => {
    if (isProcessingRef.current || lastAnsweredQuestionIndexRef.current === quizState.currentQuestionIndex) {
      return;
    }

    const currentQ = quizState.activeQuestions[quizState.currentQuestionIndex];
    if (!currentQ) return;

    isProcessingRef.current = true;
    lastAnsweredQuestionIndexRef.current = quizState.currentQuestionIndex;

    const questionId = String(currentQ.id);
    let srItem = repository.getSpacedRepetitionItem(questionId);

    if (!srItem) {
      srItem = createSpacedRepetitionItem(questionId);
    }

    const grade = isCorrect ? 4 : 1;
    const updatedSrItem = updateSpacedRepetition(srItem, grade);

    void repository.saveSpacedRepetitionItem(updatedSrItem);

    if (isCorrect) {
      setQuizState(prev => ({
        ...prev,
        score: prev.score + 1,
        userAnswerMap: { ...prev.userAnswerMap, [questionId]: selectedAnswer }
      }));
      if (quizState.mode === 'mistake') {
        repository.removeMistake(currentQ.id);
        setMistakeLog(repository.getMistakeLog());
      }
    } else {
      setQuizState(prev => ({
        ...prev,
        wrongQuestionIds: [...prev.wrongQuestionIds, String(currentQ.id)],
        userAnswerMap: { ...prev.userAnswerMap, [questionId]: selectedAnswer }
      }));
      repository.logMistake(currentQ.id, Array.isArray(selectedAnswer) ? selectedAnswer.join(', ') : selectedAnswer);
      setMistakeLog(repository.getMistakeLog());

      const mistake: MistakeDetail = {
        questionId: String(currentQ.id),
        questionText: currentQ.question,
        options: currentQ.options,
        userAnswer: selectedAnswer,
        correctAnswer: currentQ.answer
      };
      setCurrentSessionMistakes(prev => [...prev, mistake]);
    }
  }, [quizState, repository, setMistakeLog]);

  const nextQuestion = useCallback(() => {
    if (isExitingRef.current) return;
    isProcessingRef.current = false;
    setQuizState(prev => {
      if (prev.isFinished || prev.activeQuestions.length === 0) return prev;
      if (prev.currentQuestionIndex < prev.totalQuestions - 1) {
        return { ...prev, currentQuestionIndex: prev.currentQuestionIndex + 1 };
      }
      return { ...prev, isFinished: true };
    });
  }, []);

  return {
    quizState,
    quizSessionId,
    chunkMeta: quizState.chunkMeta,
    sessionStartTime,
    sessionBankIds,
    showResumePrompt,
    pendingSession,
    challengeSubmitStatus,
    retryChallengeSubmission,
    restoreSession,
    dismissResumePrompt,
    startQuiz,
    handlePracticeMistakes,
    handleExitQuiz,
    startChallengeQuiz,
    handleAnswer,
    nextQuestion,
    settleCurrentSession
  };
};
