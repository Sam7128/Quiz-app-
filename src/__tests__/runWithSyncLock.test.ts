import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithSyncLock } from '../../services/cloudStorage';

describe('runWithSyncLock (LocalStorage Fallback Double-Check Lock Pattern)', () => {
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    // Simulate environment without native Web Locks
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    localStorage.clear();
    if (originalLocks) {
      Object.defineProperty(navigator, 'locks', originalLocks);
    } else {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });

  // 場景 A：正常取得鎖 → 回調執行成功 → 鎖釋放
  it('Scenario A: normal acquisition -> executes callback successfully -> releases lock', async () => {
    const lockKey = 'test_fallback_lock';
    let executed = false;

    const result = await runWithSyncLock(
      async () => {
        executed = true;
        // Verify lock is held during callback execution
        expect(localStorage.getItem(lockKey)).not.toBeNull();
        return 'success';
      },
      'test_lock_name',
      lockKey
    );

    expect(executed).toBe(true);
    expect(result).toBe('success');
    // Lock token should be cleaned up after execution
    expect(localStorage.getItem(lockKey)).toBeNull();
  });

  // 場景 B：另一分頁搶佔 token → double-check 偵測到 → 拋出 Error
  it('Scenario B: another tab preempts token during delay -> double-check detects collision -> throws Error', async () => {
    const lockKey = 'test_preempted_lock';

    // Intercept localStorage.setItem: when our token is written, simulate a concurrent tab overwriting it
    const originalSetItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key: string, value: string) => {
      originalSetItem(key, value);
      if (key === lockKey) {
        // Concurrent tab writes its own token right after
        originalSetItem(key, 'other-tab-token-' + Date.now());
      }
    });

    let executed = false;
    await expect(
      runWithSyncLock(
        async () => {
          executed = true;
          return 'should-not-run';
        },
        'test_preempted_lock_name',
        lockKey
      )
    ).rejects.toThrow('Sync lock held by another tab');

    expect(executed).toBe(false);
  });

  // 場景 C：存在超過 30,000ms 的過期 fallback 鎖 → 成功接管執行回調並記錄 console.warn
  it('Scenario C: overrides expired fallback lock and logs console.warn', async () => {
    const lockKey = 'test_expired_lock';
    const expiredTimestamp = Date.now() - 35_000;
    localStorage.setItem(lockKey, String(expiredTimestamp));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let executed = false;

    const result = await runWithSyncLock(
      async () => {
        executed = true;
        return 'override-success';
      },
      'test_expired_lock_name',
      lockKey
    );

    expect(executed).toBe(true);
    expect(result).toBe('override-success');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[Sync] Detected expired fallback lock')
    );
    warnSpy.mockRestore();
  });

  // BM-02: 假時鐘持有鎖 35s，每 10s 心跳續期驗證 ${timestamp}:${ownerId}，雙 owner 競爭，finally 釋放
  it('BM-02: renews fallback lock lease every 10s for 35s, blocks competing owner, and releases on finally', async () => {
    vi.useFakeTimers();
    try {
      const lockKey = 'test_heartbeat_lock';
      const baseTime = 1_700_000_000_000;
      vi.setSystemTime(baseTime);

      let releaseCallback!: () => void;
      const holdPromise = runWithSyncLock(
        () =>
          new Promise<string>((resolve) => {
            releaseCallback = () => resolve('held-done');
          }),
        'test_heartbeat_name',
        lockKey
      );

      // Advance past initial 30-70ms double-check delay
      await vi.advanceTimersByTimeAsync(100);
      const initialVal = localStorage.getItem(lockKey);
      expect(initialVal).toMatch(/^\d+:.+$/);
      const ownerId = initialVal!.split(':')[1];

      // Advance 35s in 10s/5s steps and verify heartbeat renewal
      await vi.advanceTimersByTimeAsync(10_000);
      const after10s = localStorage.getItem(lockKey);
      expect(after10s).toMatch(new RegExp(`^\\d+:${ownerId}$`));
      expect(parseInt(after10s!, 10)).toBeGreaterThan(parseInt(initialVal!, 10));

      await vi.advanceTimersByTimeAsync(25_000);
      const after35s = localStorage.getItem(lockKey);
      expect(after35s).toMatch(new RegExp(`^\\d+:${ownerId}$`));
      expect(parseInt(after35s!, 10)).toBeGreaterThanOrEqual(baseTime + 30_000);

      // Second owner must still be rejected at 35s because lease was renewed
      await expect(
        runWithSyncLock(async () => 'competing', 'test_heartbeat_name', lockKey)
      ).rejects.toThrow('Sync lock held');

      // Release first owner
      releaseCallback();
      await expect(holdPromise).resolves.toBe('held-done');
      expect(localStorage.getItem(lockKey)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // BM-02: 凍結超過 30s 無續期可被新 owner 接管
  it('BM-02: allows takeover when stale owner freezes without renewal past 30s', async () => {
    vi.useFakeTimers();
    try {
      const lockKey = 'test_stale_owner_lock';
      const baseTime = 1_700_000_000_000;
      vi.setSystemTime(baseTime);
      localStorage.setItem(lockKey, `${baseTime}:frozen_owner_1`);

      await vi.advanceTimersByTimeAsync(31_000);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const takeoverPromise = runWithSyncLock(
        async () => 'taken-over',
        'test_stale_owner_name',
        lockKey
      );
      await vi.advanceTimersByTimeAsync(100);

      await expect(takeoverPromise).resolves.toBe('taken-over');
      expect(localStorage.getItem(lockKey)).toBeNull();
      warnSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
