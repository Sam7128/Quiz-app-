import { useState, useEffect, useCallback, useRef } from 'react';
import { StudyStats } from '../services/analytics';
import { useRepository } from '../contexts/RepositoryContext';
import { isAbortError } from '../utils/isAbortError';

interface UseStudyStatsReturn {
  stats: StudyStats | null;
  dailyStats: { date: string; questions: number; correct: number }[];
  loading: boolean;
  refresh: () => Promise<void>;
}

export const useStudyStats = (): UseStudyStatsReturn => {
  const repository = useRepository();
  const [stats, setStats] = useState<StudyStats | null>(null);
  const [dailyStats, setDailyStats] = useState<{ date: string; questions: number; correct: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchSeqRef = useRef(0);

  const fetchStats = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);

    try {
      const [statsData, dailyData] = await Promise.all([
        repository.getStudyStats(),
        repository.getDailyStats()
      ]);
      if (seq !== fetchSeqRef.current) return;
      setStats(statsData);
      setDailyStats(dailyData);
    } catch (error) {
      if (isAbortError(error)) return;
      console.error('Error fetching study stats:', error);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [repository]);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  return {
    stats,
    dailyStats,
    loading,
    refresh: fetchStats
  };
};
