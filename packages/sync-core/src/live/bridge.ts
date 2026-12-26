// Links the Obsidian plugin to the sync client, so notes open in Obsidian sync live.
// Uses global timers, not window's, because on a Mac this runs in Node, which has no window.
import { ChangeSet } from '@codemirror/state';
import {
	pluginLimits,
	sharedLimits,
	syncLimits,
	type ChangesJson,
	type ClientMessage,
	type MoveYes,
	type NoticeChoice,
	type PluginMoved,
	type PluginDeleted,
	type PluginMessage,
	type PluginPage,
	type PluginStatus,
	type StopReason
} from '@compound/client-contract';
import type { LiveEnvironment, LiveProvider, LiveTimings } from '@compound/text';
import { findLinks, toCloud, toDisk } from '@compound/text/disk-links';
import { textHash } from '@compound/text/rows';
import { nameKey } from '@compound/text/safe-paths';
import { applyEdits, merge3, textEdits, type TextEdit } from '@compound/text/small-edits';
import * as Y from 'yjs';
import type { Api, Cloud, DeviceBudget } from '../cloud.ts';
import type { SyncConfig } from '../config.ts';
import {
	stopDetail,
	UNSENT_IN_FILE,
	UNSENT_TEXT,
	type NodeRow,
	type NoticeRow,
	type SyncStore
} from '../store.ts';
import { hashText, REWRITE, type FileFacts, type SyncFolder } from '../disk.ts';
import type { Engine } from '../engine.ts';
import { Held, nearestOf, placeMover, plainLines, textSum, type Forms } from './held.ts';
import { openLivePage, unsentKey } from './open-page.ts';
import { SharingAnswers, type NoteHeader } from './sharing.ts';
import type { Conn, LinkHandler, PluginLink } from './link.ts';
import { PageLists } from './page-lists.ts';

const BRIDGE = Symbol('plugin');

const STOP_WAIT_MS = 10_000;

const HELD_BY = 'heldBy:';

const UNSENT_WRITING = 'unsentWriting:';

const HELD_TEXT = 'heldText:';

interface KeptHeld {
	disk: string;
	earlier: TextEdit[][];
	cloud: TextEdit[];
	compound: boolean;
	links: Record<string, string>;
	unsent: string | null;
}

const KEEP_HELD_MS = 1_000;

const FROM_BEFORE_WAIT_MS = 3_000;

const SAVE_READ_FIRST_WAIT_MS = 1_000;
const SAVE_READ_LONGEST_WAIT_MS = 60_000;

const EDIT_AROUND = 32;

const MINUTE = 60_000;
const TOTAL_MINUTES = 60;

type StopWhy = 'same-text' | 'same-edit' | 'mac-total';

const reasonOf: Record<StopWhy, StopReason> = {
	'same-text': 'back-and-forth',
	'same-edit': 'back-and-forth',
	'mac-total': 'too-often'
};

export interface BridgeDeps {
	db: SyncStore;
	engine: Engine;
	api: Api;
	cloud: Cloud;
	budget: DeviceBudget;
	config: SyncConfig;
	disk: SyncFolder;
	link(handler: LinkHandler): PluginLink;
	now: () => number;
	log: (event: string, fields?: Record<string, unknown>) => void;
	work<T>(job: () => Promise<T>): Promise<T>;
	stopWaitMs?: number;
	fromBeforeWaitMs?: number;
	untypedSendsPerHour?: number;
	push(): Promise<void>;
	holdsBack?: () => boolean;
	pokeDisk(): void;
	answer(notice: number, choice: NoticeChoice): Promise<string | { text: string; quiet: boolean }>;
	movePages(pages: string[], parent: string, yes: MoveYes | null): Promise<PluginMoved>;
	deletePages(pages: string[], inside: string[]): Promise<PluginDeleted>;
	status(): Omit<PluginStatus, 'pages'>;
	stoppedNotice(notice: NoticeRow): string;
	removedNotice?(notice: NoticeRow): string;
	liveScreen?: { environment: LiveEnvironment; timings: Partial<LiveTimings> };
	openLive?: (pageId: string, level: NodeRow['level'], onLocked: () => void) => LiveProvider | null;
	/** Only on a Mac, where Obsidian and the sync client are separate programs. */
	alive?: (pid: number) => boolean;
	bootedAt?: (now: number) => number;
	/** iOS can close Obsidian without warning, so phones save the sync records soon after each change. */
	saveHeld?: () => Promise<void>;
}

interface Page {
	id: string;
	path: string;
	held: Held | null;
	live: LiveProvider | null;
	opening: Promise<boolean> | null;
	lease: { conn: Conn; id: number; expiry: number } | null;
	awaiting: { pid: number; since: number; retryAt?: number; tries?: number } | null;
	heldFor: { pid: number; id: number } | null;
	took: string | null;
	asks: number;
	forms: string[];
	readOnly: boolean;
	stopped: StopWhy | null;
	toldReadOnly: boolean;
	stops: (() => void)[];
	people: string[];
	lastCursorsAt: number;
	cursorTimer: ReturnType<typeof setTimeout> | null;
	keepTimer: ReturnType<typeof setTimeout> | null;
}

interface Untyped {
	minutes: { minute: number; count: number }[];
	hour: number;
	sentAt: number;
	others: number;
	texts: Map<string, { times: number[]; others: number }>;
	edits: Map<string, { times: number[]; undo: string; undoneAt: number }>;
	undoes: Map<string, string>;
	clearedAt: number;
}

function editKeys(text: string, edit: TextEdit): { key: string; undo: string } {
	const end = edit.at + edit.remove;
	const before = text.slice(Math.max(0, edit.at - EDIT_AROUND), edit.at);
	const removed = text.slice(edit.at, end);
	const after = text.slice(end, end + EDIT_AROUND);
	const key = (out: string, put: string) =>
		textHash(JSON.stringify([edit.at, before, out, put, after]));
	return { key: key(removed, edit.insert), undo: key(edit.insert, removed) };
}

function deltaEdits(delta: Y.YTextEvent['delta']): TextEdit[] {
	const edits: TextEdit[] = [];
	let at = 0;
	for (const op of delta) {
		if (op.retain) at += op.retain;
		else if (op.delete) {
			edits.push({ at, remove: op.delete, insert: '' });
			at += op.delete;
		} else if (typeof op.insert === 'string') {
			const last = edits[edits.length - 1];
			if (last && last.at + last.remove === at) last.insert += op.insert;
			else edits.push({ at, remove: 0, insert: op.insert });
		}
	}
	return edits;
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export class Bridge implements LinkHandler {
	readonly deps: BridgeDeps;
	readonly socket: PluginLink;
	readonly pages = new Map<string, Page>();
	readonly stats: Record<string, number> = {};
	readonly #late = new Map<string, { hash: string; at: number; recent: string[] }>();
	readonly #tookOver = new Set<string>();
	readonly #heldBefore = new Map<
		string,
		{ pid: number; since: number; lastOpId: string | null; asked?: boolean }
	>();
	readonly #handedBack = new Map<string, number>();
	readonly #untyped = new Map<string, Untyped>();
	#renames: { from: string; to: string }[] = [];
	#hold: { paths: Map<string, string>; until: number } | null = null;
	#index: { pathOf: Map<string, string>; idOf: Map<string, string> } | null = null;
	readonly #asks = new Map<string, (error: string | null) => void>();
	#timers: ReturnType<typeof setInterval>[] = [];
	#fixTimer: ReturnType<typeof setTimeout> | null = null;
	#lastTick = 0;
	#lastStatus = '';
	#stopped = false;
	readonly #hellos = new Set<ReturnType<typeof setTimeout>>();
	readonly #jobs = new Set<Promise<void>>();
	readonly sharing: SharingAnswers;
	readonly #lists: PageLists;
	#learning = false;
	readonly #openPaths = new Map<Conn, Set<string>>();
	/** Notes a plugin opened before they had a page here, by its binding's id, with each note's path. */
	readonly #noPageYet = new Map<Conn, Map<number, string>>();

	constructor(deps: BridgeDeps) {
		const log = (event: string, fields?: Record<string, unknown>) => {
			try {
				deps.log(event, fields);
			} catch {
				// A log that can't be written, as on a full disk, must not stop the sync client.
			}
		};
		this.deps = { ...deps, log };
		this.socket = deps.link(this);
		this.sharing = new SharingAnswers({
			db: deps.db,
			api: deps.api,
			now: () => this.deps.now(),
			changed: () => this.#tellAll({ t: 'sharing-changed' })
		});
		this.#lists = new PageLists(deps.db, (conn, message) => this.#send(conn, message));
	}

	#tellAll(message: ClientMessage): void {
		for (const conn of this.socket.conns) {
			if (conn.welcomed) this.#send(conn, message);
		}
	}

	#count(key: string): void {
		this.stats[key] = (this.stats[key] ?? 0) + 1;
	}

	#send(conn: Conn, message: ClientMessage): void {
		this.socket.send(conn, message);
	}

	async start(): Promise<void> {
		await this.socket.start();
		this.#lastTick = this.deps.now();
		this.#readHeld();
		if (this.deps.saveHeld) this.#dropOldUnsentText();
		const cutShort = () =>
			[HELD_TEXT, UNSENT_WRITING].some((key) => this.deps.db.keys(key).length > 0);
		if (this.deps.saveHeld && cutShort()) {
			this.#background(
				'held-at-close',
				this.deps.work(() => this.#heldAtClose())
			);
		}
		this.#timers.push(setInterval(() => this.#checkLeases(), pluginLimits.leaseCheckMs));
		this.#timers.push(setInterval(() => this.#pushStatus(), pluginLimits.statusEveryMs));
		this.#timers.push(setInterval(() => this.#lists.push(), pluginLimits.statusEveryMs));
		this.deps.engine.openRename = (from, to) => this.renameOpen(from, to);
		this.deps.engine.isLateSave = (id, text) => this.#isLateSave(id, text);
		this.deps.engine.isOpen = (path) => this.#isOpen(path);
		this.deps.engine.onRemoved = (notice) => this.#tellRemoved(notice);
	}

	#isOpen(path: string): boolean {
		const key = nameKey(path);
		return [...this.#openPaths.values()].some((paths) => paths.has(key));
	}

	#tellRemoved(notice: NoticeRow): void {
		this.#lastStatus = '';
		const text = this.deps.removedNotice?.(notice);
		if (!text) return;
		const detail = JSON.parse(notice.detail ?? '{}') as { paths?: string[]; trash?: boolean };
		for (const conn of this.socket.conns) {
			if (!conn.welcomed) continue;
			if (conn.shows?.has('removed')) {
				this.#send(conn, { t: 'removed', text });
				continue;
			}
			if (detail.trash) continue;
			for (const path of (detail.paths ?? []).slice(0, 3)) {
				this.#send(conn, { t: 'locked', id: -1, path });
			}
		}
	}

	#notAskedAgain(pid: number): void {
		if (this.#stopped) return;
		for (const [id, held] of [...this.#heldBefore]) {
			if (held.pid !== pid || held.asked || this.pages.has(id)) continue;
			this.#endHeldBefore(id);
			this.#count('notAskedAgain');
			this.deps.pokeDisk();
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		this.sharing.stop();
		for (const timer of this.#timers) clearInterval(timer);
		this.#timers = [];
		for (const timer of this.#hellos) clearTimeout(timer);
		this.#hellos.clear();
		if (this.#fixTimer) clearTimeout(this.#fixTimer);
		this.#handBack();
		const until = Date.now() + (this.deps.stopWaitMs ?? STOP_WAIT_MS);
		try {
			let inTime = await this.#within(until, this.#settled());
			for (const page of [...this.pages.values()]) {
				if (!inTime) break;
				const lastOpId = page.held?.lastOpId ?? null;
				inTime = await this.#within(
					until,
					this.#letGo(page, null, true).then(
						() => this.#keepLastOp(page.id, lastOpId),
						(error: unknown) =>
							this.deps.log('plugin_let_go_failed', { page: page.id, error: String(error) })
					)
				);
			}
			if (inTime) inTime = await this.#within(until, this.#settled());
			if (!inTime) this.deps.log('plugin_stop_waited', { jobs: this.#jobs.size });
			if (this.connected) this.#seen();
		} finally {
			await this.socket.stop();
		}
	}

	#handBack(): void {
		for (const page of this.pages.values()) {
			const lease = page.lease;
			if (!lease) continue;
			page.lease = null;
			this.#handedBack.set(page.id, lease.conn.pid);
			this.#send(lease.conn, { t: 'lease-lost', id: lease.id });
		}
	}

	async #settled(): Promise<void> {
		while (this.#jobs.size > 0) await Promise.all([...this.#jobs]);
	}

	async #within(until: number, work: Promise<unknown>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), Math.max(0, until - Date.now()));
		});
		try {
			return await Promise.race([work.then(() => true), late]);
		} finally {
			clearTimeout(timer);
		}
	}

	#background(what: string, job: Promise<unknown>): void {
		const tracked = job.then(
			() => undefined,
			(error: unknown) => this.deps.log('plugin_job_failed', { what, error: String(error) })
		);
		this.#jobs.add(tracked);
		const done = () => {
			this.#jobs.delete(tracked);
		};
		void tracked.then(done, done);
	}

	#seen(): void {
		try {
			this.deps.db.set('pluginSeenAt', String(this.deps.now()));
		} catch (error) {
			this.deps.log('plugin_seen_not_saved', { error: String(error) });
		}
	}

	get connected(): boolean {
		return [...this.socket.conns].some((conn) => conn.welcomed);
	}

	onHello(conn?: Conn): { leaseMs: number; site: string } {
		if (conn?.pid) {
			const pid = conn.pid;
			const timer = setTimeout(() => {
				this.#hellos.delete(timer);
				this.#notAskedAgain(pid);
			}, this.deps.fromBeforeWaitMs ?? FROM_BEFORE_WAIT_MS);
			this.#hellos.add(timer);
		}
		this.#lastStatus = '';
		this.deps.db.set('pluginSeenAt', String(this.deps.now()));
		setTimeout(() => this.#pushStatus(), 0);
		return { leaseMs: pluginLimits.leaseMs, site: this.deps.config.site };
	}

	onClose(conn: Conn): void {
		this.#openPaths.delete(conn);
		this.#noPageYet.delete(conn);
		this.#lists.hide(conn);
		this.deps.log('plugin_disconnected', { pid: conn.pid });
		if (!conn.welcomed || this.#stopped) return;
		this.#seen();
	}

	onMessage(conn: Conn, m: PluginMessage): void {
		if (this.#stopped) return;
		for (const page of this.pages.values()) {
			if (page.lease?.conn === conn) {
				page.lease.expiry = this.deps.now() + pluginLimits.leaseMs;
			}
		}
		switch (m.t) {
			case 'hb':
				return;
			case 'bind':
				this.#background(
					'bind',
					this.#bind(conn, m).catch((error: unknown) => {
						this.deps.log('plugin_bind_failed', { error: String(error) });
						this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'wait' });
					})
				);
				return;
			case 'change':
				{
					const held = this.#pageOf(conn, m.id)?.held;
					const before = held
						? { rev: held.rev, lastOpId: held.lastOpId, cloud: held.cloud }
						: null;
					try {
						this.#change(conn, m);
					} catch (error) {
						this.deps.log('plugin_change_failed', { error: String(error) });
						this.#afterFailedChange(conn, m, before);
					}
				}
				return;
			case 'release':
				this.#noPageYet.get(conn)?.delete(m.id);
				this.#background('release', this.#release(conn, m));
				return;
			case 'version':
				this.#background('version', this.#keepAsVersion(m.path, m.text));
				return;
			case 'rename':
				this.#onRename(m.oldPath, m.newPath);
				return;
			case 'deleted':
				this.deps.pokeDisk();
				return;
			case 'rename-done':
				this.#asks.get(m.reqId)?.(m.error);
				return;
			case 'cursor':
				this.#cursor(conn, m);
				return;
			case 'ask-page':
				this.#askPage(conn, m.reqId, m.path);
				return;
			case 'ask-sharing':
				this.#background('ask-sharing', this.#askSharing(conn, m.reqId, m.path));
				return;
			case 'show-pages':
				if (m.on) {
					this.#lists.show(conn);
					this.#background('page-order', this.#learnOrder());
				} else this.#lists.hide(conn);
				return;
			case 'move-pages':
				this.#background('move-pages', this.#movePages(conn, m));
				return;
			case 'delete-pages':
				this.#background('delete-pages', this.#deletePages(conn, m));
				return;
			case 'answer':
				this.#background('answer', this.#answer(conn, m.reqId, m.notice, m.choice));
				return;
			case 'open':
				if (Array.isArray(m.paths)) {
					const open = new Set(m.paths.map((path) => nameKey(String(path))));
					this.#openPaths.set(conn, open);
					const waiting = this.#noPageYet.get(conn);
					for (const [id, path] of waiting ?? []) {
						if (!open.has(nameKey(path))) waiting?.delete(id);
					}
				}
				return;
			default:
				return;
		}
	}

	/** What an open page's file should have in it, once all that was typed is in Compound. */
	openText(id: string): string | null {
		const { live, held } = this.pages.get(id) ?? {};
		return live && held && live.unsentCount() === 0 ? held.disk : null;
	}

	/** A few levels at a time, so sending and receiving pages goes on in between. */
	async #learnOrder(): Promise<void> {
		if (this.#learning) return;
		this.#learning = true;
		try {
			let isMore = true;
			while (isMore && !this.#stopped && this.#lists.shown) {
				isMore = await this.deps.work(() =>
					this.deps.engine.learnOrder(pluginLimits.orderLevelsAtOnce)
				);
			}
		} catch (error) {
			// Those levels stay sorted by name. The next time the list opens asks again.
			this.deps.log('page_order_not_known', { error: String(error) });
		} finally {
			this.#learning = false;
		}
	}

	#paths(): { pathOf: Map<string, string>; idOf: Map<string, string> } {
		if (this.#index) return this.#index;
		const pathOf = new Map<string, string>();
		for (const node of this.deps.db.paths()) {
			if (node.filePath) pathOf.set(node.id, node.filePath);
			else if (node.dirPath && node.kind === 'note') pathOf.set(node.id, `${node.dirPath}.md`);
		}
		for (const { from, to } of this.#renames) {
			for (const [id, path] of pathOf) {
				if (path === from || path.startsWith(`${from}/`))
					pathOf.set(id, to + path.slice(from.length));
			}
		}
		const idOf = new Map<string, string>();
		for (const [id, path] of pathOf) idOf.set(nameKey(path), id);
		this.#index = { pathOf, idOf };
		return this.#index;
	}

	layoutChanged(): void {
		this.#index = null;
		this.#renames = [];
		this.#bindAgain();
		this.#linksFound();
	}

	/**
	 * A note made in Obsidian is opened before the client makes its page, so its first bind finds no
	 * page. Once the page is made, the plugin is asked to bind the note again. Every plugin answers a
	 * lost lease by binding again, so older plugins do too.
	 */
	#bindAgain(): void {
		for (const [conn, waiting] of this.#noPageYet) {
			for (const [id, path] of waiting) {
				const node = this.#nodeAt(path);
				if (!node || (!node.filePath && !node.dirPath)) continue;
				waiting.delete(id);
				this.#send(conn, { t: 'lease-lost', id });
			}
			if (waiting.size === 0) this.#noPageYet.delete(conn);
		}
	}

	#linksFound(): void {
		if (this.#hold && this.deps.now() <= this.#hold.until) return;
		const web = this.#webLink('');
		let pathOf: Map<string, string> | null = null;
		for (const page of this.pages.values()) {
			if (!page.held || page.stopped) continue;
			pathOf ??= this.#paths().pathOf;
			const paths = pathOf;
			const found = [...page.held.written].some(
				([href, id]) => href.startsWith(web) && paths.has(id)
			);
			if (!found) continue;
			const fixed = page.held.normalise();
			if (fixed) this.#sendRemote(page, fixed);
		}
	}

	#webLink = (id: string): string => `${this.deps.config.site.replace(/\/$/, '')}/p/${id}`;

	#forms(page: Page): Forms {
		const origin = new URL(this.deps.config.site).origin;
		return {
			toDisk: (cloud) => {
				const pathOf = (id: string) => this.#paths().pathOf.get(id) ?? null;
				const fresh = toDisk(cloud, { from: page.path, pathOf, webLink: this.#webLink });
				const hold = this.#hold;
				if (!hold || this.deps.now() > hold.until || !page.held) return fresh;
				// Obsidian is about to rewrite links in this open file, so the old paths stay until it does.
				const old = toDisk(cloud, {
					from: hold.paths.get(page.id) ?? page.path,
					pathOf: (id) => hold.paths.get(id) ?? pathOf(id),
					webLink: this.#webLink
				});
				const before = new Set(old.links.map((link) => link.href));
				const allOld = findLinks(page.held.disk).every(
					(span) => before.has(span.dest) || SCHEME.test(span.dest) || span.dest.startsWith('/p/')
				);
				return allOld ? old : fresh;
			},
			toCloud: (disk, written) =>
				toCloud(disk, {
					from: page.path,
					idOf: (path) => this.#paths().idOf.get(nameKey(path)) ?? null,
					written,
					origin
				}).text
		};
	}

	#nodeAt(path: string): NodeRow | null {
		const id = this.#paths().idOf.get(nameKey(path));
		const node = id ? this.deps.db.node(id) : null;
		return node && node.kind === 'note' && node.state === 'live' ? node : null;
	}

	async #bind(conn: Conn, m: Extract<PluginMessage, { t: 'bind' }>): Promise<void> {
		const node = this.#nodeAt(m.path);
		if (!node || (!node.filePath && !node.dirPath)) {
			const waiting = this.#noPageYet.get(conn) ?? new Map<number, string>();
			waiting.set(m.id, m.path);
			this.#noPageYet.set(conn, waiting);
			this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'not-a-page' });
			return;
		}
		this.#noPageYet.get(conn)?.delete(m.id);
		if (node.stopped) {
			this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'stopped' });
			return;
		}
		const before = this.#heldBefore.get(node.id);
		if (before) before.asked = true;
		const heldFor = this.pages.get(node.id)?.heldFor;
		const kept =
			m.rev !== undefined &&
			m.rev >= 0 &&
			((heldFor?.pid === conn.pid && heldFor.id === m.id) || before?.pid === conn.pid);
		const fromFile = m.rev === undefined || m.rev < 0;
		const fresh = m.rev !== undefined && m.rev < 0;
		conn.ids.set(m.id, node.id);
		const cutOff = () => conn.socket.destroyed || conn.ids.get(m.id) !== node.id;
		if (fromFile && this.#heldBefore.has(node.id)) this.#endHeldBefore(node.id);
		for (let tries = 0; ; tries++) {
			let page = this.pages.get(node.id);
			const opens = !page;
			if (!page) {
				if (this.pages.size >= pluginLimits.livePagesMost) {
					this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'wait' });
					return;
				}
				page = this.#newPage(node.id, m.path);
				this.pages.set(node.id, page);
			}
			let ready: boolean;
			let took: string | null = null;
			page.asks++;
			try {
				try {
					ready = await this.#open(page);
				} catch (error) {
					if (!page.lease && !page.awaiting && this.pages.get(page.id) === page) {
						await this.#letGo(page);
					}
					throw error;
				}
				if (ready && !this.#stopped) {
					took = opens ? page.took : null;
					const own = page.lease?.conn === conn && page.lease.id === m.id;
					const takes = fromFile && !opens && (fresh || !own);
					if (takes && this.pages.get(page.id) === page && !cutOff()) {
						took = await this.#takeInPlace(page, conn, m.id);
					}
				}
			} finally {
				page.asks--;
			}
			if (!ready || this.#stopped) {
				if (!page.lease && !page.awaiting && this.pages.get(page.id) === page) {
					await this.#letGo(page);
				}
				this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'wait' });
				return;
			}
			if (this.pages.get(page.id) !== page) {
				if (tries < 2) continue;
				this.#send(conn, { t: 'bound', id: m.id, seq: m.seq, error: 'wait' });
				return;
			}
			if (cutOff()) {
				await this.#cutOff(conn, page);
				return;
			}
			this.#holdFor(conn, m, page, kept, fresh ? took : null);
			return;
		}
	}

	#holdFor(
		conn: Conn,
		m: Extract<PluginMessage, { t: 'bind' }>,
		page: Page,
		kept: boolean,
		took: string | null
	): void {
		const held = page.held!;
		const other = page.lease;
		if (other && (other.conn !== conn || other.id !== m.id)) {
			this.#send(other.conn, { t: 'lease-lost', id: other.id });
		}
		page.awaiting = null;
		page.lease = { conn, id: m.id, expiry: this.deps.now() + pluginLimits.leaseMs };
		const lastOpId = this.#heldBefore.get(page.id)?.lastOpId;
		if (lastOpId) held.lastOpId = lastOpId;
		this.#heldBefore.delete(page.id);
		if (conn.pid > 0) this.#markHeld(page.id, conn.pid);
		page.heldFor = { pid: conn.pid, id: m.id };
		this.#reached(page, held.disk);
		const reset = this.#tookOver.delete(page.id);
		this.#count('binds');
		this.#send(conn, {
			t: 'bound',
			id: m.id,
			seq: m.seq,
			rev: held.rev,
			text: held.disk,
			lastOpId: held.lastOpId,
			...(reset ? { reset: true } : kept ? { kept: true } : {}),
			...(took !== null ? { took } : {}),
			...(page.readOnly ? { readOnly: true } : {})
		});
		this.#lastStatus = '';
	}

	async #takeInPlace(page: Page, conn: Conn, id: number): Promise<string | null> {
		const lose = () => {
			const lease = page.lease;
			if (!lease || (lease.conn === conn && lease.id === id)) return;
			page.lease = null;
			if (!lease.conn.socket.destroyed) this.#send(lease.conn, { t: 'lease-lost', id: lease.id });
		};
		lose();
		if (!page.lease) page.awaiting ??= { pid: conn.pid, since: this.deps.now() };
		const held = page.held;
		const node = this.deps.db.node(page.id);
		if (!held || !node?.filePath || page.stopped) return null;
		const stat = await this.deps.disk.stat(node.filePath);
		const saved =
			stat && !stat.dir ? plainLines(await this.deps.disk.readText(node.filePath)) : null;
		if (saved === null || this.pages.get(page.id) !== page) return null;
		lose();
		if (saved !== held.disk) {
			const merged = held.mergeSave(this.#nearest(page, saved), saved);
			if (!merged) {
				this.#count('lastSaveClash');
				this.#background('version', this.#keepAsVersion(page.path, saved));
				return null;
			}
			if (merged.changes) {
				this.#count('lastSaveTaken');
				this.#applyCloud(page, held.cloudCatchUp());
			}
		}
		page.took = saved;
		return saved;
	}

	async #cutOff(conn: Conn, page: Page): Promise<void> {
		if (page.lease || this.pages.get(page.id) !== page) return;
		if (this.#heldBefore.has(page.id)) {
			if (!page.awaiting) this.#close(page);
			return;
		}
		if (!conn.socket.destroyed) {
			if (page.asks > 0) page.awaiting ??= { pid: conn.pid, since: this.deps.now() };
			if (page.awaiting && (page.asks > 0 || page.awaiting.pid !== conn.pid)) return;
			await this.#takeLastSave(page, conn.pid);
			return;
		}
		if (page.awaiting) return;
		if (conn.pid > 0 && this.#isAlive(conn.pid)) {
			page.awaiting = { pid: conn.pid, since: this.deps.now() };
			return;
		}
		await this.#takeLastSave(page, conn.pid);
	}

	#newPage(id: string, path: string): Page {
		return {
			id,
			path,
			held: null,
			live: null,
			opening: null,
			lease: null,
			awaiting: null,
			heldFor: null,
			took: null,
			asks: 0,
			forms: [],
			readOnly: false,
			stopped: null,
			toldReadOnly: false,
			stops: [],
			people: [],
			lastCursorsAt: 0,
			cursorTimer: null,
			keepTimer: null
		};
	}

	#open(page: Page): Promise<boolean> {
		page.opening ??= this.#openNow(page).then(
			(ok) => {
				if (!ok) page.opening = null;
				return ok;
			},
			(error: unknown) => {
				page.opening = null;
				throw error;
			}
		);
		return page.opening;
	}

	async #openNow(page: Page): Promise<boolean> {
		const { db, engine } = this.deps;
		const stays = await this.deps.work(async () => {
			const node = db.node(page.id);
			if (node?.filePath && (await this.#changedOnDisk(node))) {
				await this.deps.push();
				const after = this.deps.holdsBack?.() ? db.node(page.id) : null;
				if (after && (await this.#changedOnDisk(after))) return true;
			}
			const took = await this.#inStepText(page.id).catch(() => null);
			if (this.pages.get(page.id) !== page) return false;
			engine.leased.add(page.id);
			page.took = took;
			return false;
		});
		if (stays) return false;
		const node = db.node(page.id);
		if (!node || node.state !== 'live' || this.#stopped) return false;
		const live = (this.deps.openLive ?? this.#openLive)(page.id, node.level, () =>
			this.#locked(page)
		);
		if (!live) return false;
		page.live = live;
		const opened = await new Promise<boolean>((resolve) => {
			if (live.opened()) {
				resolve(true);
				return;
			}
			const wait = (): ReturnType<typeof setTimeout> =>
				setTimeout(() => {
					const hidden = this.deps.liveScreen?.environment.isHidden() ?? false;
					if (hidden && !this.#stopped && this.pages.get(page.id) === page) {
						timer = wait();
						return;
					}
					stop();
					resolve(false);
				}, pluginLimits.bindWaitMs);
			let timer = wait();
			const stop = live.onStatus((status) => {
				const rests = live.restsUntil() !== null;
				if (live.opened() || status === 'locked' || status === 'stuck' || rests) {
					clearTimeout(timer);
					stop();
					resolve(live.opened() && status !== 'locked' && status !== 'stuck' && !rests);
				}
			});
		});
		if (!opened || this.#stopped) {
			live.destroy();
			page.live = null;
			return false;
		}
		engine.leased.add(page.id);
		const held = new Held(this.#forms(page), live.ytext.toString());
		page.held = held;
		this.#reached(page, page.took ?? held.disk);
		page.readOnly = live.status() === 'read-only';
		const onText = (event: Y.YTextEvent, tr: Y.Transaction) => {
			if (tr.origin === BRIDGE) return;
			this.#remote(page, event);
		};
		live.ytext.observe(onText);
		page.stops.push(() => live.ytext.unobserve(onText));
		page.stops.push(live.onCursors(() => this.#cursorsSoon(page)));
		page.stops.push(
			live.onPeople((people) => {
				page.people = people.people
					.filter((person) => person.id !== this.deps.cloud.uid)
					.map((person) => person.name || 'Someone');
			})
		);
		page.stops.push(
			live.onStatus((status) => {
				page.readOnly = status === 'read-only';
			})
		);
		if (this.deps.saveHeld) {
			const keep = () => this.#keepSoon(page);
			live.ydoc.on('update', keep);
			page.stops.push(() => live.ydoc.off('update', keep));
			page.stops.push(live.onUnsent(keep));
			this.#keepHeld(page);
		}
		return true;
	}

	#keepSoon(page: Page): void {
		if (page.keepTimer || this.#stopped) return;
		page.keepTimer = setTimeout(() => {
			page.keepTimer = null;
			this.#keepHeld(page);
		}, KEEP_HELD_MS);
	}

	#keepHeld(page: Page): void {
		const save = this.deps.saveHeld;
		const { live, held } = page;
		if (!save || this.#stopped || this.pages.get(page.id) !== page || !live || !held) return;
		if (page.readOnly || page.stopped) return;
		const { db } = this.deps;
		if (!db.node(page.id)) return;
		const text = live.ytext.toString();
		const known = live.unsentCount() > 0 ? live.serverText() : text;
		const unsent = db.get(unsentKey(page.id));
		const kept: KeptHeld = {
			disk: held.disk,
			earlier: [...new Set(page.forms)]
				.filter((form) => form !== held.disk)
				.map((form) => textEdits(held.disk, form)),
			cloud: textEdits(held.disk, known ?? text),
			compound: known !== null,
			links: Object.fromEntries(held.written),
			unsent: unsent === null ? null : textSum(unsent)
		};
		const key = `${HELD_TEXT}${page.id}`;
		const value = JSON.stringify(kept);
		if (db.get(key) === value) return;
		db.set(key, value);
		this.#background('keep-held', save());
	}

	async #heldAtClose(): Promise<void> {
		const { db, disk } = this.deps;
		for (const [key, value] of db.entries(UNSENT_WRITING)) {
			await this.#unsentCutShort(key.slice(UNSENT_WRITING.length), value);
		}
		for (const [key, value] of db.entries(HELD_TEXT)) {
			const id = key.slice(HELD_TEXT.length);
			db.set(key, null);
			const node = db.node(id);
			if (!node?.filePath || this.#heldBefore.has(id)) continue;
			if (node.state !== 'live') {
				this.#keepUnsentText(id, value);
				continue;
			}
			try {
				const kept = JSON.parse(value) as KeptHeld;
				const cloud = applyEdits(kept.disk, kept.cloud);
				db.putNode({
					id,
					cloudText: cloud,
					cloudHash: textHash(cloud),
					baseText: cloud,
					links: JSON.stringify(kept.links)
				});
				db.noteOwnText(id, this.deps.now(), textHash(cloud), syncLimits.bounceLongWindowMs);
				const stat = await disk.stat(node.filePath);
				if (!stat || stat.dir) continue;
				const saved = plainLines(await disk.readText(node.filePath));
				const forms = [...kept.earlier.map((edits) => applyEdits(kept.disk, edits)), kept.disk];
				const unsent = db.get(unsentKey(id));
				const same = kept.compound && (unsent === null ? null : textSum(unsent)) === kept.unsent;
				const nearest = nearestOf(saved, forms, kept.disk);
				let ino: number | null = null;
				if (same) {
					const merged = forms.includes(saved)
						? { clean: true as const, text: kept.disk }
						: merge3(nearest, saved, kept.disk);
					if (merged.clean) {
						const base = this.#forms({ id, path: node.filePath } as Page).toCloud(
							nearest,
							new Map(Object.entries(kept.links))
						);
						ino =
							merged.text === saved
								? stat.ino
								: ((
										await this.#writeUnsent(id, node.filePath, merged.text, unsent, {
											over: stat,
											base,
											...(forms.includes(saved) ? {} : { onlyCopy: saved })
										})
									)?.ino ?? null);
						if (ino === null) db.set(unsentKey(id), unsent);
					}
				}
				if (ino !== null) {
					db.set(unsentKey(id), null);
					this.#sendsLater(id, ino);
					this.#count('heldAtCloseInFile');
					continue;
				}
				const written = new Map(Object.entries(kept.links));
				db.putNode({
					id,
					baseText: this.#forms({ id, path: node.filePath } as Page).toCloud(nearest, written)
				});
				this.#sendsLater(id, stat.ino);
				this.#keepUnsentText(id, value);
				this.#count('heldAtCloseWaiting');
			} catch (error) {
				this.deps.log('plugin_held_at_close_failed', { page: id, error: String(error) });
			}
		}
		await this.deps.saveHeld?.();
	}

	#dropOldUnsentText(): void {
		const { db } = this.deps;
		for (const [key, value] of db.entries(UNSENT_TEXT)) {
			const unsent = db.get(unsentKey(key.slice(UNSENT_TEXT.length)));
			let kept: string | undefined;
			try {
				kept = (JSON.parse(value) as { unsent?: string }).unsent;
			} catch {
				kept = undefined;
			}
			if (unsent === null || kept !== textSum(unsent)) db.set(key, null);
		}
	}

	#keepUnsentText(id: string, value: string): void {
		const { db } = this.deps;
		const unsent = db.get(unsentKey(id));
		if (unsent === null) return;
		try {
			const kept = JSON.parse(value) as KeptHeld;
			db.set(`${UNSENT_TEXT}${id}`, JSON.stringify({ text: kept.disk, unsent: textSum(unsent) }));
		} catch (error) {
			this.deps.log('plugin_unsent_text_unkept', { page: id, error: String(error) });
		}
	}

	async #writeUnsent(
		id: string,
		path: string,
		text: string,
		waiting: string | null,
		{ base, ...options }: { over: FileFacts; onlyCopy?: string; base?: string }
	): Promise<FileFacts | null> {
		const { db, disk, saveHeld } = this.deps;
		const key = `${UNSENT_WRITING}${id}`;
		if (saveHeld && waiting !== null) {
			db.set(key, JSON.stringify({ text: textSum(text), waiting, base }));
		}
		db.set(unsentKey(id), null);
		try {
			return await disk.write(path, text, options);
		} catch (error) {
			db.set(unsentKey(id), waiting);
			throw error;
		} finally {
			if (saveHeld) db.set(key, null);
		}
	}

	async #unsentCutShort(id: string, value: string): Promise<void> {
		const { db, disk } = this.deps;
		const kept = JSON.parse(value) as { text: string; waiting: string; base?: string };
		const node = db.node(id);
		let wholeIno: number | null = null;
		try {
			const path = node?.state === 'live' ? node.filePath : null;
			const stat = path ? await disk.stat(path) : null;
			if (path && stat && !stat.dir) {
				const text = plainLines(await disk.readText(path));
				if (textSum(text) === kept.text) wholeIno = stat.ino;
			}
		} catch (error) {
			this.deps.log('plugin_held_at_close_failed', { page: id, error: String(error) });
		}
		if (wholeIno !== null) this.#sendsLater(id, wholeIno);
		else if (node) {
			if (db.get(unsentKey(id)) === null) db.set(unsentKey(id), kept.waiting);
			if (kept.base !== undefined) db.putNode({ id, baseText: kept.base });
		}
		db.set(`${UNSENT_WRITING}${id}`, null);
	}

	#openLive = (pageId: string, level: NodeRow['level'], onLocked: () => void) =>
		openLivePage(
			{
				api: this.deps.api,
				cloud: this.deps.cloud,
				budget: this.deps.budget,
				db: this.deps.db,
				...(this.deps.liveScreen ? { screen: this.deps.liveScreen } : {})
			},
			pageId,
			level,
			onLocked
		);

	async #inStepText(id: string): Promise<string | null> {
		const node = this.deps.db.node(id);
		if (!node?.filePath || !node.diskHash) return null;
		const stat = await this.deps.disk.stat(node.filePath);
		if (!stat || stat.dir) return null;
		const bytes = await this.deps.disk.read(node.filePath);
		return hashText(bytes) === node.diskHash ? plainLines(new TextDecoder().decode(bytes)) : null;
	}

	async #changedOnDisk(node: NodeRow): Promise<boolean> {
		if (!node.filePath) return false;
		const stat = await this.deps.disk.stat(node.filePath);
		if (!stat) return false;
		if (stat.ino === node.ino && stat.size === node.size && stat.mtimeMs === node.mtimeMs) {
			return false;
		}
		const bytes = await this.deps.disk.read(node.filePath);
		return hashText(bytes) !== node.diskHash;
	}

	#pageOf(conn: Conn, id: number): Page | null {
		const pageId = conn.ids.get(id);
		return pageId ? (this.pages.get(pageId) ?? null) : null;
	}

	#holds(page: Page, conn: Conn, id: number): boolean {
		return page.lease !== null && page.lease.conn === conn && page.lease.id === id;
	}

	#change(conn: Conn, m: Extract<PluginMessage, { t: 'change' }>): void {
		const page = this.#pageOf(conn, m.id);
		if (!page?.held || !page.live || !this.#holds(page, conn, m.id)) {
			this.#send(conn, { t: 'lease-lost', id: m.id });
			return;
		}
		const held = page.held;
		if (m.opId === held.lastOpId) {
			this.#count('changeAgain');
			this.#send(conn, {
				t: 'ack',
				id: m.id,
				opId: m.opId,
				rev: held.rev,
				hash: textSum(held.disk)
			});
			return;
		}
		if (!held.knows(m.baseRev)) {
			this.#count('changeTooOld');
			this.#send(conn, { t: 'lease-lost', id: m.id });
			return;
		}
		const made = ChangeSet.fromJSON(m.changes);
		if (!held.fits(m.baseRev, made)) {
			this.#count('changeUnfit');
			this.deps.log('plugin_change_unfit', { page: page.id });
			this.#send(conn, { t: 'lease-lost', id: m.id });
			return;
		}
		this.#count('changes');
		const cloudBefore = held.cloud;
		const own = held.madeOn(m.baseRev, made);
		const result = held.change(m.baseRev, made, m.typed);
		held.lastOpId = m.opId;
		if (page.readOnly || page.stopped) {
			held.cloud = cloudBefore;
			this.#reached(page, held.disk);
			if (own !== null) this.#reached(page, own);
			this.#send(conn, { t: 'ack', id: m.id, opId: m.opId, rev: result.rev, hash: result.hash });
			if (page.readOnly) {
				this.#tellReadOnly(page);
				const back = held.normalise();
				if (back) this.#sendRemote(page, back);
			}
			return;
		}
		if (m.typed) page.live.noteInput();
		this.#applyCloud(page, result.cloudEdits);
		if (held.cloud !== cloudBefore) {
			if (m.typed) this.#changedByOthers(page);
			else this.#untypedChange(page, cloudBefore, result.cloudEdits);
		}
		this.#reached(page, held.disk);
		if (own !== null) this.#reached(page, own);
		this.#send(conn, { t: 'ack', id: m.id, opId: m.opId, rev: result.rev, hash: result.hash });
		const normal = held.normalise();
		if (normal) this.#sendRemote(page, normal);
	}

	#afterFailedChange(
		conn: Conn,
		m: Extract<PluginMessage, { t: 'change' }>,
		before: { rev: number; lastOpId: string | null; cloud: string } | null
	): void {
		this.#count('changeFailed');
		const page = this.#pageOf(conn, m.id);
		const held = page?.held;
		try {
			if (page && held && before && held.rev !== before.rev) {
				if (page.readOnly || page.stopped) {
					held.cloud = before.cloud;
					held.lastOpId = m.opId;
					this.#reached(page, held.disk);
					this.#send(conn, {
						t: 'ack',
						id: m.id,
						opId: m.opId,
						rev: held.rev,
						hash: textSum(held.disk)
					});
					if (page.readOnly) {
						this.#tellReadOnly(page);
						const back = held.normalise();
						if (back) this.#sendRemote(page, back);
					}
					return;
				}
				if (this.#cloudHas(page, held)) {
					held.lastOpId = m.opId;
				} else {
					held.lastOpId = before.lastOpId;
					held.cloud = page.live?.ytext.toString() ?? before.cloud;
					held.normalise();
				}
			}
		} catch (error) {
			this.deps.log('plugin_change_failed', { error: String(error) });
		}
		this.#send(conn, { t: 'lease-lost', id: m.id });
	}

	#cloudHas(page: Page, held: Held): boolean {
		try {
			held.cloudCatchUp();
			const live = page.live?.ytext.toString();
			if (live === undefined) return false;
			if (live !== held.cloud) this.#applyCloud(page, textEdits(live, held.cloud));
			return page.live?.ytext.toString() === held.cloud;
		} catch (error) {
			this.deps.log('plugin_change_failed', { error: String(error) });
			return false;
		}
	}

	#applyCloud(page: Page, edits: readonly TextEdit[]): void {
		if (!edits.length || !page.live) return;
		const ytext = page.live.ytext;
		page.live.ydoc.transact(() => {
			for (let at = edits.length - 1; at >= 0; at--) {
				const edit = edits[at]!;
				if (edit.remove) ytext.delete(edit.at, edit.remove);
				if (edit.insert) ytext.insert(edit.at, edit.insert);
			}
		}, BRIDGE);
		if (ytext.toString() !== page.held?.cloud) {
			this.deps.log('plugin_cloud_drift', { page: page.id });
			this.#count('cloudDrift');
			const changes = page.held?.remote(ytext.toString(), null);
			if (changes) this.#sendRemote(page, changes);
		}
	}

	#sendRemote(page: Page, changes: ChangeSet): void {
		const lease = page.lease;
		if (!lease || lease.conn.socket.destroyed || !page.held) return;
		this.#reached(page, page.held.disk);
		this.#count('remoteSent');
		this.#send(lease.conn, {
			t: 'remote',
			id: lease.id,
			rev: page.held.rev,
			changes: changes.toJSON() as ChangesJson
		});
	}

	#nearest(page: Page, saved: string): string {
		return page.held!.nearestTo(saved, page.forms.length ? page.forms : undefined);
	}

	#reached(page: Page, form: string): void {
		if (page.forms[page.forms.length - 1] === form) return;
		page.forms.push(form);
		if (page.forms.length > 40) page.forms.shift();
	}

	#remote(page: Page, event: Y.YTextEvent): void {
		if (!page.held || !page.live || page.stopped) return;
		const edits = deltaEdits(event.delta);
		if (edits.length > 0) this.#changedByOthers(page);
		this.#undoneElsewhere(page, edits);
		const changes = page.held.remote(page.live.ytext.toString(), edits);
		if (!changes) return;
		this.#sendRemote(page, changes);
	}

	#untypedChange(page: Page, before: string, edits: readonly TextEdit[]): void {
		const now = this.deps.now();
		const seen = this.#untypedOf(page.id, now);
		const recent = (at: number) => now - at < pluginLimits.bounceWindowMs;
		const hash = textHash(page.held!.cloud);
		const text = seen.texts.get(hash);
		const earlier = text?.times.filter(recent) ?? [];
		const texts =
			text === undefined || earlier.length === 0
				? [now]
				: seen.others > text.others
					? [...earlier, now]
					: earlier;
		seen.texts.set(hash, { times: texts, others: seen.others });
		let sameEdit = 0;
		for (const edit of edits) {
			const { key, undo } = editKeys(before, edit);
			const held = seen.edits.get(key);
			const times = held?.times.filter(recent) ?? [];
			const previous = times[times.length - 1];
			const counted =
				held && previous !== undefined && held.undoneAt >= previous ? [...times, now] : [now];
			seen.edits.set(key, { times: counted, undo, undoneAt: held?.undoneAt ?? 0 });
			seen.undoes.set(undo, key);
			sameEdit = Math.max(sameEdit, counted.length);
		}
		const sameText = texts.length;
		const minute = Math.floor(now / MINUTE);
		if (now - seen.sentAt >= sharedLimits.liveAloneSendMs) {
			seen.sentAt = now;
			const last = seen.minutes[seen.minutes.length - 1];
			if (last?.minute === minute) last.count++;
			else seen.minutes.push({ minute, count: 1 });
			seen.hour++;
		}
		if (sameText >= pluginLimits.bounceSameText) {
			this.#stop(page, 'same-text');
		} else if (sameEdit >= pluginLimits.bounceSameEdit) {
			this.#stop(page, 'same-edit');
		} else {
			this.#overTotal(minute);
		}
	}

	#changedByOthers(page: Page): void {
		const seen = this.#untyped.get(page.id);
		if (seen) seen.others++;
	}

	#untypedOf(pageId: string, now: number): Untyped {
		let seen = this.#untyped.get(pageId);
		if (!seen) {
			seen = {
				minutes: [],
				hour: 0,
				sentAt: Number.NEGATIVE_INFINITY,
				others: 0,
				texts: new Map(),
				edits: new Map(),
				undoes: new Map(),
				clearedAt: now
			};
			this.#untyped.set(pageId, seen);
		}
		const window = pluginLimits.bounceWindowMs;
		if (now - seen.clearedAt >= window) {
			seen.clearedAt = now;
			for (const [key, text] of seen.texts) {
				if (!text.times.some((at) => now - at < window)) seen.texts.delete(key);
			}
			for (const [key, edit] of seen.edits) {
				if (edit.times.some((at) => now - at < window)) continue;
				seen.edits.delete(key);
				seen.undoes.delete(edit.undo);
			}
		}
		return seen;
	}

	#undoneElsewhere(page: Page, edits: readonly TextEdit[]): void {
		const seen = this.#untyped.get(page.id);
		if (!seen || seen.undoes.size === 0) return;
		const before = page.held!.cloud;
		for (const edit of edits) {
			const undone = seen.undoes.get(editKeys(before, edit).key);
			const held = undone ? seen.edits.get(undone) : undefined;
			if (held) held.undoneAt = this.deps.now();
		}
	}

	#overTotal(minute: number): void {
		const most = this.deps.untypedSendsPerHour ?? pluginLimits.untypedSendsPerHour;
		for (const [id, seen] of this.#untyped) {
			while (seen.minutes.length > 0 && seen.minutes[0]!.minute <= minute - TOTAL_MINUTES) {
				seen.hour -= seen.minutes.shift()!.count;
			}
			if (seen.minutes.length === 0) this.#untyped.delete(id);
		}
		const count = (page: Page) => this.#untyped.get(page.id)?.hour ?? 0;
		const syncing = [...this.pages.values()].filter((page) => !page.stopped);
		const total = syncing.reduce((sum, page) => sum + count(page), 0);
		if (total <= most) return;
		const busiest = syncing.reduce((most, page) => (count(page) > count(most) ? page : most));
		this.#stop(busiest, 'mac-total');
	}

	#stop(page: Page, why: StopWhy): void {
		if (page.stopped) return;
		page.stopped = why;
		const { db, now, log } = this.deps;
		this.#count('bounceStops');
		log('sync_page_stopped', { page: page.id, why });
		db.putNode({ id: page.id, stopped: 1 });
		const node = db.node(page.id);
		const notice = db.addNotice({
			kind: 'stopped',
			page: page.id,
			parent: null,
			name: node?.title ?? null,
			detail: stopDetail(reasonOf[why]),
			at: now(),
			key: `stopped|${page.id}`
		});
		const lease = page.lease;
		if (lease) {
			this.#send(lease.conn, {
				t: 'stopped',
				id: lease.id,
				path: page.path,
				why: this.deps.stoppedNotice(notice)
			});
		}
		this.#lastStatus = '';
	}

	resume(pageId: string): void {
		const page = this.pages.get(pageId);
		if (!page?.held || !page.stopped) return;
		page.stopped = null;
		this.#untyped.delete(pageId);
		if (page.live) {
			const cloud = page.live.ytext.toString();
			const caught = page.held.remote(cloud, null);
			if (caught) this.#sendRemote(page, caught);
		}
		this.#lastStatus = '';
	}

	#tellReadOnly(page: Page): void {
		if (page.toldReadOnly) return;
		page.toldReadOnly = true;
		const { db, now } = this.deps;
		const node = db.node(page.id);
		db.addNotice({
			kind: 'put-back',
			page: page.id,
			parent: null,
			name: node?.title ?? null,
			detail: null,
			at: now(),
			key: `put-back|${page.id}|read-only`
		});
	}

	#locked(page: Page): void {
		this.deps.log('plugin_page_locked', { page: page.id });
		if (this.deps.db.node(page.id)?.state === 'live') this.deps.engine.lost(page.id, 'refused');
		const lease = page.lease;
		if (lease) this.#send(lease.conn, { t: 'locked', id: lease.id, path: page.path });
		page.lease = null;
		this.#background('let-go', this.#letGo(page));
	}

	async #release(conn: Conn, m: Extract<PluginMessage, { t: 'release' }>): Promise<void> {
		const page = this.#pageOf(conn, m.id);
		conn.ids.delete(m.id);
		if (!page) return;
		if (!this.#holds(page, conn, m.id)) return;
		page.lease = null;
		this.#count('releases');
		if (page.held) {
			this.#late.set(page.id, {
				hash: m.hash,
				at: this.deps.now(),
				recent: page.held.recent.slice(-40)
			});
		}
		await this.#letGo(page);
	}

	#close(page: Page): void {
		this.pages.delete(page.id);
		for (const stop of page.stops) stop();
		page.stops = [];
		if (page.cursorTimer) clearTimeout(page.cursorTimer);
		if (page.keepTimer) clearTimeout(page.keepTimer);
		page.live?.destroy();
		page.live = null;
	}

	async #letGo(
		page: Page,
		last: { text: string; taken: boolean } | null = null,
		stopping = false
	): Promise<boolean> {
		if (this.pages.get(page.id) !== page) return false;
		this.pages.delete(page.id);
		for (const stop of page.stops) stop();
		page.stops = [];
		if (page.cursorTimer) clearTimeout(page.cursorTimer);
		if (page.keepTimer) clearTimeout(page.keepTimer);
		const live = page.live;
		const held = page.held;
		page.live = null;
		let cloud = held?.cloud ?? null;
		let unsent = false;
		if (live) {
			await live.flush().catch(() => undefined);
			if (held) cloud = live.ytext.toString();
			if (held && live.unsentCount() > 0 && !(last && !last.taken)) {
				const known = live.serverText();
				if (known === null) this.deps.log('plugin_unsent_text_unknown', { page: page.id });
				else {
					cloud = known;
					unsent = true;
				}
			}
			live.destroy();
		}
		const pid = page.lease?.conn.pid ?? this.#handedBack.get(page.id) ?? page.awaiting?.pid ?? 0;
		await this.deps.work(async () => {
			const { db, disk, engine } = this.deps;
			if (this.deps.saveHeld && db.get(`${HELD_TEXT}${page.id}`) !== null) {
				db.set(`${HELD_TEXT}${page.id}`, null);
			}
			const stillOpen = stopping && pid > 0 && this.#isAlive(pid);
			const kept = stillOpen && page.heldFor !== null;
			if (!this.#heldBefore.has(page.id)) {
				engine.leased.delete(page.id);
				if (kept) this.#markHeld(page.id, pid, page.awaiting?.since ?? 0);
				else this.#clearHeld(page.id);
			}
			const node = db.node(page.id);
			if (!node || !held || cloud === null) return;
			db.putNode({
				id: page.id,
				cloudText: cloud,
				cloudHash: textHash(cloud),
				baseText: cloud,
				links: JSON.stringify(Object.fromEntries(held.written))
			});
			db.noteOwnText(page.id, this.deps.now(), textHash(cloud), syncLimits.bounceLongWindowMs);
			if (unsent) {
				await this.#unsentToFile(page, held, kept);
				return;
			}
			db.set(`${UNSENT_IN_FILE}${page.id}`, null);
			if (!node.filePath) return;
			let file: { stat: NonNullable<Awaited<ReturnType<SyncFolder['stat']>>>; text: string } | null;
			try {
				const found = await disk.stat(node.filePath);
				file =
					found && !found.dir ? { stat: found, text: await disk.readText(node.filePath) } : null;
			} catch (error) {
				this.deps.log('plugin_let_go_unread', { page: page.id, error: String(error) });
				const from = page.forms[0] ?? held.disk;
				db.putNode({ id: page.id, baseText: this.#forms(page).toCloud(from, held.written) });
				return;
			}
			if (!file) return;
			const { stat, text } = file;
			if (plainLines(text) === held.disk) {
				db.putNode({
					id: page.id,
					diskHash: hashText(text),
					ino: stat.ino,
					size: stat.size,
					mtimeMs: stat.mtimeMs
				});
			} else if (last?.taken && plainLines(text) === last.text) {
				db.putNode({
					id: page.id,
					diskHash: REWRITE,
					ino: stat.ino,
					size: stat.size,
					mtimeMs: stat.mtimeMs
				});
			} else {
				const plain = plainLines(text);
				const keep =
					stillOpen ||
					page.awaiting !== null ||
					!page.forms.includes(plain) ||
					(last !== null && !last.taken && plain === last.text);
				db.putNode({
					id: page.id,
					baseText: this.#forms(page).toCloud(this.#nearest(page, plain), held.written),
					...(keep ? {} : { diskHash: REWRITE })
				});
			}
		});
		this.#lastStatus = '';
		this.deps.pokeDisk();
		if (this.deps.saveHeld) this.#background('keep-held', this.deps.saveHeld());
		return held !== null && cloud !== null && !unsent;
	}

	async #unsentToFile(page: Page, held: Held, kept: boolean): Promise<void> {
		const { db, disk } = this.deps;
		const flag = `${UNSENT_IN_FILE}${page.id}`;
		const node = db.node(page.id);
		const stat = node?.filePath ? await disk.stat(node.filePath) : null;
		if (!node?.filePath || !stat || stat.dir) {
			db.set(flag, null);
			return;
		}
		if (kept) {
			db.set(flag, '1');
			this.#sendsLater(page.id, stat.ino);
			return;
		}
		const waiting = db.get(unsentKey(page.id));
		db.set(unsentKey(page.id), null);
		db.set(flag, null);
		this.#late.delete(page.id);
		let ino = stat.ino;
		if (plainLines(await disk.readText(node.filePath)) !== held.disk) {
			const written = await this.#writeUnsent(page.id, node.filePath, held.disk, waiting, {
				over: stat
			});
			if (written) ino = written.ino;
			else this.deps.log('plugin_unsent_write_skipped', { page: page.id });
		}
		this.#sendsLater(page.id, ino);
	}

	#sendsLater(id: string, ino: number): void {
		this.deps.db.putNode({ id, ino, size: null, mtimeMs: null, diskHash: null });
	}

	#isLateSave(id: string, text: string): boolean {
		const late = this.#late.get(id);
		if (!late) return false;
		if (this.deps.now() - late.at > pluginLimits.lateSaveMs) {
			this.#late.delete(id);
			return false;
		}
		const plain = plainLines(text);
		const known = textSum(plain) === late.hash || late.recent.includes(plain);
		if (known) this.#count('lateSaves');
		return known;
	}

	#checkLeases(): void {
		const now = this.deps.now();
		// A jump like this means the device slept or its clock changed, not that time really passed.
		const jump = now - this.#lastTick;
		if (jump > 1_500 || jump < 0) {
			this.#count('clockJumps');
			for (const page of this.pages.values()) {
				if (page.lease) page.lease.expiry = now + pluginLimits.leaseMs;
				if (page.awaiting) page.awaiting.since += jump;
			}
			for (const [id, held] of this.#heldBefore) {
				held.since += jump;
				this.#markHeld(id, held.pid, held.since, undefined, held.lastOpId);
			}
		}
		this.#lastTick = now;
		const isAlive = (pid: number) => this.#isAlive(pid);
		for (const [id, held] of [...this.#heldBefore]) {
			if (this.pages.has(id)) continue;
			const gone = !isAlive(held.pid);
			if (!gone && now - held.since <= pluginLimits.graceMs) continue;
			this.#endHeldBefore(id);
			if (!gone) {
				this.#tookOver.add(id);
				this.#count('graceOver');
			}
			this.deps.pokeDisk();
		}
		for (const page of [...this.pages.values()]) {
			const waiting = page.awaiting;
			if (waiting?.retryAt !== undefined) {
				const due = now >= waiting.retryAt || waiting.retryAt - now > SAVE_READ_LONGEST_WAIT_MS;
				if (due) this.#background('last-save', this.#takeLastSave(page));
				continue;
			}
			if (waiting && !isAlive(waiting.pid)) {
				this.#background('last-save', this.#takeLastSave(page));
				continue;
			}
			if (waiting && now - waiting.since > pluginLimits.graceMs) {
				if (page.heldFor) this.#tookOver.add(page.id);
				this.#count('graceOver');
				this.#background('last-save', this.#takeLastSave(page));
				continue;
			}
			const lease = page.lease;
			if (!lease || now < lease.expiry) continue;
			page.lease = null;
			this.#count('leasesRunOut');
			this.deps.log('plugin_lease_ran_out', { page: page.id });
			if (!lease.conn.socket.destroyed) this.#send(lease.conn, { t: 'lease-lost', id: lease.id });
			if (lease.conn.pid && isAlive(lease.conn.pid)) {
				// Obsidian still runs: writing the file now would make it reload over typing not sent yet.
				page.awaiting = { pid: lease.conn.pid, since: now };
			} else {
				this.#background('last-save', this.#takeLastSave(page, lease.conn.pid));
			}
		}
	}

	async #takeLastSave(page: Page, pid = page.awaiting?.pid ?? 0): Promise<string | null> {
		const still = () =>
			this.pages.get(page.id) === page && !page.lease && !page.awaiting && page.asks === 0;
		if (page.lease || page.asks > 0 || this.pages.get(page.id) !== page) return null;
		const waiting = page.awaiting ?? { pid, since: this.deps.now() };
		page.awaiting = null;
		const held = page.held;
		const node = this.deps.db.node(page.id);
		let saved: string | null = null;
		if (held && node?.filePath && !page.stopped) {
			try {
				const stat = await this.deps.disk.stat(node.filePath);
				saved = stat && !stat.dir ? plainLines(await this.deps.disk.readText(node.filePath)) : null;
			} catch (error) {
				const tries = waiting.tries ?? 0;
				const wait = Math.min(SAVE_READ_FIRST_WAIT_MS * 2 ** tries, SAVE_READ_LONGEST_WAIT_MS);
				if (still()) {
					page.awaiting ??= { ...waiting, tries: tries + 1, retryAt: this.deps.now() + wait };
				}
				throw error;
			}
		}
		if (!still()) return null;
		let last: { text: string; taken: boolean } | null = null;
		let took = saved;
		if (held && saved !== null && saved !== held.disk) {
			const merged = held.mergeSave(this.#nearest(page, saved), saved);
			if (!merged) {
				this.#count('lastSaveClash');
				took = null;
				last = { text: saved, taken: await this.#keepAsVersion(page.path, saved) };
				if (!still()) return null;
			} else {
				last = { text: saved, taken: true };
				if (merged.changes) {
					this.#count('lastSaveTaken');
					this.#applyCloud(page, held.cloudCatchUp());
				}
			}
		}
		return (await this.#letGo(page, last)) ? took : null;
	}

	async #keepAsVersion(path: string, text: string): Promise<boolean> {
		const node = this.#nodeAt(path);
		if (!node) return false;
		const page = this.pages.get(node.id);
		const forms = page ? this.#forms(page) : this.#forms({ id: node.id, path } as Page);
		const written = new Map<string, string>(Object.entries(JSON.parse(node.links ?? '{}')));
		const cloud = forms.toCloud(plainLines(text), page?.held?.written ?? written);
		const answer = await this.deps.api.call('saveTexts', {
			saves: [{ pageId: node.id, base: null, text: cloud }]
		});
		if (answer.access !== 'allowed') {
			this.deps.log('plugin_version_failed', { page: node.id });
			return false;
		}
		const result = answer.value.results[0];
		if (result?.result === 'conflict') {
			this.deps.db.addNotice({
				kind: 'use-mine',
				page: node.id,
				parent: null,
				name: node.title,
				detail: JSON.stringify({ versionId: result.versionId }),
				at: this.deps.now(),
				key: `use-mine|${result.versionId}`
			});
			const notice = this.deps.db
				.notices()
				.find((item) => item.key === `use-mine|${result.versionId}`);
			if (notice) this.deps.db.markNotice(notice.id, { sent: 1 });
			this.#count('versionsKept');
		}
		return result?.result === 'conflict' || result?.result === 'saved';
	}

	#markHeld(
		id: string,
		pid: number,
		since = 0,
		at = this.deps.now(),
		lastOpId: string | null = null
	): void {
		const op = lastOpId ? ` ${encodeURIComponent(lastOpId)}` : '';
		this.deps.db.set(`${HELD_BY}${id}`, `${pid} ${since} ${at}${op}`);
	}

	#keepLastOp(id: string, lastOpId: string | null): void {
		const mark = this.deps.db.get(`${HELD_BY}${id}`);
		if (!mark || !lastOpId) return;
		const [pid = 0, since = 0, at = 0] = mark.split(' ').map(Number);
		this.#markHeld(id, pid, since, at, lastOpId);
	}

	#clearHeld(id: string): void {
		this.deps.db.set(`${HELD_BY}${id}`, null);
	}

	#endHeldBefore(id: string): void {
		this.#heldBefore.delete(id);
		this.deps.engine.leased.delete(id);
		this.#clearHeld(id);
		this.#unsentNowInFile(id);
	}

	#unsentNowInFile(id: string): void {
		const { db } = this.deps;
		const flag = `${UNSENT_IN_FILE}${id}`;
		if (!db.get(flag)) return;
		db.set(unsentKey(id), null);
		db.set(flag, null);
	}

	#isAlive(pid: number): boolean {
		return this.deps.alive?.(pid) ?? false;
	}

	#readHeld(): void {
		const { db, engine } = this.deps;
		const now = this.deps.now();
		const booted = this.deps.bootedAt?.(now) ?? -Infinity;
		for (const [key, value] of db.entries(HELD_BY)) {
			const id = key.slice(HELD_BY.length);
			const [pid = 0, since = 0, at = 0] = value.split(' ').map(Number);
			const op = value.split(' ')[3];
			const lastOpId = op ? decodeURIComponent(op) : null;
			if (pid > 0 && at >= booted && this.#isAlive(pid) && db.node(id)?.state === 'live') {
				const began = since > 0 && since <= now ? since : now;
				engine.leased.add(id);
				this.#heldBefore.set(id, { pid, since: began, lastOpId });
				this.#markHeld(id, pid, began, at, lastOpId);
				this.#count('heldFromBefore');
			} else {
				db.set(key, null);
				this.#unsentNowInFile(id);
			}
		}
	}

	#onRename(from: string, to: string): void {
		const now = this.deps.now();
		if (!this.#hold || now > this.#hold.until) {
			this.#hold = { paths: new Map(this.#paths().pathOf), until: 0 };
		}
		this.#hold.until = now + pluginLimits.renameHoldMs;
		this.#renames.push({ from, to });
		this.#index = null;
		for (const waiting of this.#noPageYet.values()) {
			for (const [id, path] of waiting) {
				if (path === from || path.startsWith(`${from}/`))
					waiting.set(id, to + path.slice(from.length));
			}
		}
		for (const page of this.pages.values()) {
			if (page.path === from || page.path.startsWith(`${from}/`)) {
				page.path = to + page.path.slice(from.length);
			}
		}
		this.#count('renames');
		if (this.#fixTimer) clearTimeout(this.#fixTimer);
		// Whatever Obsidian's own rewrite missed is put right after a moment.
		this.#fixTimer = setTimeout(() => {
			this.#fixTimer = null;
			for (const page of this.pages.values()) {
				if (!page.held || page.stopped) continue;
				const fixed = page.held.normalise();
				if (fixed) this.#sendRemote(page, fixed);
			}
		}, pluginLimits.renameFixMs);
		this.deps.pokeDisk();
	}

	async renameOpen(from: string, to: string): Promise<boolean> {
		const page = [...this.pages.values()].find(
			(item) => item.lease && (item.path === from || item.path.startsWith(`${from}/`))
		);
		if (!page?.lease || page.lease.conn.socket.destroyed) return false;
		const reqId = Math.random().toString(36).slice(2);
		const conn = page.lease.conn;
		const done = new Promise<string | null>((resolve) => {
			const timer = setTimeout(() => resolve('no answer'), 5_000);
			this.#asks.set(reqId, (error) => {
				clearTimeout(timer);
				resolve(error);
			});
		});
		this.#send(conn, { t: 'do-rename', reqId, oldPath: from, newPath: to });
		const error = await done;
		this.#asks.delete(reqId);
		if (error) this.deps.log('plugin_rename_failed', { error });
		return error === null;
	}

	#cursor(conn: Conn, m: Extract<PluginMessage, { t: 'cursor' }>): void {
		const page = this.#pageOf(conn, m.id);
		if (!page?.held || !page.live || page.stopped || m.rev !== page.held.rev) return;
		if (!m.selection) {
			page.live.setCursor(null);
			return;
		}
		const held = page.held;
		const move = placeMover(held.disk, held.cloud);
		const ytext = page.live.ytext;
		const place = (offset: number) =>
			Y.encodeRelativePosition(
				Y.createRelativePositionFromTypeIndex(ytext, Math.min(move(offset), ytext.length))
			);
		page.live.setCursor({ anchor: place(m.selection.anchor), head: place(m.selection.head) });
	}

	#cursorsSoon(page: Page): void {
		if (page.cursorTimer) return;
		const wait = Math.max(0, page.lastCursorsAt + pluginLimits.cursorEveryMs / 4 - this.deps.now());
		page.cursorTimer = setTimeout(() => {
			page.cursorTimer = null;
			page.lastCursorsAt = this.deps.now();
			this.#sendCursors(page);
		}, wait);
	}

	#sendCursors(page: Page): void {
		const { held, live, lease } = page;
		if (!held || !live || !lease || page.stopped) return;
		const move = placeMover(held.cloud, held.disk);
		const at = (place: Uint8Array): number | null => {
			const found = Y.createAbsolutePositionFromRelativePosition(
				Y.decodeRelativePosition(place),
				live.ydoc
			);
			return found ? Math.min(move(found.index), held.disk.length) : null;
		};
		const cursors = live.cursors().flatMap((cursor) => {
			const anchor = at(cursor.anchor);
			const head = at(cursor.head);
			if (anchor === null || head === null) return [];
			return [{ anchor, head, name: cursor.name, colour: cursor.colour, typing: cursor.typing }];
		});
		this.#send(lease.conn, { t: 'cursors', id: lease.id, rev: held.rev, cursors });
	}

	#askPage(conn: Conn, reqId: string, path: string): void {
		const key = nameKey(path);
		// A page with pages inside it and no text of its own is only a folder.
		const isFolderHere = (each: NodeRow) =>
			each.kind === 'note' &&
			each.state === 'live' &&
			each.dirPath !== null &&
			nameKey(each.dirPath) === key;
		const node = this.#nodeAt(path) ?? this.deps.db.nodes().find(isFolderHere);
		this.#send(conn, {
			t: 'page',
			reqId,
			page: node ? { id: node.id, link: this.#webLink(node.id), level: node.level } : null
		});
	}

	async #askSharing(conn: Conn, reqId: string, path: string): Promise<void> {
		let header: NoteHeader = { label: null, public: false };
		try {
			header = await this.sharing.headerFor(this.#nodeAt(path));
		} catch (error) {
			this.deps.log('plugin_sharing_failed', { error: String(error) });
		}
		this.#send(conn, {
			t: 'sharing',
			reqId,
			label: header.label,
			...(header.public ? { public: true } : {})
		});
	}

	feedNamed(workspace: string, entries: { id: string; tree?: boolean }[]): void {
		this.sharing.feedNamed(workspace, entries);
	}

	workspaceChanged(workspace: string): void {
		this.sharing.dropWorkspace(workspace);
	}

	async #movePages(conn: Conn, m: Extract<PluginMessage, { t: 'move-pages' }>): Promise<void> {
		let done: PluginMoved;
		try {
			done = await this.deps.movePages(m.pages.map(String), String(m.parent), m.yes ?? null);
		} catch (error) {
			this.deps.log('plugin_move_failed', { error: String(error) });
			done = { isMoved: false, text: "Couldn't do that. Try again." };
		}
		this.#send(conn, { t: 'pages-moved', reqId: m.reqId, ...done });
		this.#lastStatus = '';
		this.#pushStatus();
	}

	async #deletePages(conn: Conn, m: Extract<PluginMessage, { t: 'delete-pages' }>): Promise<void> {
		let done: PluginDeleted;
		try {
			done = await this.deps.deletePages(m.pages.map(String), (m.inside ?? []).map(String));
		} catch (error) {
			this.deps.log('plugin_delete_failed', { error: String(error) });
			done = { isDeleted: false, text: "Couldn't do that. Try again." };
		}
		this.#send(conn, { t: 'pages-deleted', reqId: m.reqId, ...done });
		this.#lastStatus = '';
		this.#pushStatus();
	}

	async #answer(conn: Conn, reqId: string, notice: number, choice: NoticeChoice): Promise<void> {
		const page = this.deps.db.notice(notice)?.page ?? null;
		let said: string | { text: string; quiet: boolean };
		try {
			said = await this.deps.answer(notice, choice);
		} catch (error) {
			this.deps.log('plugin_answer_failed', { error: String(error) });
			said = "Couldn't do that. Try again.";
		}
		if (page && !this.deps.db.node(page)?.stopped) this.resume(page);
		const { text, quiet } = typeof said === 'string' ? { text: said, quiet: false } : said;
		this.#send(conn, { t: 'answered', reqId, text, ...(quiet ? { quiet: true } : {}) });
		this.#lastStatus = '';
		this.#pushStatus();
	}

	status(paused = true): PluginStatus {
		const pages: PluginPage[] = [...this.pages.values()]
			.filter((page) => page.lease || page.awaiting)
			.map((page) => {
				const until = paused ? (page.live?.restsUntil() ?? null) : null;
				return {
					path: page.path,
					mode: this.#modeOf(page, paused),
					people: page.people,
					unsent: page.live?.unsentCount() ?? 0,
					...(until !== null ? { until } : {})
				};
			});
		return { ...this.deps.status(), pages };
	}

	#modeOf(page: Page, paused: boolean): PluginPage['mode'] {
		const status = page.live?.status();
		if (page.stopped) return 'stopped';
		if (page.readOnly) return 'read-only';
		if (status === 'live') return 'live';
		if (status === 'resting') return paused ? 'paused' : 'alone';
		if (status === 'alone') return 'alone';
		if (status === 'stuck' && page.held && paused) return 'paused';
		return page.held ? 'files' : 'waiting';
	}

	#pushStatus(): void {
		if (!this.connected) return;
		const status = this.status();
		const text = JSON.stringify(status);
		if (text === this.#lastStatus) return;
		this.#lastStatus = text;
		let before: PluginStatus | null = null;
		for (const conn of this.socket.conns) {
			if (!conn.welcomed) continue;
			const shown = conn.shows?.has('paused') ? status : (before ??= this.status(false));
			this.#send(conn, { t: 'status', status: shown });
		}
	}

	statusChanged(): void {
		this.#lastStatus = '';
	}
}
