import { sharedLimits } from '@compound/client-contract/limits';

export interface LiveTimings {
	aloneSendMs: number;
	pauseMs: number;
	longestWaitMs: number;
	crowdLongestWaitMs: number;
	backToAloneMs: number;
	modeChangeWindowMs: number;
	hiddenRestMs: number;
	idleRestMs: number;
	presenceBlindMs: number;
	readerRefreshMs: number;
	readerAfterMs: number;
	listenMarginMs: number;
	markerEveryMs: number;
	renewBeforeExpiryMs: number;
	renewSpreadMs: number;
	renewShortestGapMs: number;
	refusedFirstWaitMs: number;
	refusedLongestWaitMs: number;
	troubleFirstWaitMs: number;
	troubleLongestWaitMs: number;
	gapReloadWaitsMs: readonly number[];
	reconnectSpellMs: number;
	catchUpGapMs: number;
	cursorEveryMs: number;
	typingPulseMs: number;
	flipSpreadMostMs: number;
}

export const defaultTimings: LiveTimings = {
	aloneSendMs: sharedLimits.liveAloneSendMs,
	pauseMs: sharedLimits.livePauseMs,
	longestWaitMs: sharedLimits.liveLongestWaitMs,
	crowdLongestWaitMs: sharedLimits.liveCrowdLongestWaitMs,
	backToAloneMs: sharedLimits.liveBackToAloneMs,
	modeChangeWindowMs: sharedLimits.liveModeChangeWindowMs,
	hiddenRestMs: sharedLimits.liveHiddenRestMs,
	idleRestMs: sharedLimits.liveIdleRestMs,
	presenceBlindMs: sharedLimits.livePresenceBlindMs,
	readerRefreshMs: sharedLimits.liveReaderRefreshMs,
	readerAfterMs: sharedLimits.liveReaderAfterMs,
	listenMarginMs: sharedLimits.liveListenMarginMs,
	markerEveryMs: sharedLimits.liveMarkerEveryMs,
	renewBeforeExpiryMs: sharedLimits.liveRenewBeforeExpiryMs,
	renewSpreadMs: sharedLimits.liveRenewSpreadMs,
	renewShortestGapMs: sharedLimits.liveRenewShortestGapMs,
	refusedFirstWaitMs: sharedLimits.liveRefusedFirstWaitMs,
	refusedLongestWaitMs: sharedLimits.liveRefusedLongestWaitMs,
	troubleFirstWaitMs: sharedLimits.liveTroubleFirstWaitMs,
	troubleLongestWaitMs: sharedLimits.liveTroubleLongestWaitMs,
	gapReloadWaitsMs: sharedLimits.liveGapReloadWaitsMs,
	reconnectSpellMs: sharedLimits.liveReconnectSpellMs,
	catchUpGapMs: sharedLimits.liveCatchUpGapMs,
	cursorEveryMs: sharedLimits.liveCursorEveryMs,
	typingPulseMs: sharedLimits.liveTypingPulseMs,
	flipSpreadMostMs: sharedLimits.liveFlipSpreadMostMs
};

export function sendLimitMs(connections: number, timings: LiveTimings = defaultTimings): number {
	const crowd = (connections / sharedLimits.liveConnectionsPerWaitSecond) * 1000;
	return Math.min(Math.max(timings.longestWaitMs, crowd), timings.crowdLongestWaitMs);
}

export function nextSendAt(
	state: {
		alone: boolean;
		connections: number;
		now: number;
		firstEditAt: number;
		lastSendAt: number;
		personTyping: boolean;
	},
	timings: LiveTimings = defaultTimings
): number {
	if (state.alone || !state.personTyping) return state.firstEditAt + timings.aloneSendMs;
	const limit = sendLimitMs(state.connections, timings);
	const soon = Math.min(state.now + timings.pauseMs, state.firstEditAt + limit);
	if (limit <= timings.longestWaitMs) return soon;
	return Math.max(soon, state.lastSendAt + limit);
}

export function paceFor(
	gapSinceLastRowMs: number | null,
	connections: number,
	timings: LiveTimings = defaultTimings
): number {
	const limit = sendLimitMs(connections, timings);
	if (gapSinceLastRowMs === null) return limit;
	return Math.min(limit, Math.max(gapSinceLastRowMs, timings.pauseMs));
}

export function shouldStayLive(
	changes: readonly number[],
	now: number,
	timings: LiveTimings = defaultTimings
): boolean {
	const recent = changes.filter((at) => now - at < timings.modeChangeWindowMs);
	return recent.length >= sharedLimits.liveModeChangesToStay;
}

/** The characters of Firebase push ids, in the order they sort. */
const KEY_ALPHABET = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

export function keyPlace(key: string): number {
	let place = 0;
	let scale = 1;
	for (let at = 0; at < Math.min(key.length, 6); at++) {
		const index = Math.max(0, KEY_ALPHABET.indexOf(key[at]!));
		scale /= KEY_ALPHABET.length;
		place += index * scale;
	}
	return place;
}

export interface SeenPerson {
	uid: string;
	connections: number;
}

export function countConnections(seen: readonly SeenPerson[]): {
	connections: number;
	more: boolean;
} {
	const counted = seen.reduce((sum, person) => sum + person.connections, 0);
	if (seen.length < sharedLimits.livePeopleListed) return { connections: counted, more: false };
	const last = [...seen].map((person) => person.uid).sort()[seen.length - 1]!;
	const place = Math.max(keyPlace(last), seen.length / 100_000);
	return { connections: Math.round(counted / place), more: true };
}
