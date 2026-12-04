import { useEffect, useRef } from 'react';
import {
  hydrateCloudSpacedRepetition,
  retryDirtySpacedRepetition,
  syncLocalPracticeSessions,
} from '../services/cloudStorage';

interface ToastNotifier {
  success: (message: string) => void;
  warning: (message: string) => void;
}

interface UseCloudSessionSyncParams {
  userId: string | null;
  toast: ToastNotifier;
  onPracticeSessionsSynced?: () => Promise<void>;
}

export const useCloudSessionSync = ({
  userId,
  toast,
  onPracticeSessionsSynced,
}: UseCloudSessionSyncParams): void => {
  const syncedUserIdRef = useRef<string | null>(null);
  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onSyncedRef = useRef(onPracticeSessionsSynced);
  onSyncedRef.current = onPracticeSessionsSynced;

  useEffect(() => {
    if (!userId) {
      syncedUserIdRef.current = null;
      return;
    }
    if (syncedUserIdRef.current === userId) return;
    syncedUserIdRef.current = userId;

    let cancelled = false;
    let practiceSyncCompleted = false;
    const expectedUserId = userId;

    void hydrateCloudSpacedRepetition({
      expectedUserId,
      isCancelled: () => cancelled,
    })
      .then(() => {
        if (cancelled || activeUserIdRef.current !== expectedUserId) return 0;
        return retryDirtySpacedRepetition({
          expectedUserId,
          isCancelled: () => cancelled,
        });
      })
      .catch((err) => {
        console.warn('[useCloudSessionSync] SM-2 hydrate/retry failed:', err);
      });

    void syncLocalPracticeSessions({
      expectedUserId,
      isCancelled: () => cancelled,
    })
      .then(async (result) => {
        if (cancelled || activeUserIdRef.current !== expectedUserId) return;
        practiceSyncCompleted = true;
        if (result.uploaded > 0) {
          toastRef.current.success(`已同步 ${result.uploaded} 筆分階段練習到雲端`);
        }
        if (result.dirty > 0) {
          toastRef.current.warning(`有 ${result.dirty} 筆分階段練習待重試同步`);
        }
        await onSyncedRef.current?.();
      })
      .catch((err) => {
        console.warn('[useCloudSessionSync] Practice session sync failed:', err);
      });

    return () => {
      cancelled = true;
      if (!practiceSyncCompleted && syncedUserIdRef.current === expectedUserId) {
        syncedUserIdRef.current = null;
      }
    };
  }, [userId]);
};
