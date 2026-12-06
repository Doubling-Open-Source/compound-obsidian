import type { Level, NoAnswerReason, PagePass, RefusedReason } from '@compound/client-contract';
import type { RowBody } from './rows.ts';

export interface Pointer {
	epoch: number;
	generation: number;
	chunkCount: number;
	stateName?: string | null;
	stateFrom?: unknown;
	textVersion?: number;
	commentsVersion?: number;
}

export interface StateDoc {
	snapshot: Uint8Array;
	chunkCount: number;
}

export interface PublishedDoc {
	version: number;
	snapshot: Uint8Array;
	upToMs: number;
}

export interface RowRecord {
	id: string;
	data: Record<string, unknown>;
	tsMs: number | null;
	cursor?: unknown;
}

export interface RowsSnapshot {
	added: RowRecord[];
	removed?: string[];
	size: number;
	fromCache: boolean;
}

export interface PresenceEntry {
	conn: string;
	at?: number;
	client?: number;
	anchor?: string;
	head?: string;
	typing?: boolean;
}

export type PresenceList = Map<string, Map<string, PresenceEntry>>;

export type Fail = (code: string) => void;

export interface LiveTransport {
	listenPointer(
		next: (pointer: Pointer | null, fromCache: boolean) => void,
		fail: Fail
	): () => void;
	listenRows(
		epoch: number,
		sinceMs: number | null,
		limit: number,
		next: (snapshot: RowsSnapshot) => void,
		fail: Fail
	): () => void;
	readPointer(): Promise<Pointer | null>;
	readState(epoch: number, name: string): Promise<StateDoc | null>;
	readChunks(epoch: number, name: string, count: number): Promise<Uint8Array | null>;
	readRows(
		epoch: number,
		sinceMs: number | null,
		limit: number,
		after?: RowRecord
	): Promise<RowRecord[]>;
	readRow(epoch: number, id: string): Promise<RowRecord | null>;
	readPublished(epoch: number): Promise<PublishedDoc | null>;
	readPublishedState(epoch: number): Promise<Uint8Array | null>;
	writeRow(epoch: number, row: RowBody, withMarker: boolean): Promise<void>;
	sendWhileLeaving?(epoch: number, rows: RowBody[], withMarker: boolean): boolean;

	listenPresence(epoch: number, next: (list: PresenceList) => void, fail: Fail): () => void;
	onConnected(next: (connected: boolean) => void): () => void;
	writePresence(epoch: number, slot: string, entry: PresenceEntry): Promise<void>;
	leavePresence(epoch: number, slot: string): Promise<void>;
	readName(uid: string): Promise<string | null>;
}

export type PassAnswer =
	| { access: 'allowed'; pass: PagePass; level: Level }
	| { access: 'refused'; reason?: RefusedReason }
	| { access: 'unavailable'; reason?: NoAnswerReason; retryAfterMs?: number };

export interface LiveBudget {
	takeRow(): boolean;
	takeLiveListener(documents?: number): boolean;
	noteDocuments(documents: number): boolean;
	takeCursorWrite(): boolean;
	livePausedUntil(): number | null;
}

export interface LocalStore {
	readonly origin: unknown;
	load(): Promise<void>;
	readUnsent(): Promise<{ bytes: Uint8Array; edits: number } | null>;
	saveUnsent(unsent: { bytes: Uint8Array; edits: number } | null): void;
	markOpened(): void;
	clearAllButUnsent(): Promise<void>;
	destroy(): void;
}

export interface LiveEnvironment {
	isHidden(): boolean;
	online(): boolean;
	onVisibility(listener: (hidden: boolean) => void): () => void;
	onLeaving(listener: () => void): () => void;
	onOnline(listener: () => void): () => void;
}

/** Uses globalThis, because this also runs in Node, where there is no window or document. */
export function browserEnvironment(): LiveEnvironment {
	const doc = globalThis.document;
	const win = globalThis.window;
	const on = (target: EventTarget | undefined, name: string, listener: () => void) => {
		target?.addEventListener(name, listener);
		return () => target?.removeEventListener(name, listener);
	};
	return {
		isHidden: () => doc?.visibilityState === 'hidden',
		online: () => globalThis.navigator?.onLine !== false,
		onVisibility: (listener) =>
			on(doc, 'visibilitychange', () => listener(doc?.visibilityState === 'hidden')),
		// Browsers fire one or both of these as a tab closes.
		onLeaving: (listener) => {
			const stops = [on(win, 'beforeunload', listener), on(win, 'pagehide', listener)];
			return () => stops.forEach((stop) => stop());
		},
		onOnline: (listener) => on(win, 'online', listener)
	};
}
