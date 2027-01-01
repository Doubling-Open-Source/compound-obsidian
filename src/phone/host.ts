import {
	syncLimits,
	type DeviceSession,
	type PluginNotice,
	type PluginStatus
} from '@compound/client-contract';
import type { LiveEnvironment } from '@compound/text';
import { GrowingWait } from '@compound/text/waits';
import { androidDiskName, nameKey } from '@compound/text/safe-paths';
import { Api, Cloud, type DeviceBudget } from '@compound/sync-core/cloud';
import type { SyncConfig } from '@compound/sync-core/config';
import { Engine, StopsSync, Trouble } from '@compound/sync-core/engine';
import { SignalListeners } from '@compound/sync-core/listeners';
import { fromBase64, toBase64 } from '@compound/sync-core/bytes';
import {
	JournalledStore,
	signingKey,
	type StoreFiles,
	type StoreOwner
} from '@compound/sync-core/memory-store';
import { Progress } from '@compound/sync-core/progress';
import { Pusher } from '@compound/sync-core/push';
import {
	answerNotice,
	deletePages,
	movePages,
	useMineNotice,
	type AnswerParts
} from '@compound/sync-core/answers';
import { goOnDeleting } from '@compound/sync-core/deletes';
import { Bridge } from '@compound/sync-core/live/bridge';
import { InProcessLink } from '@compound/sync-core/live/in-process';
import { REWRITE, type Scan } from '@compound/sync-core/disk';
import { ASK_KINDS, DELETES_BY, type NodeRow, type NoticeRow } from '@compound/sync-core/store';
import { panelWords, questionCount, shownBeside, toldNow } from '@compound/sync-core/lines';
import { EditorQuiet } from './editor-quiet.ts';
import { INTENT, intentKey, PhoneFolder, type FileIntent, type PhoneFiles } from './folder.ts';
import { phoneBudget, recordsAsk, recordsMade } from './kept.ts';
import {
	phoneAnswerWords,
	phoneChangedAnswer,
	phoneSameNoteAnswer,
	movePopup,
	phoneNoticeActions,
	phoneNoticeButtons,
	phoneNoticeLine,
	phoneQuestion,
	type MovePopup,
	phoneStoppedLine
} from './notices.ts';
import { recover } from './recover.ts';
import { PhoneSignIn, type HeldDevice, type PhoneSecrets } from './sign-in.ts';
import type { PhoneKind } from '@compound/client-contract';
import * as timers from '../timers.ts';

const DELETED = 'phoneDeleted:';
const MADE = 'phoneRecordsMade';
const UNSENT = 'unsent:';
const SAID_NO = 'phoneSaidNo:';
const MOST_FAILED_IN_ROW = 3;
const MOST_NOT_SAVED_TOLD = 5;

function checkedFiles(files: PhoneFiles, check: () => void): PhoneFiles {
	const checked =
		<A extends unknown[], R>(change: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			check();
			return change(...args);
		};
	return {
		stat: (path) => files.stat(path),
		list: (path) => files.list(path),
		read: (path) => files.read(path),
		readBinary: (path) => files.readBinary(path),
		write: checked((path, data) => files.write(path, data)),
		writeBinary: checked((path, data) => files.writeBinary(path, data)),
		rename: checked((from, to) => files.rename(from, to)),
		remove: checked((path) => files.remove(path)),
		rmdir: checked((path, recursive) => files.rmdir(path, recursive)),
		mkdir: checked((path) => files.mkdir(path)),
		trashLocal: checked((path) => files.trashLocal(path))
	};
}

class LookedFolder extends PhoneFolder {
	lastScan: Scan | null = null;
	missing = new Set<string>();

	override async scan(most?: number): Promise<Scan> {
		const found = await super.scan(most);
		this.lastScan = found;
		for (const path of found.keys()) this.missing.delete(nameKey(path));
		return found;
	}

	readonly movedFrom = new Map<string, number>();

	isDeleted: (path: string) => boolean = () => false;

	away(path: string): boolean {
		const parts = path.split('/');
		return parts.some((_, at) => {
			const up = parts.slice(0, at + 1).join('/');
			return this.movedFrom.has(nameKey(up)) || this.isDeleted(up);
		});
	}

	protected override refuses(path: string): boolean {
		return this.away(path);
	}
}

export class RecordsUnsaved extends StopsSync {
	constructor() {
		super("Compound can't save its records on this phone. Restart Obsidian.");
		this.name = 'RecordsUnsaved';
	}
}

export class StoppedForPhone extends StopsSync {
	readonly why: 'update' | 'not-allowed';
	constructor(why: 'update' | 'not-allowed') {
		super(
			why === 'update'
				? 'Update the Compound plugin to go on syncing.'
				: "This Compound account can't sync on a phone yet."
		);
		this.name = 'StoppedForPhone';
		this.why = why;
	}
}

export class PhoneSignedOut extends StopsSync {
	constructor() {
		super('This phone is signed out of Compound.');
		this.name = 'PhoneSignedOut';
	}
}

export class PhoneClosed extends StopsSync {
	constructor() {
		super("This phone's sync is closed.");
		this.name = 'PhoneClosed';
	}
}

export interface PhoneHostDeps {
	config: SyncConfig;
	files: PhoneFiles;
	storeFiles: StoreFiles;
	secrets: PhoneSecrets;
	owner: StoreOwner;
	kind: PhoneKind;
	version: string;
	request: typeof fetch;
	fetch: typeof fetch;
	now: () => number;
	log: (event: string, fields?: Record<string, unknown>) => void;
	appName?: string;
	changedToAsk?: number;
	onSettled?: () => void;
	/** What the screens say about syncing may have changed. */
	changed?: () => void;
	oldCopiesGone?: () => Promise<void>;
}

export class PhoneSync {
	readonly deps: PhoneHostDeps;
	readonly signIn: PhoneSignIn;
	readonly journal: JournalledStore;
	readonly folder: PhoneFolder;
	readonly #looked: LookedFolder;
	readonly api: Api;
	readonly cloud: Cloud;
	readonly budget: DeviceBudget;
	readonly engine: Engine;
	readonly pusher: Pusher;
	readonly progress: Progress;
	readonly editors: EditorQuiet;
	#device: HeldDevice;
	#signedInAt = 0;
	#working: Promise<unknown> = Promise.resolve();
	/** When this started, so only moves put back since then get a popup. */
	readonly #startedAt: number;

	private constructor(
		deps: PhoneHostDeps,
		signIn: PhoneSignIn,
		device: HeldDevice,
		journal: JournalledStore
	) {
		this.deps = deps;
		this.signIn = signIn;
		this.#device = device;
		this.journal = journal;
		this.#startedAt = deps.now();
		const store = journal.store;
		const files = checkedFiles(deps.files, () => this.#checkSignedIn());
		this.#looked = new LookedFolder(files, store, (intent) => this.#keep(intent), {
			sameName: (paths) =>
				store.addNotice({
					kind: 'same-name',
					page: null,
					parent: null,
					name: paths[0]!.split('/').at(-1) ?? null,
					detail: JSON.stringify({ paths }),
					at: deps.now(),
					key: `same-name|${paths[0]!.toLowerCase()}`
				}),
			sameNote: (from, to) =>
				store.addNotice({
					kind: 'same-note-ask',
					page: store.paths().find((row) => row.filePath === from)?.id ?? null,
					parent: null,
					name: from.split('/').at(-1) ?? null,
					detail: JSON.stringify({ from, to }),
					at: deps.now(),
					key: `same-note|${to}`
				})
		});
		this.#looked.isDeleted = (path) => store.get(`${DELETED}${path}`) !== null;
		this.folder = this.#looked;
		this.budget = phoneBudget(deps.secrets, deps.owner.vault, deps.now);
		this.cloud = new Cloud(deps.config, deps.appName ?? 'compound-phone', {
			webSocketsOnly: true,
			longPolling: true
		});
		this.api = new Api(deps.config, this.budget, () => this.#token(), deps.request, deps.fetch, {
			fileTries: 2
		});
		this.engine = new Engine({
			db: store,
			api: this.api,
			config: deps.config,
			disk: this.folder,
			now: deps.now,
			log: deps.log,
			...(deps.kind === 'android' ? { nameOf: androidDiskName } : {})
		});
		this.pusher = new Pusher(this.engine, {
			confirmsDelete: (path) => store.get(`${DELETED}${path}`) !== null,
			holdsMissing: (path) => this.folder.heldForAsk(path),
			saveRecords: () => this.save()
		});
		this.engine.lookFirst = async () => {
			await this.push();
		};
		this.progress = new Progress(deps.now);
		this.engine.progress = this.progress;
		this.engine.partDone = async () => {
			this.#trouble.reset();
			this.#show({ state: 'synced', syncing: true });
			await this.save();
			this.#settle();
		};
		if (deps.oldCopiesGone) {
			const gone = deps.oldCopiesGone;
			this.engine.onOldCopiesGone = () =>
				gone().catch((error: unknown) =>
					deps.log('phone_old_filter_not_dropped', { error: String(error) })
				);
		}
		this.editors = new EditorQuiet(deps.now, (path) => {
			if (this.engine.waitedForEditor.has(path)) this.#poke('held');
		});
		this.engine.editorBusy = (path) => this.editors.busy(path);
		this.engine.skipsFailed = (id, error) => this.#skipsFailed(id, error);
		this.engine.movedAway = (path) => {
			const away = this.#looked.away(path);
			this.#movedAwayMet ||= away;
			return away;
		};
	}

	static async open(
		deps: PhoneHostDeps,
		options: { againToday?: boolean } = {}
	): Promise<{ sync: PhoneSync; lost: boolean } | 'signed-out' | 'ask-again'> {
		const signIn = new PhoneSignIn({
			secrets: deps.secrets,
			vault: deps.owner.vault,
			site: deps.config.site,
			kind: deps.kind,
			name: deps.config.deviceName,
			version: deps.version,
			now: deps.now,
			exchange: async () => ({ access: 'unavailable', reason: 'server' })
		});
		const device = signIn.device();
		if (!device) return 'signed-out';
		const key = await signingKey(fromBase64(device.signing));
		const unsaved = (error: unknown): never => {
			deps.log('phone_records_unsaved', { error: String(error) });
			throw new RecordsUnsaved();
		};
		const opened = await JournalledStore.open(deps.storeFiles, key, deps.owner).catch(unsaved);
		const fromNothing = opened === 'lost' || opened.store.get(MADE) === null;
		const { vault } = deps.owner;
		const yes = options.againToday === true;
		if (fromNothing && !yes && recordsAsk(deps.secrets, vault, device.deviceId, deps.now())) {
			return 'ask-again';
		}
		const journal =
			opened === 'lost' ? JournalledStore.fresh(deps.storeFiles, key, deps.owner) : opened;
		let lost = false;
		if (fromNothing) {
			journal.store.set(MADE, String(deps.now()));
			journal.store.set('adopting', '1');
			await (opened === 'lost' ? journal.startOver() : journal.flush()).catch(unsaved);
			const made = recordsMade(deps.secrets, vault, device.deviceId, deps.now(), yes);
			lost = made === 'again';
			deps.log('phone_records_made', { made });
		}
		// Only one of these runs on a phone, so a delete under way was cut short.
		for (const key of journal.store.keys(DELETES_BY)) journal.store.set(key, null);
		const sync = new PhoneSync(deps, signIn, device, journal);
		await sync.#putRight().catch(async (error: unknown) => {
			await sync.cloud.close?.();
			if (error instanceof RecordsUnsaved) throw error;
			deps.log('phone_recovery_failed', { error: String(error) });
			throw new RecordsUnsaved();
		});
		await sync.save();
		return { sync, lost };
	}

	get store() {
		return this.journal.store;
	}

	#recordsUnsaved = false;
	#signingOut = false;
	#closed = false;

	#checkSignedIn(): void {
		if (this.#signingOut) throw new PhoneSignedOut();
		if (this.#closed) throw new PhoneClosed();
	}

	async save(): Promise<void> {
		this.#checkSignedIn();
		if (this.#recordsUnsaved) throw new RecordsUnsaved();
		try {
			await this.journal.flush();
		} catch (error) {
			this.#checkSignedIn();
			this.#recordsUnsaved = true;
			this.state = 'stopped';
			this.deps.log('phone_records_unsaved', { error: String(error) });
			throw new RecordsUnsaved();
		}
	}

	async #keep(intent: FileIntent): Promise<void> {
		for (const key of this.folder.takeWholeWrites()) this.store.set(key, null);
		this.store.set(intentKey(intent), JSON.stringify(intent));
		await this.save();
	}

	work<T>(job: () => Promise<T>): Promise<T> {
		const step = async () => {
			this.#checkSignedIn();
			if (this.#recordsUnsaved) throw new RecordsUnsaved();
			this.engine.skipped.clear();
			this.#failedInRow = 0;
			try {
				const done = await job();
				this.#noteSkipped();
				return done;
			} finally {
				this.progress.end();
				await this.#changesNoted();
			}
		};
		const run = this.#working.then(step, step);
		this.#working = run.catch(() => undefined);
		return run;
	}

	async #putRight(): Promise<void> {
		const recovered = await recover(this.store, this.folder, this.deps.now());
		if (recovered.finished || recovered.kept || recovered.moved) {
			this.deps.log('phone_recovered', { ...recovered });
		}
	}

	async #changesNoted(): Promise<void> {
		if (this.#signingOut || this.#closed || this.#recordsUnsaved) return;
		const records = [...this.store.entries(INTENT)];
		if (records.length === 0) return;
		for (const [key] of records) if (this.folder.isWhole(key)) this.store.set(key, null);
		try {
			await this.#putRight();
			this.folder.settled();
		} catch (error) {
			if (this.#signingOut || this.#closed) return;
			this.deps.log('phone_recovery_failed', { error: String(error) });
			await this.journal.flush().catch(() => undefined);
			this.#recordsUnsaved = true;
			this.state = 'stopped';
			throw new RecordsUnsaved();
		}
		await this.save().catch(() => undefined);
	}

	#failedInRow = 0;
	#writtenAtFailure = 0;
	readonly #unwritten = new Set<string>();

	async #skipsFailed(id: string, error: unknown): Promise<boolean> {
		if (
			error instanceof PhoneSignedOut ||
			error instanceof PhoneClosed ||
			error instanceof RecordsUnsaved ||
			error instanceof StoppedForPhone ||
			(error instanceof Trouble && error.asked)
		) {
			return false;
		}
		await this.#changesNoted();
		const { written } = this.engine.report;
		if (written !== this.#writtenAtFailure) this.#failedInRow = 0;
		this.#writtenAtFailure = written;
		const counts = error instanceof Trouble || !this.#unwritten.has(id);
		if (!(error instanceof Trouble)) this.#unwritten.add(id);
		if (counts && ++this.#failedInRow >= MOST_FAILED_IN_ROW) return false;
		this.deps.log('phone_file_skipped', { page: id, error: String(error) });
		return true;
	}

	#noteSkipped(): void {
		const told = this.store.notices().filter((notice) => notice.kind === 'not-saved');
		let count = told.length;
		for (const notice of told) {
			const node = notice.page === null ? null : this.store.node(notice.page);
			const saved =
				node?.state !== 'live' ||
				(node.filePath !== null &&
					node.diskHash !== REWRITE &&
					(node.kind === 'note'
						? node.baseText === node.cloudText
						: node.cloudHash === `gen:${node.fileGen}`));
			if (!saved || this.engine.skipped.has(node?.id ?? '')) continue;
			this.store.markNotice(notice.id, { open: 0 });
			count--;
		}
		for (const id of this.engine.skipped) {
			if (count >= MOST_NOT_SAVED_TOLD) return;
			if (told.some((notice) => notice.page === id)) continue;
			this.store.addNotice({
				kind: 'not-saved',
				page: id,
				parent: null,
				name: this.store.node(id)?.title ?? null,
				detail: null,
				at: this.deps.now(),
				key: `not-saved|${id}`
			});
			count++;
		}
	}

	async #token(): Promise<string | null> {
		this.#checkSignedIn();
		if (this.deps.now() - this.#signedInAt > syncLimits.sessionRefreshMs) await this.session();
		return this.cloud.idToken();
	}

	async session(): Promise<DeviceSession> {
		this.#checkSignedIn();
		const device = this.#device;
		const next: HeldDevice =
			device.unanswered && device.attempt
				? device
				: {
						...device,
						signIns: device.signIns + 1,
						attempt: toBase64(crypto.getRandomValues(new Uint8Array(18)))
							.replaceAll('+', '-')
							.replaceAll('/', '_'),
						unanswered: true
					};
		if (next !== device) {
			this.signIn.keepDevice(next);
			this.#device = next;
		}
		this.#signedInAt = this.deps.now();
		const answer = await this.api.call('deviceSession', {
			deviceId: next.deviceId,
			secret: next.secret,
			version: this.deps.version,
			counter: next.signIns,
			attempt: next.attempt!
		});
		this.#checkSignedIn();
		if (answer.access === 'allowed') {
			const answered: HeldDevice = { ...next, unanswered: false };
			if (this.signIn.device()?.deviceId === next.deviceId) this.signIn.keepDevice(answered);
			this.#device = answered;
		}
		if (answer.access === 'refused') {
			this.#signedInAt = 0;
			if (answer.reason === 'phone-not-allowed') throw new StoppedForPhone('not-allowed');
			this.signIn.deviceEnded(this.store.get('person'));
			throw new PhoneSignedOut();
		}
		if (answer.access === 'unavailable') {
			this.#signedInAt = 0;
			if (answer.reason === 'old-build') throw new StoppedForPhone('update');
			throw Trouble.of('deviceSession', answer);
		}
		if (!('token' in answer.value)) {
			this.#signedInAt = 0;
			throw new PhoneSignedOut();
		}
		try {
			await this.cloud.signIn(answer.value.token);
		} catch {
			this.#signedInAt = 0;
			throw new Trouble('deviceSession');
		}
		this.#checkSignedIn();
		this.store.set('person', answer.value.person);
		return answer.value;
	}

	#saveNow(): Promise<void> {
		return this.save().catch(() => undefined);
	}

	#seesDeletes = false;
	#onScreen = true;
	#screenChanges = 0;

	/** A delete is saved at once, as iOS can close Obsidian at any moment. */
	deleted(path: string): Promise<void> {
		if (this.folder.isOwnRemoval(path)) return Promise.resolve();
		if (!this.#seesDeletes || this.#looked.missing.has(nameKey(path))) return Promise.resolve();
		this.store.set(`${DELETED}${path}`, String(this.deps.now()));
		this.folder.forget(path);
		return this.#saveNow();
	}

	#moves = 0;
	#movedAwayMet = false;

	renamed(from: string, to: string): Promise<void> {
		const { missing, movedFrom } = this.#looked;
		if (this.folder.isOthersMove(from, to)) movedFrom.set(nameKey(from), ++this.#moves);
		this.folder.renamed(from, to);
		missing.delete(nameKey(to));
		for (const [key, value] of this.store.entries(DELETED)) {
			const path = key.slice(DELETED.length);
			if (path === from || path.startsWith(`${from}/`)) {
				this.store.set(key, null);
				this.store.set(`${DELETED}${to}${path.slice(from.length)}`, value);
			}
		}
		return this.#saveNow();
	}

	/** Back on screen: Firebase's connections are made again rather than trusted to recover. */
	shown(): void {
		this.#screen(true);
		this.#lookFirst = true;
		this.pusher.startAgain();
		this.#trouble.reset();
		this.#tryNow();
		this.#reconnected = this.#reconnected
			.then(() => this.cloud.reconnect())
			.catch((error: unknown) => this.deps.log('phone_reconnect_failed', { error: String(error) }));
		void this.#reconnected.then(() => {
			if (this.#onScreen) this.#tellLive(false);
		});
		this.#poke('feed');
		this.#poke('disk');
	}

	hidden(): void {
		this.#screen(false);
		this.#tellLive(true);
	}

	readonly #liveListeners = new Set<(hidden: boolean) => void>();
	#liveHidden = false;
	readonly liveScreen: LiveEnvironment = {
		isHidden: () => this.#liveHidden,
		online: () => true,
		onVisibility: (listener) => {
			this.#liveListeners.add(listener);
			return () => this.#liveListeners.delete(listener);
		},
		onLeaving: () => () => undefined,
		onOnline: () => () => undefined
	};

	get liveScreenListeners(): number {
		return this.#liveListeners.size;
	}

	#tellLive(hidden: boolean): void {
		if (this.#liveHidden === hidden) return;
		this.#liveHidden = hidden;
		for (const listener of [...this.#liveListeners]) listener(hidden);
	}

	#screen(on: boolean): void {
		this.#onScreen = on;
		this.#screenChanges++;
		this.#seesDeletes = false;
		if (!on) this.#followed.clear();
	}

	#reconnected: Promise<void> = Promise.resolve();

	vaultChanged(): void {
		const now = this.deps.now();
		this.#heardFrom ??= now;
		timers.clearTimeout(this.#quiet);
		const longest = this.#heardFrom + syncLimits.diskLongestQuietMs - now;
		this.#quiet = timers.setTimeout(
			() => {
				this.#heardFrom = null;
				this.#poke('disk');
				if (!this.#running) void this.countUnsent();
			},
			Math.max(0, Math.min(syncLimits.diskQuietMs, longest))
		);
	}

	syncNow(): void {
		this.#tryNow();
		this.#poke('feed');
		this.#poke('disk');
	}

	#state: 'synced' | 'unavailable' | 'signed-out' | 'stopped' = 'synced';
	#busy = false;
	/**
	 * Since a start, a return to the screen, Sync now or a part of a long look, until everything is
	 * in step.
	 */
	#syncing = false;
	#settled = false;

	get state(): 'synced' | 'unavailable' | 'signed-out' | 'stopped' {
		return this.#state;
	}

	set state(state: 'synced' | 'unavailable' | 'signed-out' | 'stopped') {
		this.#show({ state });
	}

	/** The state in more detail, for this phone's own screens. */
	shownState(): 'synced' | 'syncing' | 'busy' | 'unavailable' | 'signed-out' | 'stopped' {
		if (this.#state === 'unavailable' && this.#busy) return 'busy';
		return this.#state === 'synced' && this.#syncing ? 'syncing' : this.#state;
	}

	/** A screen that can't be drawn again never stops syncing. */
	#tellChanged(): void {
		try {
			this.deps.changed?.();
		} catch (error) {
			this.deps.log('phone_screens_not_drawn', { error: String(error) });
		}
	}

	#show(now: { state?: PhoneSync['state']; syncing?: boolean; busy?: boolean }): void {
		const before = this.shownState();
		this.#state = now.state ?? this.#state;
		this.#syncing = now.syncing ?? this.#syncing;
		this.#busy = now.busy ?? this.#busy;
		if (this.shownState() !== before) this.#tellChanged();
	}

	/** Ends a wait after trouble, unless Compound asked for it, and says syncing while it tries. */
	#tryNow(): void {
		if (this.#running) {
			this.#show({ syncing: true, ...(this.#troubleOver ? { state: 'synced' } : {}) });
		}
		this.#troubleOver?.();
	}

	/** This start did its work, or a good part of it. */
	#settle(): void {
		if (this.#settled) return;
		this.#settled = true;
		this.deps.onSettled?.();
	}

	#due = { feed: true, disk: true, held: false };
	#lookFirst = true;
	#wake: (() => void) | null = null;
	#troubleOver: (() => void) | null = null;
	#trouble = new GrowingWait(syncLimits.troubleFirstWaitMs, syncLimits.troubleLongestWaitMs);
	#listeners: SignalListeners | null = null;
	readonly #followed = new Set<string>();
	#running = false;
	#quiet: unknown;
	#again: unknown;
	#heardFrom: number | null = null;
	#lossMore = false;
	#lossFrom = 0;

	#lossLeft(): number {
		if (!this.engine.caughtUp) return Infinity;
		if (this.#lossMore) return 0;
		const at = this.engine.nextLossAt();
		if (at === null) return Infinity;
		const now = this.deps.now();
		const gap = Math.min(syncLimits.lossShortestGapMs, this.#lossFrom - now);
		return Math.max(0, at - now, gap);
	}

	#poke(what: 'feed' | 'disk' | 'held'): void {
		this.#due = { ...this.#due, [what]: true };
		this.#wake?.();
	}

	async run(stop: AbortSignal): Promise<void> {
		if (this.#closed) return;
		const { log } = this.deps;
		let lastWhole = 0;
		this.#settled = false;
		stop.addEventListener('abort', () => this.#wake?.());
		this.#running = true;
		this.#show({ syncing: true });
		await this.#startBridge();
		try {
			while (!stop.aborted) {
				try {
					if (
						this.#followed.size > 0 &&
						this.deps.now() - lastWhole >= syncLimits.phoneWholeGapMs
					) {
						this.#due.feed = true;
					}
					if (this.#due.feed) {
						this.#due.feed = false;
						this.#followed.clear();
						if (this.#lookFirst) await this.work(() => this.#lookNow());
						await this.work(() => this.catchUp());
						lastWhole = this.deps.now();
						await this.#reconnected;
						this.#listeners ??= new SignalListeners(
							{
								store: this.store,
								cloud: this.cloud,
								followsClosely: () => false,
								shortWait: () => this.#onScreen
							},
							(workspaceId) => {
								this.#followed.add(workspaceId);
								this.#wake?.();
							},
							log
						);
						await this.#listeners.update();
					}
					for (const workspaceId of [...this.#followed]) {
						if (this.#closeGapLeft(workspaceId) > 0) continue;
						this.#followed.delete(workspaceId);
						if (this.#lookFirst) {
							this.#due.feed = true;
							continue;
						}
						await this.work(() => this.catchUpOne(workspaceId));
					}
					if (this.#lossLeft() === 0) {
						this.#lossMore = false;
						this.#lossFrom = this.deps.now() + syncLimits.lossShortestGapMs;
						const report = await this.work(() => this.engine.settleLosses());
						this.#lossMore = report.more;
						if (report.looked) this.#due.disk = true;
					}
					if (this.#due.disk) {
						this.#due.disk = false;
						this.#due.held = false;
						if (await this.work(() => this.push())) {
							timers.setTimeout(() => this.#poke('disk'), syncLimits.safeSaveHoldMs);
						}
						// New notes and files Compound was too busy for go up once it says they can.
						timers.clearTimeout(this.#again);
						if (this.#againMs !== null) {
							this.#again = timers.setTimeout(() => this.#poke('disk'), this.#againMs);
						}
					}
					if (this.#due.held) {
						this.#due.held = false;
						await this.work(() => this.writeHeld());
					}
					this.#trouble.reset();
					const more = this.#due.feed || this.#due.disk;
					this.#show({ state: 'synced', syncing: this.#syncing && more });
					this.#settle();
				} catch (error) {
					if (error instanceof PhoneSignedOut) {
						this.state = 'signed-out';
						throw error;
					}
					if (error instanceof RecordsUnsaved) {
						this.state = 'stopped';
						throw error;
					}
					if (error instanceof StoppedForPhone) throw error;
					if (stop.aborted || error instanceof PhoneClosed) break;
					const retry = error instanceof Trouble ? error.retryAfterMs : 0;
					const pause = this.#trouble.next(retry) ?? syncLimits.troubleLongestWaitMs;
					const busy = error instanceof Trouble && error.busy;
					// A short wait at a limit is part of a long first sync.
					if (!busy || pause > syncLimits.busyShownAfterMs) {
						this.#show({ state: 'unavailable', busy });
					}
					log('sync_trouble', { error: String(error), waitMs: pause });
					this.#due = { feed: true, disk: true, held: false };
					await new Promise<void>((resolve) => {
						const timer = timers.setTimeout(resolve, pause);
						const over = () => {
							timers.clearTimeout(timer);
							resolve();
						};
						this.#troubleOver = error instanceof Trouble && error.asked ? null : over;
						stop.addEventListener('abort', over, { once: true });
					});
					this.#troubleOver = null;
					continue;
				}
				if (stop.aborted) break;
				if (this.#due.feed || this.#due.disk || this.#due.held || this.#lossMore) continue;
				const fallback = this.#listeners?.listening
					? syncLimits.diskRescanMs
					: syncLimits.feedFallbackMs;
				const quiet = Math.max(0, lastWhole + fallback - this.deps.now());
				const left = [...this.#followed].map((id) => this.#closeGapLeft(id));
				if (left.length > 0) {
					left.push(Math.max(0, lastWhole + syncLimits.phoneWholeGapMs - this.deps.now()));
				}
				const closeDue = Math.min(...left);
				const soonest = Math.min(quiet, closeDue, this.#lossLeft());
				await new Promise<void>((resolve) => {
					const timer = timers.setTimeout(() => {
						if (soonest === quiet) this.#due = { feed: true, disk: true, held: false };
						resolve();
					}, soonest);
					this.#wake = () => {
						timers.clearTimeout(timer);
						resolve();
					};
				});
				this.#wake = null;
			}
		} finally {
			this.#running = false;
			this.#show({ syncing: false });
			timers.clearTimeout(this.#quiet);
			timers.clearTimeout(this.#again);
			this.#listeners?.close();
			this.#listeners = null;
			this.#followed.clear();
			this.#caughtUpAt.clear();
			await this.bridge?.stop();
			this.bridge = null;
		}
	}

	bridge: Bridge | null = null;
	link: InProcessLink | null = null;

	/** What answering a question needs. */
	get #answers(): AnswerParts {
		return {
			db: this.store,
			api: this.api,
			engine: this.engine,
			disk: this.folder,
			pusher: this.pusher,
			openText: (page) => this.bridge?.openText(page) ?? null,
			ensureSignedIn: async () => {
				if (!this.#signedInAt) await this.session();
			},
			saveRecords: () => this.save()
		};
	}

	async #startBridge(): Promise<void> {
		const { deps } = this;
		const parts = this.#answers;
		const words = phoneAnswerWords(deps.kind);
		const bridge = new Bridge({
			db: this.store,
			engine: this.engine,
			api: this.api,
			cloud: this.cloud,
			budget: this.budget,
			config: deps.config,
			disk: this.folder,
			link: (handler) => (this.link = new InProcessLink(handler, deps.log)),
			now: deps.now,
			log: deps.log,
			work: (job) => this.work(job),
			push: async () => {
				await this.push({ skipBeingWritten: false });
				// The loop's own look sets when to send what Compound was too busy for.
				if (this.#againMs !== null) this.#poke('disk');
			},
			holdsBack: () => this.#holdSending,
			pokeDisk: () => this.#poke('disk'),
			saveHeld: () => this.save(),
			liveScreen: {
				environment: this.liveScreen,
				timings: { hiddenRestMs: syncLimits.phoneHiddenRestMs }
			},
			answer: async (id, choice) => {
				const text = await this.work(() =>
					choice === 'use-mine'
						? useMineNotice(parts, id, words)
						: this.store.notice(id)?.kind === 'changed-ask'
							? this.answerChanged(id, choice === 'yes')
							: this.store.notice(id)?.kind === 'same-note-ask'
								? this.answerSameNote(id, choice === 'yes')
								: answerNotice(parts, id, choice === 'yes', words)
				);
				this.#poke('disk');
				return text;
			},
			movePages: async (pages, parent, yes) => {
				const done = await this.work(() => movePages(parts, pages, parent, yes, words));
				if (done.isMoved) this.#poke('disk');
				return done;
			},
			deletePages: async (pages, inside) => {
				const done = await this.work(() => deletePages(parts, pages, inside, words));
				this.#poke('disk');
				return done;
			},
			status: () => this.panelStatus(),
			stoppedNotice: (notice) => phoneStoppedLine(this.store, notice, deps.kind),
			removedNotice: (notice) => phoneNoticeLine(this.store, notice, deps.kind)
		});
		this.engine.onLayout = () => bridge.layoutChanged();
		this.engine.onFeed = (workspace, entries) => bridge.feedNamed(workspace, entries);
		this.engine.onWorkspace = (workspace) => bridge.workspaceChanged(workspace);
		try {
			await bridge.start();
			this.bridge = bridge;
		} catch (error) {
			deps.log('plugin_link_failed', { error: String(error) });
		}
	}

	/** The open move questions, and the moves put back since this started, as popups. */
	movePopups(): MovePopup[] {
		const popups: MovePopup[] = [];
		for (const notice of this.store.notices(true)) {
			if (notice.kind === 'put-back' && notice.at < this.#startedAt) continue;
			const popup = movePopup(this.store, notice);
			if (popup) popups.push(popup);
		}
		return popups;
	}

	panelStatus(): Omit<PluginStatus, 'pages'> {
		const notices = this.store.notices();
		const open = shownBeside(notices);
		const line = (notice: NoticeRow): PluginNotice => {
			const buttons = phoneNoticeButtons(notice);
			const { kind } = this.deps;
			const question = phoneQuestion(this.store, notice, kind);
			return {
				id: notice.id,
				...panelWords(this.store, notice, question, () =>
					phoneNoticeLine(this.store, notice, kind)
				),
				actions: phoneNoticeActions(notice),
				...(Object.keys(buttons).length ? { buttons } : {})
			};
		};
		const last = Number(this.store.get('lastSyncAt') ?? 0);
		const progress = this.progress.shown();
		return {
			state: this.state,
			lastSyncAt: last || null,
			...(progress ? { progress } : {}),
			questions: questionCount(notices),
			asks: open.filter((notice) => ASK_KINDS.includes(notice.kind)).map(line),
			told: toldNow(open).map(line)
		};
	}

	async catchUp(): Promise<void> {
		if (!this.#signedInAt) await this.session();
		const workspaces = await this.engine.refreshWorkspaces();
		for (const workspace of workspaces) {
			const fresh = this.store.workspace(workspace.id)!;
			if (!fresh.walked || fresh.cursor === null) await this.engine.walk(fresh);
			else {
				await this.engine.catchUp(fresh);
				this.#caughtUpAt.set(fresh.id, this.deps.now());
			}
		}
		await this.pusher.sendNotices();
		this.engine.caughtUp = true;
		this.store.set('lastSyncAt', String(this.deps.now()));
		await this.save();
	}

	async catchUpOne(workspaceId: string): Promise<void> {
		if (!this.#signedInAt) await this.session();
		const workspace = this.store.workspace(workspaceId);
		if (workspace?.state !== 'live' || !workspace.walked || workspace.cursor === null) {
			this.#due.feed = true;
			return;
		}
		await this.engine.catchUp(workspace);
		this.#caughtUpAt.set(workspace.id, this.deps.now());
		await this.pusher.sendNotices();
		this.store.set('lastSyncAt', String(this.deps.now()));
		await this.save();
	}

	readonly #caughtUpAt = new Map<string, number>();

	#closeGapLeft(workspaceId: string): number {
		const last = this.#caughtUpAt.get(workspaceId) ?? 0;
		return Math.max(0, last + syncLimits.activeFeedGapMs - this.deps.now());
	}

	#atStart = true;
	#againMs: number | null = null;
	#holdSending = false;

	async changedSinceRecords(): Promise<string[]> {
		return (await this.#changedNodes()).map((node) => node.filePath!);
	}

	async #changedNodes(found?: Scan): Promise<NodeRow[]> {
		const changed: NodeRow[] = [];
		for (const node of this.store.nodes()) {
			if (!node.filePath || node.ino === null || this.engine.leased.has(node.id)) continue;
			const now = found
				? (found.get(node.filePath) ?? null)
				: await this.folder.stat(node.filePath).catch(() => null);
			if (!now || now.dir) continue;
			if (now.ino !== node.ino || now.size !== node.size || now.mtimeMs !== node.mtimeMs) {
				changed.push(node);
			}
		}
		return changed;
	}

	#changedPages = new Set<string>();

	#noteChanged(nodes: NodeRow[]): void {
		this.#changedPages = new Set(nodes.map((node) => node.id));
	}

	async countUnsent(): Promise<void> {
		this.#noteChanged(await this.#changedNodes());
	}

	async #lookAtStart(): Promise<void> {
		this.#atStart = false;
		const nodes = await this.#changedNodes();
		this.#noteChanged(nodes);
		const changed = nodes.map((node) => node.filePath!);
		const asked = this.store.notices().find((notice) => notice.kind === 'changed-ask');
		if (asked) this.store.markNotice(asked.id, { open: 0 });
		if (changed.length < (this.deps.changedToAsk ?? syncLimits.phoneChangedAtStartToAsk)) return;
		this.#holdSending = true;
		this.store.addNotice({
			kind: 'changed-ask',
			page: null,
			parent: null,
			name: null,
			detail: JSON.stringify({ count: changed.length, paths: changed }),
			at: this.deps.now(),
			key: 'changed-ask'
		});
		this.deps.log('phone_changed_at_start', { count: changed.length });
	}

	async answerChanged(id: number, yes: boolean): Promise<string> {
		const notice = this.store.notice(id);
		if (!notice?.open || notice.kind !== 'changed-ask') {
			return phoneAnswerWords(this.deps.kind).nothingWaiting(id);
		}
		if (!yes) {
			for (const path of await this.changedSinceRecords()) this.store.set(`${SAID_NO}${path}`, '1');
		}
		this.store.markNotice(id, { open: 0 });
		await this.#setAsideSaidNo();
		this.#holdSending = false;
		await this.save();
		return phoneChangedAnswer(yes);
	}

	async #setAsideSaidNo(): Promise<void> {
		const said = this.store.keys(SAID_NO).map((key) => key.slice(SAID_NO.length));
		if (said.length === 0) return;
		const changed = new Map(
			(await this.#changedNodes()).map((node) => [nameKey(node.filePath!), node])
		);
		const workspaces = new Set<string>();
		for (const path of said) {
			const node = changed.get(nameKey(path));
			if (node) {
				await this.folder.setAside(node.filePath!, this.deps.now());
				this.store.putNode({ id: node.id, diskHash: REWRITE, ino: null });
				workspaces.add(node.workspace);
			}
			this.store.set(`${SAID_NO}${path}`, null);
		}
		for (const workspace of workspaces) await this.engine.render(workspace);
	}

	async answerSameNote(id: number, yes: boolean): Promise<string> {
		const notice = this.store.notice(id);
		if (!notice?.open || notice.kind !== 'same-note-ask') {
			return phoneAnswerWords(this.deps.kind).nothingWaiting(id);
		}
		const { from, to } = JSON.parse(notice.detail ?? '{}') as { from: string; to: string };
		this.store.markNotice(id, { open: 0 });
		if (yes) this.folder.same(from, to);
		else this.folder.notSame(to);
		await this.save();
		return phoneSameNoteAnswer(yes, to);
	}

	async #lookNow(): Promise<void> {
		this.#lookFirst = false;
		try {
			await this.holdMissing();
		} catch (error) {
			this.#lookFirst = true;
			throw error;
		}
	}

	async holdMissing(): Promise<void> {
		const began = this.#screenChanges;
		const scan = await this.folder.scan();
		const there = new Set([...scan.keys()].map(nameKey));
		for (const node of this.store.nodes()) {
			for (const path of [node.filePath, node.dirPath]) {
				if (path && !there.has(nameKey(path))) this.#looked.missing.add(nameKey(path));
			}
			const fileGone =
				node.filePath && !there.has(nameKey(node.filePath)) && node.diskHash !== REWRITE;
			const gone = fileGone || (node.dirPath && !there.has(nameKey(node.dirPath)));
			if (!gone) continue;
			for (const held of [node, ...this.store.below(node.id)]) this.engine.holding.add(held.id);
		}
		this.#seesDeletes = this.#onScreen && began === this.#screenChanges;
	}

	async push({ skipBeingWritten = true } = {}): Promise<boolean> {
		if (this.store.keys(SAID_NO).length > 0) {
			await this.#setAsideSaidNo();
			this.#holdSending = false;
		}
		if (this.#atStart) await this.#lookAtStart();
		if (this.#holdSending) {
			await this.countUnsent();
			this.#againMs = await goOnDeleting(this.#answers);
			await this.save();
			return false;
		}
		const moves = this.#moves;
		const deletes = this.store.entries(DELETED);
		const { waiting, againMs } = await this.pusher.push({ skipBeingWritten });
		const deletesMs = await goOnDeleting(this.#answers);
		this.#againMs = againMs === null ? deletesMs : Math.min(againMs, deletesMs ?? againMs);
		for (const [path, move] of this.#looked.movedFrom) {
			if (move <= moves) this.#looked.movedFrom.delete(path);
		}
		if (this.#movedAwayMet) {
			this.#movedAwayMet = false;
			this.#poke('held');
		}
		this.#noteChanged(await this.#changedNodes(this.#looked.lastScan ?? undefined));
		const pages = new Map<string, string>();
		for (const row of this.store.paths()) {
			for (const path of [row.filePath, row.dirPath]) if (path) pages.set(path, row.id);
		}
		for (const [key, value] of deletes) {
			const path = key.slice(DELETED.length);
			if (this.store.get(key) !== value) continue;
			const page = pages.get(path);
			const waits =
				this.pusher.removedFolders.has(path) ||
				(page !== undefined && this.engine.holding.has(page));
			if (!waits || (await this.deps.files.stat(path))) this.store.set(key, null);
		}
		await this.save();
		return waiting;
	}

	async account(): Promise<{ name: string; email: string }> {
		if (!this.#signedInAt) await this.session();
		const answer = await this.api.call('me', {});
		if (answer.access !== 'allowed') {
			throw new Trouble('me', answer.access === 'unavailable' ? answer.retryAfterMs : undefined);
		}
		return { name: answer.value.person.name, email: answer.value.person.email };
	}

	unsent(): number {
		const pages = new Set(this.store.keys(UNSENT).map((key) => key.slice(UNSENT.length)));
		for (const page of this.#changedPages) if (this.store.node(page)) pages.add(page);
		return pages.size;
	}

	async signOut(): Promise<void> {
		this.#signingOut = true;
		const device = this.#device;
		const answer = await this.api
			.call('deviceSession', {
				deviceId: device.deviceId,
				secret: device.secret,
				version: this.deps.version,
				signOut: true
			})
			.catch(() => null);
		if (answer?.access !== 'allowed') {
			this.deps.log('phone_sign_out_not_sent', { access: answer?.access ?? 'trouble' });
		}
		this.editors.close();
		await this.journal.end();
		const held = this.signIn.device();
		if (!held || held.deviceId === device.deviceId) {
			this.signIn.forgetDevice();
			await this.deps.storeFiles.clear?.();
		}
		await this.cloud.close?.();
	}

	async writeHeld(): Promise<void> {
		for (const workspace of this.store.workspaces()) await this.engine.render(workspace.id);
	}

	async syncOnce(): Promise<void> {
		await this.work(async () => {
			if (this.#lookFirst) await this.#lookNow();
			await this.catchUp();
			while ((await this.engine.settleLosses()).more) {
				// One part at a time, as the running sync takes them.
			}
			await this.push();
		});
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.editors.close();
		await this.journal.flush().catch(() => undefined);
		await this.journal.end();
		await this.cloud.close?.();
	}
}
