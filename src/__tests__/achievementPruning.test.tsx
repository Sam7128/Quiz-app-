import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ACHIEVEMENTS } from '../../constants/achievements';
import { AchievementsCard } from '../../components/AchievementsCard';
import { AchievementsModal } from '../../components/AchievementsModal';
import { RepositoryProvider } from '../../contexts/RepositoryContext';
import { unlockLocalAchievement } from '../../services/achievements';

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: null,
    loading: false,
    signInWithGoogle: vi.fn(),
    signInWithPassword: vi.fn(),
    signUp: vi.fn(),
    signOut: vi.fn(),
    isGuest: true,
    enterGuestMode: vi.fn(),
  }),
}));

describe('Achievement Pruning (白名單過濾與髒資料防護)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('ACHIEVEMENTS 常數僅保留 4 個已實作核心成就', () => {
    expect(ACHIEVEMENTS).toHaveLength(4);
    expect(ACHIEVEMENTS.map((a) => a.id).sort()).toEqual([
      'early_bird',
      'first_question',
      'night_owl',
      'perfect_score',
    ]);
  });

  it('從 localStorage 播種過時／無效成就 ID 時，AchievementsCard 僅渲染與計算 4 個合法成就', async () => {
    await unlockLocalAchievement('first_question');
    await unlockLocalAchievement('ten_questions');
    await unlockLocalAchievement('first_boss_kill');
    await unlockLocalAchievement('unknown_legacy_id_1');

    render(
      <RepositoryProvider>
        <AchievementsCard />
      </RepositoryProvider>
    );

    // 僅 1 個合法 ID ('first_question') 計入解鎖進度，其餘 3 個過時/無效 ID 必須被過濾
    expect(
      await screen.findByText((_, element) => element?.tagName === 'DIV' && element.textContent === '1/4')
    ).toBeDefined();

    // 4 個已實作成就標題應在卡片中
    expect(screen.getByText('初次嘗試')).toBeDefined();
    expect(screen.getByText('完美答題')).toBeDefined();
    expect(screen.getByText('夜貓子')).toBeDefined();
    expect(screen.getByText('早起的鳥兒')).toBeDefined();

    // 已精簡移除的過時成就（如 小試身手、屠龍者、怪物獵人）不應被渲染
    expect(screen.queryByText('小試身手')).toBeNull();
    expect(screen.queryByText('屠龍者')).toBeNull();
    expect(screen.queryByText('怪物獵人')).toBeNull();
  });

  it('AchievementsModal 僅渲染白名單中的 4 個成就並過濾過時／未知舊 ID', () => {
    const handleClose = vi.fn();
    const dirtyUnlockedIds = ['first_question', 'ten_questions', 'first_boss_kill', 'ghost_achievement'];

    render(
      <AchievementsModal
        isOpen={true}
        onClose={handleClose}
        unlockedIds={dirtyUnlockedIds}
      />
    );

    // 標題顯示已解鎖 1 / 4
    expect(screen.getByText('已解鎖 1 / 4')).toBeDefined();

    // 白名單中的 4 個成就應存在
    expect(screen.getByText('初次嘗試')).toBeDefined();
    expect(screen.getByText('完美答題')).toBeDefined();
    expect(screen.getByText('夜貓子')).toBeDefined();
    expect(screen.getByText('早起的鳥兒')).toBeDefined();

    // 過時幽靈成就應不存在
    expect(screen.queryByText('小試身手')).toBeNull();
    expect(screen.queryByText('屠龍者')).toBeNull();
    expect(screen.queryByText('博學多聞')).toBeNull();
  });
});
