import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useAppDataLoader } from '../../hooks/useAppDataLoader';
import { IStorageRepository } from '../../services/repository';
import { BankMetadata, Question } from '../../types';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('useAppDataLoader stale response prevention', () => {
  it('does not apply an older editingQuestions result after editingBankId changes A→B', async () => {
    const dA = deferred<Question[]>();
    const dB = deferred<Question[]>();

    const repo: Pick<IStorageRepository, 'getQuestions'> = {
      getQuestions: vi.fn((bankId: string) => {
        if (bankId === 'bankA') return dA.promise;
        if (bankId === 'bankB') return dB.promise;
        return Promise.resolve([]);
      }),
    };

    const refreshBanksData = vi.fn(async (): Promise<BankMetadata[]> => []);
    const dispatch = vi.fn();

    const { result, rerender } = renderHook(
      ({ editingBankId }: { editingBankId: string | null }) =>
        useAppDataLoader({
          repository: repo as unknown as IStorageRepository,
          dispatch,
          refreshBanksData,
          editingBankId,
          loading: true, // skip init effect
        }),
      { initialProps: { editingBankId: 'bankA' as string | null } }
    );

    expect(result.current.isEditingQuestionsLoading).toBe(true);

    // Switch editing bank before bankA resolves (A delayed, B fast).
    rerender({ editingBankId: 'bankB' });

    dB.resolve([
      { id: 'b1', question: 'From B', options: ['B'], answer: 'B', type: 'single', explanation: 'B' },
    ]);

    await waitFor(() => {
      expect(result.current.editingQuestions.map((q) => q.question)).toEqual(['From B']);
      expect(result.current.editingQuestionsBankId).toBe('bankB');
      expect(result.current.isEditingQuestionsLoading).toBe(false);
    });

    // Resolve the older request A; it must NOT overwrite bankB's editingQuestions or loadedBankId.
    dA.resolve([
      { id: 'a1', question: 'From A', options: ['A'], answer: 'A', type: 'single', explanation: 'A' },
    ]);

    await Promise.resolve();
    await Promise.resolve();

    expect(result.current.editingQuestions.map((q) => q.question)).toEqual(['From B']);
    expect(result.current.editingQuestionsBankId).toBe('bankB');
    expect(result.current.isEditingQuestionsLoading).toBe(false);
  });

  it('BM-07: resets isEditingQuestionsLoading and clears loadedBankId when getQuestions rejects', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const repo: Pick<IStorageRepository, 'getQuestions'> = {
      getQuestions: vi.fn().mockRejectedValue(new Error('Network failure')),
    };

    const { result } = renderHook(() =>
      useAppDataLoader({
        repository: repo as unknown as IStorageRepository,
        dispatch: vi.fn(),
        refreshBanksData: vi.fn(async () => []),
        editingBankId: 'bankA',
        loading: true,
      })
    );

    await waitFor(() => {
      expect(result.current.isEditingQuestionsLoading).toBe(false);
    });
    expect(result.current.editingQuestions).toEqual([]);
    expect(result.current.editingQuestionsBankId).toBeNull();
    consoleErrorSpy.mockRestore();
  });
});
