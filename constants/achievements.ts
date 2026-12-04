export interface Achievement {
  id: string;
  title: string;
  description: string;
  icon: string;
  condition: string;
}

export const IMPLEMENTED_ACHIEVEMENT_IDS = new Set<string>([
  'perfect_score',
  'first_question',
  'night_owl',
  'early_bird'
]);

export const ACHIEVEMENTS: Achievement[] = [
  {
    id: 'first_question',
    title: '初次嘗試',
    description: '完成第一題',
    icon: '🎯',
    condition: 'complete_1'
  },
  {
    id: 'perfect_score',
    title: '完美答題',
    description: '單次測驗 100% 正確率',
    icon: '💯',
    condition: 'perfect_session'
  },
  {
    id: 'night_owl',
    title: '夜貓子',
    description: '在晚上 10 點後學習',
    icon: '🦉',
    condition: 'night_study'
  },
  {
    id: 'early_bird',
    title: '早起的鳥兒',
    description: '在早上 6 點前學習',
    icon: '🐦',
    condition: 'morning_study'
  }
];
