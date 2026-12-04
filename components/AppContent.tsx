import React, { Suspense, useCallback } from 'react';
import type { User } from '@supabase/supabase-js';
import { AnimatePresence, motion } from 'framer-motion';
import { AppAction, AppView, BankMetadata, Folder, MistakeLog, Question, QuizMode, QuizState } from '../types';
import { ChunkMeta, ChunkedPracticeSession, MistakeDetail, SavedQuizProgress, ChallengeSubmitStatus } from '../types/battleTypes';
import type { UseChallengesReturn } from '../hooks/useChallenges';
import { useConfirm } from '../hooks/useConfirm';
import { QuizResult } from './QuizResult';
import { Dashboard } from './Dashboard';
import { QuizCard } from './QuizCard';
import { BankManager } from './BankManager';
import { AIPromptGuide } from './AIPromptGuide';
import { Login } from './Login';
import { Social } from './Social';
import { GlobalModals } from './GlobalModals';
import { ErrorBoundary } from './ErrorBoundary';
import { AppHeader } from './AppHeader';
import { MobileNav } from './MobileNav';
import { SkeletonLoader } from './SkeletonLoader';
import { QuizProvider } from '../contexts/QuizContext';
import { IStorageRepository } from '../services/repository';
import { ChunkCompleteSummary } from './ChunkCompleteSummary';
import { useToast } from '../contexts/ToastContext';



const KnowledgeGraphWorkspace = React.lazy(() => import('./KnowledgeGraph/KnowledgeGraphWorkspace'));

interface AppContentProps {
    user: User | null;
    loading: boolean;
    guestMode: boolean;
    state: {
        view: AppView;
        gameMode: boolean;
        isSettingsOpen: boolean;
        sharingBank: BankMetadata | null;
        banks: BankMetadata[];
        folders: Folder[];
        editingBankId: string | null;
        selectedQuizBankIds: string[];
        editingQuestions: Question[];
        editingQuestionsBankId?: string | null;
        isEditingQuestionsLoading?: boolean;
        mistakeLog: MistakeLog;
    };
    actions: {
        dispatch: React.Dispatch<AppAction>;
        signOut: () => void;
        onExitGuestMode?: () => void;
        handleViewChange: (view: AppView) => void;
        handleToggleGameMode: () => void;
        handleSystemNuke: () => Promise<void>;
        handleShare: (bank: BankMetadata | null) => void;
        handleStartMistakes: () => void;
        handlePracticeMistakes: (mistakes: MistakeDetail[]) => void;
        handleCreateFolder: (name: string) => void;
        handleDeleteFolder: (id: string) => void;
        handleBatchDelete: () => Promise<void>;
        handleMoveBank: (bankId: string, folderId: string | undefined) => Promise<void>;
        handleEditingBankChange: (id: string) => void;
        handleToggleQuizBank: (id: string) => void;
        handleSelectAll: (selected: boolean) => void;
        refreshBanksData: () => Promise<BankMetadata[]>;
        setMistakeLog: React.Dispatch<React.SetStateAction<MistakeLog>>;
    };
    quizEngine: {
        quizState: QuizState;
        quizSessionId: string;
        chunkMeta?: ChunkMeta;
        sessionStartTime: number | null;
        sessionBankIds: string[];
        showResumePrompt: boolean;
        pendingSession: SavedQuizProgress | null;
        restoreSession: (session: SavedQuizProgress) => Promise<void>;
        dismissResumePrompt: () => void;
        startQuiz: (
          count?: number,
          mode?: QuizMode,
          questionIds?: string[],
          overrideBankIds?: string[],
          chunkMeta?: ChunkMeta,
          draftState?: { currentQuestionIndex: number; score: number; wrongQuestionIds: string[] }
        ) => Promise<void>;
        handleExitQuiz: () => Promise<boolean> | void;
        startChallengeQuiz: (challengeId: string, bankId: string) => Promise<void>;
        handleAnswer: (isCorrect: boolean, answer: string | string[]) => void;
        nextQuestion: () => void;
        trackQuizCompletion: (data: { score: number, totalQuestions: number }) => Promise<void>;
        startQuizByBank: (bankId: string) => Promise<void>;
        settleCurrentSession: (reason?: string) => Promise<boolean>;
        challengeSubmitStatus: ChallengeSubmitStatus;
        retryChallengeSubmission: () => Promise<boolean>;
    };
    challengesState: UseChallengesReturn;
    chunkedPractice: {
      activeSessions: ChunkedPracticeSession[];
      chunkSizeOptions: readonly number[];
      isCreatingSession: boolean;
      summary: {
        sessionId: string;
        chunkIndex: number;
        totalChunks: number;
        score: number;
        totalQuestions: number;
        hasNextChunk: boolean;
        wrongQuestionIds: string[];
      } | null;
      createSession: (chunkSize: number) => Promise<void>;
      continueSession: (sessionId: string) => Promise<void>;
      abandonSession: (sessionId: string) => Promise<void>;
      continueFromSummary: () => Promise<void>;
      dismissSummary: () => void;
    };
    repository: IStorageRepository;
}

const PAGE_TRANSITION_VARIANTS = {
    initial: { opacity: 0, x: -50 },
    animate: { opacity: 1, x: 0, transition: { duration: 0.5 } },
    exit: { opacity: 0, x: 50, transition: { duration: 0.3 } }
};

export const AppContent: React.FC<AppContentProps> = ({
    user,
    loading,
    guestMode,
    state,
    actions,
    quizEngine,
    challengesState,
    chunkedPractice,
    repository
}) => {
    const { view, gameMode } = state;
    const toast = useToast();
    const confirmDialog = useConfirm();

    const confirmLeaveUnsubmittedChallenge = useCallback(async (): Promise<boolean> => {
        const hasUnsubmittedChallenge =
            quizEngine.quizState.mode === 'challenge' &&
            Boolean(quizEngine.quizState.challengeId) &&
            quizEngine.quizState.isFinished &&
            quizEngine.challengeSubmitStatus !== 'submitted';

        if (!hasUnsubmittedChallenge) {
            return true;
        }

        return confirmDialog({
            title: '挑戰成績尚未送出',
            message: '目前的挑戰成績尚未送出，確定要離開嗎？',
        });
    }, [
        confirmDialog,
        quizEngine.challengeSubmitStatus,
        quizEngine.quizState.challengeId,
        quizEngine.quizState.isFinished,
        quizEngine.quizState.mode
    ]);

    const handleHeaderNavigate = useCallback(async (nextView: AppView) => {
        if (view === 'quiz' || view === 'mistakes') {
            if (!await confirmLeaveUnsubmittedChallenge()) return;
            await quizEngine.handleExitQuiz();
        }
        actions.handleViewChange(nextView);
    }, [actions, confirmLeaveUnsubmittedChallenge, quizEngine, view]);

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-900">
                <SkeletonLoader width="12rem" height="12rem" count={1} />
            </div>
        );
    }

    if (!user && !guestMode) return <Login onGuestMode={() => actions.dispatch({ type: 'set_guest_mode', guestMode: true })} />;

    const renderContent = () => {
        if (view === 'quiz' || view === 'mistakes') {
            if (quizEngine.quizState.isFinished) {
                if (quizEngine.quizState.mode === 'chunked') {
                    return (
                        <div className="py-16 text-center text-slate-500 dark:text-slate-400 font-semibold">
                            階段完成，正在更新進度...
                        </div>
                    );
                }
                return (
                    <ErrorBoundary fallbackTitle="測驗結果發生錯誤">
                        <QuizResult
                            score={quizEngine.quizState.score}
                            totalQuestions={quizEngine.quizState.totalQuestions}
                            wrongQuestions={quizEngine.quizState.activeQuestions.filter((q) => quizEngine.quizState.wrongQuestionIds.includes(String(q.id)))}
                            userAnswerMap={quizEngine.quizState.userAnswerMap}
                            challengeId={quizEngine.quizState.challengeId}
                            challengeSubmitStatus={quizEngine.challengeSubmitStatus}
                            onRetryChallengeSubmit={quizEngine.retryChallengeSubmission}
                            onReturnToSocial={async () => {
                                if (!await confirmLeaveUnsubmittedChallenge()) return;
                                await quizEngine.handleExitQuiz();
                                actions.handleViewChange('social');
                            }}
                            onRetry={async () => {
                                if (!await confirmLeaveUnsubmittedChallenge()) return;
                                const settled = await quizEngine.settleCurrentSession('retry');
                                if (!settled) {
                                    toast.warning('學習統計儲存失敗，請稍後重試');
                                    return;
                                }
                                void quizEngine.startQuiz(
                                    quizEngine.quizState.wrongQuestionIds.length,
                                    'retry_session',
                                    quizEngine.quizState.wrongQuestionIds,
                                    quizEngine.sessionBankIds
                                );
                            }}
                            onRestart={async () => {
                                if (!await confirmLeaveUnsubmittedChallenge()) return;
                                const settled = await quizEngine.settleCurrentSession('restart');
                                if (!settled) {
                                    toast.warning('學習統計儲存失敗，請稍後重試');
                                    return;
                                }
                                void quizEngine.startQuiz(
                                    quizEngine.quizState.totalQuestions,
                                    'random',
                                    undefined,
                                    quizEngine.sessionBankIds
                                );
                            }}
                            onHome={async () => {
                                if (!await confirmLeaveUnsubmittedChallenge()) return;
                                await quizEngine.settleCurrentSession('home');
                                await quizEngine.handleExitQuiz();
                            }}
                        />
                    </ErrorBoundary>
                );
            }
            return (
                <div className="py-2">
                    <ErrorBoundary fallbackTitle="測驗元件發生錯誤">
                        <QuizCard
                            question={quizEngine.quizState.activeQuestions[quizEngine.quizState.currentQuestionIndex]}
                            quizSessionId={quizEngine.quizSessionId}
                            currentIndex={quizEngine.quizState.currentQuestionIndex}
                            totalQuestions={quizEngine.quizState.totalQuestions}
                            onAnswer={quizEngine.handleAnswer}
                            onNext={quizEngine.nextQuestion}
                            isLastQuestion={quizEngine.quizState.currentQuestionIndex === quizEngine.quizState.totalQuestions - 1}
                            onExit={quizEngine.handleExitQuiz}
                            gameMode={state.gameMode}
                            chunkMeta={quizEngine.chunkMeta}
                        />
                    </ErrorBoundary>
                </div>
            );
        }

        switch (view) {
            case 'dashboard':
                return <ErrorBoundary fallbackTitle="儀表板發生錯誤"><Dashboard
                    mistakeLog={state.mistakeLog}
                    banks={state.banks}
                    folders={state.folders}
                    selectedBankIds={state.selectedQuizBankIds}
                    onToggleBank={actions.handleToggleQuizBank}
                    onStartQuiz={(count) => quizEngine.startQuiz(count, 'random')}
                    onStartMistakes={actions.handleStartMistakes}
                    onPracticeMistakes={actions.handlePracticeMistakes}
                    onShareBank={actions.handleShare}
                    onSelectAll={actions.handleSelectAll}
                    onCreateFolder={actions.handleCreateFolder}
                    onDeleteFolder={actions.handleDeleteFolder}
                    onMoveBank={actions.handleMoveBank}
                    onBatchDelete={actions.handleBatchDelete}
                    onStartSpacedReview={() => void quizEngine.startQuiz(undefined, 'spaced_due')}
                    chunkedPractice={{
                      activeSessions: chunkedPractice.activeSessions,
                      chunkSizeOptions: chunkedPractice.chunkSizeOptions,
                      isCreatingSession: chunkedPractice.isCreatingSession,
                      onCreateSession: (chunkSize) => {
                        void chunkedPractice.createSession(chunkSize);
                      },
                      onContinueSession: (sessionId) => {
                        void chunkedPractice.continueSession(sessionId);
                      },
                      onAbandonSession: (sessionId) => {
                        void chunkedPractice.abandonSession(sessionId);
                      }
                    }}
                /></ErrorBoundary>;
            case 'manager':
                return <ErrorBoundary fallbackTitle="題庫管理發生錯誤"><BankManager
                    currentQuestions={state.editingQuestions}
                    currentBankId={state.editingBankId}
                    loadedBankId={state.editingQuestionsBankId}
                    isQuestionsLoading={state.isEditingQuestionsLoading}
                    onBankChange={actions.handleEditingBankChange}
                    onUpdateQuestions={async () => await actions.refreshBanksData()}
                    onRefreshBanks={actions.refreshBanksData}
                    onMistakesUpdate={() => actions.setMistakeLog(repository.getMistakeLog())}
                /></ErrorBoundary>;
            case 'guide': return <ErrorBoundary fallbackTitle="AI 指引發生錯誤"><AIPromptGuide /></ErrorBoundary>;
            case 'social': return <ErrorBoundary fallbackTitle="社群發生錯誤"><Social challengesState={challengesState} /></ErrorBoundary>;
            case 'graph': return (
                <ErrorBoundary fallbackTitle="知識圖發生錯誤">
                    <Suspense fallback={<SkeletonLoader />}>
                        <KnowledgeGraphWorkspace />
                    </Suspense>
                </ErrorBoundary>
            );
            default: return <div>Not Found</div>;
        }
    };

    return (
        <div className={`min-h-screen flex flex-col transition-colors duration-500 font-sans selection:bg-brand-500/30 ${view === 'quiz' && gameMode ? 'bg-dungeon-page bg-repeat bg-fixed' : 'bg-slate-50 dark:bg-slate-900 bg-mesh-light dark:bg-mesh-gradient bg-fixed bg-cover'
            }`}>
            {view === 'quiz' && gameMode && <div className="fixed inset-0 bg-black/60 pointer-events-none z-0" />}
            <GlobalModals
                isSettingsOpen={state.isSettingsOpen}
                onCloseSettings={() => actions.dispatch({ type: 'set_settings_open', isSettingsOpen: false })}
                gameMode={state.gameMode}
                onToggleGameMode={actions.handleToggleGameMode}
                onSystemNuke={actions.handleSystemNuke}
                showResumePrompt={quizEngine.showResumePrompt}
                pendingSession={quizEngine.pendingSession}
                onRestoreSession={quizEngine.restoreSession}
                onDismissResumePrompt={quizEngine.dismissResumePrompt}
                sharingBank={state.sharingBank}
                onCloseShare={() => actions.dispatch({ type: 'set_sharing_bank', sharingBank: null })}
            />
            <ChunkCompleteSummary
                isOpen={Boolean(chunkedPractice.summary)}
                chunkIndex={chunkedPractice.summary?.chunkIndex ?? 0}
                totalChunks={chunkedPractice.summary?.totalChunks ?? 1}
                score={chunkedPractice.summary?.score ?? 0}
                totalQuestions={chunkedPractice.summary?.totalQuestions ?? 0}
                hasNextChunk={chunkedPractice.summary?.hasNextChunk ?? false}
                wrongQuestionIds={chunkedPractice.summary?.wrongQuestionIds ?? []}
                onContinueNext={async () => {
                  // ✅ C-02 重試保險：若 chunk_complete 瞬態失敗，此處再次嘗試結算
                  const settled = await quizEngine.settleCurrentSession('chunk_continue');
                  if (!settled) {
                    toast.warning('學習統計儲存失敗，請重試結算');
                    return;
                  }
                  void chunkedPractice.continueFromSummary();
                }}
                onRest={async () => {
                  chunkedPractice.dismissSummary();
                  await quizEngine.handleExitQuiz();
                }}
                onReviewMistakes={async (wrongIds) => {
                  const settled = await quizEngine.settleCurrentSession('chunk_review');
                  if (!settled) {
                    toast.warning('學習統計儲存失敗，請重試結算');
                    return;
                  }
                  chunkedPractice.dismissSummary();
                  void quizEngine.startQuiz(
                    wrongIds.length,
                    'retry_session',
                    wrongIds,
                    quizEngine.sessionBankIds
                  );
                }}
            />
            <AppHeader
                view={view}
                gameMode={state.gameMode}
                user={user}
                banks={state.banks}
                editingBankId={state.editingBankId}
                selectedQuizBankIds={state.selectedQuizBankIds}
                onNavigate={handleHeaderNavigate}
                onOpenSettings={() => actions.dispatch({ type: 'set_settings_open', isSettingsOpen: true })}
                onSignOut={actions.signOut}
                onLoginRedirect={() => {
                    if (actions.onExitGuestMode) {
                        actions.onExitGuestMode();
                    } else {
                        actions.dispatch({ type: 'set_guest_mode', guestMode: false });
                    }
                }}
            />
            <main className={`flex-1 max-w-7xl w-full mx-auto ${view === 'quiz' ? 'p-3 md:p-6 pt-16 md:pt-16 pb-12' : 'p-4 md:p-8 pt-24 md:pt-28 pb-24 md:pb-12'} relative z-10 ${view === 'quiz' && gameMode ? 'backdrop-blur-sm bg-black/30 md:rounded-b-2xl' : ''}`}>
                <AnimatePresence mode="wait">
                    <motion.div
                        key={view}
                        variants={PAGE_TRANSITION_VARIANTS}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                    >
                        <QuizProvider
                            startChallengeQuiz={quizEngine.startChallengeQuiz}
                            startQuizByBank={quizEngine.startQuizByBank}
                        >
                            {renderContent()}
                        </QuizProvider>
                    </motion.div>
                </AnimatePresence>
            </main>
            <MobileNav
                view={view}
                onNavigate={handleHeaderNavigate}
                onOpenSettings={() => actions.dispatch({ type: 'set_settings_open', isSettingsOpen: true })}
            />
        </div>
    );
};
