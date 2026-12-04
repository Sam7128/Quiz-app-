import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getMyChallenges,
  sendChallenge,
  acceptChallenge,
  cancelChallenge,
  submitChallengeScore,
  ChallengeWithDetails
} from '../services/challenges';

export interface UseChallengesReturn {
  challenges: ChallengeWithDetails[];
  loading: boolean;
  pendingCount: number;
  refresh: () => Promise<void>;
  accept: (challengeId: string) => Promise<boolean>;
  decline: (challengeId: string) => Promise<boolean>;
  submitScore: (challengeId: string, score: number) => Promise<boolean>;
  createChallenge: (opponentId: string, bankId: string) => Promise<string | null>;
}

export const useChallenges = (
  isAuthenticated: boolean,
  currentUserId?: string
): UseChallengesReturn => {
  const [challenges, setChallenges] = useState<ChallengeWithDetails[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchSeqRef = useRef(0);

  const fetchChallenges = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    if (!isAuthenticated) {
      setChallenges([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const data = await getMyChallenges();
      if (seq !== fetchSeqRef.current) return;
      setChallenges(data);
    } catch (error) {
      console.error('Error fetching challenges:', error);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [isAuthenticated]);

  const accept = useCallback(async (challengeId: string): Promise<boolean> => {
    const success = await acceptChallenge(challengeId);
    if (success) {
      await fetchChallenges();
    }
    return success;
  }, [fetchChallenges]);

  const decline = useCallback(async (challengeId: string): Promise<boolean> => {
    const success = await cancelChallenge(challengeId);
    if (success) {
      await fetchChallenges();
    }
    return success;
  }, [fetchChallenges]);

  const submitScore = useCallback(async (challengeId: string, score: number): Promise<boolean> => {
    const success = await submitChallengeScore(challengeId, score);
    if (success) {
      await fetchChallenges();
    }
    return success;
  }, [fetchChallenges]);

  const createChallenge = useCallback(async (opponentId: string, bankId: string): Promise<string | null> => {
    const challengeId = await sendChallenge(opponentId, bankId);
    if (challengeId) {
      await fetchChallenges();
    }
    return challengeId;
  }, [fetchChallenges]);

  useEffect(() => {
    void fetchChallenges();
  }, [fetchChallenges]);

  // ponytail: 移除 !currentUserId 降級分支，當所有呼叫端均傳入 currentUserId 後清理
  const pendingCount = challenges.filter(
    c => c.status === 'pending' && (!currentUserId || c.opponentId === currentUserId)
  ).length;

  return {
    challenges,
    loading,
    pendingCount,
    refresh: fetchChallenges,
    accept,
    decline,
    submitScore,
    createChallenge
  };
};
