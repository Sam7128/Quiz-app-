import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ChallengeModal } from '../../components/ChallengeModal';
import { Login } from '../../components/Login';
import KnowledgeGraphWorkspace from '../../components/KnowledgeGraph/KnowledgeGraphWorkspace';
import { STORAGE_KEYS } from '../../services/storage';
import type { BankMetadata, Friendship } from '../../types';

const mockSignInWithPassword = vi.fn();
const mockSignUp = vi.fn();
const mockGetBanks = vi.fn();
const mockToast = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
};
const mockConfirm = vi.fn().mockResolvedValue(false);

const mockRepository = {
  getBanks: mockGetBanks,
};
const mockAuth = {
  user: { id: 'user-self', email: 'self@example.com' },
  session: null,
  loading: false,
  signOut: vi.fn().mockResolvedValue(undefined),
  signInWithPassword: mockSignInWithPassword,
  signUp: mockSignUp,
};

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

vi.mock('../../contexts/RepositoryContext', () => ({
  useRepository: () => mockRepository,
}));

vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => mockToast,
}));

vi.mock('../../hooks/useConfirm', () => ({
  useConfirm: () => mockConfirm,
}));

vi.mock('../../services/graphCloudStorage', () => ({
  syncGraphsToCloud: vi.fn().mockResolvedValue({ uploaded: 0, conflicts: [] }),
  uploadGraphToCloud: vi.fn().mockResolvedValue(undefined),
  deleteGraphFromCloud: vi.fn().mockResolvedValue(undefined),
  clearGraphDirty: vi.fn(),
  getDirtyGraphs: vi.fn().mockReturnValue([]),
  uploadGraphToCloudSafely: vi.fn().mockResolvedValue(undefined),
  markGraphDirty: vi.fn(),
  resolveGraphConflict: vi.fn(),
  GraphCloudConflictError: class GraphCloudConflictError extends Error {},
}));

describe('Cross-Layer Compliance Regression Tests (Group 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('4.1 ChallengeModal props-driven flow & guards', () => {
    const friends: Friendship[] = [
      {
        id: 'f-accepted',
        user_id: 'user-self',
        friend_id: 'user-friend-1',
        status: 'accepted',
        created_at: '2026-01-01T00:00:00Z',
        friend_profile: { id: 'user-friend-1', username: 'Alice' },
      },
      {
        id: 'f-self',
        user_id: 'user-self',
        friend_id: 'user-self',
        status: 'accepted',
        created_at: '2026-01-01T00:00:00Z',
        friend_profile: { id: 'user-self', username: 'Self' },
      },
    ];

    const banks: BankMetadata[] = [
      { id: 'bank-empty', name: 'Empty Bank', questionCount: 0, createdAt: 1000 },
      { id: 'bank-valid', name: 'Valid Bank', questionCount: 5, createdAt: 2000 },
    ];

    it('disables 0-question bank, filters self, and shows toast error when onCreateChallenge returns null', async () => {
      mockGetBanks.mockResolvedValue(banks);
      const onCreateChallenge = vi.fn().mockResolvedValue(null);
      const onChallengeSent = vi.fn();
      const onClose = vi.fn();

      render(
        <ChallengeModal
          isOpen={true}
          onClose={onClose}
          onChallengeSent={onChallengeSent}
          friends={friends}
          onCreateChallenge={onCreateChallenge}
        />
      );

      expect(screen.getByText('Alice')).toBeTruthy();
      expect(screen.queryByText('Self')).toBeNull();

      fireEvent.click(screen.getByText('Alice'));
      fireEvent.click(screen.getByRole('button', { name: '下一步' }));

      await waitFor(() => {
        expect(screen.getByText('Valid Bank')).toBeTruthy();
      });

      const emptyBankBtn = screen.getByText('Empty Bank').closest('button') as HTMLButtonElement;
      expect(emptyBankBtn.disabled).toBe(true);

      const validBankBtn = screen.getByText('Valid Bank').closest('button') as HTMLButtonElement;
      expect(validBankBtn.disabled).toBe(false);
      fireEvent.click(validBankBtn);

      fireEvent.click(screen.getByRole('button', { name: '發起挑戰' }));

      await waitFor(() => {
        expect(onCreateChallenge).toHaveBeenCalledWith('user-friend-1', 'bank-valid');
        expect(mockToast.error).toHaveBeenCalledWith('發起挑戰失敗，請稍後再試');
      });
      expect(onChallengeSent).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('calls onChallengeSent and onClose when onCreateChallenge succeeds', async () => {
      mockGetBanks.mockResolvedValue(banks);
      const onCreateChallenge = vi.fn().mockResolvedValue('challenge-new-1');
      const onChallengeSent = vi.fn();
      const onClose = vi.fn();

      render(
        <ChallengeModal
          isOpen={true}
          onClose={onClose}
          onChallengeSent={onChallengeSent}
          friends={friends}
          onCreateChallenge={onCreateChallenge}
        />
      );

      fireEvent.click(screen.getByText('Alice'));
      fireEvent.click(screen.getByRole('button', { name: '下一步' }));

      await waitFor(() => {
        expect(screen.getByText('Valid Bank')).toBeTruthy();
      });

      fireEvent.click(screen.getByText('Valid Bank'));
      fireEvent.click(screen.getByRole('button', { name: '發起挑戰' }));

      await waitFor(() => {
        expect(onCreateChallenge).toHaveBeenCalledWith('user-friend-1', 'bank-valid');
        expect(onChallengeSent).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('4.1 Login via AuthContext', () => {
    it('calls AuthContext.signInWithPassword on login submit', async () => {
      mockSignInWithPassword.mockResolvedValue({ error: null });

      render(<Login onGuestMode={vi.fn()} />);

      fireEvent.change(screen.getByPlaceholderText('email@example.com'), {
        target: { value: 'student@example.com' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••'), {
        target: { value: 'password123' },
      });

      fireEvent.click(screen.getByRole('button', { name: /立即登入/i }));

      await waitFor(() => {
        expect(mockSignInWithPassword).toHaveBeenCalledWith('student@example.com', 'password123');
      });
    });

    it('calls AuthContext.signUp on signup submit', async () => {
      mockSignUp.mockResolvedValue({ error: null });

      render(<Login onGuestMode={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: '註冊' }));
      fireEvent.change(screen.getByPlaceholderText('如何稱呼您？'), {
        target: { value: 'MindLearner' },
      });
      fireEvent.change(screen.getByPlaceholderText('email@example.com'), {
        target: { value: 'new@example.com' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••'), {
        target: { value: 'password123' },
      });

      fireEvent.click(screen.getByRole('button', { name: /建立帳號/i }));

      await waitFor(() => {
        expect(mockSignUp).toHaveBeenCalledWith('new@example.com', 'password123', 'MindLearner');
      });
    });

    it('renders error message when AuthContext.signInWithPassword fails', async () => {
      mockSignInWithPassword.mockResolvedValue({ error: new Error('Invalid login credentials') });

      render(<Login onGuestMode={vi.fn()} />);

      fireEvent.change(screen.getByPlaceholderText('email@example.com'), {
        target: { value: 'student@example.com' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••'), {
        target: { value: 'wrong-pass' },
      });

      fireEvent.click(screen.getByRole('button', { name: /立即登入/i }));

      await waitFor(() => {
        expect(mockSignInWithPassword).toHaveBeenCalledWith('student@example.com', 'wrong-pass');
        expect(screen.getByText('Invalid login credentials')).toBeTruthy();
      });
    });
  });

  describe('4.3 KnowledgeGraphWorkspace 1000ms URL.revokeObjectURL & unmount timer cleanup', () => {
    it('delays URL.revokeObjectURL by 1000ms and clears all pending timers on unmount', () => {
      vi.useFakeTimers();
      localStorage.setItem(STORAGE_KEYS.GRAPHS, '{corrupted-json');

      const createObjectURLSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation(() => `blob:mock-${Math.random()}`);
      const revokeObjectURLSpy = vi
        .spyOn(URL, 'revokeObjectURL')
        .mockImplementation(() => {});
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      const { unmount } = render(<KnowledgeGraphWorkspace />);

      const exportBtn = screen.getByRole('button', { name: '導出備份 JSON' });
      fireEvent.click(exportBtn);
      fireEvent.click(exportBtn);
      fireEvent.click(exportBtn);

      expect(createObjectURLSpy).toHaveBeenCalledTimes(3);
      expect(revokeObjectURLSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(999);
      expect(revokeObjectURLSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(3);

      unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(revokeObjectURLSpy).not.toHaveBeenCalled();
    });

    it('revokes all created Blob URLs after 1000ms when kept mounted', () => {
      vi.useFakeTimers();
      localStorage.setItem(STORAGE_KEYS.GRAPHS, '{corrupted-json');

      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
      const revokeObjectURLSpy = vi
        .spyOn(URL, 'revokeObjectURL')
        .mockImplementation(() => {});
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      render(<KnowledgeGraphWorkspace />);

      const exportBtn = screen.getByRole('button', { name: '導出備份 JSON' });
      fireEvent.click(exportBtn);
      fireEvent.click(exportBtn);

      vi.advanceTimersByTime(1000);
      expect(revokeObjectURLSpy).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
