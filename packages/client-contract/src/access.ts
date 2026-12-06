export const levels = ['view', 'comment', 'edit', 'full'] as const;
export type Level = (typeof levels)[number];
export type LevelOrNone = Level | 'none';

export function rankOf(level: LevelOrNone): number {
	return level === 'none' ? 0 : levels.indexOf(level) + 1;
}
