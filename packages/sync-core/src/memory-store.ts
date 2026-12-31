import { toBase64 } from './bytes.ts';
import {
	ASK_KINDS,
	nodeFields,
	type NodeRow,
	type TreeRow,
	CHILD_ORDER,
	type NodeState,
	type NoticeRow,
	type SyncStore,
	type WorkspaceRow
} from './store.ts';

export interface StoreFiles {
	readJournal(): Promise<string | null>;
	appendJournal(text: string): Promise<void>;
	readCopy(): Promise<string | null>;
	writeCopy(text: string): Promise<void>;
	clear?(): Promise<void>;
	removeCopies?(): Promise<void>;
	copyInPlace?(): Promise<boolean>;
	copyChecked?(): void;
}

export interface StoreOwner {
	vault: string;
	install: string;
}

type Table = 'kv' | 'ws' | 'node' | 'notice' | 'local' | 'saves' | 'fights' | 'own' | 'start';
type Change = [table: Table, key: string, row: unknown];

interface LocalRow {
	path: string;
	reason: string;
	at: number;
}
interface StartRow {
	id: number;
	at: number;
	clean: number;
}
type SaveRow = { at: number; size: number; hash: string };
type TimedHash = { at: number; hash: string };

interface Copy {
	version: 1;
	owner: StoreOwner;
	generation?: number;
	kv: [string, string][];
	ws: WorkspaceRow[];
	node: NodeRow[];
	notice: NoticeRow[];
	local: LocalRow[];
	saves: [string, SaveRow[]][];
	fights: [string, TimedHash[]][];
	own: [string, TimedHash[]][];
	start: StartRow[];
}

const newNode = (): Omit<NodeRow, 'id'> => ({
	workspace: '',
	kind: 'note',
	parent: null,
	shared: 0,
	title: '',
	level: 'view',
	version: 0,
	childrenVersion: null,
	count: 0,
	folder: 0,
	fileGen: null,
	fileSize: null,
	fileType: null,
	state: 'live',
	name: null,
	suffix: 1,
	dirPath: null,
	filePath: null,
	cloudText: null,
	cloudHash: null,
	baseText: null,
	diskHash: null,
	links: null,
	ino: null,
	size: null,
	mtimeMs: null,
	dirIno: null,
	stopped: 0
});

const newWorkspace = (): Omit<WorkspaceRow, 'id'> => ({
	name: '',
	slug: '',
	role: 'member',
	folder: null,
	cursor: null,
	walked: 0,
	privateId: null,
	feedKey: null,
	state: 'live'
});

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function nodeOf(row: Record<string, unknown>): NodeRow {
	const out: Record<string, unknown> = {};
	for (const field of nodeFields) out[field] = row[field] ?? null;
	return out as unknown as NodeRow;
}

export class MemoryStore implements SyncStore {
	readonly #kv = new Map<string, string>();
	readonly #ws = new Map<string, WorkspaceRow>();
	readonly #nodes = new Map<string, NodeRow>();
	readonly #byParent = new Map<string, Set<string>>();
	readonly #notices = new Map<number, NoticeRow>();
	readonly #noticeByKey = new Map<string, number>();
	readonly #local = new Map<string, LocalRow>();
	readonly #saves = new Map<string, SaveRow[]>();
	readonly #fights = new Map<string, TimedHash[]>();
	readonly #own = new Map<string, TimedHash[]>();
	readonly #starts = new Map<number, StartRow>();
	#nextNotice = 1;
	#writes = 0;

	#pending: Change[] = [];
	#undo: Map<string, Change> | null = null;
	#txChanges: Change[] | null = null;
	#nodesBefore: [string, NodeRow][] | null = null;

	get(key: string): string | null {
		return this.#kv.get(key) ?? null;
	}

	set(key: string, value: string | null): void {
		this.#change(['kv', key, value]);
	}

	entries(prefix: string): [string, string][] {
		return [...this.#kv.entries()]
			.filter(([key]) => key.startsWith(prefix))
			.sort(([a], [b]) => byCode(a, b));
	}

	keys(prefix: string): string[] {
		return this.entries(prefix).map(([key]) => key);
	}

	workspaces(): WorkspaceRow[] {
		return [...this.#ws.values()]
			.map((row) => ({ ...row }))
			.sort((a, b) => byCode(a.name, b.name) || byCode(a.id, b.id));
	}

	workspace(id: string): WorkspaceRow | null {
		const row = this.#ws.get(id);
		return row ? { ...row } : null;
	}

	putWorkspace(row: Partial<WorkspaceRow> & Pick<WorkspaceRow, 'id'>): void {
		const merged = { ...newWorkspace(), ...this.#ws.get(row.id), ...row } as WorkspaceRow;
		this.#change(['ws', row.id, merged]);
	}

	node(id: string): NodeRow | null {
		const row = this.#nodes.get(id);
		return row ? { ...row } : null;
	}

	nodes(workspace?: string): NodeRow[] {
		const all = [...this.#nodes.values()];
		return (workspace ? all.filter((row) => row.workspace === workspace) : all).map((row) => ({
			...row
		}));
	}

	paths(): Pick<NodeRow, 'id' | 'kind' | 'filePath' | 'dirPath'>[] {
		return [...this.#nodes.values()]
			.filter((row) => row.state === 'live')
			.map(({ id, kind, filePath, dirPath }) => ({ id, kind, filePath, dirPath }));
	}

	tree(): TreeRow[] {
		return [...this.#nodes.values()]
			.filter((row) => row.state === 'live')
			.map(({ id, workspace, kind, parent, shared, title, level, filePath, dirPath }) => ({
				id,
				workspace,
				kind,
				parent,
				shared,
				title,
				level,
				filePath,
				dirPath
			}));
	}

	writes(): number {
		return this.#writes;
	}

	children(parent: string): NodeRow[] {
		const ids = this.#byParent.get(parent);
		if (!ids) return [];
		return [...this.#nodes.values()].filter((row) => ids.has(row.id)).map((row) => ({ ...row }));
	}

	putNode(row: Partial<NodeRow> & Pick<NodeRow, 'id'>): NodeRow {
		const held = this.#nodes.get(row.id);
		const merged = nodeOf({ ...newNode(), ...held, ...row });
		// A level that is read again puts each of its pages, and most are as they were.
		if (!held || nodeFields.some((field) => held[field] !== merged[field])) {
			this.#change(['node', row.id, merged]);
		}
		return { ...merged };
	}

	removeNode(id: string): void {
		this.#change(['node', id, null]);
		this.set(`unsent:${id}`, null);
		this.set(`deleteDue:${id}`, null);
		this.set(CHILD_ORDER + id, null);
	}

	below(id: string): NodeRow[] {
		const found: NodeRow[] = [];
		const queue = [id];
		const seen = new Set(queue);
		for (let at = 0; at < queue.length && found.length < 200_000; at++) {
			for (const child of this.children(queue[at]!)) {
				if (seen.has(child.id)) continue;
				seen.add(child.id);
				found.push(child);
				queue.push(child.id);
			}
		}
		return found;
	}

	countNodes(state: NodeState = 'live'): number {
		let count = 0;
		for (const row of this.#nodes.values()) {
			if (row.state === state && (row.kind === 'note' || row.kind === 'file')) count++;
		}
		return count;
	}

	addNotice(notice: Omit<NoticeRow, 'id' | 'open' | 'sent'>): NoticeRow {
		if (notice.key) {
			const id = this.#noticeByKey.get(notice.key);
			const held = id === undefined ? undefined : this.#notices.get(id);
			if (held) {
				if (!held.open) {
					this.#change([
						'notice',
						String(held.id),
						{ ...held, open: 1, sent: 0, at: notice.at, detail: notice.detail }
					]);
				}
				return this.notice(held.id)!;
			}
		}
		const id = this.#nextNotice;
		const row: NoticeRow = {
			id,
			kind: notice.kind,
			page: notice.page,
			parent: notice.parent,
			name: notice.name,
			detail: notice.detail,
			at: notice.at,
			open: 1,
			sent: 0,
			key: notice.key
		};
		this.#change(['notice', String(id), row]);
		return { ...row };
	}

	notice(id: number): NoticeRow | null {
		const row = this.#notices.get(id);
		return row ? { ...row } : null;
	}

	asks(): number {
		return this.notices().filter(
			(notice) => ASK_KINDS.includes(notice.kind) && notice.kind !== 'stopped'
		).length;
	}

	notices(open = true): NoticeRow[] {
		return [...this.#notices.values()]
			.filter((row) => row.open === (open ? 1 : 0))
			.sort((a, b) => a.id - b.id)
			.map((row) => ({ ...row }));
	}

	unsentNotices(): NoticeRow[] {
		return this.notices()
			.filter((row) => row.sent === 0)
			.slice(0, 50);
	}

	closeNotice(key: string): void {
		const id = this.#noticeByKey.get(key);
		const held = id === undefined ? undefined : this.#notices.get(id);
		if (held?.open === 1) this.#change(['notice', String(held.id), { ...held, open: 0 }]);
	}

	markNotice(id: number, fields: { open?: number; sent?: number; detail?: string }): void {
		const held = this.#notices.get(id);
		if (!held) return;
		this.#change([
			'notice',
			String(id),
			{
				...held,
				...(fields.open !== undefined ? { open: fields.open } : {}),
				...(fields.sent !== undefined ? { sent: fields.sent } : {}),
				...(fields.detail !== undefined ? { detail: fields.detail } : {})
			}
		]);
	}

	keepLocal(path: string, reason: string, at: number): boolean {
		if (this.#local.get(path)?.reason === reason) return false;
		this.#change(['local', path, { path, reason, at }]);
		return true;
	}

	localReason(path: string): string | null {
		return this.#local.get(path)?.reason ?? null;
	}

	moveLocalUnder(from: string, to: string): void {
		for (const row of [...this.#local.values()]) {
			if (row.path !== from && !row.path.startsWith(`${from}/`)) continue;
			const moved = to + row.path.slice(from.length);
			this.#change(['local', row.path, null]);
			this.#change(['local', moved, { ...row, path: moved }]);
		}
	}

	localWith(reason: string): string[] {
		return [...this.#local.values()]
			.filter((row) => row.reason === reason)
			.map((row) => row.path)
			.sort(byCode);
	}

	forgetLocal(path: string): void {
		if (this.#local.has(path)) this.#change(['local', path, null]);
	}

	localFiles(): { path: string; reason: string; at: number }[] {
		return [...this.#local.values()]
			.sort((a, b) => byCode(a.path, b.path))
			.map((row) => ({ ...row }));
	}

	noteSave(page: string, at: number, size: number, hash: string, windowMs: number): void {
		this.#keepTimed('saves', this.#saves, page, at - windowMs, { at, size, hash });
	}

	recentSaves(page: string, since: number): { at: number; size: number; hash: string }[] {
		return (this.#saves.get(page) ?? [])
			.filter((row) => row.at >= since)
			.map((row) => ({ ...row }));
	}

	noteFight(page: string, at: number, hash: string, windowMs: number): void {
		this.#keepTimed('fights', this.#fights, page, at - windowMs, { at, hash });
	}

	recentFights(page: string, since: number): { at: number; hash: string }[] {
		return (this.#fights.get(page) ?? [])
			.filter((row) => row.at >= since)
			.map((row) => ({ ...row }));
	}

	noteOwnText(page: string, at: number, hash: string, windowMs: number): void {
		this.#keepTimed('own', this.#own, page, at - windowMs, { at, hash });
	}

	ownTexts(page: string, since: number): Set<string> {
		return new Set(
			(this.#own.get(page) ?? []).filter((row) => row.at >= since).map((row) => row.hash)
		);
	}

	#keepTimed<T extends { at: number }>(
		table: 'saves' | 'fights' | 'own',
		map: Map<string, T[]>,
		page: string,
		before: number,
		row: T
	): void {
		for (const [held, rows] of [...map.entries()]) {
			if (held === page || rows.every((each) => each.at >= before)) continue;
			this.#change([table, held, rows.filter((each) => each.at >= before)]);
		}
		const kept = (map.get(page) ?? []).filter((held) => held.at >= before);
		kept.push(row);
		kept.sort((a, b) => a.at - b.at);
		this.#change([table, page, kept]);
	}

	recordStart(at: number): number {
		let id = 1;
		for (const held of this.#starts.keys()) id = Math.max(id, held + 1);
		this.#change(['start', String(id), { id, at, clean: 0 }]);
		return id;
	}

	recordCleanStop(id: number): void {
		const held = this.#starts.get(id);
		if (held) this.#change(['start', String(id), { ...held, clean: 1 }]);
	}

	forgetStarts(): void {
		for (const id of [...this.#starts.keys()]) this.#change(['start', String(id), null]);
	}

	crashesSince(since: number, current: number): number {
		let count = 0;
		for (const row of [...this.#starts.values()]) {
			if (row.at >= since && row.clean === 0 && row.id !== current) count++;
			if (row.at < since - 86_400_000) this.#change(['start', String(row.id), null]);
		}
		return count;
	}

	inTransaction<T>(work: () => T): T {
		if (this.#undo) return work();
		this.#undo = new Map();
		this.#txChanges = [];
		try {
			const result = work();
			this.#pending.push(...this.#txChanges);
			return result;
		} catch (error) {
			for (const change of [...this.#undo.values()].reverse()) this.#apply(change);
			if (this.#nodesBefore) {
				this.#nodes.clear();
				this.#byParent.clear();
				for (const [id, row] of this.#nodesBefore) this.#apply(['node', id, row]);
			}
			throw error;
		} finally {
			this.#undo = null;
			this.#txChanges = null;
			this.#nodesBefore = null;
		}
	}

	close(): void {}

	#change(change: Change): void {
		this.#writes++;
		if (this.#undo) {
			if (change[0] === 'node' && !this.#nodesBefore) this.#nodesBefore = [...this.#nodes];
			const at = `${change[0]}\u0000${change[1]}`;
			if (!this.#undo.has(at)) this.#undo.set(at, [change[0], change[1], this.#rowOf(change)]);
			this.#txChanges!.push(change);
		} else this.#pending.push(change);
		this.#apply(change);
	}

	#rowOf([table, key]: Change): unknown {
		switch (table) {
			case 'kv':
				return this.#kv.get(key) ?? null;
			case 'ws':
				return this.#ws.get(key) ?? null;
			case 'node':
				return this.#nodes.get(key) ?? null;
			case 'notice':
				return this.#notices.get(Number(key)) ?? null;
			case 'local':
				return this.#local.get(key) ?? null;
			case 'saves':
				return this.#saves.get(key) ?? null;
			case 'fights':
				return this.#fights.get(key) ?? null;
			case 'own':
				return this.#own.get(key) ?? null;
			case 'start':
				return this.#starts.get(Number(key)) ?? null;
		}
	}

	#apply([table, key, row]: Change): void {
		switch (table) {
			case 'kv':
				if (row === null) this.#kv.delete(key);
				else this.#kv.set(key, row as string);
				return;
			case 'ws':
				if (row === null) this.#ws.delete(key);
				else this.#ws.set(key, { ...(row as WorkspaceRow) });
				return;
			case 'node': {
				const held = this.#nodes.get(key);
				if (held?.parent) this.#byParent.get(held.parent)?.delete(key);
				this.#nodes.delete(key);
				if (row === null) return;
				const node = nodeOf(row as Record<string, unknown>);
				this.#nodes.set(key, node);
				if (node.parent) {
					let ids = this.#byParent.get(node.parent);
					if (!ids) this.#byParent.set(node.parent, (ids = new Set()));
					ids.add(key);
				}
				return;
			}
			case 'notice': {
				const id = Number(key);
				const held = this.#notices.get(id);
				if (held?.key) this.#noticeByKey.delete(held.key);
				if (row === null) {
					this.#notices.delete(id);
					return;
				}
				const notice = { ...(row as NoticeRow) };
				this.#notices.set(id, notice);
				if (notice.key) this.#noticeByKey.set(notice.key, id);
				this.#nextNotice = Math.max(this.#nextNotice, id + 1);
				return;
			}
			case 'local':
				if (row === null) this.#local.delete(key);
				else this.#local.set(key, { ...(row as LocalRow) });
				return;
			case 'saves':
			case 'fights':
			case 'own': {
				const map = table === 'saves' ? this.#saves : table === 'fights' ? this.#fights : this.#own;
				if (row === null || (row as unknown[]).length === 0) map.delete(key);
				else map.set(key, (row as TimedHash[]).map((each) => ({ ...each })) as never);
				return;
			}
			case 'start': {
				const id = Number(key);
				if (row === null) this.#starts.delete(id);
				else this.#starts.set(id, { ...(row as StartRow) });
				return;
			}
		}
	}

	get unwritten(): boolean {
		return this.#pending.length > 0;
	}

	takePending(): Change[] {
		const taken = this.#pending;
		this.#pending = [];
		return taken;
	}

	returnPending(changes: Change[]): void {
		this.#pending = [...changes, ...this.#pending];
	}

	copyFor(owner: StoreOwner): Copy {
		return {
			version: 1,
			owner,
			kv: [...this.#kv.entries()],
			ws: [...this.#ws.values()],
			node: [...this.#nodes.values()],
			notice: [...this.#notices.values()],
			local: [...this.#local.values()],
			saves: [...this.#saves.entries()],
			fights: [...this.#fights.entries()],
			own: [...this.#own.entries()],
			start: [...this.#starts.values()]
		};
	}

	static from(copy: Copy | null, changes: Change[]): MemoryStore {
		const store = new MemoryStore();
		if (copy) {
			for (const [key, value] of copy.kv) store.#apply(['kv', key, value]);
			for (const row of copy.ws) store.#apply(['ws', row.id, row]);
			for (const row of copy.node) store.#apply(['node', row.id, row]);
			for (const row of copy.notice) store.#apply(['notice', String(row.id), row]);
			for (const row of copy.local) store.#apply(['local', row.path, row]);
			for (const [page, rows] of copy.saves) store.#apply(['saves', page, rows]);
			for (const [page, rows] of copy.fights) store.#apply(['fights', page, rows]);
			for (const [page, rows] of copy.own) store.#apply(['own', page, rows]);
			for (const row of copy.start) store.#apply(['start', String(row.id), row]);
		}
		for (const change of changes) store.#apply(change);
		return store;
	}
}

// Saved sync records are signed with a key kept on this device, so records copied in from elsewhere are never used.
const encoder = new TextEncoder();

export async function signingKey(secret: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'raw',
		secret as Uint8Array<ArrayBuffer>,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

export const newSigningSecret = (): string => toBase64(crypto.getRandomValues(new Uint8Array(32)));

async function signed(key: CryptoKey, text: string): Promise<string> {
	const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
	return `${toBase64(signature)} ${text}`;
}

async function checked(key: CryptoKey, line: string): Promise<string | null> {
	const space = line.indexOf(' ');
	if (space < 0) return null;
	const text = line.slice(space + 1);
	let signature: Uint8Array;
	try {
		signature = Uint8Array.from(atob(line.slice(0, space)), (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
	const good = await crypto.subtle.verify(
		'HMAC',
		key,
		signature as Uint8Array<ArrayBuffer>,
		encoder.encode(text)
	);
	return good ? text : null;
}

const LOST_LINE = '\nlost\n';

const JOURNAL_MOST_SIZE = 4_194_304;

export class JournalledStore {
	readonly store: MemoryStore;
	readonly #files: StoreFiles;
	readonly #key: CryptoKey;
	readonly #owner: StoreOwner;
	#journalLines: number;
	#journalSize: number;
	#generation: number;
	#writing: Promise<void> = Promise.resolve();
	#copyNext = false;
	#ended = false;

	private constructor(
		store: MemoryStore,
		files: StoreFiles,
		key: CryptoKey,
		owner: StoreOwner,
		lines: number,
		size: number,
		generation: number
	) {
		this.store = store;
		this.#files = files;
		this.#key = key;
		this.#owner = owner;
		this.#journalLines = lines;
		this.#journalSize = size;
		this.#generation = generation;
	}

	static async open(
		files: StoreFiles,
		key: CryptoKey,
		owner: StoreOwner
	): Promise<JournalledStore | 'lost'> {
		let copy: Copy | null = null;
		let firstCopyCut = false;
		const copyText = await files.readCopy();
		if (copyText !== null) {
			const text = await checked(key, copyText.trimEnd());
			if (text !== null) {
				copy = JSON.parse(text) as Copy;
				if (copy.version !== 1 || copy.owner?.vault !== owner.vault) return 'lost';
				if (copy.owner.install !== owner.install) return 'lost';
				files.copyChecked?.();
			} else {
				if (!files.copyInPlace || (await files.copyInPlace())) return 'lost';
				firstCopyCut = true;
			}
		}
		const generation = copy?.generation ?? 0;
		const changes: Change[] = [];
		const journal = (await files.readJournal()) ?? '';
		const lines = journal.split('\n');
		const whole = lines.slice(0, -1);
		for (const line of whole) {
			if (!line) continue;
			const text = await checked(key, line);
			if (text === null) return 'lost';
			const entry = JSON.parse(text) as { owner: StoreOwner; after?: number; changes: Change[] };
			if (entry.owner?.vault !== owner.vault || entry.owner.install !== owner.install) {
				return 'lost';
			}
			if (entry.after !== undefined && entry.after > generation) return 'lost';
			if (firstCopyCut && entry.after !== 0) return 'lost';
			if (entry.after !== undefined && entry.after < generation) continue;
			changes.push(...entry.changes);
		}
		if (firstCopyCut && !whole.some(Boolean)) return 'lost';
		const opened = new JournalledStore(
			MemoryStore.from(copy, changes),
			files,
			key,
			owner,
			whole.length,
			journal.length,
			generation
		);
		if (lines.at(-1) !== '') await opened.#writeCopy();
		return opened;
	}

	static fresh(files: StoreFiles, key: CryptoKey, owner: StoreOwner): JournalledStore {
		return new JournalledStore(new MemoryStore(), files, key, owner, 0, 0, 0);
	}

	flush(copyEvery = 2_000): Promise<void> {
		const run = this.#writing.then(async () => {
			await this.#flushNow();
			if (this.#journalLines >= copyEvery || this.#journalSize >= JOURNAL_MOST_SIZE) {
				await this.#writeCopy();
			}
		});
		this.#writing = run.catch(() => undefined);
		return run;
	}

	async #writeCopy(): Promise<void> {
		const generation = this.#generation + 1;
		const copy: Copy = { ...this.store.copyFor(this.#owner), generation };
		const text = await signed(this.#key, JSON.stringify(copy));
		this.#mayWrite();
		this.#copyNext = true;
		await this.#files.writeCopy(`${text}\n`);
		this.#copyNext = false;
		this.#generation = generation;
		this.#journalLines = 0;
		this.#journalSize = 0;
	}

	end(): Promise<void> {
		this.#ended = true;
		return this.#writing;
	}

	#mayWrite(): void {
		if (this.#ended) throw new Error('These records are no longer kept.');
	}

	copy(): Promise<void> {
		const run = this.#writing.then(async () => {
			await this.#flushNow();
			await this.#writeCopy();
		});
		this.#writing = run.catch(() => undefined);
		return run;
	}

	startOver(): Promise<void> {
		const run = this.#writing.then(async () => {
			await this.#files.appendJournal(LOST_LINE);
			await this.#files.removeCopies?.();
			await this.#copyPending();
		});
		this.#writing = run.catch(() => undefined);
		return run;
	}

	async #copyPending(): Promise<void> {
		const changes = this.store.takePending();
		try {
			await this.#writeCopy();
		} catch (error) {
			this.store.returnPending(changes);
			throw error;
		}
	}

	async #flushNow(): Promise<void> {
		if (!this.store.unwritten) return;
		if (this.#copyNext) return this.#copyPending();
		const changes = this.store.takePending();
		try {
			const line = await signed(
				this.#key,
				JSON.stringify({ owner: this.#owner, after: this.#generation, changes })
			);
			this.#mayWrite();
			this.#copyNext = true;
			await this.#files.appendJournal(`${line}\n`);
			this.#copyNext = false;
			this.#journalLines++;
			this.#journalSize += line.length + 1;
		} catch (error) {
			this.store.returnPending(changes);
			throw error;
		}
	}
}
