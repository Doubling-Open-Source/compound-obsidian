// Several failed starts in a row pause syncing, so a fault can't keep anyone from their notes.
import { pluginLimits } from '@compound/client-contract/limits';

export interface StartData {
	unsettledStarts?: number;
	paused?: boolean;
	pausedBy?: 'person' | 'safe-start';
}

export function beginStart<T extends StartData>(data: T): T {
	const unsettledStarts = (data.unsettledStarts ?? 0) + 1;
	if (!data.paused && unsettledStarts > pluginLimits.phoneFailedStartsToPause) {
		return { ...data, unsettledStarts, paused: true, pausedBy: 'safe-start' };
	}
	return { ...data, unsettledStarts };
}

export function settleStart<T extends StartData>(data: T): T {
	return { ...data, unsettledStarts: 0 };
}

export function setPaused<T extends StartData>(data: T, paused: boolean): T {
	return paused
		? { ...data, paused: true, pausedBy: 'person' }
		: { ...data, paused: false, pausedBy: undefined, unsettledStarts: 0 };
}
