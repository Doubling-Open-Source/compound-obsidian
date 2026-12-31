// Several failed starts in a row pause syncing, so a fault can't keep anyone from their notes. A new
// version may have mended the fault, so it counts from nothing and lifts such a pause.
import { pluginLimits } from '@compound/client-contract/limits';

export interface StartData {
	unsettledStarts?: number;
	paused?: boolean;
	pausedBy?: 'person' | 'safe-start';
	/** The plugin's version at the last start. */
	startedBy?: string;
}

export function beginStart<T extends StartData>(before: T, version: string): T {
	const isNew = before.startedBy !== version;
	const data = isNew && before.pausedBy === 'safe-start' ? setPaused(before, false) : before;
	const unsettledStarts = (isNew ? 0 : (data.unsettledStarts ?? 0)) + 1;
	if (!data.paused && unsettledStarts > pluginLimits.phoneFailedStartsToPause) {
		return { ...data, unsettledStarts, startedBy: version, paused: true, pausedBy: 'safe-start' };
	}
	return { ...data, unsettledStarts, startedBy: version };
}

export function settleStart<T extends StartData>(data: T): T {
	return { ...data, unsettledStarts: 0 };
}

export function setPaused<T extends StartData>(data: T, paused: boolean): T {
	return paused
		? { ...data, paused: true, pausedBy: 'person' }
		: { ...data, paused: false, pausedBy: undefined, unsettledStarts: 0 };
}
