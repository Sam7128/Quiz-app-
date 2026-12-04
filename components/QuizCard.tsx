import React, { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Question } from '../types';
import { Lightbulb, CheckCircle, XCircle, ArrowRight, CheckSquare, Square, Volume2, VolumeX, Trophy } from 'lucide-react';
import { AIHelper } from './AIHelper';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useBattleSystem } from '../hooks/useBattleSystem';
import { useSoundEffects } from '../hooks/useSoundEffects';
import { BattleArena } from './BattleArena';
import { MiniTimer } from './MiniTimer';
import { RestBreakModal } from './RestBreakModal';
import { AchievementsModal } from './AchievementsModal';
import { useAchievements } from '../hooks/useAchievements';
import { useUserSettings } from '../hooks/useUserSettings';
import { isMultipleAnswer } from '../utils/typeGuards';
import { ChunkMeta } from '../types/battleTypes';

interface QuizCardProps {
  question?: Question;
  currentIndex: number;
  totalQuestions: number;
  onAnswer: (isCorrect: boolean, selectedOption: string | string[]) => void;
  onNext: () => void;
  isLastQuestion: boolean;
  onExit: () => void;
  gameMode: boolean;
  chunkMeta?: ChunkMeta;
  // ponytail: Phase 3 整合重寫 QuizCard 測試後轉必填
  quizSessionId?: string;
}

// Motion variants extracted for stability
const QUIZ_CARD_ANIM = {
  enter: { x: 0, opacity: 1 },
  initial: { x: 20, opacity: 0 },
  exit: { x: -20, opacity: 0 },
  shake: (feedback: 'none' | 'correct' | 'incorrect') => ({ rotateZ: feedback === 'incorrect' ? [0, -1, 1, -1, 1, 0] : 0 })
};

const createAnswerEventId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `answer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

const QuizCardComponent: React.FC<QuizCardProps> = ({
  question,
  currentIndex,
  totalQuestions,
  onAnswer,
  onNext,
  isLastQuestion,
  onExit,
  gameMode,
  chunkMeta,
  quizSessionId
}) => {
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const [showHint, setShowHint] = useState(false);
  const [isAnswered, setIsAnswered] = useState(false);
  const [showExplanation, setShowExplanation] = useState(false);
  const [feedback, setFeedback] = useState<'none' | 'correct' | 'incorrect'>('none');
  const { playQuizFeedback, isSfxEnabled, toggleSfx } = useSoundEffects();

  // Timer & Rest State
  const [timerActive, setTimerActive] = useState(false);
  const [timeLeft, setTimeLeft] = useState(25 * 60);
  const [questionsSinceBreak, setQuestionsSinceBreak] = useState(0);
  const [showRestModal, setShowRestModal] = useState(false);
  const [suppressRestModal, setSuppressRestModal] = useState(false);
  const [showAchievements, setShowAchievements] = useState(false);
  const restModalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const explanationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isWaitingForBattlePresentationRef = useRef(false);
  const hasSeenPresentationEventRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const isAnsweredRef = useRef(false);
  const isAdvancingRef = useRef(false);
  const lastChunkBoundaryRef = useRef<string | null>(null);
  const lastGameModeRef = useRef<boolean | null>(null);

  const clearPendingTimers = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (explanationTimerRef.current) {
      clearTimeout(explanationTimerRef.current);
      explanationTimerRef.current = null;
    }
    if (restModalTimerRef.current) {
      clearTimeout(restModalTimerRef.current);
      restModalTimerRef.current = null;
    }
    isWaitingForBattlePresentationRef.current = false;
    hasSeenPresentationEventRef.current = false;
  };

  const { unlockedIds } = useAchievements();
  const { getUserSettings } = useUserSettings();

  // Timer Effect
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;
    if (timerActive && timeLeft > 0) {
      interval = setInterval(() => {
        setTimeLeft((prev) => prev - 1);
      }, 1000);
    } else if (timeLeft === 0) {
      setTimerActive(false);
    }
    return () => clearInterval(interval);
  }, [timerActive, timeLeft]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (restModalTimerRef.current) clearTimeout(restModalTimerRef.current);
      if (explanationTimerRef.current) clearTimeout(explanationTimerRef.current);
    };
  }, []);

  // 戰鬥系統 Hook
  const {
    battleState,
    isInitialized,
    triggerAnswer,
    startBattle,
    resumeBattle,
    endBattle,
    resetForNewChunk,
    activePresentationEvent,
    completePresentationEvent,
  } = useBattleSystem({ quizSessionId });

  // 戰鬥模式演出監聽與自動切題協調
  useEffect(() => {
    if (!gameMode || !isWaitingForBattlePresentationRef.current) return;

    if (activePresentationEvent !== null) {
      hasSeenPresentationEventRef.current = true;
    } else if (hasSeenPresentationEventRef.current) {
      isWaitingForBattlePresentationRef.current = false;
      hasSeenPresentationEventRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        handleNext();
      }, 400);
    }
  }, [activePresentationEvent, gameMode, onNext]);

  const chunkBoundaryKey = chunkMeta
    ? `${chunkMeta.sessionId}:${chunkMeta.chunkIndex}`
    : (quizSessionId ?? 'single');
  const hasChunkMeta = chunkMeta !== undefined;

  // 初始化／停止戰鬥；只用穩定 chunk token，避免 rerender 重置。
  useEffect(() => {
    if (!isInitialized) return;

    if (!gameMode) {
      const shouldEndBattle = lastGameModeRef.current !== false
        || (isInitialized && battleState.isActive);
      lastGameModeRef.current = false;
      lastChunkBoundaryRef.current = null;
      if (shouldEndBattle) endBattle();
      return;
    }

    lastGameModeRef.current = true;
    if (lastChunkBoundaryRef.current === chunkBoundaryKey) return;
    lastChunkBoundaryRef.current = chunkBoundaryKey;

    const hasSameSessionProgress = Boolean(
      battleState.progress
      && (!quizSessionId || battleState.progress.sessionId === quizSessionId),
    );

    if (hasChunkMeta) {
      if (battleState.progress && quizSessionId && battleState.progress.sessionId === quizSessionId) {
        if (!battleState.isActive) {
          // ponytail: Phase 3 整合重寫 QuizCard 測試後轉必填
          resumeBattle?.();
        }
      } else {
        resetForNewChunk();
      }
    } else if (hasSameSessionProgress) {
      if (!battleState.isActive) {
        // ponytail: Phase 3 整合重寫 QuizCard 測試後轉必填
        resumeBattle?.();
      }
    } else if (!battleState.isActive) {
      startBattle();
    }
  }, [battleState.isActive, battleState.progress, chunkBoundaryKey, endBattle, gameMode, hasChunkMeta, isInitialized, quizSessionId, resetForNewChunk, resumeBattle, startBattle]);

  // Detect if question is multiple choice
  const isMultiple = useMemo(() => {
    if (!question) return false;
    return question.type === 'multiple' || isMultipleAnswer(question);
  }, [question]);

  // Normalize correct answer to array
  const correctAnswers = useMemo(() => {
    if (!question) return [];
    if (isMultipleAnswer(question)) return question.answer;
    return [question.answer];
  }, [question]);

  // Shuffle options
  const currentOptions = useMemo(() => {
    if (!question) return [];
    const arr = [...question.options];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }, [question]);

  useEffect(() => {
    clearPendingTimers();
    setSelectedOptions([]);
    setShowHint(false);
    setIsAnswered(false);
    isAnsweredRef.current = false;
    isSubmittingRef.current = false;
    isAdvancingRef.current = false;
    setShowExplanation(false);
    setFeedback('none');
  }, [question]);

  const handleNext = () => {
    if (isAdvancingRef.current) return;
    isAdvancingRef.current = true;
    clearPendingTimers();
    onNext();
  };

  const handleExit = () => {
    isAdvancingRef.current = true;
    clearPendingTimers();
    onExit();
  };

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onSelectOption: (index: number) => {
      if (index < currentOptions.length) {
        handleOptionClick(currentOptions[index]);
      }
    },
    onSubmitOrNext: () => {
      if (!isAnswered && !isAnsweredRef.current) {
        if (isMultiple) {
          if (selectedOptions.length > 0) {
            submitAnswer(selectedOptions);
          }
        } else {
          if (selectedOptions.length === 1) {
            submitAnswer(selectedOptions);
          }
        }
      } else {
        handleNext();
      }
    },
    onToggleHint: () => setShowHint(!showHint),
    onExit: handleExit
  });

  const handleOptionClick = (option: string) => {
    if (isAnswered || isAnsweredRef.current) return;

    if (isMultiple) {
      setSelectedOptions(prev => {
        if (prev.includes(option)) return prev.filter(o => o !== option);
        return [...prev, option];
      });
    } else {
      setSelectedOptions([option]);
      submitAnswer([option]);
    }
  };

  const submitAnswer = (selection: string[]) => {
    // 同步鎖防止快速雙擊／重複提交答案。
    if (isSubmittingRef.current || isAnswered || isAnsweredRef.current) return;
    isSubmittingRef.current = true;
    isAnsweredRef.current = true;
    setSelectedOptions(selection);

    try {
      // 防護：如果沒有選擇任何選項，不提交答案
      if (selection.length === 0) {
        console.warn('[QuizCard] submitAnswer called with empty selection, ignoring.');
        isAnsweredRef.current = false;
        isSubmittingRef.current = false;
        return;
      }

      const isCorrect = selection.length === correctAnswers.length &&
        selection.every(s => correctAnswers.includes(s));

      setIsAnswered(true);
      setFeedback(isCorrect ? 'correct' : 'incorrect');

      playQuizFeedback(isCorrect ? 'correct' : 'wrong');

      // 觸發戰鬥動畫
      if (gameMode) {
        triggerAnswer(isCorrect, createAnswerEventId());
      }

      const answerToPass = isMultiple ? selection : selection[0];
      onAnswer(isCorrect, answerToPass);

      // Update Rest Count
      const newCount = questionsSinceBreak + 1;
      setQuestionsSinceBreak(newCount);

      // Check Rest Break
      const settings = getUserSettings();
      if (restModalTimerRef.current) clearTimeout(restModalTimerRef.current);
      if (explanationTimerRef.current) clearTimeout(explanationTimerRef.current);
      if (!suppressRestModal && settings.restBreakInterval > 0 && newCount >= settings.restBreakInterval) {
        restModalTimerRef.current = setTimeout(() => setShowRestModal(true), 1500); // Show after feedback
      }

      explanationTimerRef.current = setTimeout(() => setShowExplanation(true), 400);

      // 答對自動切題邏輯
      if (isCorrect && settings.autoAdvanceOnCorrect) {
        if (timerRef.current) clearTimeout(timerRef.current);

        if (gameMode) {
          isWaitingForBattlePresentationRef.current = true;
          hasSeenPresentationEventRef.current = false;
          // 2000ms safety deadline 兜底
          timerRef.current = setTimeout(() => {
            isWaitingForBattlePresentationRef.current = false;
            timerRef.current = null;
            handleNext();
          }, 2000);
        } else {
          // 標準模式：延遲 800ms
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            handleNext();
          }, 800);
        }
      }
    } catch (error) {
      console.error('[QuizCard] submitAnswer caught runtime exception, releasing lock and allowing retry:', error);
      // 出錯時將狀態恢復，允許用戶重新作答/點擊
      isAnsweredRef.current = false;
      setIsAnswered(false);
      setFeedback('none');
    } finally {
      // 確保不論成功與否，在 finally 中釋放提交鎖，徹底消除永久死鎖隱患
      isSubmittingRef.current = false;
    }
  };

  const getOptionClass = (option: string) => {
    const baseClass = "w-full p-3 md:p-3.5 mb-2 text-left rounded-xl transition-all duration-200 flex items-center justify-between group relative overflow-hidden break-words";
    const isSelected = selectedOptions.includes(option);
    const isCorrect = correctAnswers.includes(option);

    // Game Mode Styling
    if (gameMode) {
      const gameModeBase = `${baseClass} border-2`;
      if (!isAnswered) {
        if (isSelected && isMultiple) {
          return `${gameModeBase} border-amber-500 bg-amber-900/30 text-amber-100 shadow-[0_0_15px_rgba(245,158,11,0.3)]`;
        }
        return `${gameModeBase} border-slate-600 bg-slate-800/70 text-slate-200 hover:border-amber-500/70 hover:bg-slate-700/80 hover:shadow-[0_0_10px_rgba(245,158,11,0.2)]`;
      }
      if (isCorrect) {
        return `${gameModeBase} border-green-500 bg-green-900/40 text-green-300 ring-1 ring-green-500 shadow-[0_0_15px_rgba(34,197,94,0.3)]`;
      }
      if (isSelected && !isCorrect) {
        return `${gameModeBase} border-red-500 bg-red-900/40 text-red-300`;
      }
      return `${gameModeBase} border-slate-700 text-slate-500 opacity-60`;
    }

    // Standard Mode Styling
    const standardBase = `${baseClass} border outline-none`;
    if (!isAnswered) {
      if (isSelected && isMultiple) {
        return `${standardBase} border-brand-500 dark:border-brand-400 bg-brand-50 dark:bg-brand-900/30 text-brand-900 dark:text-brand-100 shadow-sm focus-visible:ring-2 focus-visible:ring-brand-500/50`;
      }
      return `${standardBase} border-slate-200 dark:border-slate-600 text-slate-800 dark:text-slate-200 hover:border-brand-500 dark:hover:border-brand-400 focus-visible:border-brand-500 dark:focus-visible:border-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/20 focus-visible:bg-brand-50 dark:focus-visible:bg-brand-900/20 hover:shadow-md focus-visible:shadow-md`;
    }

    if (isCorrect) {
      return `${standardBase} border-green-500 bg-green-50 dark:bg-green-900/30 text-green-800 dark:text-green-300 ring-1 ring-green-500`;
    }

    if (isSelected && !isCorrect) {
      return `${standardBase} border-red-500 bg-red-50 dark:bg-red-900/30 text-red-800 dark:text-red-300`;
    }

    return `${standardBase} border-slate-100 dark:border-slate-700 text-slate-400 dark:text-slate-400 opacity-80`;
  };

  const renderOptionIcon = (option: string) => {
    const isSelected = selectedOptions.includes(option);
    if (!isAnswered) {
      if (isMultiple) {
        return isSelected
          ? <CheckSquare className="text-brand-600" size={24} />
          : <Square className="text-slate-300 group-hover:text-brand-400" size={24} />;
      }
      return <div className={`w-5 h-5 rounded-full border-2 ${isSelected ? 'border-brand-500 bg-brand-500' : 'border-slate-300 group-hover:border-brand-400'}`}></div>;
    }

    const isCorrect = correctAnswers.includes(option);
    if (isCorrect) return <CheckCircle className="text-green-600" size={24} />;
    if (isSelected && !isCorrect) return <XCircle className="text-red-500" size={24} />;
    return null;
  };

  const progress = totalQuestions > 0 ? ((currentIndex + 1) / totalQuestions) * 100 : 0;

  if (!question) {
    return (
      <div className="max-w-2xl mx-auto w-full px-4 md:px-0 py-12 text-center text-slate-500">
        題目載入中或已完成
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto w-full px-4 md:px-0">
      {/* Progress Bar */}
      <div className="mb-4 space-y-2">
        <div className="flex justify-between items-end text-sm font-bold text-slate-400">
          <div className="flex flex-col">
            {chunkMeta && chunkMeta.totalChunks > 1 && (
              <span className="text-xs font-extrabold text-amber-500 mb-1">
                📦 階段 {chunkMeta.chunkIndex + 1} / {chunkMeta.totalChunks}
              </span>
            )}
            <span>題目 {currentIndex + 1} / {totalQuestions}</span>
          </div>
          <div className="flex items-center gap-3">
            {/* Timer & Achievements */}
            <MiniTimer
              isActive={timerActive}
              timeLeft={timeLeft}
              onToggle={() => setTimerActive(!timerActive)}
            />
            <span>{Math.round(progress)}%</span>
            <button
              onClick={() => setShowAchievements(true)}
              className="p-1 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-full text-slate-400"
              aria-label="查看成就"
            >
              <Trophy size={16} />
            </button>
          </div>
        </div>
        <div className={`h-2 w-full rounded-full overflow-hidden ${gameMode ? 'bg-slate-700' : 'bg-slate-200'}`}>
          <motion.div
            initial={{ width: 0 }}
            animate={{ width: `${progress}%` }}
            className={`h-full rounded-full ${gameMode ? 'bg-gradient-to-r from-amber-500 to-yellow-300 shadow-[0_0_10px_rgba(245,158,11,0.5)]' : 'bg-brand-500'}`}
          />
        </div>
      </div>

      {/* 戰鬥場景 */}
      {gameMode && (battleState.isActive || battleState.failure || activePresentationEvent !== null) && (
        <BattleArena
          battleState={battleState}
          activeEvent={activePresentationEvent}
          onPresentationComplete={completePresentationEvent}
        />
      )}

      <RestBreakModal
        isOpen={showRestModal}
        questionCount={questionsSinceBreak}
        onContinue={(dontAskAgain) => {
          setShowRestModal(false);
          setQuestionsSinceBreak(0);
          if (dontAskAgain) setSuppressRestModal(true);
        }}
        onStop={() => {
          setShowRestModal(false);
          handleExit();
        }}
      />

      <AchievementsModal
        isOpen={showAchievements}
        onClose={() => setShowAchievements(false)}
        unlockedIds={unlockedIds}
      />

      <AnimatePresence mode="wait">
        <motion.div
          key={question.id}
          initial={QUIZ_CARD_ANIM.initial}
          animate={{
            ...QUIZ_CARD_ANIM.enter,
            ...QUIZ_CARD_ANIM.shake(feedback),
            transition: { rotateZ: { duration: 0.4, ease: "easeInOut" }, x: { duration: 0.3 } }
          }}
          exit={QUIZ_CARD_ANIM.exit}
          className={`rounded-3xl shadow-xl overflow-hidden ${gameMode
            ? `bg-slate-900 border-2 text-slate-100 ${feedback === 'correct' ? 'border-green-500 shadow-[0_0_20px_rgba(34,197,94,0.4)]' :
              feedback === 'incorrect' ? 'border-red-500 shadow-[0_0_20px_rgba(239,68,68,0.4)]' :
                'border-amber-700/50 shadow-[0_0_15px_rgba(245,158,11,0.15)]'
            }`
            : `bg-white dark:bg-slate-800 border ${feedback === 'correct' ? 'border-green-200 dark:border-green-700 shadow-green-100' :
              feedback === 'incorrect' ? 'border-red-200 dark:border-red-700 shadow-red-100' :
                'border-slate-100 dark:border-slate-700'
            }`
            }`}
        >
          {/* Header Area */}
          <div className="p-4 md:p-6 pb-2">
            <div className="flex justify-between items-start mb-2 md:mb-3">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400">
                  Q-{currentIndex + 1}
                </span>
                {isMultiple && (
                  <span className="inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-bold bg-indigo-100 text-indigo-700">
                    多選
                  </span>
                )}
                <button
                  onClick={toggleSfx}
                  className="p-1 text-slate-400 hover:text-brand-500 transition-colors"
                  aria-label={isSfxEnabled ? '關閉音效' : '開啟音效'}
                >
                  {isSfxEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
                </button>
                <div className="h-4 w-px bg-slate-200 mx-1"></div>
                <AIHelper question={question} userAnswer={selectedOptions} />
              </div>

              {question.hint && (
                <button
                  onClick={() => setShowHint(!showHint)}
                  className={`flex items-center gap-1 text-sm font-bold transition-colors ${showHint ? 'text-amber-500' : 'text-slate-400 hover:text-amber-500'
                    }`}
                >
                  <Lightbulb size={18} />
                  <span>{showHint ? '關閉提示' : '取得提示'}</span>
                </button>
              )}
            </div>

            <h2 className={`text-xl md:text-2xl font-bold leading-relaxed mb-2 break-words ${gameMode ? 'text-amber-100 drop-shadow-md' : 'text-slate-800 dark:text-slate-100'}`}>
              {question.question}
            </h2>

            <AnimatePresence>
              {showHint && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  className="overflow-hidden"
                >
                  <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 p-4 rounded-xl text-sm italic mb-4 break-words">
                    💡 提示: {question.hint}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Options Area */}
          <div className="px-4 md:px-6 pb-4 md:pb-6">
            <div className="space-y-1">
              {currentOptions.map((option, idx) => (
                <button
                  key={`${question.id}-${idx}`}
                  onClick={() => handleOptionClick(option)}
                  disabled={isAnswered}
                  className={getOptionClass(option)}
                >
                  <span className="font-semibold pr-4 z-10 flex items-center gap-2 break-words">
                    <span className="inline-flex w-5 h-5 items-center justify-center rounded border border-slate-400/50 text-[10px] bg-slate-100/50 dark:bg-slate-800/50 text-slate-500 font-mono shrink-0">
                      {idx + 1}
                    </span>
                    <span className="break-words">{option}</span>
                  </span>
                  <div className="shrink-0 z-10">
                    {renderOptionIcon(option)}
                  </div>
                  {isAnswered && correctAnswers.includes(option) && (
                    <motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 0.1 }}
                      className="absolute inset-0 bg-green-500"
                    />
                  )}
                </button>
              ))}
            </div>

            {isMultiple && !isAnswered && (
              <div className="mt-6 flex justify-end items-center gap-4">
                <div className="flex items-center gap-1.5 px-2 py-1 bg-slate-100 dark:bg-slate-800 rounded border border-slate-200 dark:border-slate-700 text-[10px] text-slate-400 font-mono">
                  <span className="font-bold">Enter</span> 送出
                </div>
                <button
                  onClick={() => submitAnswer(selectedOptions)}
                  disabled={selectedOptions.length === 0}
                  className={`${gameMode
                    ? 'bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 border border-amber-400/30'
                    : 'bg-brand-600 hover:bg-brand-500'
                    } disabled:opacity-50 disabled:shadow-none text-white font-bold py-3 px-10 rounded-xl shadow-lg transition-all transform active:scale-95`}
                >
                  送出答案
                </button>
              </div>
            )}

            {!isAnswered && (
              <div className="mt-4 flex justify-start items-center gap-4">
                <div className="flex items-center gap-1.5 text-[10px] text-slate-400 font-mono">
                  <span className="px-1.5 py-0.5 bg-slate-100 dark:bg-slate-800 rounded border border-slate-200 dark:border-slate-700 font-bold">H</span> 提示
                </div>
                <div className="flex items-center gap-1.5 text-[10px] text-slate-400 font-mono">
                  <span className="px-1.5 py-0.5 bg-slate-100 dark:bg-slate-800 rounded border border-slate-200 dark:border-slate-700 font-bold">Esc</span> 退出
                </div>
              </div>
            )}

            {/* Explanation Area */}
            <AnimatePresence>
              {showExplanation && (
                <motion.div
                  initial={{ y: 20, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  className="mt-6"
                >
                  <div className={`p-6 rounded-2xl border ${feedback === 'correct'
                    ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                    : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'
                    }`}>
                    <h3 className={`text-sm font-black uppercase tracking-widest mb-3 flex items-center gap-2 ${feedback === 'correct' ? 'text-green-700' : 'text-red-700'
                      }`}>
                      {feedback === 'correct' ? '🎉 太棒了！回答正確' : '❌ 再接再厲！解析如下'}
                    </h3>
                    <p className="text-slate-700 dark:text-slate-300 text-sm leading-7 font-medium break-words">
                      {question.explanation || "此題暫無解析。"}
                    </p>
                  </div>

                  <div className="mt-8 flex justify-end items-center gap-4">
                    <div className="flex items-center gap-1.5 px-3 py-2 bg-slate-100 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 text-xs text-slate-500 font-mono">
                      <span className="font-bold">Enter</span> {isLastQuestion ? '查看結果' : '下一題'}
                    </div>
                    <button
                      onClick={handleNext}
                      className={`flex items-center gap-2 text-white font-bold py-4 px-10 rounded-2xl shadow-xl transition-all transform hover:-translate-y-1 active:scale-95 ${feedback === 'correct' ? 'bg-green-600 hover:bg-green-500' : 'bg-slate-800 hover:bg-slate-700'
                        }`}
                    >
                      <span>{isLastQuestion ? '查看結果' : '下一題'}</span>
                      <ArrowRight size={20} />
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </motion.div>
      </AnimatePresence>
    </div>
  );
};

export const QuizCard = React.memo(QuizCardComponent);
