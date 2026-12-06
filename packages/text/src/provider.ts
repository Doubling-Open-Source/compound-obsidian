// Uses setTimeout, not window.setTimeout, because this also runs in Node.
import { clientLimits, rankOf, sharedLimits, type Level } from '@compound/client-contract';
import { fromBase64, toBase64 } from 'lib0/buffer';
import * as Y from 'yjs';
import type {
	CursorState,
	LivePage,
	LivePeople,
	LiveProblem,
	LiveStatus,
	RemoteCursor,
	RemoteText
} from './live-doc.ts';
import {
	countConnections,
	defaultTimings,
	nextSendAt,
	paceFor,
	sendLimitMs,
	shouldStayLive,
	type LiveTimings,
	type SeenPerson
} from './pacing.ts';
import {
	extendSnapshot,
	goodPartNumbers,
	isPlainText,
	isWaiting,
	joinSnapshots,
	mainClientOf,
	missingFrom,
	PartBuffer,
	rowsFor,
	snapshotCovers,
	TEXT_NAME,
	toBytes,
	wordsIn,
	type RowBody
} from './rows.ts';
import {
	browserEnvironment,
	type LiveBudget,
	type LiveEnvironment,
	type LiveTransport,
	type LocalStore,
	type PassAnswer,
	type Pointer,
	type PresenceEntry,
	type PresenceList,
	type RowRecord
} from './transport.ts';
import { GrowingWait } from './waits.ts';

export interface LiveDocOptions {
	pageId: string;
	uid: string;
	pass: { epoch: number; expiresAt: string } | null;
	level: Level;
	transport: LiveTransport;
	askPass: () => Promise<PassAnswer>;
	budget: LiveBudget;
	localFor?: (doc: Y.Doc) => LocalStore;
	environment?: LiveEnvironment;
	timings?: Partial<LiveTimings>;
	onLocked?: () => void;
}

interface QueuedRow extends RowBody {
	whole: Uint8Array;
	isLast: boolean;
	edits: number;
	markerFlipped?: boolean;
	resent?: boolean;
	marker?: boolean;
}

export interface LiveStats {
	rowsWritten: number;
	bytesWritten: number;
	writeAttempts: number;
	markersWritten: number;
	markerFlips: number;
	netErrors: number;
	refusedWrites: number;
	acksByRead: number;
	passRequests: number;
	pointerListens: number;
	rowsListens: number;
	listenerRestarts: number;
	leavingSends: number;
	presenceListens: number;
	rowsReadOnce: number;
	rowsDelivered: number;
	ownDeliveries: number;
	stateReads: number;
	chunkReads: number;
	publishedReads: number;
	cursorWrites: number;
	presenceWrites: number;
	reconciles: number;
	differenceRows: number;
	gapFills: number;
	gapReloads: number;
	reconnects: number;
	modeChanges: number;
	rests: number;
	wakes: number;
	budgetRests: number;
	badRows: number;
	listenerErrors: string[];
	stoppedBy: string;
	listenerLiveAt: number;
	arrivalAt: number;
	lockedAt: number;
}

function freshStats(): LiveStats {
	return {
		rowsWritten: 0,
		bytesWritten: 0,
		writeAttempts: 0,
		markersWritten: 0,
		markerFlips: 0,
		netErrors: 0,
		refusedWrites: 0,
		acksByRead: 0,
		passRequests: 0,
		pointerListens: 0,
		rowsListens: 0,
		listenerRestarts: 0,
		leavingSends: 0,
		presenceListens: 0,
		rowsReadOnce: 0,
		rowsDelivered: 0,
		ownDeliveries: 0,
		stateReads: 0,
		chunkReads: 0,
		publishedReads: 0,
		cursorWrites: 0,
		presenceWrites: 0,
		reconciles: 0,
		differenceRows: 0,
		gapFills: 0,
		gapReloads: 0,
		reconnects: 0,
		modeChanges: 0,
		rests: 0,
		wakes: 0,
		budgetRests: 0,
		badRows: 0,
		listenerErrors: [],
		stoppedBy: '',
		listenerLiveAt: 0,
		arrivalAt: 0,
		lockedAt: 0
	};
}

const REFUSED = 'permission-denied';
const codeOf = (error: unknown): string => String((error as { code?: unknown })?.code ?? 'unknown');
const COLOURS = 8;

function colourOf(uid: string): number {
	let hash = 0;
	for (let at = 0; at < uid.length; at++) hash = (hash * 31 + uid.charCodeAt(at)) | 0;
	return Math.abs(hash) % COLOURS;
}

type Mode = 'opening' | 'alone' | 'live';

export class LiveProvider implements LivePage {
	readonly ydoc = new Y.Doc();
	readonly ytext = this.ydoc.getText(TEXT_NAME);
	readonly remoteOrigin = Symbol('remote');
	readonly stats = freshStats();

	readonly #o: LiveDocOptions;
	readonly #t: LiveTimings;
	readonly #net: LiveTransport;
	readonly #env: LiveEnvironment;
	readonly #conn = Math.random().toString(36).slice(2, 12);
	readonly #local: LocalStore | null;

	#status: LiveStatus = 'opening';
	#problem: LiveProblem | null = null;
	#mode: Mode = 'opening';
	#closed = false;
	#locked = false;
	#resting = false;
	#budgetResting = false;
	#budgetWakeAt = 0;
	#storedShown = false;
	#stopped = false;
	#trouble: 'offline' | 'unavailable' | null = null;
	#level: Level;
	#pass: { epoch: number; expiresAt: number } | null = null;

	#server = new Y.Doc();
	#serverFloor: Y.Snapshot | null = null;
	#stateSnapshot: Y.Snapshot | null = null;
	#present = new Map<string, { bytes: Uint8Array; generation: number }>();

	#latest: Pointer | null = null;
	#epoch = -1;
	#generation = -1;
	#seenTextVersion = 0;
	#seenCommentsVersion: number | null = null;
	#rowsReady = false;
	#newestTsMs = 0;
	#readThroughMs = 0;
	#parts = new PartBuffer();
	#gapTries = 0;
	#gapFillUsed = false;

	#batch: Uint8Array[] = [];
	#batchEdits = 0;
	#lastChangeAt = 0;
	#restored: Uint8Array | null = null;
	#unsentEdits = 0;
	#firstEditAt = 0;
	#lastSendAt = 0;
	#lastInputAt = 0;
	#queue: QueuedRow[] = [];
	#draining: Promise<void> | null = null;
	#lastMarkerAt = 0;
	#lastOtherRowAt = 0;
	#lastAckedId: string | null = null;
	#ownIds = new Set<string>();
	#rowsSince = 0;

	readonly #refusedWait: GrowingWait;
	readonly #troubleWait: GrowingWait;
	readonly #listenWait: GrowingWait;
	readonly #passRetryWait: GrowingWait;
	readonly #refusedBy = new Set<string>();
	#openingTries = 0;
	#recovering = false;
	#stateTries = 0;

	#others = 0;
	#connections = 1;
	#more = false;
	#slot: string | null = null;
	#presenceEpoch: number | null = null;
	#presenceSeen = false;
	#blind = false;
	#visibleToOthers = true;
	#list: PresenceList = new Map();
	#stayLive = false;
	#modeChanges: number[] = [];
	#reader = false;
	#names = new Map<string, string>();
	#cursor: CursorState | null = null;
	#lastCursorAt = 0;
	#lastPulseAt = 0;
	#typingUntil = new Map<number, number>();
	#pulseUntil = new Map<string, { at: number; until: number }>();
	#lastRowFrom = new Map<number, number>();

	#timers = new Map<string, ReturnType<typeof setTimeout>>();
	#stopPointer: (() => void) | null = null;
	#stopRows: (() => void) | null = null;
	#stopPresence: (() => void) | null = null;
	#stopConnected: (() => void) | null = null;
	#stopEnvironment: (() => void)[] = [];
	#chain: Promise<unknown> = Promise.resolve();
	#lastCatchUpAt = 0;

	readonly #statusListeners = new Set<(status: LiveStatus) => void>();
	readonly #textListeners = new Set<(text: RemoteText) => void>();
	readonly #cursorListeners = new Set<(cursors: readonly RemoteCursor[]) => void>();
	readonly #unsentListeners = new Set<(count: number) => void>();
	readonly #peopleListeners = new Set<(people: LivePeople) => void>();
	readonly #commentsListeners = new Set<() => void>();

	constructor(options: LiveDocOptions) {
		this.#o = options;
		this.#t = { ...defaultTimings, ...options.timings };
		this.#net = options.transport;
		this.#env = options.environment ?? browserEnvironment();
		this.#level = options.level;
		this.#local = options.localFor?.(this.ydoc) ?? null;
		this.#refusedWait = new GrowingWait(
			this.#t.refusedFirstWaitMs,
			this.#t.refusedLongestWaitMs,
			sharedLimits.liveRefusedTries
		);
		this.#troubleWait = new GrowingWait(this.#t.troubleFirstWaitMs, this.#t.troubleLongestWaitMs);
		this.#listenWait = new GrowingWait(this.#t.troubleFirstWaitMs, this.#t.troubleLongestWaitMs);
		this.#passRetryWait = new GrowingWait(this.#t.troubleFirstWaitMs, this.#t.troubleLongestWaitMs);
		if (options.pass) {
			this.#pass = { epoch: options.pass.epoch, expiresAt: Date.parse(options.pass.expiresAt) };
			this.#learnClock(options.pass.expiresAt);
		}
	}

	status(): LiveStatus {
		return this.#status;
	}

	restsUntil(): number | null {
		return this.#budgetResting ? this.#budgetWakeAt : null;
	}

	onStatus(listener: (status: LiveStatus) => void): () => void {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	}

	problem(): LiveProblem | null {
		return this.#problem;
	}

	onRemoteText(listener: (text: RemoteText) => void): () => void {
		this.#textListeners.add(listener);
		return () => this.#textListeners.delete(listener);
	}

	cursors(): readonly RemoteCursor[] {
		if (this.#mode !== 'live' || this.#resting) return [];
		const out: RemoteCursor[] = [];
		const now = Date.now();
		for (const [uid, slots] of this.#list) {
			for (const [slot, entry] of slots) {
				if (uid === this.#o.uid && slot === this.#slot) continue;
				if (!entry.anchor || !entry.head || entry.client === undefined) continue;
				out.push({
					client: entry.client,
					name: this.#names.get(uid) ?? '',
					colour: colourOf(uid),
					anchor: fromBase64(entry.anchor),
					head: fromBase64(entry.head),
					typing:
						(this.#typingUntil.get(entry.client) ?? 0) > now ||
						(this.#pulseUntil.get(entry.conn)?.until ?? 0) > now
				});
			}
		}
		return out;
	}

	onCursors(listener: (cursors: readonly RemoteCursor[]) => void): () => void {
		this.#cursorListeners.add(listener);
		return () => this.#cursorListeners.delete(listener);
	}

	people(): LivePeople {
		const people = [...this.#list.keys()].map((uid) => ({
			id: uid,
			name: this.#names.get(uid) ?? '',
			colour: colourOf(uid),
			connections: this.#list.get(uid)?.size ?? 0
		}));
		return { people, more: this.#more, connections: this.#connections };
	}

	onPeople(listener: (people: LivePeople) => void): () => void {
		this.#peopleListeners.add(listener);
		return () => this.#peopleListeners.delete(listener);
	}

	onComments(listener: () => void): () => void {
		this.#commentsListeners.add(listener);
		return () => this.#commentsListeners.delete(listener);
	}

	#heardComments(version: number): void {
		const seen = this.#seenCommentsVersion;
		this.#seenCommentsVersion = Math.max(seen ?? 0, version);
		if (seen === null || version <= seen) return;
		for (const listener of this.#commentsListeners) listener();
	}

	unsentCount(): number {
		return this.#unsentEdits;
	}

	onUnsent(listener: (count: number) => void): () => void {
		this.#unsentListeners.add(listener);
		return () => this.#unsentListeners.delete(listener);
	}

	unsentText(): string {
		const bytes = this.#unsentBytes();
		return bytes ? wordsIn(bytes) : '';
	}

	serverText(): string | null {
		const text = this.ytext.toString();
		const unsent = this.#unsentBytes();
		if (!unsent) return this.#unsentEdits === 0 ? text : null;
		const check = new Y.Doc();
		try {
			Y.applyUpdate(check, Y.encodeStateAsUpdate(this.#server));
			const known = check.getText(TEXT_NAME).toString();
			Y.applyUpdate(check, unsent);
			return check.getText(TEXT_NAME).toString() === text ? known : null;
		} catch {
			return null;
		} finally {
			check.destroy();
		}
	}

	opened(): boolean {
		return this.#mode !== 'opening';
	}

	noteInput(): void {
		if (this.#closed || this.#locked) return;
		this.#lastInputAt = Date.now();
		this.#armIdle();
		if (this.#resting) {
			this.#wake();
			return;
		}
		if (this.#batch.length > 0) this.#scheduleSend();
		this.#pulse();
		this.#updateReader();
	}

	setCursor(cursor: CursorState | null): void {
		this.#cursor = cursor;
		this.#pushCursor(false);
	}

	async flush(): Promise<void> {
		const longest = new Promise((resolve) => setTimeout(resolve, 8_000));
		if (this.#batch.length > 0 && (this.#waking || !this.#rowsReady)) {
			await Promise.race([this.#chain, longest]);
		}
		this.#sendNow();
		this.#saveUnsent();
		const done = this.#draining ?? Promise.resolve();
		await Promise.race([done, longest]);
	}

	destroy(): void {
		if (this.#closed) return;
		this.#sendNow();
		this.#saveUnsent();
		this.#closed = true;
		this.#stopListeners();
		this.#leavePresence();
		this.#stopConnected?.();
		this.#stopConnected = null;
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		for (const stop of this.#stopEnvironment) stop();
		this.ydoc.off('update', this.#onDocUpdate);
		this.#local?.destroy();
		this.#server.destroy();
		this.ydoc.destroy();
	}

	lostAccess(): void {
		this.#lock();
	}

	#accessSignals = 0;

	renewSoon(spreadMs: number): void {
		if (this.#inactive()) return;
		this.#accessSignals++;
		if (this.#timers.has('renew-soon')) return;
		this.#after('renew-soon', Math.random() * spreadMs, () => void this.#renewOnTimer());
	}

	async start(): Promise<void> {
		const local = this.#local;
		if (local) {
			await local.load();
			const unsent = await local.readUnsent();
			if (unsent) {
				Y.applyUpdate(this.ydoc, unsent.bytes, local.origin);
				this.#restored = unsent.bytes;
				this.#unsentEdits = unsent.edits;
				this.#tellUnsent();
			}
		}
		if (this.#closed) return;
		this.ydoc.on('update', this.#onDocUpdate);
		this.#stopEnvironment = [
			this.#env.onVisibility((hidden) => this.#onVisibility(hidden)),
			this.#env.onLeaving(() => this.#onLeaving()),
			this.#env.onOnline(() => this.#onOnline())
		];
		this.#armIdle();
		if (this.#env.isHidden()) this.#onVisibility(true);
		if (!this.#env.online()) this.#setTrouble('offline');
		if (!this.#pass) {
			void this.#askAgain();
			return;
		}
		this.#begin();
	}

	#begin(): void {
		this.#scheduleRenew();
		this.#startPointer();
		this.#startPresence();
	}

	#inactive(): boolean {
		return this.#closed || this.#locked || this.#resting || this.#stopped;
	}

	#after(name: string, ms: number, work: () => void): void {
		const old = this.#timers.get(name);
		if (old) clearTimeout(old);
		this.#timers.set(
			name,
			setTimeout(() => {
				this.#timers.delete(name);
				if (!this.#closed) work();
			}, ms)
		);
	}

	#cancel(name: string): void {
		const old = this.#timers.get(name);
		if (old) clearTimeout(old);
		this.#timers.delete(name);
	}

	#run(job: () => Promise<void>): void {
		this.#chain = this.#chain.then(job).catch((error: unknown) => {
			this.stats.listenerErrors.push(`job ${String(error)}`);
		});
	}

	#updateStatus(force = false): void {
		const next: LiveStatus = this.#locked
			? 'locked'
			: this.#stopped || this.#problem === 'row-refused' || this.#problem === 'too-large'
				? 'stuck'
				: this.#resting
					? // A page resting before its text loads shows as opening, so nothing is typed into it.
						this.#mode === 'opening'
						? 'opening'
						: 'resting'
					: this.#trouble
						? this.#trouble
						: this.#mode === 'opening'
							? 'opening'
							: !this.#canWrite()
								? 'read-only'
								: this.#mode;
		if (next === this.#status && !force) return;
		this.#status = next;
		for (const listener of this.#statusListeners) listener(next);
	}

	#canWrite(): boolean {
		return rankOf(this.#level) >= rankOf('edit');
	}

	#setTrouble(kind: 'offline' | 'unavailable' | null): void {
		if (this.#trouble === kind) return;
		this.#trouble = kind;
		this.#updateStatus();
	}

	#noteTrouble(): void {
		this.#setTrouble(this.#env.online() ? 'unavailable' : 'offline');
	}

	#afterTrouble(): void {
		if (this.#timers.has('trouble')) return;
		this.#after('trouble', this.#troubleWait.next()!, () => this.#troubleFired());
	}

	#troubleFired(): void {
		if (this.#inactive()) return;
		this.#resume();
		if (this.#queue.length === 0 && this.#batch.length === 0 && this.#trouble) void this.#probe();
	}

	async #probe(): Promise<void> {
		try {
			this.#countDocuments(1);
			await this.#net.readPointer();
			this.#setTrouble(null);
		} catch (error) {
			if (codeOf(error) === REFUSED) {
				this.#setTrouble(null);
				this.#refused('read');
			} else {
				this.#afterTrouble();
			}
		}
	}

	#outOfRoom(why: string): void {
		if (this.#closed || this.#locked || this.#stopped || this.#budgetResting) return;
		const until = this.#o.budget.livePausedUntil();
		if (until === null) {
			this.#stopWith('budget', why);
			return;
		}
		this.stats.budgetRests++;
		this.#budgetResting = true;
		this.#budgetWakeAt = Math.round(until + Math.random() * clientLimits.livePauseSpreadMs);
		if (!this.#resting) this.#rest();
		this.#updateStatus(true);
		if (this.#mode === 'opening') void this.#showStored();
		this.#after('budget', Math.max(0, this.#budgetWakeAt - Date.now()), () => {
			this.#budgetResting = false;
			this.#updateStatus(true);
			if (!this.#env.isHidden()) this.#wake();
		});
	}

	async #showStored(): Promise<void> {
		if (this.#storedShown) return;
		this.#storedShown = true;
		try {
			this.stats.publishedReads++;
			this.#o.budget.noteDocuments(1);
			const bytes = await this.#net.readPublishedState(this.#pass?.epoch ?? 0);
			if (!bytes || this.#closed || this.#mode !== 'opening') return;
			Y.applyUpdate(this.#server, bytes);
			Y.applyUpdate(this.ydoc, bytes, this.remoteOrigin);
		} catch {
			// The text saved on the device shows instead.
		}
	}

	#stopWith(problem: LiveProblem, why: string): void {
		this.stats.stoppedBy = why;
		this.#problem = problem;
		this.#stopped = true;
		this.#stopListeners();
		this.#leavePresence();
		this.#stopConnected?.();
		this.#stopConnected = null;
		for (const name of [...this.#timers.keys()]) this.#cancel(name);
		this.#saveUnsent();
		this.#updateStatus();
	}

	#stopListeners(): void {
		this.#stopPointer?.();
		this.#stopPointer = null;
		this.#stopRows?.();
		this.#stopRows = null;
		this.#stopPresence?.();
		this.#stopPresence = null;
	}

	async #askPass(): Promise<'allowed' | 'refused' | 'unavailable'> {
		if (this.#closed || this.#locked) return 'refused';
		this.stats.passRequests++;
		const signalsBefore = this.#accessSignals;
		let answer: PassAnswer;
		try {
			answer = await this.#o.askPass();
		} catch {
			answer = { access: 'unavailable', reason: 'network' };
		}
		if (this.#closed) return 'refused';
		if (answer.access === 'allowed') {
			this.#pass = { epoch: answer.pass.epoch, expiresAt: Date.parse(answer.pass.expiresAt) };
			const couldWrite = this.#canWrite();
			this.#level = answer.level;
			if (!couldWrite && this.#canWrite()) this.#run(() => this.#reconcile('open'));
			this.#learnClock(answer.pass.expiresAt);
			this.#scheduleRenew();
			if (signalsBefore === this.#accessSignals) this.#cancel('renew-soon');
			if (!this.#stopPresence && !this.#inactive()) {
				this.#cancel('presence');
				this.#startPresence();
			}
			this.#updateStatus();
			return 'allowed';
		}
		if (answer.access === 'refused') {
			if (answer.reason === 'signed-out' || answer.reason === 'not-verified') {
				this.#noteTrouble();
				return 'unavailable';
			}
			this.#lock();
			return 'refused';
		}
		if (answer.reason === 'budget-stopped' || answer.reason === 'old-build') {
			this.#stopWith('budget', `pass answered ${answer.reason}`);
			return 'refused';
		}
		if (answer.reason === 'budget-hour') {
			this.#outOfRoom('too many pass requests');
			return 'refused';
		}
		this.#noteTrouble();
		if (answer.retryAfterMs) this.#passWaitAtLeast = answer.retryAfterMs;
		return 'unavailable';
	}

	#passWaitAtLeast = 0;

	#passTrouble(): void {
		if (this.#timers.has('pass')) return;
		const atLeast = this.#passWaitAtLeast;
		this.#passWaitAtLeast = 0;
		this.#after('pass', this.#passRetryWait.next(atLeast)!, () => void this.#askAgain());
	}

	async #askAgain(): Promise<void> {
		if (this.#inactive() && !this.#waking) return;
		const answer = await this.#askPass();
		if (answer === 'unavailable') {
			this.#passTrouble();
			return;
		}
		if (answer !== 'allowed') return;
		this.#passRetryWait.reset();
		this.#clearTroubleIfQuiet();
		if (this.#waking) this.#run(() => this.#wakeUp());
		else this.#resume();
	}

	#skewMs = 0;
	#lastExpiry = '';

	#learnClock(expiresAt: string): void {
		if (expiresAt === this.#lastExpiry) return;
		this.#lastExpiry = expiresAt;
		const skew = Date.parse(expiresAt) - sharedLimits.passExpiryMs - Date.now();
		this.#skewMs =
			Math.abs(skew) > sharedLimits.passExpiryMs * sharedLimits.passReuseShare ? skew : 0;
	}

	#scheduleRenew(): void {
		if (!this.#pass || this.#inactive()) return;
		const left = this.#pass.expiresAt - (Date.now() + this.#skewMs);
		const wait = left - this.#t.renewBeforeExpiryMs - Math.random() * this.#t.renewSpreadMs;
		this.#after('renew', Math.max(this.#t.renewShortestGapMs, wait), () => {
			void this.#renewOnTimer();
		});
	}

	async #renewOnTimer(): Promise<void> {
		if (this.#inactive() || this.#timers.has('pass')) return;
		const answer = await this.#askPass();
		if (answer === 'unavailable') {
			this.#passTrouble();
		} else if (answer === 'allowed') {
			this.#passRetryWait.reset();
			this.#clearTroubleIfQuiet();
		}
	}

	#refused(kind: string): void {
		if (this.#inactive()) return;
		this.#refusedBy.add(kind);
		if (this.#recovering || this.#timers.has('recover') || this.#timers.has('pass')) return;
		let wait = this.#refusedWait.next();
		if (
			wait === null &&
			this.#mode === 'opening' &&
			this.#openingTries < sharedLimits.liveOpeningRefusedTries
		) {
			this.#openingTries++;
			wait = this.#t.refusedLongestWaitMs;
		}
		if (wait === null) {
			this.#stopWith('refused', `${kind} kept being refused`);
			return;
		}
		this.#after('recover', wait, () => void this.#recover());
	}

	async #recover(): Promise<void> {
		if (this.#inactive()) return;
		this.#recovering = true;
		const answer = await this.#askPass();
		this.#recovering = false;
		if (answer === 'unavailable') this.#passTrouble();
		else if (answer === 'allowed') this.#resume();
	}

	#resume(): void {
		if (this.#inactive()) return;
		const relistening = this.#timers.has('relisten');
		if (!this.#stopPointer && !relistening) this.#startPointer();
		const latest = this.#latest;
		if (latest && (!this.#rowsReady || this.#generation < 0 || this.#epoch !== latest.epoch)) {
			this.#run(() => this.#onPointer(latest));
		} else if (this.#wantsRows() && !this.#stopRows && !relistening) {
			this.#startRows();
		}
		if (!this.#stopPresence) this.#startPresence();
		if (this.#queue.length > 0) this.#drain();
		else if (this.#batch.length > 0) this.#scheduleSend();
	}

	#answered(kind: string): void {
		this.#refusedBy.delete(kind);
		if (this.#refusedBy.size === 0) {
			this.#refusedWait.reset();
			this.#openingTries = 0;
		}
		this.#clearTroubleIfQuiet();
	}

	#clearTroubleIfQuiet(): void {
		if (this.#queue.length === 0 && !this.#timers.has('trouble')) this.#setTrouble(null);
	}

	#startPointer(): void {
		if (this.#inactive() || this.#stopPointer) return;
		if (!this.#o.budget.takeLiveListener(1)) {
			this.#outOfRoom('too many listener starts');
			return;
		}
		this.stats.pointerListens++;
		let first = true;
		let wasCache = false;
		let cacheSince = 0;
		this.#stopPointer = this.#net.listenPointer(
			(pointer, fromCache) => {
				if (!fromCache && first) {
					first = false;
					this.#listenWait.reset();
					this.#answered('pointer');
				} else if (!fromCache && wasCache && Date.now() - cacheSince >= this.#t.reconnectSpellMs) {
					this.#onReconnected();
				}
				if (fromCache && !wasCache) cacheSince = Date.now();
				wasCache = fromCache;
				if (fromCache) return;
				this.#countDocuments(1);
				const next: Pointer = pointer ?? {
					epoch: this.#pass?.epoch ?? 0,
					generation: 0,
					chunkCount: 0
				};
				this.#latest = next;
				this.#heardComments(next.commentsVersion ?? 0);
				this.#run(() => this.#onPointer(next));
			},
			(code) => {
				this.#stopPointer = null;
				this.stats.listenerErrors.push(`pointer ${code}`);
				if (code === REFUSED) this.#refused('pointer');
				else this.#relistenLater();
			}
		);
	}

	#relistenLater(): void {
		this.#noteTrouble();
		if (this.#timers.has('relisten')) return;
		this.#after('relisten', this.#listenWait.next()!, () => this.#resume());
	}

	#countDocuments(count: number): void {
		if (this.#o.budget.noteDocuments(count)) return;
		this.#outOfRoom('too many documents read');
	}

	async #onPointer(next: Pointer): Promise<void> {
		if (this.#inactive()) return;
		if (next.epoch < this.#epoch) return;
		if (next.epoch !== this.#epoch) {
			await this.#enterEpoch(next);
			return;
		}
		if (!this.#rowsReady || next.generation > this.#generation) await this.#loadCurrent(next);
		if (this.#generation < 0) return;
		const version = next.textVersion ?? 0;
		if (version > this.#seenTextVersion) await this.#onTextVersion(version);
	}

	async #enterEpoch(next: Pointer): Promise<void> {
		this.#stopRows?.();
		this.#stopRows = null;
		this.#rowsReady = false;
		this.#parts = new PartBuffer();
		this.#queue = [];
		this.#server.destroy();
		this.#server = new Y.Doc();
		this.#serverFloor = null;
		this.#stateSnapshot = null;
		this.#present.clear();
		this.#readThroughMs = 0;
		this.#newestTsMs = 0;
		this.#epoch = next.epoch;
		this.#generation = -1;
		this.#stateTries = 0;
		if (this.#pass?.epoch !== next.epoch) {
			const spread = Math.min(
				Math.max(0, this.#connections - 3) * sharedLimits.liveFlipSpreadPerConnectionMs,
				this.#t.flipSpreadMostMs
			);
			if (spread > 0) await new Promise((done) => setTimeout(done, Math.random() * spread));
			const answer = await this.#askPass();
			if (answer === 'refused') return;
			if (answer === 'unavailable') {
				this.#epoch = -1;
				this.#latest ??= next;
				this.#passTrouble();
				return;
			}
		}
		if (this.#inactive()) return;
		this.#joinPresenceAt(next.epoch);
		await this.#loadCurrent(
			this.#latest && this.#latest.epoch === next.epoch ? this.#latest : next
		);
	}

	async #loadCurrent(pointer: Pointer): Promise<void> {
		if (this.#inactive() || pointer.epoch !== this.#epoch) return;
		if (pointer.generation === 0 && pointer.stateFrom) {
			this.#retryLoadLater();
			return;
		}
		if (pointer.generation !== this.#generation) {
			const loaded = await this.#loadState(pointer);
			if (!loaded) return;
		}
		if (!this.#rowsReady) {
			const read = await this.#readRowsOnce();
			if (!read) return;
			this.#rowsReady = true;
			this.#answered('read');
			await this.#afterLoaded();
		} else {
			await this.#reconcile('generation');
		}
	}

	#retryLoadLater(): void {
		this.#stateTries++;
		if (this.#stateTries > sharedLimits.liveRefusedTries) {
			this.#noteTrouble();
			return;
		}
		this.#after(
			'state',
			Math.min(this.#t.refusedFirstWaitMs * 2 ** this.#stateTries, this.#t.refusedLongestWaitMs),
			() => void this.#nudgeState()
		);
	}

	async #nudgeState(): Promise<void> {
		if (this.#inactive()) return;
		const answer = await this.#askPass();
		if (answer === 'unavailable') {
			this.#passTrouble();
			return;
		}
		if (answer !== 'allowed') return;
		this.#countDocuments(1);
		const pointer = await this.#net.readPointer().catch(() => this.#latest);
		if (pointer) {
			this.#latest = pointer;
			this.#run(() => this.#onPointer(pointer));
		}
	}

	async #afterLoaded(): Promise<void> {
		this.#local?.markOpened();
		this.#seenTextVersion = Math.max(this.#seenTextVersion, this.#latest?.textVersion ?? 0);
		await this.#reconcile(this.#mode === 'opening' ? 'open' : 'flip');
		if (this.#mode === 'opening') {
			this.#mode = this.#others > 0 || this.#blind ? 'live' : 'alone';
			this.#armBackToAlone();
		}
		if (this.#wantsRows() && !this.#stopRows) this.#startRows();
		this.#updateStatus();
	}

	async #loadState(pointer: Pointer): Promise<boolean> {
		if (pointer.generation === 0) {
			this.#generation = 0;
			return true;
		}
		const name = pointer.stateName ?? String(pointer.generation);
		try {
			this.stats.stateReads++;
			this.#countDocuments(1);
			const state = await this.#net.readState(pointer.epoch, name);
			if (!state) {
				this.#retryLoadLater();
				return false;
			}
			const snapshot = Y.decodeSnapshot(state.snapshot);
			if (!snapshotCovers(Y.snapshot(this.ydoc), snapshot)) {
				this.stats.chunkReads += state.chunkCount;
				this.#countDocuments(state.chunkCount);
				const bytes = await this.#net.readChunks(pointer.epoch, name, state.chunkCount);
				if (!bytes) return false;
				Y.applyUpdate(this.#server, bytes);
				Y.applyUpdate(this.ydoc, bytes, this.remoteOrigin);
				this.#afterApply();
			}
			this.#serverFloor = this.#serverFloor ? joinSnapshots(this.#serverFloor, snapshot) : snapshot;
			this.#stateSnapshot = snapshot;
			for (const [id, row] of this.#present) {
				if (row.generation <= pointer.generation - 2) this.#present.delete(id);
			}
			this.#generation = pointer.generation;
			this.#cancel('state');
			this.#stateTries = 0;
			this.#troubleWait.reset();
			this.#answered('read');
			return true;
		} catch (error) {
			this.#readFailed(error);
			return false;
		}
	}

	#readFailed(error: unknown): void {
		const code = codeOf(error);
		if (code === REFUSED) {
			this.#refused('read');
			return;
		}
		this.stats.netErrors++;
		this.#noteTrouble();
		this.#afterTrouble();
	}

	async #readRowsOnce(): Promise<boolean> {
		const since = this.#readThroughMs ? this.#readThroughMs - this.#t.listenMarginMs : null;
		const per = sharedLimits.liveRowsPerList;
		try {
			let after: RowRecord | undefined;
			for (let read = 0; read < sharedLimits.liveRowsReadMost; read += per) {
				this.#countDocuments(1);
				const rows = await this.#net.readRows(this.#epoch, since, per, after);
				if (rows.length > 1) this.#countDocuments(rows.length - 1);
				this.stats.rowsReadOnce += rows.length;
				for (const row of rows) this.#applyRow(row, false);
				if (rows.length < per) {
					this.#readThroughMs = Math.max(this.#readThroughMs, this.#newestTsMs);
					this.#troubleWait.reset();
					return true;
				}
				after = rows[rows.length - 1];
			}
			this.#tooLarge();
			return false;
		} catch (error) {
			this.#readFailed(error);
			return false;
		}
	}

	#tooLarge(): void {
		this.#problem = 'too-large';
		this.stats.stoppedBy = 'page too large';
		this.#stopRows?.();
		this.#stopRows = null;
		this.#updateStatus();
	}

	#wantsRows(): boolean {
		return (
			this.#mode === 'live' && !this.#reader && this.#rowsReady && this.#problem !== 'too-large'
		);
	}

	#startRows(): void {
		if (this.#inactive() || this.#stopRows) return;
		if (!this.#o.budget.takeLiveListener(1)) {
			this.#outOfRoom('too many listener starts');
			return;
		}
		this.stats.rowsListens++;
		const epoch = this.#epoch;
		const since = this.#newestTsMs ? this.#newestTsMs - this.#t.listenMarginMs : null;
		this.#rowsSince = since ?? 0;
		let first = true;
		let wasCache = false;
		let cacheSince = 0;
		this.#stopRows = this.#net.listenRows(
			epoch,
			since,
			sharedLimits.liveRowsPerList,
			(snapshot) => {
				if (epoch !== this.#epoch) return;
				if (snapshot.added.length > 0) this.#countDocuments(snapshot.added.length);
				for (const id of snapshot.removed ?? []) this.#present.delete(id);
				for (const row of snapshot.added) {
					this.stats.rowsDelivered++;
					if (this.#ownIds.has(row.id)) this.stats.ownDeliveries++;
					this.#applyRow(row, !first);
				}
				this.#readThroughMs = Math.max(this.#readThroughMs, this.#newestTsMs);
				if (snapshot.size >= sharedLimits.liveListenerRestartAt && !first) {
					const next = this.#newestTsMs - this.#t.listenMarginMs;
					if (next - this.#rowsSince >= this.#t.listenMarginMs) {
						this.#stopRows?.();
						this.#stopRows = null;
						this.stats.listenerRestarts++;
						this.#startRows();
						return;
					}
					if (snapshot.size >= sharedLimits.liveRowsPerList) {
						this.#tooLarge();
						return;
					}
				}
				if (snapshot.size >= sharedLimits.liveRowsPerList) {
					this.#tooLarge();
					return;
				}
				if (first && !snapshot.fromCache) {
					first = false;
					this.#listenWait.reset();
					this.stats.listenerLiveAt = Date.now();
					this.#answered('rows');
				} else if (
					!snapshot.fromCache &&
					wasCache &&
					Date.now() - cacheSince >= this.#t.reconnectSpellMs
				) {
					this.#onReconnected();
				}
				if (snapshot.fromCache && !wasCache) cacheSince = Date.now();
				wasCache = snapshot.fromCache;
			},
			(code) => {
				this.#stopRows = null;
				this.stats.listenerErrors.push(`rows ${code}`);
				if (code === REFUSED) this.#refused('rows');
				else this.#relistenLater();
			}
		);
	}

	#applyRow(row: RowRecord, reveal: boolean): void {
		if (row.tsMs !== null) this.#newestTsMs = Math.max(this.#newestTsMs, row.tsMs);
		let bytes: Uint8Array;
		try {
			bytes = toBytes(row.data.update);
		} catch {
			this.#badRow();
			return;
		}
		if (row.data.parts !== undefined || row.data.part !== undefined) {
			if (!goodPartNumbers(row.data.part, row.data.parts)) {
				this.#badRow();
				return;
			}
			const whole = this.#parts.add(
				row.id,
				String(row.data.updateId),
				Number(row.data.part),
				Number(row.data.parts),
				bytes
			);
			if (!whole) return;
			bytes = whole.bytes;
		}
		this.#present.set(row.id, { bytes, generation: this.#generation });
		this.#applyWhole(bytes, String(row.data.author ?? ''), reveal);
	}

	#badRow(): void {
		this.stats.badRows++;
	}

	#applyWhole(bytes: Uint8Array, author: string, reveal: boolean): void {
		let changed = false;
		const mark = () => {
			changed = true;
		};
		let client: number | null;
		this.ytext.observe(mark);
		try {
			if (!isPlainText(bytes)) throw new Error('This row holds more than plain text.');
			client = mainClientOf(bytes);
			Y.applyUpdate(this.#server, bytes);
			Y.applyUpdate(this.ydoc, bytes, this.remoteOrigin);
		} catch {
			this.#badRow();
			return;
		} finally {
			this.ytext.unobserve(mark);
		}
		this.#afterApply();
		if (client === null ? author !== this.#o.uid : client !== this.ydoc.clientID) {
			this.#lastOtherRowAt = Date.now();
		}
		if (!changed) return;
		this.#armIdle();
		if (reveal) this.#tellRemoteText(client);
	}

	#tellRemoteText(client: number | null): void {
		const now = Date.now();
		const who = client ?? 0;
		const last = this.#lastRowFrom.get(who);
		const paceMs = paceFor(last === undefined ? null : now - last, this.#connections, this.#t);
		this.#lastRowFrom.set(who, now);
		this.#typingUntil.set(who, now + paceMs);
		for (const listener of this.#textListeners) listener({ client: who, paceMs });
		this.#tellCursors();
		this.#after('typing', paceMs + 50, () => this.#tellCursors());
	}

	#afterApply(): void {
		if (!isWaiting(this.ydoc)) {
			this.#gapTries = 0;
			if (this.#problem === 'gap') {
				this.#problem = null;
				this.#updateStatus();
			}
			return;
		}
		if (this.#timers.has('gap')) return;
		const wait = this.#t.gapReloadWaitsMs[this.#gapTries];
		if (wait === undefined) {
			this.#problem ??= 'gap';
			return;
		}
		this.#after('gap', wait, () => {
			if (!isWaiting(this.ydoc)) return this.#afterApply();
			this.#gapTries++;
			this.stats.gapReloads++;
			this.#run(() => this.#reloadForGap());
		});
	}

	async #reloadForGap(): Promise<void> {
		if (this.#inactive()) return;
		try {
			this.#countDocuments(1);
			const pointer = await this.#net.readPointer();
			if (pointer && pointer.epoch === this.#epoch) await this.#loadState(pointer);
		} catch (error) {
			if (codeOf(error) === REFUSED) this.#refused('read');
		}
		this.#afterApply();
	}

	readonly #onDocUpdate = (update: Uint8Array, origin: unknown): void => {
		if (origin === this.remoteOrigin) return;
		if (this.#local && origin === this.#local.origin) return;
		const now = Date.now();
		const newEdit = this.#batch.length === 0 || now - this.#lastChangeAt >= this.#t.pauseMs;
		this.#lastChangeAt = now;
		this.#batch.push(update);
		if (newEdit) {
			this.#batchEdits++;
			this.#unsentEdits++;
			this.#tellUnsent();
		}
		this.#saveUnsentSoon();
		if (!this.#firstEditAt) this.#firstEditAt = Date.now();
		if (this.#resting) {
			this.#wake();
			return;
		}
		this.#scheduleSend();
	};

	#scheduleSend(): void {
		if (this.#inactive() || !this.#canWrite() || this.#batch.length === 0) return;
		if (this.#timers.has('trouble') || this.#waking) return;
		const now = Date.now();
		const at = nextSendAt(
			{
				alone: this.#mode !== 'live',
				connections: this.#connections,
				now,
				firstEditAt: this.#firstEditAt,
				lastSendAt: this.#lastSendAt,
				personTyping: now - this.#lastInputAt < 1_000
			},
			this.#t
		);
		this.#after('send', Math.max(0, at - now), () => this.#sendNow());
	}

	#sendable(): boolean {
		return (
			!this.#inactive() &&
			!this.#budgetResting &&
			!this.#waking &&
			this.#canWrite() &&
			this.#rowsReady &&
			this.#generation >= 0 &&
			this.#problem !== 'row-refused' &&
			this.#problem !== 'too-large'
		);
	}

	#sendNow(): void {
		this.#cancel('send');
		if (this.#batch.length === 0 || !this.#sendable()) return;
		const merged = this.#batch.length === 1 ? this.#batch[0]! : Y.mergeUpdates(this.#batch);
		const edits = this.#batchEdits;
		this.#batch = [];
		this.#batchEdits = 0;
		this.#firstEditAt = 0;
		this.#lastSendAt = Date.now();
		this.#enqueue(merged, edits);
		this.#drain();
	}

	#enqueue(update: Uint8Array, edits: number): void {
		if (update.length > sharedLimits.liveLargestUpdateBytes) {
			this.#batch.unshift(update);
			this.#batchEdits += edits;
			this.#problem = 'too-large';
			this.stats.stoppedBy = 'an edit too large to send';
			this.#updateStatus();
			return;
		}
		const rows = rowsFor(update);
		rows.forEach((row, index) => {
			this.#ownIds.add(row.id);
			this.#queue.push({
				...row,
				whole: update,
				isLast: index === rows.length - 1,
				edits: index === rows.length - 1 ? edits : 0
			});
		});
		if (this.#ownIds.size > 5_000) this.#ownIds.clear();
	}

	#drain(): void {
		if (this.#draining) return;
		this.#draining = this.#drainQueue().finally(() => {
			this.#draining = null;
		});
	}

	async #drainQueue(): Promise<void> {
		while (this.#queue.length > 0 && !this.#closed && !this.#locked && !this.#stopped) {
			if (this.#timers.has('trouble') || !this.#sendable()) return;
			const row = this.#queue[0]!;
			const result = await this.#writeOne(row);
			if (this.#queue[0] !== row) continue;
			if (result === 'acked') {
				this.#queue.shift();
				this.#ack(row);
			} else if (result === 'again') {
				continue;
			} else if (result === 'later') {
				this.#afterTrouble();
				return;
			} else {
				return;
			}
		}
	}

	#ack(row: QueuedRow): void {
		this.stats.rowsWritten++;
		this.stats.bytesWritten += row.update.length;
		this.#lastAckedId = row.id;
		if (row.isLast) {
			this.#present.set(row.id, { bytes: row.whole, generation: this.#generation });
			try {
				Y.applyUpdate(this.#server, row.whole);
			} catch {
				// If this ever fails, the next check for what the server lacks sends it again.
			}
		}
		this.#unsentEdits = Math.max(0, this.#unsentEdits - row.edits);
		if (this.#queue.length === 0 && this.#batch.length === 0) {
			this.#unsentEdits = 0;
			this.#restored = null;
		}
		this.#tellUnsent();
		this.#saveUnsentSoon();
		this.#troubleWait.reset();
		this.#setTrouble(null);
		if (this.#queue.length === 0 && this.#batch.length > 0) this.#scheduleSend();
	}

	async #writeOne(row: QueuedRow): Promise<'acked' | 'again' | 'later' | 'stop'> {
		if (!this.#o.budget.takeRow()) {
			this.#outOfRoom('too many rows');
			return 'stop';
		}
		const now = Date.now();
		const due = now - Math.max(this.#lastMarkerAt, this.#lastOtherRowAt) >= this.#t.markerEveryMs;
		const withMarker = row.marker ?? due;
		try {
			this.stats.writeAttempts++;
			await this.#net.writeRow(this.#epoch, row, withMarker);
			if (withMarker) {
				this.#lastMarkerAt = Date.now();
				this.stats.markersWritten++;
			}
			return 'acked';
		} catch (error) {
			if (codeOf(error) === REFUSED) return this.#afterRefusedWrite(row, withMarker);
			this.stats.netErrors++;
			this.#noteTrouble();
			return 'later';
		}
	}

	async #afterRefusedWrite(
		row: QueuedRow,
		withMarker: boolean
	): Promise<'acked' | 'again' | 'later' | 'stop'> {
		this.stats.refusedWrites++;
		if (!row.markerFlipped) {
			row.markerFlipped = true;
			row.marker = !withMarker;
			this.stats.markerFlips++;
			if (withMarker) this.#lastMarkerAt = Date.now();
			return 'again';
		}
		if (await this.#rowExists(row)) {
			this.stats.acksByRead++;
			return 'acked';
		}
		let pointer: Pointer | null = null;
		let passDead = false;
		try {
			this.#countDocuments(1);
			pointer = await this.#net.readPointer();
		} catch (error) {
			if (codeOf(error) !== REFUSED) return 'later';
			passDead = true;
		}
		if (pointer && pointer.epoch !== this.#epoch) {
			this.#latest = pointer;
			const moved = pointer;
			this.#run(() => this.#onPointer(moved));
			return 'stop';
		}
		if (row.resent && !passDead) {
			this.#problem = 'row-refused';
			this.stats.stoppedBy = `row ${row.id} was refused with a good pass`;
			this.#saveUnsent();
			this.#updateStatus();
			return 'stop';
		}
		if (row.resent && passDead) {
			this.#stopWith('refused', 'rows kept being refused after a new pass');
			return 'stop';
		}
		const wait = this.#refusedWait.next();
		if (wait === null) {
			this.#stopWith('refused', 'writes kept being refused');
			return 'stop';
		}
		await new Promise((done) => setTimeout(done, wait));
		if (this.#inactive()) return 'stop';
		const answer = await this.#askPass();
		if (answer === 'refused') return 'stop';
		if (answer === 'unavailable') {
			this.#passTrouble();
			return 'later';
		}
		row.resent = true;
		if (await this.#rowExists(row)) {
			this.stats.acksByRead++;
			return 'acked';
		}
		row.markerFlipped = false;
		row.marker = true;
		return 'again';
	}

	async #rowExists(row: QueuedRow): Promise<boolean> {
		try {
			this.#countDocuments(1);
			const found = await this.#net.readRow(this.#epoch, row.id);
			return found !== null;
		} catch {
			return false;
		}
	}

	async #reconcile(reason: 'open' | 'flip' | 'reconnect' | 'generation'): Promise<void> {
		if (this.#inactive() || !this.#rowsReady || !this.#canWrite()) return;
		this.stats.reconciles++;
		const known = reason === 'generation' ? this.#knownAfterCompaction() : this.#knownToServer();
		if (reason === 'generation' && this.#onlyPendingIsMissing(known)) return;
		const difference = missingFrom(this.ydoc, known);
		if (!difference) {
			this.#batch = [];
			this.#batchEdits = 0;
			this.#firstEditAt = 0;
			this.#cancel('send');
			this.#queue = [];
			this.#restored = null;
			this.#unsentEdits = 0;
			this.#tellUnsent();
			this.#saveUnsentSoon();
			return;
		}
		if (reason === 'generation') {
			if (this.#gapFillUsed) return;
			this.#gapFillUsed = true;
			this.stats.gapFills++;
		}
		const edits = Math.max(1, this.#unsentEdits);
		this.#batch = [];
		this.#batchEdits = 0;
		this.#firstEditAt = 0;
		this.#cancel('send');
		this.#queue = [];
		this.#enqueue(difference, edits);
		this.stats.differenceRows += this.#queue.length;
		this.#unsentEdits = edits;
		this.#tellUnsent();
		this.#saveUnsentSoon();
		this.#drain();
	}

	#knownAfterCompaction(): Y.Snapshot {
		const state = this.#stateSnapshot ?? Y.snapshot(new Y.Doc());
		return extendSnapshot(
			state,
			[...this.#present.values()].map((row) => row.bytes)
		);
	}

	#knownToServer(): Y.Snapshot {
		const seen = Y.snapshot(this.#server);
		const base = this.#serverFloor ? joinSnapshots(seen, this.#serverFloor) : seen;
		return extendSnapshot(
			base,
			[...this.#present.values()].map((row) => row.bytes)
		);
	}

	#onlyPendingIsMissing(known: Y.Snapshot): boolean {
		const pending = this.#unsentBytes();
		if (!pending) return false;
		return snapshotCovers(extendSnapshot(known, [pending]), Y.snapshot(this.ydoc));
	}

	#unsentBytes(): Uint8Array | null {
		const pieces: Uint8Array[] = [...this.#batch];
		const seen = new Set<Uint8Array>();
		for (const row of this.#queue) {
			if (!seen.has(row.whole)) {
				seen.add(row.whole);
				pieces.push(row.whole);
			}
		}
		if (this.#restored) pieces.push(this.#restored);
		if (pieces.length === 0) return null;
		return pieces.length === 1 ? pieces[0]! : Y.mergeUpdates(pieces);
	}

	#saveUnsentSoon(): void {
		this.#after('saveUnsent', 100, () => this.#saveUnsent());
	}

	#saveUnsent(): void {
		this.#cancel('saveUnsent');
		const local = this.#local;
		if (!local || this.#closed) return;
		const bytes = this.#unsentBytes();
		local.saveUnsent(bytes ? { bytes, edits: Math.max(1, this.#unsentEdits) } : null);
	}

	#tellUnsent(): void {
		for (const listener of this.#unsentListeners) listener(this.#unsentEdits);
	}

	#startPresence(): void {
		if (this.#inactive() || this.#stopPresence) return;
		this.#presenceSeen = false;
		this.#armBlind();
		this.#stopConnected ??= this.#net.onConnected((connected) => this.#onConnected(connected));
		if (this.#pass) this.#joinPresenceAt(this.#epoch >= 0 ? this.#epoch : this.#pass.epoch);
	}

	#joinPresenceAt(epoch: number): void {
		if (this.#inactive()) return;
		if (this.#presenceEpoch !== epoch) this.#leavePresence();
		if (this.#stopPresence) return;
		this.#presenceEpoch = epoch;
		this.stats.presenceListens++;
		this.#stopPresence = this.#net.listenPresence(
			epoch,
			(list) => this.#onPresence(list),
			(code) => {
				this.#stopPresence = null;
				this.#presenceSeen = false;
				this.stats.listenerErrors.push(`presence ${code}`);
				if (code === REFUSED) this.#notBlind();
				else this.#armBlind();
				const wait = this.#refusedPresence.next();
				if (wait !== null) this.#after('presence', wait, () => this.#startPresence());
			}
		);
	}

	readonly #refusedPresence = new GrowingWait(
		sharedLimits.liveRefusedFirstWaitMs,
		sharedLimits.liveRefusedLongestWaitMs,
		sharedLimits.liveRefusedTries
	);

	#leavePresence(): void {
		this.#stopPresence?.();
		this.#stopPresence = null;
		if (this.#slot !== null && this.#presenceEpoch !== null) {
			void this.#net.leavePresence(this.#presenceEpoch, this.#slot).catch(() => undefined);
		}
		this.#slot = null;
		this.#presenceEpoch = null;
		this.#list = new Map();
	}

	#connected = true;

	#onConnected(connected: boolean): void {
		this.#connected = connected;
		if (!connected) {
			this.#armBlind();
			return;
		}
		if (this.#slot !== null && this.#presenceEpoch !== null && !this.#inactive()) {
			this.#writeEntry();
		}
		if (this.#presenceSeen) this.#notBlind();
	}

	#armBlind(): void {
		if (this.#inactive() || this.#timers.has('blind') || this.#blind) return;
		this.#after('blind', this.#t.presenceBlindMs, () => {
			if (this.#inactive()) return;
			this.#blind = true;
			this.#cancel('alone');
			if (this.#mode === 'alone') this.#goLive();
		});
	}

	#notBlind(): void {
		this.#cancel('blind');
		this.#blind = false;
	}

	#onPresence(list: PresenceList): void {
		if (this.#inactive()) return;
		this.#refusedPresence.reset();
		this.#list = list;
		if (this.#connected) {
			this.#presenceSeen = true;
			this.#notBlind();
		}
		this.#placeMyself(list);
		const seen: SeenPerson[] = [...list].map(([uid, slots]) => ({
			uid,
			connections: slots.size
		}));
		const { connections, more } = countConnections(seen);
		const mine = list.get(this.#o.uid)?.get(this.#slot ?? '')?.conn === this.#conn ? 1 : 0;
		this.#visibleToOthers = !more || list.has(this.#o.uid);
		this.#connections = Math.max(1, connections + (mine ? 0 : 1));
		this.#more = more;
		this.#others = Math.max(0, this.#connections - 1);
		for (const uid of list.keys()) this.#loadName(uid);
		this.#notePulses(list);
		this.#onOthersChanged();
		this.#updateReader();
		this.#tellCursors();
		for (const listener of this.#peopleListeners) listener(this.people());
	}

	#notePulses(list: PresenceList): void {
		const now = Date.now();
		for (const slots of list.values()) {
			for (const entry of slots.values()) {
				if (!entry.typing || entry.conn === this.#conn) continue;
				if (this.#pulseUntil.get(entry.conn)?.at === entry.at) continue;
				const until = now + this.#t.typingPulseMs + this.#t.cursorEveryMs;
				this.#pulseUntil.set(entry.conn, { at: entry.at ?? 0, until });
				this.#after('typing', until - now, () => this.#tellCursors());
			}
		}
	}

	#placeMyself(list: PresenceList): void {
		const mine = list.get(this.#o.uid);
		if (this.#slot !== null) {
			const holder = mine?.get(this.#slot);
			if (!holder || holder.conn === this.#conn) return;
			this.#slot = null;
		}
		for (let at = 0; at < sharedLimits.liveSlotsPerPerson; at++) {
			const slot = String(at);
			if (mine?.has(slot)) continue;
			this.#slot = slot;
			this.#writeEntry();
			return;
		}
	}

	#entry(): PresenceEntry {
		const entry: PresenceEntry = { conn: this.#conn, client: this.ydoc.clientID };
		if (this.#mode !== 'live') return entry;
		entry.typing = Date.now() - this.#lastInputAt < this.#t.typingPulseMs;
		if (this.#cursor) {
			const anchor = toBase64(this.#cursor.anchor);
			const head = toBase64(this.#cursor.head);
			if (
				anchor.length <= sharedLimits.liveCursorPlaceChars &&
				head.length <= sharedLimits.liveCursorPlaceChars
			) {
				entry.anchor = anchor;
				entry.head = head;
			}
		}
		return entry;
	}

	#writeEntry(): void {
		const epoch = this.#presenceEpoch;
		const slot = this.#slot;
		if (epoch === null || slot === null) return;
		this.stats.presenceWrites++;
		this.#lastCursorAt = Date.now();
		this.#net.writePresence(epoch, slot, this.#entry()).catch((error: unknown) => {
			if (this.#slot !== slot || this.#presenceEpoch !== epoch) return;
			if (this.#list.get(this.#o.uid)?.get(slot)?.conn === this.#conn) return;
			this.stats.listenerErrors.push(`presence write ${codeOf(error)}`);
			const wait = this.#refusedPresence.next();
			if (wait === null) return;
			this.#slot = null;
			this.#after('presence-write', wait, () => {
				if (!this.#inactive()) this.#placeMyself(this.#list);
			});
		});
	}

	#onOthersChanged(): void {
		if (this.#others > 0) {
			this.#cancel('alone');
			if (this.#mode === 'alone') {
				this.stats.arrivalAt = Date.now();
				this.#goLive();
			}
			return;
		}
		this.#armBackToAlone();
	}

	#armBackToAlone(): void {
		if (this.#mode !== 'live' || this.#others > 0 || this.#blind || this.#stayLive) return;
		if (this.#timers.has('alone')) return;
		this.#after('alone', this.#t.backToAloneMs, () => this.#goAlone());
	}

	#noteModeChange(): void {
		const now = Date.now();
		this.stats.modeChanges++;
		this.#modeChanges.push(now);
		this.#modeChanges = this.#modeChanges.filter((at) => now - at < this.#t.modeChangeWindowMs);
		if (shouldStayLive(this.#modeChanges, now, this.#t)) {
			this.#stayLive = true;
			this.#cancel('alone');
		}
	}

	#goLive(): void {
		if (this.#mode !== 'alone' || this.#inactive()) return;
		this.#mode = 'live';
		this.#noteModeChange();
		this.#sendNow();
		this.#run(() => this.#listenFromLastAck());
		if (this.#cursor) this.#pushCursor(true);
		this.#armBackToAlone();
		this.#updateStatus();
	}

	async #listenFromLastAck(): Promise<void> {
		await this.#advanceToLastAck();
		if (this.#wantsRows() && !this.#stopRows) this.#startRows();
	}

	async #advanceToLastAck(): Promise<void> {
		const id = this.#lastAckedId;
		if (!id || this.#inactive()) return;
		this.#lastAckedId = null;
		try {
			this.#countDocuments(1);
			const row = await this.#net.readRow(this.#epoch, id);
			if (row?.tsMs) {
				this.#newestTsMs = Math.max(this.#newestTsMs, row.tsMs);
				this.#readThroughMs = Math.max(this.#readThroughMs, row.tsMs);
			}
		} catch {
			// The listener then starts a little further back.
		}
	}

	#goAlone(): void {
		if (this.#mode !== 'live' || this.#inactive() || this.#others > 0 || this.#stayLive) return;
		this.#mode = 'alone';
		this.#noteModeChange();
		this.#reader = false;
		this.#cancel('reader');
		this.#stopRows?.();
		this.#stopRows = null;
		this.#tellCursors();
		this.#updateStatus();
	}

	#updateReader(): void {
		if (this.#mode !== 'live' || this.#inactive()) return;
		const quietFor = Date.now() - this.#lastInputAt;
		const crowd = this.#reader
			? this.#connections >= sharedLimits.liveReadersBackBelow
			: this.#connections > sharedLimits.liveReadersAbove;
		const wants = crowd && quietFor >= this.#t.readerAfterMs;
		if (wants && !this.#reader) {
			this.#reader = true;
			this.#stopRows?.();
			this.#stopRows = null;
			this.#after('reader', this.#t.readerRefreshMs, () => void this.#readerRefresh());
		} else if (!wants && this.#reader) {
			this.#reader = false;
			this.#cancel('reader');
			this.#run(async () => {
				await this.#catchUp();
				if (this.#wantsRows() && !this.#stopRows) this.#startRows();
			});
		}
		if (this.#connections > sharedLimits.liveReadersAbove && !wants) {
			this.#after('reader-check', this.#t.readerAfterMs - quietFor, () => this.#updateReader());
		}
	}

	async #readerRefresh(): Promise<void> {
		if (!this.#reader || this.#inactive()) return;
		const version = this.#latest?.textVersion ?? 0;
		if (version > this.#seenTextVersion) {
			this.#seenTextVersion = version;
			await this.#applyPublished();
		}
		this.#after('reader', this.#t.readerRefreshMs, () => void this.#readerRefresh());
	}

	async #applyPublished(): Promise<boolean> {
		try {
			this.stats.publishedReads++;
			this.#countDocuments(1);
			const published = await this.#net.readPublished(this.#epoch);
			if (!published) return false;
			const snapshot = Y.decodeSnapshot(published.snapshot);
			if (snapshotCovers(Y.snapshot(this.ydoc), snapshot)) return false;
			this.#countDocuments(1);
			const bytes = await this.#net.readPublishedState(this.#epoch);
			if (bytes) {
				Y.applyUpdate(this.#server, bytes);
				Y.applyUpdate(this.ydoc, bytes, this.remoteOrigin);
				this.#newestTsMs = Math.max(this.#newestTsMs, published.upToMs);
				this.#afterApply();
				return true;
			}
			return await this.#readRowsOnce();
		} catch (error) {
			if (codeOf(error) === REFUSED) this.#refused('read');
			return false;
		}
	}

	async #onTextVersion(version: number): Promise<void> {
		if (this.#reader) return;
		this.#seenTextVersion = version;
		if (this.#mode !== 'alone') return;
		try {
			this.stats.publishedReads++;
			this.#countDocuments(1);
			const published = await this.#net.readPublished(this.#epoch);
			if (!published) return;
			if (snapshotCovers(Y.snapshot(this.ydoc), Y.decodeSnapshot(published.snapshot))) return;
			await this.#readRowsOnce();
			this.#goLive();
		} catch (error) {
			if (codeOf(error) === REFUSED) this.#refused('read');
		}
	}

	async #catchUp(): Promise<void> {
		if (this.#inactive()) return;
		let pointer: Pointer | null;
		try {
			this.#countDocuments(1);
			pointer = await this.#net.readPointer();
		} catch (error) {
			this.#readFailed(error);
			return;
		}
		if (!pointer) return;
		this.#latest = pointer;
		if (pointer.epoch !== this.#epoch) {
			await this.#onPointer(pointer);
			return;
		}
		if (pointer.generation !== this.#generation) {
			if (!(await this.#loadState(pointer))) return;
		}
		await this.#advanceToLastAck();
		if (await this.#readRowsOnce()) {
			this.#seenTextVersion = Math.max(this.#seenTextVersion, pointer.textVersion ?? 0);
			await this.#reconcile('reconnect');
		}
	}

	#onReconnected(): void {
		const now = Date.now();
		if (now - this.#lastCatchUpAt < this.#t.catchUpGapMs) return;
		this.#lastCatchUpAt = now;
		this.stats.reconnects++;
		this.#run(() => this.#catchUp());
	}

	#onOnline(): void {
		if (this.#inactive()) return;
		this.#cancel('trouble');
		this.#cancel('pass');
		this.#troubleWait.reset();
		this.#passRetryWait.reset();
		this.#setTrouble(null);
		if (!this.#pass) {
			void this.#askAgain();
			return;
		}
		this.#onReconnected();
		this.#drain();
	}

	#armIdle(): void {
		if (this.#closed || this.#locked) return;
		this.#after('idle', this.#t.idleRestMs, () => this.#rest());
	}

	#onVisibility(hidden: boolean): void {
		if (this.#closed || this.#locked) return;
		if (hidden) {
			this.#sendNow();
			this.#saveUnsent();
			this.#after('hidden', this.#t.hiddenRestMs, () => this.#rest());
			return;
		}
		this.#cancel('hidden');
		this.#armIdle();
		if (this.#resting) this.#wake();
	}

	#onLeaving(): void {
		this.#saveUnsent();
		if (this.#batch.length === 0 && this.#queue.length === 0) return;
		if (!this.#sendable() || !this.#net.sendWhileLeaving) {
			this.#sendNow();
			return;
		}
		const merged = this.#batch.length > 0 ? this.#batch : [];
		if (merged.length > 0) {
			const update = merged.length === 1 ? merged[0]! : Y.mergeUpdates(merged);
			const edits = this.#batchEdits;
			this.#batch = [];
			this.#batchEdits = 0;
			this.#firstEditAt = 0;
			this.#enqueue(update, edits);
		}
		for (let at = 0; at < this.#queue.length; at++) {
			if (!this.#o.budget.takeRow()) return;
		}
		const now = Date.now();
		const withMarker =
			now - Math.max(this.#lastMarkerAt, this.#lastOtherRowAt) >= this.#t.markerEveryMs;
		const sent = this.#net.sendWhileLeaving(this.#epoch, this.#queue, withMarker);
		this.stats.leavingSends += sent ? 1 : 0;
		this.#drain();
	}

	#rest(): void {
		if (this.#inactive()) return;
		this.#sendNow();
		this.#saveUnsent();
		this.stats.rests++;
		this.#resting = true;
		this.#stopListeners();
		this.#leavePresence();
		const waits = ['renew', 'pass', 'blind', 'alone', 'reader', 'reader-check', 'recover'];
		for (const name of [...waits, 'relisten', 'presence', 'presence-write']) this.#cancel(name);
		this.#stopConnected?.();
		this.#stopConnected = null;
		this.#reader = false;
		this.#others = 0;
		this.#connections = 1;
		this.#tellCursors();
		this.#updateStatus();
	}

	#wake(): void {
		if (!this.#resting || this.#closed || this.#locked || this.#stopped) return;
		if (this.#budgetResting) return;
		this.stats.wakes++;
		this.#resting = false;
		if (this.#mode === 'live' && !this.#stayLive) this.#mode = 'alone';
		this.#updateStatus();
		this.#armIdle();
		this.#waking = true;
		this.#run(() => this.#wakeUp());
	}

	#waking = false;

	async #wakeUp(): Promise<void> {
		if (this.#inactive()) return;
		const fresh =
			this.#pass &&
			this.#pass.expiresAt - (Date.now() + this.#skewMs) > this.#t.renewBeforeExpiryMs;
		if (fresh) {
			this.#scheduleRenew();
		} else {
			const answer = await this.#askPass();
			if (answer === 'refused') return;
			if (answer === 'unavailable') {
				this.#passTrouble();
				return;
			}
		}
		if (this.#inactive()) return;
		this.#startPointer();
		if (this.#inactive()) {
			this.#waking = false;
			return;
		}
		this.#startPresence();
		if (this.#rowsReady) await this.#catchUp();
		this.#waking = false;
		if (this.#wantsRows() && !this.#stopRows) this.#startRows();
		if (this.#batch.length > 0) this.#scheduleSend();
		this.#drain();
		if (this.#env.isHidden()) this.#onVisibility(true);
	}

	#pulse(): void {
		if (this.#mode !== 'live' || this.#inactive()) return;
		const now = Date.now();
		if (now - this.#lastPulseAt < this.#t.typingPulseMs) return;
		this.#lastPulseAt = now;
		this.#pushCursor(true);
	}

	#pushCursor(now: boolean): void {
		if (this.#mode !== 'live' || this.#inactive() || this.#slot === null) return;
		if (!this.#visibleToOthers) return;
		const since = Date.now() - this.#lastCursorAt;
		if (!now && since < this.#t.cursorEveryMs) {
			this.#after('cursor', this.#t.cursorEveryMs - since, () => this.#pushCursor(true));
			return;
		}
		if (since < 500) {
			this.#after('cursor', 500 - since, () => this.#pushCursor(true));
			return;
		}
		if (!this.#o.budget.takeCursorWrite()) return;
		this.stats.cursorWrites++;
		this.#writeEntry();
	}

	#tellCursors(): void {
		if (this.#cursorListeners.size === 0) return;
		const cursors = this.cursors();
		for (const listener of this.#cursorListeners) listener(cursors);
	}

	#loadName(uid: string): void {
		if (uid === this.#o.uid || this.#names.has(uid)) return;
		this.#names.set(uid, '');
		this.#net
			.readName(uid)
			.then((name) => {
				if (name) this.#names.set(uid, name);
				this.#tellCursors();
				for (const listener of this.#peopleListeners) listener(this.people());
			})
			.catch(() => undefined);
	}

	#lock(): void {
		if (this.#locked || this.#closed) return;
		this.stats.lockedAt = Date.now();
		let unsent = this.#unsentBytes();
		if (this.#rowsReady) unsent = missingFrom(this.ydoc, this.#knownToServer());
		this.#locked = true;
		this.#stopListeners();
		this.#leavePresence();
		this.#stopConnected?.();
		this.#stopConnected = null;
		for (const name of [...this.#timers.keys()]) this.#cancel(name);
		this.#queue = [];
		this.#batch = [];
		this.#restored = unsent;
		if (!unsent) this.#unsentEdits = 0;
		else this.#unsentEdits = Math.max(1, this.#unsentEdits);
		const local = this.#local;
		if (local) {
			local.saveUnsent(unsent ? { bytes: unsent, edits: this.#unsentEdits } : null);
			void local.clearAllButUnsent().catch(() => undefined);
		}
		this.#tellUnsent();
		this.#updateStatus();
		this.#o.onLocked?.();
	}

	debug(): {
		mode: Mode;
		reader: boolean;
		others: number;
		connections: number;
		more: boolean;
		slot: string | null;
		epoch: number;
		generation: number;
		queued: number;
		waiting: boolean;
		sendLimitMs: number;
		stayLive: boolean;
		blind: boolean;
		listeningToRows: boolean;
		listeningToPointer: boolean;
		listeningToPresence: boolean;
		problem: LiveProblem | null;
		passExpiresAt: number;
		textVersion: number;
	} {
		return {
			mode: this.#mode,
			reader: this.#reader,
			others: this.#others,
			connections: this.#connections,
			more: this.#more,
			slot: this.#slot,
			epoch: this.#epoch,
			generation: this.#generation,
			queued: this.#queue.length + this.#batch.length,
			waiting: isWaiting(this.ydoc),
			sendLimitMs: sendLimitMs(this.#connections, this.#t),
			stayLive: this.#stayLive,
			blind: this.#blind,
			listeningToRows: this.#stopRows !== null,
			listeningToPointer: this.#stopPointer !== null,
			listeningToPresence: this.#stopPresence !== null,
			problem: this.#problem,
			passExpiresAt: this.#pass?.expiresAt ?? 0,
			textVersion: this.#seenTextVersion
		};
	}
}

export function createLiveDoc(options: LiveDocOptions): LiveProvider {
	const provider = new LiveProvider(options);
	void provider.start();
	return provider;
}
