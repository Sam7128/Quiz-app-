import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, getSpacedRepetition, saveSpacedRepetitionMap } from '../../services/storage';
import { CloudStorageRepository } from '../../services/cloudRepo';

const supabaseMocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('../../services/supabase', () => ({
  supabase: {
    auth: { getUser: supabaseMocks.getUser },
    from: supabaseMocks.from,
    rpc: supabaseMocks.rpc,
  },
}));

import {
  hydrateCloudSpacedRepetition,
  retryDirtySpacedRepetition,
  saveCloudSpacedRepetition,
} from '../../services/cloudStorage';
import { recordStudySession } from '../../services/analytics';

describe('SM-2 Cloud Hydrate, Dirty Retry, and Analytics Atomic RPC', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    supabaseMocks.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } });
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('hydrates cloud SM-2 progress conservatively without letting stale repetitions=0 overwrite newer cloud data', async () => {
    saveSpacedRepetitionMap({
      'q-1': {
        questionId: 'q-1',
        easinessFactor: 2.5,
        interval: 0,
        repetitions: 0,
        nextReviewDate: 1000,
        lastReviewDate: 1000,
      },
    });

    supabaseMocks.from.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({
          data: [
            {
              question_id: 'q-1',
              easiness_factor: 2.6,
              interval: 12,
              repetitions: 3,
              next_review_date: 99999,
              last_review_date: 5000,
            },
          ],
          error: null,
        }),
      }),
    });

    const merged = await hydrateCloudSpacedRepetition({ expectedUserId: 'user-1' });
    expect(merged).toBe(1);

    const local = getSpacedRepetition();
    expect(local['q-1'].repetitions).toBe(3);
    expect(local['q-1'].interval).toBe(12);
  });

  it('enqueues failed saveCloudSpacedRepetition into mindspark_dirty_sr and retries successfully', async () => {
    const item = {
      questionId: 'q-dirty-1',
      easinessFactor: 2.5,
      interval: 6,
      repetitions: 2,
      nextReviewDate: 20000,
      lastReviewDate: 10000,
    };
    saveSpacedRepetitionMap({ 'q-dirty-1': item });

    const upsertMock = vi.fn().mockResolvedValueOnce({ error: { message: 'network offline' } });
    supabaseMocks.from.mockReturnValue({ upsert: upsertMock });

    const firstOk = await saveCloudSpacedRepetition(item);
    expect(firstOk).toBe(false);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.DIRTY_SR) || '[]')).toEqual(['q-dirty-1']);

    upsertMock.mockResolvedValueOnce({ error: null });
    const retried = await retryDirtySpacedRepetition({ expectedUserId: 'user-1' });
    expect(retried).toBe(1);
    expect(localStorage.getItem(STORAGE_KEYS.DIRTY_SR)).toBeNull();
  });

  it('calls record_study_session_atomic RPC with clamped bounds and throws on failure', async () => {
    supabaseMocks.rpc.mockResolvedValueOnce({ error: null });

    await expect(recordStudySession(10, 15, 20000, 'quiz')).resolves.toBe(true);
    expect(supabaseMocks.rpc).toHaveBeenCalledWith('record_study_session_atomic', {
      p_session_date: expect.any(String),
      p_questions_answered: 10,
      p_correct_count: 10,
      p_session_duration: 14400,
    });

    supabaseMocks.rpc.mockResolvedValueOnce({ error: { code: '50000', message: 'DB constraint error' } });
    const repo = new CloudStorageRepository();
    await expect(repo.recordStudySession(5, 3, 60, 'quiz')).rejects.toThrow('DB constraint error');
  });

  it('recordStudySession fails fast on 42501 permission denied mentioning RPC name without falling back to select/update', async () => {
    supabaseMocks.rpc.mockResolvedValueOnce({
      error: { code: '42501', message: 'permission denied for function record_study_session_atomic' },
    });
    const fromSpy = vi.fn();
    supabaseMocks.from.mockImplementation(fromSpy);

    await expect(recordStudySession(5, 3, 60, 'quiz')).rejects.toThrow('permission denied');
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it('retryDirtySpacedRepetition fences cross-account upsert and preserves dirty ID if local item advances in-flight', async () => {
    // 1. Cross-account fencing: user switches to user-b before upsert
    localStorage.setItem(STORAGE_KEYS.DIRTY_SR, JSON.stringify(['q-fence']));
    saveSpacedRepetitionMap({
      'q-fence': {
        questionId: 'q-fence',
        easinessFactor: 2.5,
        interval: 1,
        repetitions: 1,
        nextReviewDate: 1000,
        lastReviewDate: 500,
      },
    });
    supabaseMocks.getUser
      .mockResolvedValueOnce({ data: { user: { id: 'user-a' } } })
      .mockResolvedValueOnce({ data: { user: { id: 'user-b' } } });
    const upsertFence = vi.fn().mockResolvedValue({ error: null });
    supabaseMocks.from.mockReturnValue({ upsert: upsertFence });

    const uploadedFence = await retryDirtySpacedRepetition({ expectedUserId: 'user-a' });
    expect(uploadedFence).toBe(0);
    expect(upsertFence).not.toHaveBeenCalled();

    // 2. ABA race: local item advances while upsert of older version is in flight
    localStorage.setItem(STORAGE_KEYS.DIRTY_SR, JSON.stringify(['q-aba']));
    saveSpacedRepetitionMap({
      'q-aba': {
        questionId: 'q-aba',
        easinessFactor: 2.5,
        interval: 1,
        repetitions: 1,
        nextReviewDate: 1000,
        lastReviewDate: 500,
      },
    });
    supabaseMocks.getUser.mockResolvedValue({ data: { user: { id: 'user-a' } } });
    supabaseMocks.from.mockReturnValue({
      upsert: vi.fn(async () => {
        saveSpacedRepetitionMap({
          'q-aba': {
            questionId: 'q-aba',
            easinessFactor: 2.6,
            interval: 6,
            repetitions: 2,
            nextReviewDate: 2000,
            lastReviewDate: 900,
          },
        });
        return { error: null };
      }),
    });

    await retryDirtySpacedRepetition({ expectedUserId: 'user-a' });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.DIRTY_SR) || '[]')).toContain('q-aba');
  });
});
