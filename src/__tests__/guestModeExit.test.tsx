import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';
import App from '../../App';
import { ThemeProvider } from '../../contexts/ThemeContext';

const mockAuth = {
  user: null,
  loading: false,
  signOut: vi.fn().mockResolvedValue(undefined),
  signInWithPassword: vi.fn().mockResolvedValue({ error: null }),
  signUp: vi.fn().mockResolvedValue({ error: null }),
};

const mockRepository = {
  getBanks: vi.fn().mockResolvedValue([]),
  getFolders: vi.fn().mockResolvedValue([]),
  getQuestions: vi.fn().mockResolvedValue([]),
  getMistakeLog: vi.fn().mockReturnValue({}),
  getSpacedRepetition: vi.fn().mockResolvedValue([]),
  getSpacedRepetitionMap: vi.fn().mockReturnValue({}),
  getRecentMistakeSessions: vi.fn().mockReturnValue([]),
  getPracticeSessions: vi.fn().mockResolvedValue([]),
  getDailyStats: vi.fn().mockResolvedValue([]),
  getStudyStats: vi.fn().mockResolvedValue({
    studyDays: 0,
    totalQuestions: 0,
    totalCorrect: 0,
    accuracyRate: 0,
    totalDurationSeconds: 0
  }),
  getAchievements: vi.fn().mockResolvedValue([]),
  getUserAchievements: vi.fn().mockResolvedValue([]),
  getStreak: vi.fn().mockResolvedValue({ current_streak: 0, longest_streak: 0, last_study_date: null }),
  getChallenges: vi.fn().mockResolvedValue([]),
  savePracticeSession: vi.fn().mockResolvedValue('saved'),
  saveSpacedRepetitionItem: vi.fn(),
  recordStudySession: vi.fn().mockResolvedValue(undefined),
  updateStreak: vi.fn().mockResolvedValue(undefined)
};

const mockToast = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn()
};

const mockConfirm = vi.fn().mockResolvedValue(false);

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockAuth
}));

vi.mock('../../contexts/RepositoryContext', () => ({
  useRepository: () => mockRepository
}));

vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => mockToast
}));

vi.mock('../../hooks/useConfirm', () => ({
  useConfirm: () => mockConfirm
}));

describe('guestMode single ownership and exit flow', () => {
  it('returns to Login when guest clicks 登入雲端 in AppHeader', () => {
    render(
      <ThemeProvider>
        <App />
      </ThemeProvider>
    );

    const guestBtn = screen.getByRole('button', { name: /暫不登入，使用訪客模式/i });
    fireEvent.click(guestBtn);

    const loginRedirectBtn = screen.getByRole('button', { name: '登入雲端' });
    fireEvent.click(loginRedirectBtn);

    expect(screen.getByRole('button', { name: /暫不登入，使用訪客模式/i })).toBeTruthy();
  });
});
