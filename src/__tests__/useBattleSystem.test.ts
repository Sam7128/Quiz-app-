import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi, beforeAll } from 'vitest';
import { useBattleSystem } from '../../hooks/useBattleSystem';
import {
    BATTLE_STATE_V2_KEY,
    BATTLE_STATE_V2_SIGNATURE_KEY,
    getSharedBattlePersistence,
} from '../../services/battle/battlePersistence';
import { verifyData } from '../../utils/integrityCheck';
import { webcrypto } from 'crypto';

beforeAll(() => {
    // 解決 jsdom 缺乏 SubtleCrypto 的缺陷
    if (typeof window !== 'undefined' && !window.crypto.subtle) {
        Object.defineProperty(window, 'crypto', {
            value: webcrypto,
            configurable: true,
            writable: true,
        });
    }
});

describe('useBattleSystem Hook', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
        // useBattleSystem logs a lot of debug output; capturing it can balloon memory usage in Vitest.
        vi.spyOn(console, 'log').mockImplementation(() => { });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should initialize with default inactive state', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));
        const { battleState } = result.current;

        expect(battleState.isActive).toBe(false);
        expect(battleState.streak).toBe(0);
        expect(battleState.heroHp).toBeGreaterThan(0);
    });

    it('should start battle correctly', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => {
            result.current.startBattle();
        });

        expect(result.current.battleState.isActive).toBe(true);
        expect(result.current.battleState.streak).toBe(0);
        expect(result.current.battleState.currentMonster).toBeDefined();
    });

    it('should increment streak on correct answer', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => {
            result.current.startBattle();
        });

        act(() => {
            result.current.triggerAnswer(true);
        });

        expect(result.current.battleState.streak).toBe(1);
        expect(result.current.battleState.questionsAnswered).toBe(1);
    });

    it('should reset streak on wrong answer', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => {
            result.current.startBattle();
        });

        // Make streak 1
        act(() => {
            result.current.triggerAnswer(true);
        });
        expect(result.current.battleState.streak).toBe(1);

        // Wrong answer
        act(() => {
            result.current.triggerAnswer(false);
        });

        expect(result.current.battleState.streak).toBe(0);
    });

    it('should deduct hero HP on wrong answer', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => {
            result.current.startBattle();
        });

        const initialHp = result.current.battleState.heroHp;

        act(() => {
            result.current.triggerAnswer(false);
        });

        expect(result.current.battleState.heroHp).toBeLessThan(initialHp);
    });

    it('should reach the first skill milestone at 5 streak', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        const drainPresentationEvents = () => {
            const events = [];
            while (result.current.activePresentationEvent) {
                const currentEvent = result.current.activePresentationEvent;
                events.push(currentEvent);
                act(() => {
                    result.current.completePresentationEvent(currentEvent.eventId, 'ended');
                });
            }
            return events;
        };

        act(() => {
            result.current.startBattle();
        });

        // 1, 2, 3, 4 correct answers
        for (let i = 0; i < 4; i++) {
            act(() => {
                result.current.triggerAnswer(true);
            });
            drainPresentationEvents();
        }

        // 5th correct answer -> Skill Trigger
        act(() => {
            result.current.triggerAnswer(true);
        });
        const fifthEvents = drainPresentationEvents();

        expect(result.current.battleState.streak).toBe(5);
        expect(fifthEvents.some((event) => event.kind === 'skill_cast')).toBe(true);
    });

    it('should NOT trigger skill at 6 streak', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        const drainPresentationEvents = () => {
            const events = [];
            while (result.current.activePresentationEvent) {
                const currentEvent = result.current.activePresentationEvent;
                events.push(currentEvent);
                act(() => {
                    result.current.completePresentationEvent(currentEvent.eventId, 'ended');
                });
            }
            return events;
        };

        act(() => result.current.startBattle());

        // Reach 5 (trigger skill) and drain queued events
        for (let i = 0; i < 5; i++) {
            act(() => result.current.triggerAnswer(true));
            drainPresentationEvents();
        }

        // Reach 6
        act(() => result.current.triggerAnswer(true));
        const sixthEvents = drainPresentationEvents();

        expect(result.current.battleState.streak).toBe(6);
        expect(sixthEvents.some((event) => event.kind === 'skill_cast')).toBe(false);
    });

    it('should reset battle counters for a new chunk', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));
        
        act(() => result.current.startBattle());
        act(() => result.current.triggerAnswer(true));
        expect(result.current.battleState.streak).toBe(1);
        expect(result.current.battleState.questionsAnswered).toBe(1);

        act(() => result.current.resetForNewChunk());

        expect(result.current.battleState.isActive).toBe(true);
        expect(result.current.battleState.streak).toBe(0);
        expect(result.current.battleState.questionsAnswered).toBe(0);
    });

    it('should reset seeded streak, questionsAnswered, and monsterHp when starting battle mid-chunk (Game Mode ON)', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => result.current.startBattle());
        act(() => result.current.triggerAnswer(true));
        act(() => result.current.triggerAnswer(true));

        expect(result.current.battleState.streak).toBe(2);
        expect(result.current.battleState.questionsAnswered).toBe(2);
        expect(result.current.battleState.monsterHp).toBeLessThan(result.current.battleState.monsterMaxHp);

        // When game mode is turned ON mid-chunk, App calls startBattle()
        act(() => result.current.startBattle());

        expect(result.current.battleState.isActive).toBe(true);
        expect(result.current.battleState.streak).toBe(0);
        expect(result.current.battleState.questionsAnswered).toBe(0);
        expect(result.current.battleState.monsterHp).toBe(result.current.battleState.monsterMaxHp);
    });

    it('應能在 100ms 內快速答題觸發多次寫入，驗證狀態依序序列化寫入，且簽名與資料保持一致', async () => {
        const { result } = renderHook(() => useBattleSystem());
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => {
            result.current.startBattle();
        });

        // 連續快速答對 5 次 (模擬 100ms 內的操作，每次間隔 15ms 讓 React 更新狀態)
        for (let i = 0; i < 5; i++) {
            await act(async () => {
                result.current.triggerAnswer(true);
                await new Promise(resolve => setTimeout(resolve, 15));
            });
        }

        // 等待所有非同步寫入佇列執行完畢
        await waitFor(async () => {
            const savedState = localStorage.getItem(BATTLE_STATE_V2_KEY);
            const savedSig = localStorage.getItem(BATTLE_STATE_V2_SIGNATURE_KEY);
            
            expect(savedState).not.toBeNull();
            expect(savedSig).not.toBeNull();

            const isValid = await verifyData(savedState!, savedSig!);
            expect(isValid).toBe(true);

            const parsed: unknown = JSON.parse(savedState!);
            expect(parsed).toMatchObject({ version: 2, snapshot: { streak: 5 } });
        });
    });

    it('BM-09: 主角受損後同局 gameMode OFF→ON（endBattle + resumeBattle）恢復原 HP 不免費回滿', async () => {
        const { result } = renderHook(() => useBattleSystem({ quizSessionId: 'session-bm09' }));
        await waitFor(() => expect(result.current.isInitialized).toBe(true));

        act(() => result.current.startBattle());
        const maxHp = result.current.battleState.heroMaxHp;

        act(() => result.current.triggerAnswer(false));
        const damagedHp = result.current.battleState.heroHp;
        expect(damagedHp).toBeLessThan(maxHp);

        act(() => result.current.endBattle());
        expect(result.current.battleState.isActive).toBe(false);

        act(() => result.current.resumeBattle());
        expect(result.current.battleState.isActive).toBe(true);
        expect(result.current.battleState.heroHp).toBe(damagedHp);
    });

    it('BM-01 Hook 整合: 共用單例 clearV2 後，不同 quizSessionId 不繼承舊局殘血', async () => {
        const { result: firstHook, unmount } = renderHook(() =>
            useBattleSystem({ quizSessionId: 'session-old' })
        );
        await waitFor(() => expect(firstHook.current.isInitialized).toBe(true));

        act(() => firstHook.current.startBattle());
        act(() => firstHook.current.triggerAnswer(false));
        const damagedHp = firstHook.current.battleState.heroHp;
        expect(damagedHp).toBeLessThan(firstHook.current.battleState.heroMaxHp);

        await waitFor(() => {
            expect(localStorage.getItem(BATTLE_STATE_V2_KEY)).not.toBeNull();
        });

        await act(async () => {
            await getSharedBattlePersistence(window.localStorage).clearV2();
        });
        expect(localStorage.getItem(BATTLE_STATE_V2_KEY)).toBeNull();
        expect(localStorage.getItem(BATTLE_STATE_V2_SIGNATURE_KEY)).toBeNull();
        unmount();

        const { result: nextHook } = renderHook(() =>
            useBattleSystem({ quizSessionId: 'session-new' })
        );
        await waitFor(() => expect(nextHook.current.isInitialized).toBe(true));
        expect(nextHook.current.battleState.isActive).toBe(false);
        expect(nextHook.current.battleState.heroHp).toBe(nextHook.current.battleState.heroMaxHp);
    });
});
