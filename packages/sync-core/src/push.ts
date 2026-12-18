// Sends changes made to files on disk up to Compound.
import {
	movedBackReasons,
	sharedLimits,
	syncLimits,
	type SaveResult,
	type StopReason,
	type TextSave
} from '@compound/client-contract';
import { toCloud } from '@compound/text/disk-links';
import { textHash } from '@compound/text/rows';
import {
	baseName,
	dirName,
	nameKey,
	splitExtension,
	suffixed,
	titleFromName
} from '@compound/text/safe-paths';
import {
	CAME_BACK,
	DELETE_SENT,
	DELETING,
	FROM_BEFORE,
	LEFT_BEHIND,
	PUT_BACK,
	stopDetail,
	stopReasonOf,
	type NodeRow,
	type NoticeRow
} from './store.ts';
import { hashText, REWRITE, type FileFacts, type Scan } from './disk.ts';
import { Trouble, type Engine } from './engine.ts';
import { GONE, SHARED } from './layout.ts';
import {
	forgetCreate,
	keepCreate,
	newCreateKey,
	waitingCreates,
	waitsHere,
	type WaitingCreate
} from './create-key.ts';
import { utf8Length } from './bytes.ts';
import { groupFrom, groupOf, pagesOf, type MovedBack } from './lines.ts';

type Entry = FileFacts & { dir: boolean };

const LEFT_BEHIND_FORGOTTEN_MS = 10 * 60_000;

const TOLD_KEPT = new Set(['not-uploaded', 'kept-on-mac']);

const identity = (entry: Entry): string => `${entry.dir ? 'd' : 'f'}${entry.ino}`;

interface Change {
	node: NodeRow;
	path: string;
	text: string;
	facts?: FileFacts;
}

const isNotePath = (path: string) => splitExtension(baseName(path)).ext.toLowerCase() === '.md';

const canEdit = (node: NodeRow) => node.level === 'edit' || node.level === 'full';

interface Move {
	node: NodeRow;
	part: 'file' | 'dir';
	to: string;
	from: string;
}

interface ReadyMove {
	move: Move;
	node: NodeRow;
	owner: NodeRow;
	from: string;
	renamed: boolean;
	title: string;
}

interface DeleteAsk {
	pages: { id: string; file: boolean; dir: boolean }[];
	count: number;
	was?: Record<string, [number | null, number | null, number | null, string | null]>;
}

type PutBackWhy = MovedBack;

interface PutBacks {
	why: PutBackWhy | null;
	from: string | null;
	pages: { id: string; title: string }[];
}

const INBOX_DONE = 'inboxDone:';
/** A missing file or folder whose delete is to be sent, kept through a restart. */
const DELETE_DUE = 'deleteDue:';

/** A new note or folder goes up as a page; a new file, or a file's new copy, as a file. */
type Sends = 'page' | 'file';

export interface Pushed {
	/** A file is held for a moment, so the folder is looked at again soon. */
	waiting: boolean;
	lookedMs: number;
	/** How long until what Compound was too busy to take can be sent again, or null for nothing. */
	againMs: number | null;
}

export class Pusher {
	readonly #engine: Engine;
	readonly #missingSince = new Map<string, number>();
	readonly #seen = new Set<string>();
	#beingWritten = new Set<string>();
	readonly #leftBehindMissing = new Map<string, number>();
	readonly #createMissing = new Map<string, number>();
	readonly #keptMissing = new Map<string, number>();
	readonly #comingBack = new Set<string>();
	#createPaths: Map<string, string> | null = null;
	#putBacks = 0;
	readonly #backs = new Map<string, PutBacks>();
	#grouping = 0;
	#newFolderAt = Number.NEGATIVE_INFINITY;
	/** Until when new notes and folders, and new or changed files, wait because Compound is busy. */
	readonly #busyUntil: Record<Sends, number> = { page: 0, file: 0 };

	/** On phones, a missing file counts as deleted only if Obsidian reported it; others are put back. */
	readonly #confirmsDelete: ((path: string) => boolean) | null;
	readonly #holdsMissing: ((path: string) => boolean) | null;
	readonly #saveRecords: (() => Promise<void>) | null;

	constructor(
		engine: Engine,
		hooks: {
			confirmsDelete?: (path: string) => boolean;
			holdsMissing?: (path: string) => boolean;
			saveRecords?: () => Promise<void>;
		} = {}
	) {
		this.#engine = engine;
		this.#confirmsDelete = hooks.confirmsDelete ?? null;
		this.#holdsMissing = hooks.holdsMissing ?? null;
		this.#saveRecords = hooks.saveRecords ?? null;
		const { db } = engine.deps;
		for (const key of db.keys(DELETE_DUE)) {
			const id = key.slice(DELETE_DUE.length);
			engine.holding.add(id);
			for (const node of db.below(id)) engine.holding.add(node.id);
		}
	}

	get #deps() {
		return this.#engine.deps;
	}

	startAgain(): void {
		this.#seen.clear();
		this.#missingSince.clear();
	}

	async push(options: { skipBeingWritten?: boolean; clock?: () => number } = {}): Promise<Pushed> {
		return this.grouped(() => this.#look(options));
	}

	async grouped<T>(work: () => Promise<T>): Promise<T> {
		this.#grouping++;
		try {
			return await work();
		} finally {
			this.#grouping--;
			if (this.#grouping === 0) this.#tellPutBacks();
		}
	}

	async #look(options: { skipBeingWritten?: boolean; clock?: () => number }): Promise<Pushed> {
		const { db, disk, now } = this.#deps;
		const clock = options.clock ?? (() => performance.now());
		const lookFrom = clock();
		const scan = await disk.scan();
		if (scan.truncated) {
			db.addNotice({
				kind: 'too-many',
				page: null,
				parent: null,
				name: null,
				detail: null,
				at: now(),
				key: 'too-many'
			});
		} else db.closeNotice('too-many');
		const keyed = new Map([...scan].map(([path, entry]) => [nameKey(path), { path, entry }]));
		for (const key of keyed.keys()) this.#seen.add(key);
		if (!scan.truncated) this.#forgetPutBacks(keyed);
		const nodes = db
			.nodes()
			.filter((node) => node.state === 'live' || node.filePath || node.dirPath);
		const owners = new Map<string, NodeRow>();
		const known = new Set<string>();
		for (const node of nodes) {
			if (node.dirPath) {
				known.add(nameKey(node.dirPath));
				if (node.state === 'live') owners.set(nameKey(node.dirPath), node);
			}
			if (node.filePath) known.add(nameKey(node.filePath));
		}
		const workspaceFolders = new Map(
			db
				.workspaces()
				.filter((workspace) => workspace.folder)
				.map((workspace) => [nameKey(workspace.folder!), workspace])
		);

		const changed: Change[] = [];
		const changedFiles: {
			node: NodeRow;
			path: string;
			bytes: Uint8Array;
			facts: FileFacts;
		}[] = [];
		const missing: { node: NodeRow; part: 'file' | 'dir'; path: string }[] = [];
		const leased = this.#engine.leased;
		const beingWritten = new Set<string>();
		const held = new Set<Sends>();
		/** Changed files whose new copy waits without being read. */
		let copiesHeld = 0;
		for (const node of nodes) {
			if (node.diskHash !== REWRITE) this.#comingBack.delete(node.id);
			if (node.filePath) {
				const found = keyed.get(nameKey(node.filePath));
				if (!found || found.entry.dir) {
					missing.push({ node, part: 'file', path: node.filePath });
				} else if (leased.has(node.id)) {
					// Open in Obsidian: its changes sync live, so its saves aren't edits.
				} else if (
					found.entry.ino !== node.ino ||
					found.entry.size !== node.size ||
					found.entry.mtimeMs !== node.mtimeMs
				) {
					if (node.kind === 'file' && this.#isBusy('file')) {
						held.add('file');
						copiesHeld++;
						continue;
					}
					const bytes = await disk.read(found.path);
					const writing =
						options.skipBeingWritten === true &&
						node.kind === 'note' &&
						!this.#beingWritten.has(node.id) &&
						!sameFacts(found.entry, await disk.stat(found.path));
					const hash = hashText(bytes);
					const lateSave =
						!writing &&
						node.kind === 'note' &&
						hash !== node.diskHash &&
						this.#engine.isLateSave?.(node.id, new TextDecoder().decode(bytes));
					if (writing) {
						beingWritten.add(node.id);
					} else if (hash === node.diskHash) {
						db.putNode({ id: node.id, ...facts(found.entry) });
					} else if (lateSave) {
						// A save Obsidian made as it closed the note: Compound's text is written back over it.
						db.putNode({ id: node.id, ...facts(found.entry), diskHash: REWRITE });
					} else if (node.kind === 'note') {
						changed.push({
							node,
							path: found.path,
							text: new TextDecoder().decode(bytes),
							facts: facts(found.entry)
						});
					} else {
						changedFiles.push({ node, path: found.path, bytes, facts: facts(found.entry) });
					}
				}
			}
			if (node.dirPath && node.kind !== 'file') {
				const found = keyed.get(nameKey(node.dirPath));
				if (!found || !found.entry.dir) missing.push({ node, part: 'dir', path: node.dirPath });
			}
		}
		const lookedMs = clock() - lookFrom;
		const own = new Set<string>();
		for (const workspace of workspaceFolders.values()) {
			own.add(nameKey(workspace.folder!));
			own.add(nameKey(`${workspace.folder}/${SHARED}`));
			own.add(nameKey(`${workspace.folder}/${GONE}`));
		}
		const fresh = [...scan].filter(
			([path]) => !known.has(nameKey(path)) && !own.has(nameKey(path))
		);
		const leftBehind = new Set<string>();
		const marks = db.entries(LEFT_BEHIND);
		if (marks.length > 0) {
			const dirs = new Map<string, string>();
			for (const [path, entry] of scan) if (entry.dir) dirs.set(`${LEFT_BEHIND}${entry.ino}`, path);
			for (const [key, was] of marks) {
				const at = dirs.get(key);
				if (at === undefined) {
					const since = this.#leftBehindMissing.get(key) ?? now();
					this.#leftBehindMissing.set(key, since);
					if (!scan.truncated && now() - since >= LEFT_BEHIND_FORGOTTEN_MS) {
						db.set(key, null);
						this.#leftBehindMissing.delete(key);
					}
					continue;
				}
				this.#leftBehindMissing.delete(key);
				if (known.has(nameKey(at))) db.set(key, null);
				else {
					leftBehind.add(nameKey(at));
					if (at !== was) db.set(key, at);
				}
			}
		}

		const byIno = new Map<string, [string, Entry]>();
		for (const [path, entry] of fresh) byIno.set(identity(entry), [path, entry]);
		const moves: Move[] = [];
		const stillMissing: typeof missing = [];
		for (const item of missing) {
			const ino = item.part === 'dir' ? item.node.dirIno : item.node.ino;
			const match =
				ino !== null ? byIno.get(`${item.part === 'dir' ? 'd' : 'f'}${ino}`) : undefined;
			if (match) {
				moves.push({ node: item.node, part: item.part, to: match[0], from: item.path });
				byIno.delete(`${item.part === 'dir' ? 'd' : 'f'}${ino}`);
			} else stillMissing.push(item);
		}
		if (byIno.size > 0) {
			const missed = new Set(missing.map((item) => `${item.part}|${item.node.id}`));
			for (const node of nodes) {
				for (const part of ['dir', 'file'] as const) {
					const path = part === 'dir' ? node.dirPath : node.filePath;
					const ino = part === 'dir' ? node.dirIno : node.ino;
					if (!path || ino === null || missed.has(`${part}|${node.id}`)) continue;
					const id = `${part === 'dir' ? 'd' : 'f'}${ino}`;
					const match = byIno.get(id);
					if (!match) continue;
					const now = await disk.stat(path);
					if (now && now.dir === (part === 'dir')) continue;
					moves.push({ node, part, to: match[0], from: path });
					byIno.delete(id);
				}
			}
		}
		const sentDirs = new Set(moves.map((move) => nameKey(move.to)));
		const dirsMissing = stillMissing
			.filter((item) => item.part === 'dir')
			.sort((a, b) => a.path.length - b.path.length);
		for (const item of dirsMissing) {
			const places = new Set<string>();
			let notes = 0;
			for (const move of moves) {
				if (!nameKey(move.from).startsWith(`${nameKey(item.path)}/`)) continue;
				const depth = move.from.split('/').length - item.path.split('/').length;
				const to = move.to.split('/');
				const same = move.from
					.split('/')
					.slice(-depth)
					.every((part, at) => nameKey(part) === nameKey(to[to.length - depth + at] ?? ''));
				places.add(same && to.length > depth ? to.slice(0, -depth).join('/') : '');
				if (move.part === 'file') notes++;
			}
			const [to] = places;
			if (places.size !== 1 || !to || notes === 0) continue;
			const key = nameKey(to);
			const found = keyed.get(key);
			if (!found?.entry.dir || known.has(key) || own.has(key) || sentDirs.has(key)) continue;
			if (leftBehind.has(key) || db.localReason(found.path) !== null) continue;
			moves.push({ node: item.node, part: 'dir', to: found.path, from: item.path });
			byIno.delete(identity(found.entry));
			sentDirs.add(key);
			stillMissing.splice(stillMissing.indexOf(item), 1);
		}
		moves.push(...(await this.#lateArrivals(byIno, keyed)));
		const moved = new Set(moves.map((move) => move.to));
		const movedDirs = moves.filter((move) => move.part === 'dir');
		let newPaths = fresh.filter(
			([path]) =>
				!moved.has(path) &&
				!movedDirs.some((move) => path.startsWith(`${move.to}/`)) &&
				!leftBehind.has(nameKey(path)) &&
				db.localReason(path) === null
		);

		if (options.skipBeingWritten) this.#beingWritten = beingWritten;

		// A file gone for a moment is held, as some editors save by putting a new file in its place.
		let waiting =
			beingWritten.size > 0 ||
			fresh.some(
				([path]) =>
					!moved.has(path) &&
					movedDirs.some((move) => path.startsWith(`${move.to}/`)) &&
					!leftBehind.has(nameKey(path)) &&
					db.localReason(path) === null
			);
		const deletes: ((typeof missing)[number] & { since: number })[] = [];
		const unconfirmed: typeof missing = [];
		const time = now();
		if (this.#forgetKeptGone(keyed, scan, movedDirs, time)) waiting = true;
		const missingNow = new Set(stillMissing.map((item) => item.path));
		for (const path of [...this.#missingSince.keys()]) {
			if (!missingNow.has(path)) this.#missingSince.delete(path);
		}
		this.#engine.holding.clear();
		for (const [key] of db.entries(CAME_BACK)) {
			const node = db.node(key.slice(CAME_BACK.length));
			const there = (path: string | null) => path === null || keyed.has(nameKey(path));
			if (!node || (node.state === 'live' && there(node.filePath) && there(node.dirPath))) {
				db.set(key, null);
			}
		}
		// One that came back before its delete was sent isn't deleted, and starts its wait again if it
		// goes missing later.
		const gone = new Set(stillMissing.map((item) => item.node.id));
		for (const key of db.keys(DELETE_DUE)) {
			if (!gone.has(key.slice(DELETE_DUE.length))) db.set(key, null);
		}
		for (const item of stillMissing) {
			if (item.node.state !== 'live') continue;
			const deleting = db.get(DELETING + item.node.id);
			if (deleting !== null && time - Number(deleting) < syncLimits.deletingHoldMs) {
				this.#missingSince.delete(item.path);
				waiting = true;
				for (const node of [item.node, ...db.below(item.node.id)]) {
					this.#engine.holding.add(node.id);
				}
				continue;
			}
			if (db.get(CAME_BACK + item.node.id) !== null) {
				this.#putBackGone(item);
				continue;
			}
			const movedDir = movedDirs.find((move) => item.path.startsWith(`${move.from}/`));
			if (movedDir) {
				const now = movedDir.to + item.path.slice(movedDir.from.length);
				if (this.#confirmsDelete?.(now)) {
					waiting = true;
					for (const node of [item.node, ...db.below(item.node.id)]) {
						this.#engine.holding.add(node.id);
					}
				}
				continue;
			}
			if (
				item.part === 'file' &&
				item.node.diskHash === REWRITE &&
				this.#comingBack.has(item.node.id)
			) {
				continue;
			}
			if (leased.has(item.node.id)) {
				waiting = true;
				this.#engine.holding.add(item.node.id);
				continue;
			}
			const hold = () => {
				for (const node of [item.node, ...db.below(item.node.id)])
					this.#engine.holding.add(node.id);
			};
			if (
				this.#confirmsDelete &&
				!this.#confirmsDelete(item.path) &&
				!db.get(DELETE_DUE + item.node.id)
			) {
				if (item.part === 'file' && item.node.diskHash === REWRITE) continue;
				if (!this.#engine.caughtUp || scan.truncated || this.#holdsMissing?.(item.path)) {
					hold();
					continue;
				}
				const since = this.#missingSince.get(item.path) ?? time;
				this.#missingSince.set(item.path, since);
				if (time - since < syncLimits.safeSaveHoldMs) {
					hold();
					waiting = true;
				} else {
					this.#missingSince.delete(item.path);
					unconfirmed.push(item);
				}
				continue;
			}
			if (
				!this.#seen.has(nameKey(item.path)) &&
				!db.get(DELETE_DUE + item.node.id) &&
				!this.#confirmsDelete?.(item.path)
			) {
				this.#missingSince.delete(item.path);
				this.#putBackGone(item);
				continue;
			}
			const since = this.#missingSince.get(item.path) ?? time;
			this.#missingSince.set(item.path, since);
			if (!this.#engine.caughtUp || scan.truncated) {
				hold();
				continue;
			}
			hold();
			const due = db.get(DELETE_DUE + item.node.id) !== null;
			if (!due && time - since < syncLimits.safeSaveHoldMs) waiting = true;
			else {
				db.set(DELETE_DUE + item.node.id, String(time));
				deletes.push({ ...item, since });
			}
		}
		for (const key of this.#seen) if (!known.has(key) && !keyed.has(key)) this.#seen.delete(key);

		this.#forgetCreates(scan, keyed, nodes, time);
		if (newPaths.length > 0) {
			const placed = this.#engine.placedPaths();
			newPaths = newPaths.filter(
				([path, entry]) => !placed.has(nameKey(path)) || waitsHere(db, path, entry.ino)
			);
		}
		newPaths = this.#keptBack(newPaths, scan, time);
		if (newPaths.some(([, entry]) => entry.dir)) this.#newFolderAt = time;
		if (db.get('adopting') !== null) {
			if (this.#engine.caughtUp && !scan.truncated) {
				let files = 0;
				let folders = 0;
				db.inTransaction(() => {
					for (const [path, entry] of newPaths) {
						if (!this.#addable(path, owners)) {
							db.keepLocal(path, 'not-uploaded', time);
							continue;
						}
						db.keepLocal(path, 'from-before', time);
						db.set(`${FROM_BEFORE}${identity(entry)}`, path);
						if (entry.dir) folders++;
						else files++;
					}
					if (files + folders > 0) {
						db.addNotice({
							kind: 'add-local',
							page: null,
							parent: null,
							name: null,
							detail: JSON.stringify(
								files > 0 ? { count: files } : { count: folders, folders: true }
							),
							at: time,
							key: 'add-local'
						});
					}
					db.set('adopting', null);
				});
			}
			newPaths = [];
		}

		const dirMoves = moves.filter((move) => move.part === 'dir');
		const carried = (move: (typeof moves)[number]) =>
			dirMoves.some(
				(dir) =>
					dir !== move &&
					move.from.startsWith(`${dir.from}/`) &&
					nameKey(move.to) === nameKey(dir.to + move.from.slice(dir.from.length))
			);
		const depthOf = (path: string) => path.split('/').length;
		const sent = moves
			.filter((move) => !carried(move))
			.sort((a, b) => depthOf(a.to) - depthOf(b.to));
		const coming = new Set<string>();
		for (const [path, entry] of newPaths) if (entry.dir) coming.add(nameKey(path));
		for (const [path, entry] of fresh) {
			if (
				entry.dir &&
				!moved.has(path) &&
				movedDirs.some((move) => path.startsWith(`${move.to}/`)) &&
				!leftBehind.has(nameKey(path)) &&
				db.localReason(path) === null
			) {
				coming.add(nameKey(path));
			}
		}
		const progress = this.#engine.progress;
		progress?.goingUp(
			newPaths.filter(([, entry]) => !entry.dir).length +
				changed.length +
				changedFiles.length +
				copiesHeld,
			copiesHeld
		);
		const ready: ReadyMove[] = [];
		const finished = new Set<ReadyMove>();
		let later = 0;
		const putBacks = this.#putBacks;
		try {
			for (const move of sent) {
				const prepared = await this.#prepareMove(move, owners, coming);
				if (prepared === 'later') {
					later++;
					for (const node of [move.node, ...db.below(move.node.id)]) {
						this.#engine.holding.add(node.id);
					}
				} else if (prepared) ready.push(prepared);
			}
			await this.#sendMoves(ready, finished);
			this.#reached();
		} catch (error) {
			for (const item of [...ready].reverse()) {
				if (!finished.has(item)) this.#notMoved(item.move, item.from);
			}
			if (error instanceof Trouble) {
				this.#waitToReach(ready.filter((item) => !finished.has(item)));
			}
			for (const { node } of moves) {
				for (const held of [node, ...db.below(node.id)]) this.#engine.holding.add(held.id);
			}
			throw error;
		}
		const notPaired = stillMissing.filter(
			(item) => !movedDirs.some((move) => item.path.startsWith(`${move.from}/`))
		).length;
		if (sent.length + notPaired + later + this.#putBacks - putBacks > 0) {
			this.#deps.log('sync_moves_looked', {
				paired: sent.length,
				notPaired,
				waiting: later,
				putBack: this.#putBacks - putBacks
			});
		}
		const { taken, lookAgain, waits } = await this.#create(newPaths, owners, scan);
		if (lookAgain) waiting = true;
		// A move into a folder that waits to be made waits with it.
		if (later > 0 && !waits.has('page')) waiting = true;
		for (const sends of waits) held.add(sends);
		progress?.sendingNow(changed.length);
		await this.#saveAll(changed);
		for (const file of changedFiles) {
			progress?.sendingNow(1);
			if (
				this.#isBusy('file') ||
				!(await this.#replace(file.node, file.path, file.bytes, file.facts))
			) {
				held.add('file');
				progress?.staysBack();
			}
		}
		progress?.sendingNow(0);
		if (waits.size > 0) {
			// What is missing may be what a new note or file here takes the place of, so nothing is
			// deleted before the new ones are up.
			for (const item of unconfirmed) {
				this.#missingSince.set(item.path, 0);
				for (const node of [item.node, ...db.below(item.node.id)]) {
					this.#engine.holding.add(node.id);
				}
			}
		} else {
			await this.#delete(deletes.filter((item) => !taken.has(item.node.id)));
			this.#askPutBack(unconfirmed.filter((item) => !taken.has(item.node.id)));
		}
		this.#tellPutBacks();
		for (const workspace of db.workspaces()) await this.#engine.render(workspace.id);
		await this.sendNotices();
		const ends = [...held].map((sends) => Math.max(0, this.#busyUntil[sends] - now()));
		progress?.looked(ends.length > 0);
		return { waiting, lookedMs, againMs: ends.length > 0 ? Math.min(...ends) : null };
	}

	#isBusy(sends: Sends): boolean {
		return this.#deps.now() < this.#busyUntil[sends];
	}

	/**
	 * Whether Compound answered that it is too busy for this kind of change, and for how long. The rest
	 * of the pass goes on without them. Any other trouble ends the pass.
	 */
	#holdsBusy(
		sends: Sends,
		answer: { access: string; reason?: string; retryAfterMs?: number } | undefined
	): boolean {
		if (answer?.access !== 'unavailable' || answer.reason !== 'busy') return false;
		if (answer.retryAfterMs === undefined) return false;
		const { now, log } = this.#deps;
		this.#busyUntil[sends] = now() + answer.retryAfterMs;
		log('sync_new_waits', { sends, waitMs: answer.retryAfterMs });
		return true;
	}

	#waitToReach(items: ReadyMove[]): void {
		const { db, now } = this.#deps;
		const byPlace = new Map<string, ReadyMove[]>();
		for (const item of items) {
			if (item.owner.id === item.node.parent) continue;
			byPlace.set(item.owner.id, [...(byPlace.get(item.owner.id) ?? []), item]);
		}
		for (const [place, group] of byPlace) {
			const ids = group.map((item) => item.node.id);
			const [first] = group;
			db.addNotice({
				kind: 'move-waiting',
				page: first!.node.id,
				parent: place,
				name: first!.node.title,
				detail: JSON.stringify({
					place: first!.owner.title,
					group: groupFrom(
						db,
						ids.map((id) => db.node(id) ?? first!.node)
					),
					...(ids.length > 1 ? { pageIds: ids } : {})
				}),
				at: now(),
				key: `move-waiting|${[...ids].sort().join(',')}|${place}`
			});
		}
	}

	#reached(): void {
		const { db } = this.#deps;
		for (const notice of db.notices(true)) {
			if (notice.kind === 'move-waiting') db.markNotice(notice.id, { open: 0 });
		}
	}

	async #prepareMove(
		move: Move,
		owners: Map<string, NodeRow>,
		coming: Set<string>
	): Promise<ReadyMove | 'later' | null> {
		const { db } = this.#deps;
		const { node, to } = move;
		if (node.state !== 'live') {
			const stored = db.node(node.id) ?? node;
			const from = (move.part === 'dir' ? stored.dirPath : stored.filePath) ?? move.from;
			db.putNode({ id: node.id, ...(move.part === 'dir' ? { dirPath: to } : { filePath: to }) });
			if (move.part === 'dir') this.#engine.pathsMoved(from, to);
			return null;
		}
		if (node.kind === 'teamspace' || node.kind === 'private') {
			this.#putBack(node, 'put-back', { reason: 'moved-back' });
			return null;
		}
		const owner = owners.get(nameKey(dirName(to)));
		if (!owner && coming.has(nameKey(dirName(to)))) return 'later';
		const name = baseName(to);
		const split = node.kind === 'file' || move.part === 'file';
		const { name: stem, ext } = split ? splitExtension(name) : { name, ext: '' };
		const wrongKind = node.kind === 'note' && move.part === 'file' && ext.toLowerCase() !== '.md';
		if (wrongKind) {
			this.#putBack(node, 'put-back');
			return null;
		}
		const placed = node.name === null ? null : suffixed(node.name, node.suffix);
		const kept =
			this.#engine.deps.nameOf !== undefined &&
			node.name !== null &&
			nameKey(stem) === nameKey(node.name);
		const renamed = !kept && (placed === null || nameKey(stem) !== nameKey(placed));
		const title = titleFromName(stem, node.suffix) + (node.kind === 'file' ? ext : '');
		const stored = db.node(node.id) ?? node;
		const from = (move.part === 'dir' ? stored.dirPath : stored.filePath) ?? move.from;
		db.putNode({ id: node.id, ...(move.part === 'dir' ? { dirPath: to } : { filePath: to }) });
		if (move.part === 'dir') {
			this.#engine.pathsMoved(from, to);
			const fromKey = nameKey(from);
			for (const [key, held] of [...owners]) {
				if (key !== fromKey && !key.startsWith(`${fromKey}/`)) continue;
				owners.delete(key);
				owners.set(nameKey(to) + key.slice(fromKey.length), db.node(held.id) ?? held);
			}
		}
		const into = db
			.workspaces()
			.find(
				(workspace) =>
					workspace.folder !== null && nameKey(to).startsWith(`${nameKey(workspace.folder)}/`)
			);
		if (into && into.id !== node.workspace) {
			await this.#putBackMove(node, { reason: 'other-workspace' });
			return null;
		}
		if (!owner || owner.workspace !== node.workspace) {
			await this.#putBackMove(node, { reason: 'moved-back' });
			return null;
		}
		return { move, node, owner, from, renamed: renamed && title !== node.title, title };
	}

	async #sendMoves(ready: ReadyMove[], finished: Set<ReadyMove>): Promise<void> {
		const { db, api } = this.#deps;
		const groups = new Map<string, ReadyMove[]>();
		for (const item of ready) {
			if (item.owner.id === item.node.parent) continue;
			const group = groups.get(item.owner.id) ?? [];
			group.push(item);
			groups.set(item.owner.id, group);
		}
		for (const [parent, group] of groups) {
			for (let at = 0; at < group.length; at += sharedLimits.syncMovesPerCall) {
				const part = group.slice(at, at + sharedLimits.syncMovesPerCall);
				await this.#moveTogether(part, parent, finished);
			}
		}
		for (const item of ready) {
			if (finished.has(item)) continue;
			if (item.renamed) {
				const answer = await api.call('renamePage', { pageId: item.node.id, title: item.title });
				if (answer.access === 'unavailable') throw new Trouble('renamePage', answer.retryAfterMs);
				if (answer.access === 'refused') await this.#putBackMove(item.node, null);
				else db.putNode({ id: item.node.id, title: answer.value.title });
			}
			finished.add(item);
		}
	}

	async #moveTogether(group: ReadyMove[], parent: string, finished: Set<ReadyMove>): Promise<void> {
		const { db, api } = this.#deps;
		if (group.length > 1) {
			const answer = await api.call('syncMoves', {
				pageIds: group.map((item) => item.node.id),
				parentId: parent,
				canAsk: true
			});
			if (answer.access === 'unavailable') throw new Trouble('syncMoves', answer.retryAfterMs);
			if (answer.access === 'allowed') {
				if (answer.value.status === 'confirm') {
					await this.#askMoves(group, parent, answer.value.ask, finished);
				} else {
					for (const item of group) db.putNode({ id: item.node.id, parent, shared: 0 });
				}
				return;
			}
		}
		for (const item of group) {
			const answer = await api.call('syncMove', {
				pageId: item.node.id,
				parentId: parent,
				canAsk: true
			});
			if (answer.access === 'unavailable') throw new Trouble('syncMove', answer.retryAfterMs);
			if (answer.access === 'refused') {
				await this.#putBackMove(
					item.node,
					answer.reason === 'changes-access' || answer.reason === 'needs-full'
						? { reason: answer.reason, place: item.owner.title }
						: { reason: 'moved-back' }
				);
				finished.add(item);
			} else if (answer.value.status === 'confirm') {
				await this.#askMoves([item], parent, answer.value.ask, finished);
			} else db.putNode({ id: item.node.id, parent, shared: 0 });
		}
	}

	async #askMoves(
		group: ReadyMove[],
		parent: string,
		ask: object,
		finished: Set<ReadyMove>
	): Promise<void> {
		for (const item of group) {
			const edited = await this.#editedIn(item.node);
			this.#forgetDisk(item.node);
			this.#keepEdited(edited);
			finished.add(item);
		}
		const [first] = group;
		if (!first) return;
		this.#askMove(
			first.node.id,
			first.node.title,
			parent,
			ask,
			first.move.to,
			group.map((item) => item.node.id)
		);
	}

	#notMoved(move: { node: NodeRow; part: 'file' | 'dir'; to: string }, from: string): void {
		const { db } = this.#deps;
		const { id } = move.node;
		const stored = db.node(id);
		if (move.part === 'file' && stored?.filePath === move.to) db.putNode({ id, filePath: from });
		if (move.part === 'dir' && stored?.dirPath === move.to) this.#engine.pathsMoved(move.to, from);
	}

	async #putBackMove(node: NodeRow, why: PutBackWhy | null): Promise<void> {
		const edited = await this.#editedIn(node);
		this.#putBack(node, 'put-back', why ?? undefined);
		this.#keepEdited(edited);
	}

	async #editedIn(node: NodeRow): Promise<Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>>> {
		const { db, disk } = this.#deps;
		const edited = new Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>>();
		for (const item of [node, ...db.below(node.id)]) {
			const now = db.node(item.id);
			if (!now?.filePath || now.diskHash === REWRITE) continue;
			if (now.kind !== 'note' && now.kind !== 'file') continue;
			const kept = { diskHash: now.diskHash, cloudHash: now.cloudHash };
			const stat = await disk.stat(now.filePath).catch(() => null);
			if (!stat || stat.dir) {
				edited.set(item.id, kept);
				continue;
			}
			if (
				now.diskHash !== null &&
				stat.ino === now.ino &&
				stat.size === now.size &&
				stat.mtimeMs === now.mtimeMs
			) {
				continue;
			}
			const bytes = await disk.read(now.filePath).catch(() => null);
			if (!bytes || now.diskHash === null || hashText(bytes) !== now.diskHash) {
				edited.set(item.id, kept);
			}
		}
		return edited;
	}

	#keepEdited(edited: Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>>): void {
		for (const [id, was] of edited) this.#deps.db.putNode({ id, ...was });
	}

	#keptBack(newPaths: [string, Entry][], scan: Scan, time: number): [string, Entry][] {
		const { db } = this.#deps;
		return db.inTransaction(() => {
			const held = db.entries(FROM_BEFORE);
			if (db.localWith('from-before').length === 0) {
				for (const [key] of held) db.set(key, null);
				return newPaths;
			}
			const where = new Map(held.map(([key, path]) => [key.slice(FROM_BEFORE.length), path]));
			const rest: [string, Entry][] = [];
			for (const [path, entry] of newPaths) {
				const was = where.get(identity(entry));
				if (was === undefined) {
					rest.push([path, entry]);
					continue;
				}
				db.keepLocal(path, 'from-before', time);
				if (!scan.has(was)) db.forgetLocal(was);
			}
			const current = new Map<string, string>();
			for (const path of db.localWith('from-before')) {
				const entry = scan.get(path);
				if (entry) current.set(identity(entry), path);
			}
			for (const [id, path] of current) {
				if (where.get(id) !== path) db.set(`${FROM_BEFORE}${id}`, path);
			}
			return rest;
		});
	}

	#forgetKeptGone(
		keyed: ReadonlyMap<string, unknown>,
		scan: Scan,
		movedDirs: { from: string; to: string }[],
		time: number
	): boolean {
		const { db } = this.#deps;
		const kept = db.localFiles().filter((row) => TOLD_KEPT.has(row.reason));
		const paths = new Set(kept.map((row) => row.path));
		for (const path of this.#keptMissing.keys()) {
			if (!paths.has(path)) this.#keptMissing.delete(path);
		}
		const here = (path: string) => keyed.has(nameKey(path));
		let held = false;
		for (const { path, reason } of kept) {
			const moved = movedDirs.some(
				(move) => path.startsWith(`${move.from}/`) && here(move.to + path.slice(move.from.length))
			);
			if (scan.truncated || here(path) || moved) {
				this.#keptMissing.delete(path);
				continue;
			}
			const since = this.#keptMissing.get(path) ?? time;
			this.#keptMissing.set(path, since);
			if (time - since < syncLimits.safeSaveHoldMs) {
				held = true;
				continue;
			}
			this.#keptMissing.delete(path);
			db.inTransaction(() => {
				db.forgetLocal(path);
				db.closeNotice(`${reason}|${path}`);
			});
		}
		return held;
	}

	#addable(path: string, owners: Map<string, NodeRow>): boolean {
		for (let parent = dirName(path); parent; parent = dirName(parent)) {
			const owner = owners.get(nameKey(parent));
			if (owner) return owner.state === 'live' && (canEdit(owner) || owner.kind === 'private');
		}
		return false;
	}

	async #create(
		paths: [string, Entry][],
		owners: Map<string, NodeRow>,
		scan: Scan
	): Promise<{ taken: Set<string>; lookAgain: boolean; waits: Set<Sends> }> {
		const { db, api, disk } = this.#deps;
		const taken = new Set<string>();
		const waits = new Set<Sends>();
		let lookAgain = false;
		if (paths.length === 0) return { taken, lookAgain, waits };
		const sorted = [...paths].sort(([a], [b]) => a.split('/').length - b.split('/').length);
		const waiting = waitingCreates(db);
		const stoppedDirs = [
			...db
				.nodes()
				.filter((node) => {
					if (node.state === 'live' || !node.dirPath) return false;
					const there = scan.get(node.dirPath);
					return !there || node.dirIno === null || there.ino === node.dirIno;
				})
				.map((node) => nameKey(node.dirPath!)),
			...db
				.workspaces()
				.filter((workspace) => workspace.state !== 'live' && workspace.folder)
				.map((workspace) => nameKey(workspace.folder!))
		];
		const inStopped = (path: string) =>
			stoppedDirs.some((dir) => nameKey(path).startsWith(`${dir}/`));
		const moving: string[] = [];
		const held: string[] = [];
		const hold = (sends: Sends, path: string, entry: Entry) => {
			waits.add(sends);
			if (entry.dir) {
				moving.push(path);
				held.push(path);
			} else this.#engine.progress?.staysBack();
		};
		const made: NodeRow[] = [];
		const madeAt = (node: NodeRow, path: string, dir: boolean) => {
			made.push(node);
			this.#createPaths?.set(nameKey(dir ? `${path}.md` : path), node.id);
		};
		this.#createPaths = null;
		try {
			for (const [path, entry] of sorted) {
				if (!entry.dir) this.#engine.progress?.sendingNow(1);
				if (moving.some((dir) => path.startsWith(`${dir}/`))) {
					if (!entry.dir && held.some((dir) => path.startsWith(`${dir}/`))) {
						this.#engine.progress?.staysBack();
					}
					continue;
				}
				if (inStopped(path)) continue;
				const parent = dirName(path);
				const owner = owners.get(nameKey(parent));
				if (!owner || owner.state !== 'live') {
					this.#keepLocal(path, 'not-uploaded');
					continue;
				}
				if (!canEdit(owner) && owner.kind !== 'private') {
					this.#keepLocal(path, 'not-uploaded');
					continue;
				}
				const sends = entry.dir || isNotePath(path) ? 'page' : 'file';
				const own = waiting.find((item) => item.ino === entry.ino && item.dir === entry.dir);
				if (own) {
					waiting.splice(waiting.indexOf(own), 1);
					if (this.#isBusy(sends)) {
						hold(sends, path, entry);
						continue;
					}
					const node = await this.#sendAgain(own, path, entry, owner, owners, scan, (again) =>
						madeAt(again, path, entry.dir)
					);
					if (node === 'waits') {
						hold(sends, path, entry);
						continue;
					}
					if (node) {
						taken.add(node.id);
						if (entry.dir && this.#engine.holding.has(node.id)) moving.push(path);
						if (node.kind === 'file' && node.size === null) lookAgain = true;
						continue;
					}
					forgetCreate(db, own);
				} else {
					const before = waiting.find(
						(item) => nameKey(item.path) === nameKey(path) && !isSomewhere(scan, item)
					);
					if (before) forgetCreate(db, before);
				}
				const name = baseName(path);
				if (entry.dir) {
					if (this.#isBusy('page')) {
						hold('page', path, entry);
						continue;
					}
					const create = await this.#newCreate(path, entry, owner, name);
					const created = await api.call('createPage', {
						workspaceId: owner.workspace,
						parentId: owner.id,
						title: name,
						folder: true,
						createKey: create.key
					});
					if (this.#holdsBusy('page', created)) {
						hold('page', path, entry);
						continue;
					}
					if (created.access === 'unavailable')
						throw new Trouble('createPage', created.retryAfterMs);
					if (created.access === 'refused') {
						forgetCreate(db, create);
						this.#keepLocal(path, 'not-uploaded');
						continue;
					}
					const node = db.putNode({
						id: created.value.node.id,
						workspace: owner.workspace,
						kind: 'note',
						parent: owner.id,
						title: created.value.node.title,
						level: created.value.node.level,
						version: 1,
						childrenVersion: 0,
						folder: 1,
						name,
						dirPath: path,
						dirIno: entry.ino,
						cloudText: '',
						cloudHash: textHash('')
					});
					forgetCreate(db, create);
					owners.set(nameKey(path), node);
					madeAt(node, path, true);
					this.#engine.report.created++;
					if (await this.#holdIfMoved(node, path, entry)) moving.push(path);
					continue;
				}
				if (entry.size > sharedLimits.fileMaxBytes) {
					this.#keepLocal(path, 'not-uploaded');
					continue;
				}
				const { name: stem } = splitExtension(name);
				if (sends === 'page') {
					const text = await disk.readText(path);
					const pair = owners.get(nameKey(`${parent}/${stem}`));
					if (pair && pair.kind === 'note' && !pair.filePath && pair.parent === owner.id) {
						db.putNode({
							id: pair.id,
							filePath: path,
							ino: entry.ino,
							size: null,
							mtimeMs: null,
							diskHash: null
						});
						await this.#saveAll([{ node: db.node(pair.id)!, path, text, facts: facts(entry) }]);
						continue;
					}
					if (this.#isBusy('page')) {
						hold('page', path, entry);
						continue;
					}
					const title = stem || 'Untitled';
					const create = await this.#newCreate(path, entry, owner, title, text);
					const created = await api.call('createPage', {
						workspaceId: owner.workspace,
						parentId: owner.id,
						title,
						createKey: create.key
					});
					if (this.#holdsBusy('page', created)) {
						hold('page', path, entry);
						continue;
					}
					if (created.access === 'unavailable')
						throw new Trouble('createPage', created.retryAfterMs);
					if (created.access === 'refused') {
						forgetCreate(db, create);
						this.#keepLocal(path, 'not-uploaded');
						continue;
					}
					const node = db.putNode({
						id: created.value.node.id,
						workspace: owner.workspace,
						kind: 'note',
						parent: owner.id,
						title: created.value.node.title,
						level: created.value.node.level,
						version: 1,
						childrenVersion: 0,
						name: stem,
						filePath: path,
						cloudText: '',
						cloudHash: textHash(''),
						ino: entry.ino,
						diskHash: null
					});
					forgetCreate(db, create);
					madeAt(node, path, false);
					this.#engine.report.created++;
					if (text !== '') await this.#saveAll([{ node, path, text, facts: facts(entry) }]);
					else db.putNode({ id: node.id, diskHash: hashText(''), ...facts(entry) });
					await this.#holdIfMoved(node, path, entry);
					continue;
				}
				if (this.#isBusy('file')) {
					hold('file', path, entry);
					continue;
				}
				const bytes = await disk.read(path);
				const create = await this.#newCreate(path, entry, owner, name);
				const sent = await this.#upload(create, owner.id, name, bytes);
				if (sent === 'waits') {
					hold('file', path, entry);
					continue;
				}
				if (!sent) {
					forgetCreate(db, create);
					this.#keepLocal(path, 'not-uploaded');
					continue;
				}
				const node = db.putNode({
					id: sent.pageId,
					workspace: owner.workspace,
					kind: 'file',
					parent: owner.id,
					title: name,
					level: 'full',
					version: 1,
					fileSize: sent.size,
					fileType: sent.type,
					name: stem,
					filePath: path,
					...copyOf(sent, bytes, entry, false)
				});
				forgetCreate(db, create);
				madeAt(node, path, false);
				if (node.size === null) lookAgain = true;
				this.#engine.report.created++;
				await this.#holdIfMoved(node, path, entry);
			}
		} finally {
			this.#createPaths = null;
			this.#keepNames(made);
		}
		return { taken, lookAgain, waits };
	}

	#keepNames(made: NodeRow[]): void {
		const { db } = this.#deps;
		const ids = new Set(made.map((node) => node.id));
		const names = new Map<string, Set<string>>();
		for (const node of made) {
			if (node.parent === null || node.name === null) continue;
			const level = names.get(node.parent) ?? new Set<string>();
			level.add(nameKey(node.name));
			names.set(node.parent, level);
		}
		for (const [parent, keys] of names) {
			for (const other of db.children(parent)) {
				if (ids.has(other.id) || other.filePath || other.dirPath || other.name === null) continue;
				if (keys.has(nameKey(other.name))) db.putNode({ id: other.id, name: null });
			}
		}
	}

	async #upload(
		create: WaitingCreate,
		parent: string,
		name: string,
		bytes: Uint8Array
	): Promise<Uploaded | 'waits' | null> {
		const sent = await this.#deps.api.file(
			'POST',
			'/upload',
			{ parent, name, createKey: create.key },
			bytes
		);
		if (sent.answer?.access === 'allowed') return sent.answer.value as unknown as Uploaded;
		if (this.#holdsBusy('file', sent.answer)) return 'waits';
		if (sent.status === 0 || sent.answer?.access === 'unavailable') throw new Trouble('files');
		return null;
	}

	async #holdIfMoved(node: NodeRow, path: string, entry: Entry): Promise<boolean> {
		const now = await this.#deps.disk.stat(path);
		if (now && now.dir === entry.dir && now.ino === entry.ino) return false;
		this.#engine.holding.add(node.id);
		return true;
	}

	async #newCreate(
		path: string,
		entry: Entry,
		owner: NodeRow,
		title: string,
		text?: string
	): Promise<WaitingCreate> {
		const create: WaitingCreate = {
			key: newCreateKey(),
			ino: entry.ino,
			dir: entry.dir,
			path,
			workspace: owner.workspace,
			parents: [owner.id],
			titles: [title],
			sent: text ? [textHash(this.#cloudForm(path, text))] : []
		};
		keepCreate(this.#deps.db, create);
		await this.#saveRecords?.();
		return create;
	}

	#forgetCreates(
		scan: Scan,
		keyed: Map<string, { path: string; entry: Entry }>,
		nodes: NodeRow[],
		time: number
	): void {
		const { db } = this.#deps;
		const waiting = waitingCreates(db);
		for (const key of this.#createMissing.keys()) {
			if (!waiting.some((item) => item.key === key)) this.#createMissing.delete(key);
		}
		if (waiting.length === 0) return;
		const pages = new Set<string>();
		for (const node of nodes) {
			if (node.filePath && node.ino !== null && keyed.get(nameKey(node.filePath))) {
				pages.add(`f${node.ino}`);
			}
			if (node.dirPath && node.dirIno !== null && keyed.get(nameKey(node.dirPath))) {
				pages.add(`d${node.dirIno}`);
			}
		}
		for (const item of waiting) {
			if (pages.has(`${item.dir ? 'd' : 'f'}${item.ino}`)) {
				forgetCreate(db, item);
				continue;
			}
			if (isSomewhere(scan, item) || keyed.has(nameKey(item.path)) || scan.truncated) {
				this.#createMissing.delete(item.key);
				continue;
			}
			const since = this.#createMissing.get(item.key) ?? time;
			this.#createMissing.set(item.key, since);
			if (time - since >= syncLimits.safeSaveHoldMs) {
				forgetCreate(db, item);
				this.#createMissing.delete(item.key);
			}
		}
	}

	async #sendAgain(
		create: WaitingCreate,
		path: string,
		entry: Entry,
		owner: NodeRow,
		owners: Map<string, NodeRow>,
		scan: Scan,
		made: (node: NodeRow) => void
	): Promise<NodeRow | 'waits' | null> {
		const { db, api, disk } = this.#deps;
		const name = baseName(path);
		const { name: stem } = splitExtension(name);
		const isNote = !entry.dir && isNotePath(path);
		const wasNote = !create.dir && isNotePath(create.path);
		if (create.workspace !== owner.workspace || isNote !== wasNote) return null;
		if (!entry.dir && entry.size > sharedLimits.fileMaxBytes) return null;
		const bytes = entry.dir ? null : await disk.read(path);
		const text = isNote && bytes ? new TextDecoder().decode(bytes) : '';
		const own = isNote ? stem || 'Untitled' : name;
		create.path = path;
		create.parents = withLast(create.parents, owner.id);
		create.titles = withLast(create.titles, own);
		if (text !== '') create.sent = withLast(create.sent, textHash(this.#cloudForm(path, text)));
		keepCreate(db, create);
		await this.#saveRecords?.();

		let page: { id: string; title: string; level: NodeRow['level']; parent: string | null };
		let uploaded: Uploaded | null = null;
		if (entry.dir || isNote) {
			const created = await api.call('createPage', {
				workspaceId: create.workspace,
				parentId: owner.id,
				title: own,
				...(entry.dir ? { folder: true } : {}),
				createKey: create.key
			});
			if (this.#holdsBusy('page', created)) return 'waits';
			if (created.access === 'unavailable') throw new Trouble('createPage', created.retryAfterMs);
			if (created.access === 'refused') return null;
			const { node, parentId } = created.value;
			page = { id: node.id, title: node.title, level: node.level, parent: parentId };
		} else {
			const sent = await this.#upload(create, owner.id, own, bytes!);
			if (sent === 'waits') return sent;
			if (!sent) return null;
			uploaded = sent;
			const looked = await api.call('syncPages', { pageIds: [uploaded.pageId] });
			if (looked.access === 'unavailable') throw new Trouble('syncPages', looked.retryAfterMs);
			const state = looked.access === 'allowed' ? looked.value.pages[0] : undefined;
			if (state?.access === 'unavailable') throw new Trouble('syncPages', state.retryAfterMs);
			if (state?.access !== 'allowed') return null;
			const { node, parentId } = state;
			page = { id: node.id, title: node.title, level: node.level, parent: parentId };
		}
		if (page.parent === null || db.node(page.parent)?.state !== 'live') return null;

		const held = db.node(page.id);
		if (held && (held.state !== 'live' || !(await this.#mayTake(held, path, entry, scan)))) {
			return null;
		}

		let { title, parent } = page;
		if (parent !== owner.id && create.parents.includes(parent)) {
			const moved = await api.call('syncMove', { pageId: page.id, parentId: owner.id });
			if (moved.access === 'unavailable') throw new Trouble('syncMove', moved.retryAfterMs);
			if (moved.access === 'refused' || moved.value.status === 'confirm') return null;
			parent = owner.id;
		}
		if (parent !== owner.id && create.parents.length > 1) return null;
		const before = create.titles.slice(0, -1);
		if (own !== title && before.some((sent) => sameTitle(sent, title))) {
			const answer = await api.call('renamePage', { pageId: page.id, title: own });
			if (answer.access === 'unavailable') throw new Trouble('renamePage', answer.retryAfterMs);
			if (answer.access === 'refused') return null;
			title = answer.value.title;
		}
		const base = text === '' ? null : await this.#ownText(create, page.id);

		if (held && !(await this.#makeWay(held, path, entry, scan))) return null;
		const row: Partial<NodeRow> & Pick<NodeRow, 'id'> = {
			id: page.id,
			workspace: create.workspace,
			kind: uploaded ? 'file' : 'note',
			parent,
			shared: 0,
			title,
			level: page.level,
			...(held ? {} : { version: 1, childrenVersion: 0 }),
			name: entry.dir ? name : stem,
			suffix: 1
		};
		const from = held?.dirPath ?? null;
		let node: NodeRow;
		if (entry.dir) {
			node = db.putNode({
				...row,
				folder: 1,
				dirPath: path,
				dirIno: entry.ino,
				...(held ? {} : { cloudText: '', cloudHash: textHash('') })
			});
			if (from && from !== path) owners.delete(nameKey(from));
			owners.set(nameKey(path), node);
		} else if (uploaded) {
			node = db.putNode({
				...row,
				fileSize: uploaded.size,
				fileType: uploaded.type,
				filePath: path,
				...copyOf(uploaded, bytes!, entry, true)
			});
		} else {
			node = db.putNode({
				...row,
				filePath: path,
				baseText: base ?? '',
				cloudText: base ?? '',
				cloudHash: base === null ? null : textHash(base),
				links: null,
				ino: entry.ino,
				size: null,
				mtimeMs: null,
				diskHash: null
			});
		}
		made(node);
		forgetCreate(db, create);
		this.#engine.holding.delete(node.id);
		db.set(DELETE_DUE + node.id, null);
		this.#engine.report.created++;
		if (!entry.dir && !uploaded) {
			if (text !== '') await this.#saveAll([{ node, path, text, facts: facts(entry) }]);
			else db.putNode({ id: node.id, diskHash: hashText(''), ...facts(entry) });
		}
		await this.#holdIfMoved(node, path, entry);
		return db.node(node.id)!;
	}

	async #mayTake(held: NodeRow, path: string, entry: Entry, scan: Scan): Promise<boolean> {
		if (entry.dir) {
			const dir = held.dirPath;
			if (!dir || nameKey(dir) === nameKey(path)) return true;
			const inside = `${nameKey(dir)}/`;
			for (const found of scan.keys()) if (nameKey(found).startsWith(inside)) return false;
			return true;
		}
		if (!held.filePath) return true;
		if (this.#engine.leased.has(held.id)) return false;
		if (this.#engine.editorBusy?.(held.filePath)) return false;
		return this.#engine.hereUnchanged(held);
	}

	async #makeWay(held: NodeRow, path: string, entry: Entry, scan: Scan): Promise<boolean> {
		const { disk, now, log } = this.#deps;
		if (!(await this.#mayTake(held, path, entry, scan))) return false;
		this.#createPaths = null;
		if (entry.dir) {
			if (!held.dirPath || nameKey(held.dirPath) === nameKey(path)) return true;
			const there = await disk.stat(held.dirPath);
			return !there || (there.dir && (await disk.remove(held.dirPath)));
		}
		if (!held.filePath) return true;
		if (!(await disk.setAside(held.filePath, now()))) return false;
		this.#deps.db.putNode({ id: held.id, filePath: null, ino: null });
		log('create_copy_set_aside', { page: held.id });
		return true;
	}

	async #ownText(create: WaitingCreate, pageId: string): Promise<string | null> {
		const answer = await this.#deps.api.call('syncTexts', { pageIds: [pageId] });
		if (answer.access === 'unavailable') throw new Trouble('syncTexts', answer.retryAfterMs);
		const found = answer.access === 'allowed' ? answer.value.texts[0] : undefined;
		if (found?.access !== 'allowed' || !create.sent.includes(found.hash)) return null;
		return found.text;
	}

	#cloudForm(path: string, text: string): string {
		return toCloud(text, {
			from: path,
			idOf: (linked) => (this.#createPaths ??= this.#pathIndex()).get(nameKey(linked)) ?? null,
			written: new Map(),
			origin: new URL(this.#deps.config.site).origin
		}).text;
	}

	async #saveAll(changes: Change[]): Promise<void> {
		const { db, config, now } = this.#deps;
		const saves: { change: Change; save: TextSave; fed: boolean }[] = [];
		for (const change of changes) {
			const node = db.node(change.node.id) ?? change.node;
			if (node.stopped || node.state !== 'live') continue;
			const written = new Map<string, string>(Object.entries(JSON.parse(node.links ?? '{}')));
			const idOf = this.#idOfPath();
			const cloud = toCloud(change.text, {
				from: change.path,
				idOf,
				written,
				origin: new URL(config.site).origin
			}).text;
			const base = node.baseText ?? node.cloudText;
			if (cloud === base) {
				db.putNode({ id: node.id, diskHash: hashText(change.text), ...(change.facts ?? {}) });
				continue;
			}
			if (!canEdit(node)) {
				await this.#keepAndPutBack(node, change);
				continue;
			}
			if (this.#bounces(node)) continue;
			const since = now() - syncLimits.bounceLongWindowMs;
			const fed =
				db.recentSaves(node.id, since).length > 0 &&
				node.cloudHash !== null &&
				!db.ownTexts(node.id, since).has(node.cloudHash);
			saves.push({ change, save: { pageId: node.id, base, text: cloud }, fed });
		}
		const { calls, tooLarge } = inCalls(saves);
		for (const { change } of tooLarge) {
			if (change.path) this.#keepLocal(change.path, 'kept-on-mac', change.node.id);
			else this.#putBack(change.node, 'put-back');
		}
		for (const batch of calls) {
			const answer = await this.#deps.api.call('saveTexts', {
				saves: batch.map((item) => item.save)
			});
			if (answer.access === 'unavailable') throw new Trouble('saveTexts', answer.retryAfterMs);
			if (answer.access === 'refused') throw new Trouble('saveTexts');
			let trouble: Trouble | null = null;
			for (const [index, result] of answer.value.results.entries()) {
				if (result.result === 'unavailable') {
					trouble ??= new Trouble('saveTexts', result.retryAfterMs);
					continue;
				}
				const { change, save, fed } = batch[index]!;
				await this.#saved(change, result, save.text, fed);
			}
			if (trouble) throw trouble;
		}
	}

	async #saved(
		change: Change,
		result: Exclude<SaveResult, { result: 'unavailable' }>,
		sent: string,
		fed: boolean
	): Promise<void> {
		const { db, now } = this.#deps;
		const node = db.node(change.node.id)!;
		if (result.result === 'refused') {
			if (result.reason === 'save-limit') return this.#stop(node, 'too-often');
			if (result.reason === 'no-access') {
				this.#engine.lost(node.id, 'refused');
				return;
			}
			await this.#keepAndPutBack(node, change);
			return;
		}
		db.putNode({
			id: node.id,
			cloudText: result.text,
			cloudHash: result.hash,
			baseText: sent,
			diskHash: hashText(change.text),
			...(change.facts ?? {})
		});
		db.noteSave(node.id, now(), change.text.length, result.hash, syncLimits.bounceLongWindowMs);
		if (result.result === 'saved' && result.text === sent) {
			db.noteOwnText(node.id, now(), result.hash, syncLimits.bounceLongWindowMs);
		}
		if (result.result === 'conflict') {
			db.addNotice({
				kind: 'use-mine',
				page: node.id,
				parent: null,
				name: node.title,
				detail: JSON.stringify({ versionId: result.versionId }),
				at: now(),
				key: `use-mine|${result.versionId}`
			});
			const notice = db.notices().find((item) => item.key === `use-mine|${result.versionId}`);
			if (notice) db.markNotice(notice.id, { sent: 1 });
			this.#engine.report.conflicts++;
			db.putNode({ id: node.id, diskHash: REWRITE });
		}
		this.#engine.report.saved++;
		const fought = fed || result.result === 'conflict' || result.text !== sent;
		if (!fought) return;
		db.noteFight(node.id, now(), result.hash, syncLimits.bounceLongWindowMs);
		const same = db
			.recentFights(node.id, now() - syncLimits.bounceWindowMs)
			.filter((fight) => fight.hash === result.hash).length;
		const lately = db
			.recentFights(node.id, now() - syncLimits.bounceLongWindowMs)
			.filter((fight) => fight.hash === result.hash).length;
		if (same >= syncLimits.bounceSameText || lately >= syncLimits.bounceLongSameText) {
			this.#stop(node, 'back-and-forth');
		}
	}

	#bounces(node: NodeRow): boolean {
		const { db, now } = this.#deps;
		const recent = db.recentSaves(node.id, now() - syncLimits.bounceWindowMs);
		if (recent.length >= syncLimits.bounceSavesPerMinute) {
			this.#stop(node, 'too-often');
			return true;
		}
		return false;
	}

	#stop(node: NodeRow, reason: StopReason): void {
		const { db, now, log } = this.#deps;
		db.putNode({ id: node.id, stopped: 1 });
		log('sync_page_stopped', { page: node.id });
		db.addNotice({
			kind: 'stopped',
			page: node.id,
			parent: null,
			name: node.title,
			detail: stopDetail(reason),
			at: now(),
			key: `stopped|${node.id}`
		});
	}

	async #keepAndPutBack(node: NodeRow, change: Change): Promise<void> {
		const { db, disk, now } = this.#deps;
		const kept = await disk.keepCopy(
			baseName(change.path) || `${node.title}.md`,
			change.text,
			now()
		);
		db.putNode({ id: node.id, diskHash: REWRITE });
		db.addNotice({
			kind: 'put-back',
			page: node.id,
			parent: null,
			name: node.title,
			detail: JSON.stringify({ kept }),
			at: now(),
			key: `put-back|${node.id}|${hashText(change.text)}`
		});
	}

	/** False when Compound is too busy to take the file, so it waits. */
	async #replace(
		node: NodeRow,
		path: string,
		bytes: Uint8Array,
		seen: FileFacts
	): Promise<boolean> {
		const { db } = this.#deps;
		if (node.state !== 'live') return true;
		if (!canEdit(node)) {
			this.#keepLocal(path, 'kept-on-mac', node.id);
			return true;
		}
		if (bytes.length > sharedLimits.fileMaxBytes) {
			this.#keepLocal(path, 'not-uploaded', node.id);
			return true;
		}
		const sent = await this.#deps.api.file(
			'PUT',
			`/${node.id}`,
			{ generation: String(copyHere(node)) },
			bytes
		);
		if (this.#holdsBusy('file', sent.answer)) return false;
		if (sent.status === 0 || sent.answer?.access === 'unavailable') throw new Trouble('files');
		if (sent.answer?.access === 'allowed') {
			const value = sent.answer.value as { generation: number; size: number; type: string };
			db.putNode({
				id: node.id,
				fileGen: value.generation,
				fileSize: value.size,
				fileType: value.type,
				cloudHash: `gen:${value.generation}`,
				diskHash: hashText(bytes),
				...seen
			});
			return true;
		}
		const aside = await this.#deps.disk.setAside(path, this.#deps.now());
		db.putNode({ id: node.id, cloudHash: null, diskHash: null, filePath: null, ino: null });
		db.addNotice({
			kind: 'set-aside',
			page: node.id,
			parent: null,
			name: node.title,
			detail: JSON.stringify({ path: aside }),
			at: this.#deps.now(),
			key: `set-aside|${aside}`
		});
		return true;
	}

	#going(items: { node: NodeRow; part: 'file' | 'dir'; path: string }[]) {
		const { db } = this.#deps;
		const byNode = new Map<string, { node: NodeRow; file: boolean; dir: boolean }>();
		for (const item of items) {
			const held = byNode.get(item.node.id) ?? { node: item.node, file: false, dir: false };
			held[item.part] = true;
			byNode.set(item.node.id, held);
		}
		const whole = (item: { node: NodeRow; dir: boolean }) => item.dir || !item.node.dirPath;
		const wholes = new Map([...byNode].filter(([, item]) => whole(item)));
		const going = [...byNode.values()].filter((item) => !isBelowAny(db, item.node, wholes));
		const affected = going.reduce(
			(sum, item) => sum + 1 + (whole(item) ? db.below(item.node.id).length : 0),
			0
		);
		return { going, affected };
	}

	async #lateArrivals(
		byIno: Map<string, [string, Entry]>,
		keyed: Map<string, { path: string; entry: Entry }>
	): Promise<Move[]> {
		const { db, disk, now } = this.#deps;
		if (byIno.size === 0 || !disk.keepsNumbers?.()) return [];
		const found: Move[] = [];
		for (const notice of db.notices(true)) {
			if (notice.kind !== 'delete-ask' || notice.at < now() - syncLimits.lateMoveMs) continue;
			const ask = JSON.parse(notice.detail ?? '{}') as DeleteAsk;
			if (!ask.was || !Array.isArray(ask.pages)) continue;
			const arrived = new Set<string>();
			for (const page of ask.pages) {
				const node = db.node(page.id);
				if (!node || node.state !== 'live' || page.file === page.dir) continue;
				const part = page.dir ? 'dir' : 'file';
				const from = part === 'dir' ? node.dirPath : node.filePath;
				const number = ask.was[page.id]?.[part === 'dir' ? 1 : 0];
				if (!from || number === null || number === undefined) continue;
				const key = `${part === 'dir' ? 'd' : 'f'}${number}`;
				const match = byIno.get(key);
				if (!match) continue;
				const [to] = match;
				const pages = part === 'dir' ? [node, ...db.below(node.id)] : [node];
				const arrival = await this.#asItWas(pages, from, to, ask.was, keyed);
				if (!arrival || !(await this.#backUnchanged(pages, from, part, keyed))) continue;
				const back = [...keyed.values()]
					.filter(({ path }) => path === from || path.startsWith(`${from}/`))
					.sort((a, b) => b.path.length - a.path.length);
				for (const { path, entry } of back) {
					if (entry.dir) await this.#engine.removeFolder(path);
					else await disk.remove(path);
				}
				for (const [id, facts] of arrival) db.putNode({ id, ...facts });
				for (const item of pages) {
					this.#comingBack.delete(item.id);
					db.set(`${PUT_BACK}${item.id}`, null);
				}
				found.push({ node: db.node(node.id)!, part, to, from });
				byIno.delete(key);
				arrived.add(page.id);
			}
			if (arrived.size > 0) this.#splitDeleteAsk(notice, ask, arrived);
		}
		return found;
	}

	async #asItWas(
		pages: NodeRow[],
		from: string,
		to: string,
		was: NonNullable<DeleteAsk['was']>,
		keyed: Map<string, { path: string; entry: Entry }>
	): Promise<Map<string, Partial<NodeRow>> | null> {
		const facts = new Map<string, Partial<NodeRow>>();
		for (const page of pages) {
			const before = was[page.id];
			if (!before) return null;
			const [ino, dirIno, size, hash] = before;
			if (page.dirPath && (page.dirPath === from || page.dirPath.startsWith(`${from}/`))) {
				const there = keyed.get(nameKey(to + page.dirPath.slice(from.length)));
				if (!there?.entry.dir || there.entry.ino !== dirIno) return null;
				facts.set(page.id, { dirIno: there.entry.ino });
			}
			if (!page.filePath || (page.filePath !== from && !page.filePath.startsWith(`${from}/`))) {
				continue;
			}
			const there = keyed.get(nameKey(to + page.filePath.slice(from.length)));
			if (!there || there.entry.dir || there.entry.ino !== ino || there.entry.size !== size) {
				return null;
			}
			const bytes = await this.#deps.disk.read(there.path).catch(() => null);
			if (!bytes || hash === null || hashText(bytes) !== hash) return null;
			facts.set(page.id, {
				...facts.get(page.id),
				ino: there.entry.ino,
				size: there.entry.size,
				mtimeMs: there.entry.mtimeMs,
				diskHash: hash
			});
		}
		return facts;
	}

	async #backUnchanged(
		pages: NodeRow[],
		from: string,
		part: 'file' | 'dir',
		keyed: Map<string, { path: string; entry: Entry }>
	): Promise<boolean> {
		const byPath = new Map<string, NodeRow>();
		for (const page of pages) {
			if (page.filePath) byPath.set(nameKey(page.filePath), page);
			if (page.dirPath) byPath.set(nameKey(page.dirPath), page);
		}
		const back = [...keyed.values()].filter(
			({ path }) => path === from || (part === 'dir' && path.startsWith(`${from}/`))
		);
		for (const { path, entry } of back) {
			const page = byPath.get(nameKey(path));
			if (!page) return false;
			if (entry.dir) {
				if (page.dirPath === null || nameKey(page.dirPath) !== nameKey(path)) return false;
				continue;
			}
			if (page.filePath === null || nameKey(page.filePath) !== nameKey(path)) return false;
			if (page.diskHash === null || page.diskHash === REWRITE) return false;
			const bytes = await this.#deps.disk.read(path).catch(() => null);
			if (!bytes || hashText(bytes) !== page.diskHash) return false;
		}
		return true;
	}

	#splitDeleteAsk(notice: NoticeRow, ask: DeleteAsk, arrived: Set<string>): void {
		const { db } = this.#deps;
		db.markNotice(notice.id, { open: 0 });
		this.answered(notice);
		const pages = ask.pages.filter((page) => !arrived.has(page.id));
		if (pages.length === 0) return;
		const count = pages.reduce(
			(sum, page) =>
				sum + 1 + (page.dir || !db.node(page.id)?.dirPath ? db.below(page.id).length : 0),
			0
		);
		db.addNotice({
			kind: 'delete-ask',
			page: null,
			parent: null,
			name: null,
			detail: JSON.stringify({ ...ask, pages, count }),
			at: notice.at,
			key: `delete-ask|${pages
				.map((page) => page.id)
				.sort()
				.join(',')}`
		});
	}

	#askPutBack(items: { node: NodeRow; part: 'file' | 'dir'; path: string }[]): void {
		if (items.length === 0) return;
		const { going, affected } = this.#going(items);
		this.#askDelete(going, affected);
	}

	#askDelete(going: { node: NodeRow; file: boolean; dir: boolean }[], affected: number): void {
		const { db, now } = this.#deps;
		const was: DeleteAsk['was'] = {};
		for (const item of going) {
			for (const node of [item.node, ...db.below(item.node.id)]) {
				was[node.id] = [node.ino, node.dirIno, node.size, node.diskHash];
			}
		}
		const ask: DeleteAsk = {
			pages: going.map((item) => ({ id: item.node.id, file: item.file, dir: item.dir })),
			count: affected,
			was
		};
		db.addNotice({
			kind: 'delete-ask',
			page: null,
			parent: null,
			name: null,
			detail: JSON.stringify(ask),
			at: now(),
			key: `delete-ask|${going
				.map((item) => item.node.id)
				.sort()
				.join(',')}`
		});
		for (const item of going) {
			for (const node of [item.node, ...db.below(item.node.id)]) {
				this.#engine.holding.delete(node.id);
				db.set(DELETE_DUE + node.id, null);
			}
			this.#comesBack(item.node);
			this.#forgetDisk(item.node);
		}
	}

	async #delete(
		items: { node: NodeRow; part: 'file' | 'dir'; path: string; since: number }[]
	): Promise<void> {
		const { db } = this.#deps;
		if (items.length === 0) return;
		const { going, affected } = this.#going(items);
		const total = Math.max(1, db.countNodes());
		const newFolders = items.some(
			(item) => item.part === 'dir' && this.#newFolderAt >= item.since - syncLimits.safeSaveHoldMs
		);
		if (
			newFolders ||
			affected > syncLimits.deleteAskOver ||
			(affected > syncLimits.deleteAskLeast && affected / total > syncLimits.deleteAskShare)
		) {
			this.#askDelete(going, affected);
			return;
		}
		for (const item of going) {
			const held = [item.node, ...db.below(item.node.id)].map((node) => node.id);
			await this.deleteOne(item.node, item.file, item.dir);
			for (const id of held) {
				this.#engine.holding.delete(id);
				db.set(DELETE_DUE + id, null);
			}
		}
	}

	async deleteOne(node: NodeRow, file: boolean, dir: boolean): Promise<void> {
		const { db } = this.#deps;
		if (node.kind === 'teamspace' || node.kind === 'private' || node.state !== 'live') {
			this.#putBack(node, 'put-back');
			return;
		}
		const fileGone = file || !node.filePath;
		const dirGone = dir || !node.dirPath;
		if (fileGone && !dirGone && node.kind === 'note') {
			await this.#saveAll([{ node, path: '', text: '' }]);
			db.putNode({ id: node.id, filePath: null });
			return;
		}
		const targets =
			dirGone && !fileGone
				? db.children(node.id).filter((child) => child.state === 'live')
				: [node];
		for (const target of targets) {
			const seen: Record<string, string> = {};
			for (const item of [target, ...db.below(target.id)]) seen[item.id] = seenOf(item);
			db.set(DELETE_SENT + target.id, String(this.#deps.now()));
			const answer = await this.#deps.api.call('syncDelete', { pageId: target.id, seen });
			if (answer.access === 'unavailable') throw new Trouble('syncDelete', answer.retryAfterMs);
			if (answer.access === 'refused') {
				this.#deps.log('sync_delete_refused', { page: target.id, reason: answer.reason });
				this.#comesBack(target);
				this.#putBack(target, 'put-back');
				continue;
			}
			for (const below of db.below(target.id).reverse()) db.removeNode(below.id);
			db.removeNode(target.id);
			db.set(DELETE_SENT + target.id, null);
			this.#engine.report.deleted++;
		}
		if (dirGone && !fileGone) db.putNode({ id: node.id, dirPath: null, folder: 0, count: 0 });
	}

	#comesBack(node: NodeRow): void {
		for (const item of [node, ...this.#deps.db.below(node.id)]) {
			if (item.kind === 'file') this.#comingBack.add(item.id);
		}
	}

	#putBack(node: NodeRow, kind: 'put-back', why?: PutBackWhy): void {
		this.#forgetDisk(node);
		this.#putBackNotice(node.id, node.title, kind, why);
	}

	#putBackNotice(page: string, title: string, kind: 'put-back', why?: PutBackWhy): void {
		const { db } = this.#deps;
		this.#putBacks++;
		const node = db.node(page);
		const from = why && node?.parent ? (db.node(node.parent)?.title ?? null) : null;
		const key = JSON.stringify([kind, why ?? null, from]);
		const held = this.#backs.get(key) ?? { why: why ?? null, from, pages: [] };
		if (!held.pages.some((each) => each.id === page)) held.pages.push({ id: page, title });
		this.#backs.set(key, held);
		if (this.#grouping === 0) this.#tellPutBacks();
	}

	#tellPutBacks(): void {
		const { db, now } = this.#deps;
		for (const { why, from, pages } of this.#backs.values()) {
			const [first] = pages;
			if (!first) continue;
			const ids = pages.map((page) => page.id);
			const nodes = ids.map((id) => db.node(id)).filter((node) => node !== null);
			const group = why
				? groupFrom(db, nodes)
				: { items: pages.length, folders: 0, pages: pages.length };
			db.addNotice({
				kind: 'put-back',
				page: first.id,
				parent: null,
				name: first.title,
				detail: JSON.stringify({
					...(why ?? {}),
					...(from ? { from } : {}),
					group,
					...(ids.length > 1 ? { pageIds: ids } : {})
				}),
				at: now(),
				key: `put-back|${first.id}|${now()}`
			});
		}
		this.#backs.clear();
	}

	#askMove(
		page: string,
		title: string,
		parent: string,
		ask: object,
		to: string,
		pageIds: string[] = [page]
	): void {
		const { db, now } = this.#deps;
		db.addNotice({
			kind: 'move-ask',
			page,
			parent,
			name: title,
			detail: JSON.stringify({ ...ask, to, ...(pageIds.length > 1 ? { pageIds } : {}) }),
			at: now(),
			key: `move-ask|${[...pageIds].sort().join(',')}|${parent}`
		});
	}

	#forgetDisk(node: NodeRow): void {
		const { db } = this.#deps;
		for (const item of [node, ...db.below(node.id)]) {
			if (item.filePath) db.putNode({ id: item.id, diskHash: REWRITE });
			if (item.dirPath) db.set(`${PUT_BACK}${item.id}`, '1');
		}
	}

	#putBackGone(item: { node: NodeRow; part: 'file' | 'dir' }): void {
		const { db } = this.#deps;
		if (item.part === 'file') {
			db.putNode({ id: item.node.id, diskHash: REWRITE });
			return;
		}
		db.set(`${PUT_BACK}${item.node.id}`, '1');
		for (const below of db.below(item.node.id)) {
			if (below.filePath) db.putNode({ id: below.id, diskHash: REWRITE });
			if (below.dirPath) db.set(`${PUT_BACK}${below.id}`, '1');
		}
	}

	#forgetPutBacks(keyed: Map<string, { path: string; entry: Entry }>): void {
		const { db } = this.#deps;
		for (const key of db.keys(PUT_BACK)) {
			const node = db.node(key.slice(PUT_BACK.length));
			const here = node?.dirPath ? keyed.get(nameKey(node.dirPath)) : undefined;
			if (!node?.dirPath || node.state !== 'live' || here?.entry.dir) db.set(key, null);
		}
	}

	#keepLocal(path: string, kind: 'not-uploaded' | 'kept-on-mac', page: string | null = null): void {
		const { db, now } = this.#deps;
		if (!db.keepLocal(path, kind, now())) return;
		db.addNotice({
			kind,
			page,
			parent: null,
			name: baseName(path),
			detail: JSON.stringify({ path }),
			at: now(),
			key: `${kind}|${path}`
		});
	}

	#idOfPath(): (path: string) => string | null {
		const index = this.#pathIndex();
		return (path) => index.get(nameKey(path)) ?? null;
	}

	#pathIndex(): Map<string, string> {
		const index = new Map<string, string>();
		for (const node of this.#deps.db.nodes()) {
			if (node.state !== 'live') continue;
			if (node.filePath) index.set(nameKey(node.filePath), node.id);
			if (node.dirPath && node.kind === 'note') index.set(nameKey(`${node.dirPath}.md`), node.id);
		}
		return index;
	}

	async sendNotices(): Promise<void> {
		const { db, api } = this.#deps;
		const server = new Set([
			'not-uploaded',
			'put-back',
			'kept-on-mac',
			'move-ask',
			'stopped',
			'delete-ask'
		]);
		for (const [key, value] of db.entries(INBOX_DONE)) {
			const done = JSON.parse(value) as { kind: 'move-ask'; workspaceId: string; pageId: string };
			const answer = await api.call('syncNotice', { ...done, done: true });
			if (answer.access === 'unavailable') return;
			db.set(key, null);
		}
		const byFolder = new Map(db.workspaces().map((workspace) => [workspace.folder, workspace.id]));
		for (const notice of db.unsentNotices()) {
			const detail = notice.detail
				? (JSON.parse(notice.detail) as { path?: string; reason?: string })
				: {};
			const page = pagesOf(notice)[0] ?? null;
			const workspaceId =
				(page ? db.node(page)?.workspace : undefined) ??
				(detail.path ? byFolder.get(detail.path.split('/')[0] ?? '') : undefined);
			if (!server.has(notice.kind) || !workspaceId) {
				db.markNotice(notice.id, { sent: 1 });
				continue;
			}
			const reason =
				notice.kind === 'stopped'
					? stopReasonOf(notice)
					: notice.kind === 'put-back'
						? (movedBackReasons.find((known) => known === detail.reason) ?? null)
						: null;
			const { items, folders, pages } = groupOf(db, notice);
			const group = { items, folders, pages };
			const together = ['put-back', 'move-ask', 'delete-ask'].includes(notice.kind);
			const answer = await api.call('syncNotice', {
				kind: notice.kind as 'put-back',
				workspaceId,
				...(page ? { pageId: page } : {}),
				...(notice.parent ? { parentId: notice.parent } : {}),
				...(notice.name && !page ? { name: notice.name } : {}),
				...(reason ? { reason } : {}),
				...(together && (group.items > 1 || group.folders > 0) ? { group } : {})
			});
			if (answer.access === 'unavailable') return;
			db.markNotice(notice.id, { sent: 1 });
		}
	}

	inboxDone(notice: NoticeRow): string | null {
		const { db } = this.#deps;
		if (!notice.sent || (notice.kind !== 'move-ask' && notice.kind !== 'delete-ask')) return null;
		const pageId = pagesOf(notice)[0];
		const workspaceId = pageId ? db.node(pageId)?.workspace : undefined;
		if (!pageId || !workspaceId) return null;
		return JSON.stringify({ kind: notice.kind, workspaceId, pageId });
	}

	answered(notice: NoticeRow, done: string | null = this.inboxDone(notice)): void {
		if (done) this.#deps.db.set(`${INBOX_DONE}${notice.id}`, done);
	}
}

const seenOf = (node: NodeRow): string =>
	node.kind === 'file'
		? (node.cloudHash ?? `gen:${node.fileGen ?? 0}`)
		: (node.cloudHash ?? textHash(''));

interface Uploaded {
	pageId: string;
	type: string;
	size: number;
	generation?: number;
	hash?: string;
}

function copyOf(sent: Uploaded, bytes: Uint8Array, entry: Entry, again: boolean): Partial<NodeRow> {
	const generation = sent.generation ?? 1;
	const hash = hashText(bytes);
	const same = sent.hash === undefined ? !again && generation === 1 : sent.hash === hash;
	return same
		? { fileGen: generation, cloudHash: `gen:${generation}`, diskHash: hash, ...facts(entry) }
		: {
				fileGen: generation,
				cloudHash: 'gen:1',
				diskHash: generation === 1 ? (sent.hash ?? null) : null,
				ino: entry.ino,
				size: null,
				mtimeMs: null
			};
}

function isSomewhere(scan: Scan, create: WaitingCreate): boolean {
	for (const entry of scan.values()) {
		if (entry.ino === create.ino && entry.dir === create.dir) return true;
	}
	return false;
}

const withLast = (list: string[], item: string): string[] => [
	...list.filter((other) => other !== item),
	item
];

const sameTitle = (a: string, b: string): boolean => tidy(a) === tidy(b);
const tidy = (title: string): string => title.replace(/[\s\p{Cc}\p{Cf}]+/gu, '');

const copyHere = (node: NodeRow): number =>
	Number(/^gen:(\d+)$/.exec(node.cloudHash ?? '')?.[1] ?? 0);

const facts = (entry: FileFacts) => ({ ino: entry.ino, size: entry.size, mtimeMs: entry.mtimeMs });

const sameFacts = (a: FileFacts, b: FileFacts | null) =>
	b !== null && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

const SAVES_ROOM = sharedLimits.syncSaveBodyBytes - '{"saves":[]}'.length;

function inCalls<T extends { save: TextSave }>(saves: T[]): { calls: T[][]; tooLarge: T[] } {
	const calls: T[][] = [];
	const tooLarge: T[] = [];
	let call: T[] = [];
	let bytes = 0;
	for (const item of saves) {
		const size = utf8Length(JSON.stringify(item.save)) + 1;
		if (size > SAVES_ROOM) {
			tooLarge.push(item);
			continue;
		}
		if (call.length >= sharedLimits.syncSavesPerCall || bytes + size > SAVES_ROOM) {
			calls.push(call);
			call = [];
			bytes = 0;
		}
		call.push(item);
		bytes += size;
	}
	if (call.length) calls.push(call);
	return { calls, tooLarge };
}

function isBelowAny(
	db: { node(id: string): NodeRow | null },
	node: NodeRow,
	set: Map<string, unknown>
): boolean {
	for (let parent = node.parent, steps = 0; parent && steps < 100; steps++) {
		if (set.has(parent)) return true;
		parent = db.node(parent)?.parent ?? null;
	}
	return false;
}
