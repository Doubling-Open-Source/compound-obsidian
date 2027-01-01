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
	COPY_HELD,
	DELETE_SENT,
	FROM_BEFORE,
	LEFT_BEHIND,
	MOVED_OUT,
	OWN_FOLDER,
	OLD_NUMBER,
	PUT_BACK,
	PUT_OVER,
	SAME_FOLDER,
	stopDetail,
	stopReasonOf,
	type NodeRow,
	type NoticeRow
} from './store.ts';
import { Copies, identity, rememberNumber, rememberText, rootOf } from './copies.ts';
import { ShownCopies } from './shown.ts';
import { hashText, REWRITE, type FileFacts, type Scan } from './disk.ts';
import { Trouble, type Engine } from './engine.ts';
import { GONE, SHARED } from './layout.ts';
import {
	ownFolders,
	ownFolderSeen,
	seeOwnFolder,
	Whereabouts,
	type OwnFolder,
	type OwnFolderSeen
} from './own-folders.ts';
import {
	forgetCreate,
	keepCreate,
	newCreateKey,
	waitingCreates,
	waitsHere,
	type WaitingCreate
} from './create-key.ts';
import { utf8Length } from './bytes.ts';
import { agreedPages, seenOf, type NotDeleted } from './deletes.ts';
import { folderFor, groupFrom, groupOf, pagesOf, type MovedBack } from './lines.ts';

type Entry = FileFacts & { dir: boolean };

const LEFT_BEHIND_FORGOTTEN_MS = 10 * 60_000;

/** How long files may still arrive in a folder the person was told stays here. */
const STILL_ARRIVING_MS = 10 * 60_000;

const isOwnPlace = (node: NodeRow) => node.kind === 'teamspace' || node.kind === 'private';

/** A page that was gone and is to be written again, and one that the client has set out to write. */
const GONE_BEFORE = '1';
const WRITTEN_AGAIN = '2';

const TOLD_KEPT = new Set(['not-uploaded', 'kept-on-mac']);

interface Change {
	node: NodeRow;
	path: string;
	text: string;
	facts?: FileFacts;
}

interface ChangedFile {
	node: NodeRow;
	path: string;
	bytes: Uint8Array;
	facts: FileFacts;
}

const isNotePath = (path: string) => splitExtension(baseName(path)).ext.toLowerCase() === '.md';

const canEdit = (node: NodeRow) => node.level === 'edit' || node.level === 'full';

interface Move {
	node: NodeRow;
	part: 'file' | 'dir';
	to: string;
	from: string;
	/** The number on disk of what moved. */
	ino: number;
}

interface ReadyMove {
	move: Move;
	node: NodeRow;
	owner: NodeRow;
	from: string;
	renamed: boolean;
	title: string;
}

export interface DeleteAsk {
	/** `hasFile` says whether the page had a file of its own. */
	pages: { id: string; file: boolean; dir: boolean; hasFile?: boolean }[];
	count: number;
	was?: Record<string, [number | null, number | null, number | null, string | null]>;
	/** Kept here for when the pages are gone. */
	workspace?: string;
}

type PutBackWhy = MovedBack | { reason: Exclude<NotDeleted, 'stuck'> };

/** What Compound's answer to a delete means. It says "no-access" for a page already gone, too. */
const whyNotDeleted = (reason: string) =>
	reason === 'changed-since'
		? 'changed'
		: reason === 'needs-edit' || reason === 'needs-edit-above'
			? 'not-allowed'
			: 'failed';

/** How many files in each other's places are followed to put them all back. */
const MOST_SWAPPED = 50;

interface PutBacks {
	why: PutBackWhy | null;
	from: string | null;
	pages: { id: string; title: string }[];
}

const INBOX_DONE = 'inboxDone:';
/** A missing file or folder whose delete is to be sent, kept through a restart. */
const DELETE_DUE = 'deleteDue:';

/**
 * The kinds of change that each wait on their own while Compound is busy. A new note or folder goes
 * up as a page; a new file, or a file's new copy, as a file.
 */
type Sends = 'page' | 'file' | 'delete';

export interface Pushed {
	/** A file is held for a moment, so the folder is looked at again soon. */
	waiting: boolean;
	lookedMs: number;
	/** How long until what Compound was too busy to take can be sent again, or null for nothing. */
	againMs: number | null;
}

/** How many times the folder is read when something in it moves meanwhile. */
const SCAN_TRIES = 3;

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
	/** Until when each waits because Compound is busy. */
	readonly #busyUntil: Record<Sends, number> = { page: 0, file: 0, delete: 0 };

	/** On phones, a missing file counts as deleted only if Obsidian reported it; others are put back. */
	readonly #confirmsDelete: ((path: string) => boolean) | null;
	readonly #holdsMissing: ((path: string) => boolean) | null;
	readonly #saveRecords: (() => Promise<void>) | null;
	readonly #copies: Copies;
	readonly #shown: ShownCopies;

	constructor(
		engine: Engine,
		hooks: {
			confirmsDelete?: (path: string) => boolean;
			holdsMissing?: (path: string) => boolean;
			saveRecords?: () => Promise<void>;
		} = {}
	) {
		this.#engine = engine;
		const { db: store, api, now } = engine.deps;
		this.#shown = new ShownCopies(store, (input) => api.call('syncCopies', input), now);
		this.#copies = new Copies(store, {
			read: (path) => engine.deps.disk.read(path),
			numbersArePaths: engine.deps.disk.numbersArePaths === true,
			sentHash: (path, text) => textHash(this.#cloudForm(path, text)),
			shown: (copies) => this.#shown.ask(copies)
		});
		this.#confirmsDelete = hooks.confirmsDelete ?? null;
		this.#holdsMissing = hooks.holdsMissing ?? null;
		this.#saveRecords = hooks.saveRecords ?? null;
		engine.lookFirst = async () => {
			await this.push({ skipBeingWritten: true });
		};
		const { db } = engine.deps;
		for (const key of db.keys(DELETE_DUE)) {
			const id = key.slice(DELETE_DUE.length);
			engine.holding.add(id);
			for (const node of db.below(id)) engine.holding.add(node.id);
		}
		for (const id of agreedPages(db)) engine.holding.add(id);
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
		const { scan: found, away, lost } = await this.#ownFoldersBack(await this.#scan());
		let scan = found;
		if (await this.#undoReplaced(scan)) scan = await this.#scan();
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

		const numbers = new Map<number, string>();
		for (const [path, { dir, ino }] of scan) if (!dir) numbers.set(ino, path);
		let changed: Change[] = [];
		let changedFiles: ChangedFile[] = [];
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
					found.entry.mtimeMs !== node.mtimeMs ||
					(node.diskHash === REWRITE && db.get(CAME_BACK + node.id) !== null)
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
					// An app that saves by putting a new file in its place gives it another number. The page is
					// still known by it when the file is moved before the change has been sent. While the old
					// one is still in the folder, this is another file with the name the page had.
					const { ino } = found.entry;
					const isChanged = found.entry.size !== node.size || found.entry.mtimeMs !== node.mtimeMs;
					const isAnothers = () =>
						nodes.some(
							(other) => other.id !== node.id && other.state === 'live' && other.ino === ino
						);
					// In the place of another page, its number may have been given to that page's new file. A
					// page that is leaving the device takes the new one then, so that both are still known.
					const itsOld = node.ino === null ? undefined : numbers.get(node.ino);
					const isElsewhere =
						itsOld !== undefined && (node.state === 'live' || !known.has(nameKey(itsOld)));
					if (
						ino !== node.ino &&
						isChanged &&
						!isElsewhere &&
						(node.state !== 'live' || !isAnothers())
					) {
						if (hash !== node.diskHash) rememberNumber(db, node);
						db.putNode({ id: node.id, ino });
					}
					const lateSave =
						!writing &&
						node.kind === 'note' &&
						hash !== node.diskHash &&
						this.#engine.isLateSave?.(node.id, new TextDecoder().decode(bytes));
					if (writing) {
						beingWritten.add(node.id);
					} else if (hash === node.diskHash) {
						db.set(OLD_NUMBER + node.id, null);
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
		// Before anything is sent, so that it is done without a connection too.
		const goneFiles = scan.truncated ? [] : missing.filter(({ part }) => part === 'file');
		const goneNodes = goneFiles.map(({ node }) => node);
		const { over, unsure } = await this.#putBackOver(changed, changedFiles, scan, goneNodes);
		// Until Compound has said who could read them, these are looked at again as they are now.
		if (beingWritten.size === 0 && !scan.truncated && unsure.size === 0) {
			this.#copies.noteGone(goneNodes);
		}
		const isLeft = ({ node }: { node: NodeRow }) => !over.has(node.id) && !unsure.has(node.id);
		changed = changed.filter(isLeft);
		changedFiles = changedFiles.filter(isLeft);
		const own = new Set<string>();
		for (const workspace of workspaceFolders.values()) {
			own.add(nameKey(workspace.folder!));
			own.add(nameKey(`${workspace.folder}/${SHARED}`));
			own.add(nameKey(`${workspace.folder}/${GONE}`));
		}
		for (const path of away) {
			for (const name of ['', `/${SHARED}`, `/${GONE}`]) own.add(nameKey(path + name));
		}
		const time = now();
		this.#copies.follow(scan, known, nodes, time);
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
				const [to, { ino }] = match;
				moves.push({ node: item.node, part: item.part, to, from: item.path, ino });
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
					moves.push({ node, part, to: match[0], from: path, ino });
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
			const { ino } = found.entry;
			moves.push({ node: item.node, part: 'dir', to: found.path, from: item.path, ino });
			byIno.delete(identity(found.entry));
			sentDirs.add(key);
			stillMissing.splice(stillMissing.indexOf(item), 1);
		}
		// A copy that waits for an answer is never taken for a page that comes back later.
		for (const [id, [path]] of byIno) if (db.localReason(path) === COPY_HELD) byIno.delete(id);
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
		if (this.#forgetKeptGone(keyed, scan, movedDirs, time)) waiting = true;
		const missingNow = new Set(stillMissing.map((item) => item.path));
		for (const { path } of lost) missingNow.add(path);
		for (const path of [...this.#missingSince.keys()]) {
			if (!missingNow.has(path)) this.#missingSince.delete(path);
		}
		this.#engine.holding.clear();
		const agreed = agreedPages(db);
		for (const id of agreed) this.#engine.holding.add(id);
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
		/** Pages with a file or folder that was moved. Those are there, with what was typed in them. */
		const movedAway = new Set(moves.map((move) => move.node.id));
		/** Folders that only Compound can remove, and that aren't there: the highest has the rest in it. */
		const lostFolders = [
			...lost.map(({ path }) => path),
			...stillMissing
				.filter(({ node, part }) => part === 'dir' && isOwnPlace(node))
				.map(({ path }) => path)
		].map((path) => ({ path, key: nameKey(path) }));
		const lostWith = (path: string) => {
			const key = nameKey(path);
			return lostFolders.find((lost) => key === lost.key || key.startsWith(`${lost.key}/`)) ?? null;
		};
		/** Since when each has been missing. All that was in one is written again in the same look. */
		const lostSince = new Map<string, number>();
		const removedByPerson = new Set<string>();
		for (const { path, key } of lostFolders) {
			const since = this.#missingSince.get(path) ?? time;
			this.#missingSince.set(path, since);
			lostSince.set(key, since);
			if (!this.#confirmsDelete || this.#confirmsDelete(path)) removedByPerson.add(key);
		}
		this.removedFolders.clear();
		/** Those of them that are made again in this look. */
		const madeAgain = new Set<string>();
		for (const item of stillMissing) {
			if (item.node.state !== 'live') continue;
			if (agreed.has(item.node.id)) {
				this.#missingSince.delete(item.path);
				continue;
			}
			const cameBack = db.get(CAME_BACK + item.node.id);
			const isWritten =
				item.part === 'file'
					? db.node(item.node.id)?.diskHash !== REWRITE
					: db.get(PUT_BACK + item.node.id) === null;
			if (cameBack === WRITTEN_AGAIN && isWritten) {
				// It was written, and the person has deleted it since.
				db.set(CAME_BACK + item.node.id, null);
			} else if (cameBack !== null) {
				this.#putBackGone(item, movedAway);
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
			const lostFolder = lostWith(item.path);
			const isWithLost = lostFolder !== null && removedByPerson.has(lostFolder.key);
			/** It may be on its way to somewhere else in the folder until then. */
			const isLostForGood =
				isWithLost &&
				this.#engine.caughtUp &&
				!scan.truncated &&
				time - (lostSince.get(lostFolder.key) ?? time) >= syncLimits.safeSaveHoldMs;
			if (leased.has(item.node.id)) {
				// Written again once it is no longer open.
				if (isLostForGood) db.set(CAME_BACK + item.node.id, GONE_BEFORE);
				waiting = true;
				this.#engine.holding.add(item.node.id);
				continue;
			}
			const hold = () => {
				for (const node of [item.node, ...db.below(item.node.id)])
					this.#engine.holding.add(node.id);
			};
			if (
				!isWithLost &&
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
			if (isWithLost) {
				db.set(DELETE_DUE + item.node.id, null);
				if (!isLostForGood) {
					hold();
					if (this.#engine.caughtUp && !scan.truncated) waiting = true;
				} else {
					this.#missingSince.delete(item.path);
					// Until it is there again, it is still to be written and not deleted.
					this.#putBackGone(item, movedAway);
					madeAgain.add(lostFolder.key);
					if (isOwnPlace(item.node) && nameKey(item.path) === lostFolder.key) {
						this.#putBackNotice(item.node.id, item.node.title, 'put-back', { reason: 'removed' });
					}
				}
				continue;
			}
			if (
				!this.#seen.has(nameKey(item.path)) &&
				!db.get(DELETE_DUE + item.node.id) &&
				!this.#confirmsDelete?.(item.path)
			) {
				this.#missingSince.delete(item.path);
				this.#putBackGone(item, movedAway);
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
		for (const own of lost) {
			// One that wasn't there before is made with the first page in it.
			if (ownFolderSeen(db, own.key) === null) continue;
			if (!removedByPerson.has(nameKey(own.path))) {
				// The person is asked whether to put its pages back.
				db.set(own.key, null);
				continue;
			}
			this.removedFolders.add(own.path);
			if (!this.#engine.caughtUp || scan.truncated) continue;
			const since = lostSince.get(nameKey(own.path)) ?? time;
			if (time - since < syncLimits.safeSaveHoldMs) {
				waiting = true;
				continue;
			}
			this.removedFolders.delete(own.path);
			this.#missingSince.delete(own.path);
			db.set(own.key, null);
			if (own.above === null) await disk.ensureDir(own.path);
			else if (!madeAgain.has(nameKey(own.path))) continue;
			this.#tellOwnFolder(own, 'removed');
		}
		// Many pages that go one after another, as when a folder is taken to another disk, may not be
		// all of it yet. What to do about them is only clear once it stops.
		const isGoingOn =
			stillMissing.length > this.#missingBefore &&
			stillMissing.length > syncLimits.deleteAskLeast &&
			this.#missingBefore > 0;
		this.#missingBefore = stillMissing.length;
		if (isGoingOn && deletes.length > 0) {
			for (const item of deletes) db.set(DELETE_DUE + item.node.id, null);
			deletes.length = 0;
			waiting = true;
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

		const lone = this.#loneNotes(nodes, moves, keyed);
		const comeLater: string[] = [];
		for (const [path, entry] of newPaths) {
			if (entry.dir && lone.unsettled.has(nameKey(path))) comeLater.push(path);
		}
		if (comeLater.length > 0) {
			waiting = true;
			newPaths = newPaths.filter(
				([path]) => !comeLater.some((dir) => path === dir || path.startsWith(`${dir}/`))
			);
		}
		const copies = await this.#copies.hold(newPaths, owners, lone.notes, scan, time);
		const sendable = new Set(copies.send.map(([path]) => path));
		const unsureNew = copies.isUnsure
			? newPaths.filter(([path]) => !sendable.has(path) && db.localReason(path) === null)
			: [];
		for (const [path, entry] of unsureNew) if (entry.dir) comeLater.push(path);
		const unsureFiles = unsureNew.filter(([, entry]) => !entry.dir).length + unsure.size;
		const isUnsure = copies.isUnsure || unsure.size > 0;
		if (isUnsure) waiting = true;
		newPaths = copies.send;
		newPaths = this.#joinNotes(newPaths, owners, lone.notes, time);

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
		const coming = new Set(comeLater.map(nameKey));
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
				unsureFiles +
				copiesHeld,
			copiesHeld + unsureFiles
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
		if (waits.size > 0 || isUnsure) {
			// What is missing may be what a new note or file here takes the place of, so nothing is
			// deleted before the new ones are up.
			for (const item of unconfirmed) {
				this.#missingSince.set(item.path, 0);
				for (const node of [item.node, ...db.below(item.node.id)]) {
					this.#engine.holding.add(node.id);
				}
			}
		} else {
			const due = deletes.filter((item) => !taken.has(item.node.id));
			const sure = await this.#reallyGone(due);
			if (sure.length < due.length) waiting = true;
			if (!(await this.#delete(sure))) held.add('delete');
			this.#askPutBack(unconfirmed.filter((item) => !taken.has(item.node.id)));
		}
		this.#tellPutBacks();
		for (const workspace of db.workspaces()) await this.#engine.render(workspace.id);
		if (this.#engine.waitsToMoveBack) waiting = true;
		await this.sendNotices();
		const ends = [...held].map((sends) => Math.max(0, this.#busyUntil[sends] - now()));
		progress?.looked(held.has('page') || held.has('file') || isUnsure);
		return { waiting, lookedMs, againMs: ends.length > 0 ? Math.min(...ends) : null };
	}

	#isBusy(sends: Sends): boolean {
		return this.#deps.now() < this.#busyUntil[sends];
	}

	/** How long until Compound can take another delete: 0 for now. */
	deleteWaitMs(): number {
		return Math.max(0, this.#busyUntil.delete - this.#deps.now());
	}

	/**
	 * Whether Compound answered that it is too busy for this kind of change, and for how long. The rest
	 * of the pass goes on without them. Any other trouble ends the pass.
	 */
	#holdsBusy(
		sends: Sends,
		answer: { access: string; reason?: string; retryAfterMs?: number } | undefined
	): boolean {
		if (answer?.access !== 'unavailable' || answer.retryAfterMs === undefined) return false;
		// Past the app's own count of deletes in the hour, only the deletes wait.
		const isOwnCount = sends === 'delete' && answer.reason === 'budget-hour';
		if (answer.reason !== 'busy' && !isOwnCount) return false;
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
					place: this.#placeName(place) ?? first!.owner.title,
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
			const folder = db.workspace(node.workspace)?.folder;
			const isOut = Boolean(folder) && !nameKey(to).startsWith(`${nameKey(folder!)}/`);
			db.set(MOVED_OUT + node.id, isOut ? '1' : null);
			return null;
		}
		if (node.kind === 'teamspace' || node.kind === 'private') {
			// Noted where it is now, so the same folder is moved back and nothing in it looks new.
			this.#nowAt(move, owners);
			await this.#putBackMove(node, { reason: 'own-place' }, move.part);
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
		const from = this.#nowAt(move, owners);
		const into = db
			.workspaces()
			.find(
				(workspace) =>
					workspace.folder !== null && nameKey(to).startsWith(`${nameKey(workspace.folder)}/`)
			);
		if (into && into.id !== node.workspace) {
			await this.#putBackMove(node, { reason: 'other-workspace' }, move.part);
			return null;
		}
		if (!owner || owner.workspace !== node.workspace) {
			await this.#putBackMove(node, { reason: 'moved-back' }, move.part);
			return null;
		}
		return { move, node, owner, from, renamed: renamed && title !== node.title, title };
	}

	/** Notes where a moved folder or file is now, with everything in it. Says where it was. */
	#nowAt(move: Move, owners: Map<string, NodeRow>): string {
		const { db } = this.#deps;
		const { node, to, part } = move;
		const stored = db.node(node.id) ?? node;
		const from = (part === 'dir' ? stored.dirPath : stored.filePath) ?? move.from;
		db.inTransaction(() => {
			db.putNode({
				id: node.id,
				...(part === 'dir' ? { dirPath: to, dirIno: move.ino } : { filePath: to })
			});
			if (part === 'dir') this.#engine.pathsMoved(from, to);
		});
		if (part === 'dir') {
			const fromKey = nameKey(from);
			for (const [key, held] of [...owners]) {
				if (key !== fromKey && !key.startsWith(`${fromKey}/`)) continue;
				owners.delete(key);
				owners.set(nameKey(to) + key.slice(fromKey.length), db.node(held.id) ?? held);
			}
		}
		return from;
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
				if (answer.access === 'refused') await this.#putBackMove(item.node, null, item.move.part);
				else db.putNode({ id: item.node.id, title: answer.value.title });
			}
			finished.add(item);
		}
	}

	async #moveTogether(group: ReadyMove[], parent: string, finished: Set<ReadyMove>): Promise<void> {
		const { db, api } = this.#deps;
		if (group.length > 1) {
			const answer = await api.call('syncMoves', {
				pageIds: [...new Set(group.map((item) => item.node.id))],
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
						? { reason: answer.reason, place: this.#placeName(parent) ?? item.owner.title }
						: { reason: 'moved-back' },
					item.move.part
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
			const known = this.#knownIn(item.node);
			this.#forgetDisk(item.node);
			if (item.move.part === 'dir') this.#sameFolder(item.node);
			this.#keepKnown(known);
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

	/** This folder, and those in it, go back as they are. No new ones are made in their place. */
	#sameFolder(node: NodeRow): void {
		const { db } = this.#deps;
		for (const item of [node, ...db.below(node.id)]) {
			if (item.dirPath) db.set(`${PUT_BACK}${item.id}`, SAME_FOLDER);
		}
	}

	/** Puts back what was moved, with the edits made in it: the same folder, or the same file. */
	async #putBackMove(node: NodeRow, why: PutBackWhy | null, part: 'file' | 'dir'): Promise<void> {
		const known = this.#knownIn(node);
		this.#putBack(node, 'put-back', why ?? undefined);
		if (part === 'dir') this.#sameFolder(node);
		this.#keepKnown(known);
	}

	/**
	 * What each file in here was last known to hold. It is kept through a move back, so what is typed
	 * before, during or after the move is seen as an edit and never written over.
	 */
	#knownIn(node: NodeRow): Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>> {
		const known = new Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>>();
		for (const { id, kind, filePath, diskHash, cloudHash } of [
			node,
			...this.#deps.db.below(node.id)
		].flatMap((item) => this.#deps.db.node(item.id) ?? [])) {
			if (!filePath || diskHash === REWRITE) continue;
			if (kind === 'note' || kind === 'file') known.set(id, { diskHash, cloudHash });
		}
		return known;
	}

	#keepKnown(known: Map<string, Pick<NodeRow, 'diskHash' | 'cloudHash'>>): void {
		for (const [id, was] of known) this.#deps.db.putNode({ id, ...was });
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

	/**
	 * Pages with a note and no folder yet, by where that folder goes. While a note is being moved, or
	 * is missing, it isn't clear yet whose folder one with its name is, so those places are apart.
	 */
	#loneNotes(
		nodes: readonly NodeRow[],
		moves: readonly Move[],
		keyed: ReadonlyMap<string, { entry: Entry }>
	): { notes: Map<string, NodeRow>; unsettled: Set<string> } {
		const notes = new Map<string, NodeRow>();
		const unsettled = new Set<string>();
		const folderOf = (file: string) => nameKey(splitExtension(file).name);
		const movedTo = new Map<string, string>();
		for (const move of moves) if (move.part === 'file') movedTo.set(move.node.id, move.to);
		for (const node of nodes) {
			if (node.kind !== 'note' || node.state !== 'live') continue;
			if (!node.filePath || node.dirPath || !canEdit(node)) continue;
			const to = movedTo.get(node.id);
			const isThere = keyed.get(nameKey(node.filePath))?.entry.dir === false;
			if (to !== undefined) unsettled.add(folderOf(to)).add(folderOf(node.filePath));
			else if (isThere) notes.set(folderOf(node.filePath), node);
			else if (this.#engine.holding.has(node.id)) unsettled.add(folderOf(node.filePath));
		}
		for (const place of unsettled) notes.delete(place);
		return { notes, unsettled };
	}

	/**
	 * A new folder beside a page's note, with the note's name, is where that page's subpages go, so it
	 * isn't a page of its own. Returns the other new paths.
	 */
	#joinNotes(
		newPaths: [string, Entry][],
		owners: Map<string, NodeRow>,
		notes: ReadonlyMap<string, NodeRow>,
		time: number
	): [string, Entry][] {
		return newPaths.filter(([path, entry]) => {
			const note = entry.dir ? notes.get(nameKey(path)) : undefined;
			if (!note || waitsHere(this.#deps.db, path, entry.ino)) return true;
			owners.set(nameKey(path), note);
			this.#copies.joined(note, entry, time);
			return false;
		});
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
		/** Folders that stay here, and when that was found. */
		const keptDirs = new Map<string, number>();
		for (const { path, reason, at } of db.localFiles()) {
			if (reason === 'not-uploaded') keptDirs.set(nameKey(path), at);
		}
		/** Whether the person was just told about a folder above. Its files may still be arriving. */
		const toldFor = (parent: string) => {
			const now = this.#deps.now();
			for (let at = parent; at !== ''; at = dirName(at)) {
				const kept =
					db.localReason(at) === 'not-uploaded' ? (keptDirs.get(nameKey(at)) ?? now) : null;
				if (kept !== null && now - kept < STILL_ARRIVING_MS) return true;
			}
			return false;
		};
		const made: NodeRow[] = [];
		const madeAt = (node: NodeRow, path: string, dir: boolean) => {
			made.push(node);
			this.#createPaths?.set(nameKey(dir ? `${path}.md` : path), node.id);
			this.#copies.made(node, scan.get(path), this.#deps.now());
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
					this.#keepLocal(path, 'not-uploaded', null, toldFor(parent));
					continue;
				}
				if (!canEdit(owner) && owner.kind !== 'private') {
					this.#keepLocal(path, 'not-uploaded');
					continue;
				}
				// Moved or deleted since the folder was read. The next look finds where it is.
				const there = await disk.stat(path);
				if (there?.dir !== entry.dir || there.ino !== entry.ino) {
					lookAgain = true;
					if (entry.dir) moving.push(path);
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

	/**
	 * Undoes what put a page's file over one in another place: a copy is kept, and the page it was put
	 * over gets its own text again. Gives the ids of those pages, and of those that Compound hasn't said
	 * it about yet.
	 */
	async #putBackOver(
		changes: Change[],
		files: ChangedFile[],
		scan: Scan,
		gone: readonly NodeRow[]
	): Promise<{ over: Set<string>; unsure: Set<string> }> {
		const { over, maybe } = await this.#copies.putOver([...changes, ...files], scan, gone);
		await this.#putBackThese(over, changes, files);
		// After the others, which need no connection.
		const more = await this.#copies.shownOver(maybe);
		await this.#putBackThese(more.over, changes, files);
		return { over: new Set([...over, ...more.over]), unsure: more.unsure };
	}

	async #putBackThese(
		over: ReadonlySet<string>,
		changes: Change[],
		files: ChangedFile[]
	): Promise<void> {
		const { db } = this.#deps;
		if (over.size === 0) return;
		const notes = changes.filter(({ node }) => over.has(node.id));
		for (const change of notes) {
			const mark = PUT_OVER + change.node.id;
			if (db.get(mark) === null) db.set(mark, change.text);
			await this.#keepAndPutBack(change.node, change);
		}
		for (const { node, path } of files) {
			if (over.has(node.id)) await this.#asideAndPutBack(node, path);
		}
		await this.#engine.writeAgain(notes.map(({ node }) => node.id));
	}

	async #keepAndPutBack(node: NodeRow, change: Change): Promise<void> {
		const { db, disk, now } = this.#deps;
		const kept = await disk.keepCopy(
			baseName(change.path) || `${node.title}.md`,
			change.text,
			now()
		);
		// Compound's text goes over the file whose text was kept, and not over one saved since.
		const stat = change.facts ? null : await disk.stat(change.path);
		const seen = change.facts ?? (stat && !stat.dir ? facts(stat) : {});
		db.putNode({ id: node.id, ...seen, diskHash: REWRITE });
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
		await this.#asideAndPutBack(node, path);
		return true;
	}

	/** Keeps a file as a copy, and Compound's is written in its place. */
	async #asideAndPutBack(node: NodeRow, path: string): Promise<void> {
		const { db, disk, now } = this.#deps;
		const aside = await disk.setAside(path, now());
		db.putNode({ id: node.id, cloudHash: null, diskHash: null, filePath: null, ino: null });
		db.addNotice({
			kind: 'set-aside',
			page: node.id,
			parent: null,
			name: node.title,
			detail: JSON.stringify({ path: aside }),
			at: now(),
			key: `set-aside|${aside}`
		});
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
				found.push({ node: db.node(node.id)!, part, to, from, ino: match[1].ino });
				byIno.delete(key);
				arrived.add(page.id);
			}
			if (arrived.size > 0) this.askAboutTheRest(notice, (page) => !arrived.has(page));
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

	/** Closes a question about deletes, and asks a new one about those of its pages still to be asked about. */
	askAboutTheRest(notice: NoticeRow, isStillAsked: (page: string) => boolean): void {
		const { db } = this.#deps;
		const ask = JSON.parse(notice.detail ?? '{}') as DeleteAsk;
		db.markNotice(notice.id, { open: 0 });
		this.answered(notice);
		const pages = (ask.pages ?? []).filter((page) => isStillAsked(page.id));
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
			pages: going.map(({ node, file, dir }) => ({
				id: node.id,
				file,
				dir,
				hasFile: node.filePath !== null
			})),
			count: affected,
			was,
			workspace: going[0]?.node.workspace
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

	/**
	 * The items that are nowhere in the folder, by name or by number, in a look taken just before they
	 * are deleted. A folder dragged about while it is being looked at can be missed twice in a row.
	 */
	async #reallyGone<T extends { node: NodeRow; part: 'file' | 'dir'; path: string }>(
		items: T[]
	): Promise<T[]> {
		if (items.length === 0) return items;
		const { db, disk } = this.#deps;
		const scan = await disk.scan();
		if (scan.truncated) return [];
		const paths = new Set([...scan.keys()].map((path) => nameKey(path)));
		const numbers = new Set([...scan.values()].map(identity));
		// A file that was put over another page's, and has been saved as that page's, is no longer here.
		for (const { state, filePath, ino } of db.nodes()) {
			if (state !== 'live' || !filePath || ino === null) continue;
			if (scan.get(filePath)?.ino === ino) numbers.delete(`f${ino}`);
		}
		const isHere = (node: NodeRow, part: 'file' | 'dir') => {
			const [path, ino] = part === 'dir' ? [node.dirPath, node.dirIno] : [node.filePath, node.ino];
			if (path === null) return false;
			if (paths.has(nameKey(path))) return true;
			return ino !== null && numbers.has(`${part === 'dir' ? 'd' : 'f'}${ino}`);
		};
		return items.filter(({ node, part }) => !isHere(db.node(node.id) ?? node, part));
	}

	/**
	 * Reads the folder. Something moved while it is read can be seen in its old place and its new one,
	 * where it would look like a new copy, so the folder is then read again.
	 */
	async #scan(): Promise<Scan> {
		const { disk } = this.#deps;
		for (let tries = 1; ; tries++) {
			const scan = await disk.scan();
			const moved = await this.#movedInScan(scan);
			if (moved.length === 0) return scan;
			if (tries < SCAN_TRIES) continue;
			for (const path of moved) {
				for (const found of [...scan.keys()]) {
					if (found === path || found.startsWith(`${path}/`)) scan.delete(found);
				}
			}
			return scan;
		}
	}

	/** Paths of what was seen twice and is no longer there. A file with two names is there twice. */
	async #movedInScan(scan: Scan): Promise<string[]> {
		const paths = new Map<string, string[]>();
		for (const [path, entry] of scan) {
			const key = identity(entry);
			paths.set(key, [...(paths.get(key) ?? []), path]);
		}
		const moved: string[] = [];
		for (const twice of paths.values()) {
			if (twice.length < 2) continue;
			for (const path of twice) {
				const now = await this.#deps.disk.stat(path);
				if (now?.ino !== scan.get(path)!.ino) moved.push(path);
			}
		}
		return moved;
	}

	/**
	 * Moves a workspace's folder, or `Shared` in it, back to its place when it was moved or renamed.
	 * The same folder goes back, with what was changed in it. Gives what is on disk after that, where
	 * the ones are that the disk wouldn't move, and the ones that aren't in the folder at all.
	 */
	async #ownFoldersBack(
		firstScan: Scan
	): Promise<{ scan: Scan; away: string[]; lost: OwnFolder[] }> {
		const { db, disk } = this.#deps;
		const engine = this.#engine;
		const owns = ownFolders(db);
		let scan = firstScan;
		let found = new Whereabouts(scan);
		// Those of a workspace the person has left are no longer kept in their place. One that is
		// somewhere else by then is never taken for a new page.
		for (const key of db.keys(OWN_FOLDER)) {
			if (owns.some((own) => own.key === key)) continue;
			const seen = ownFolderSeen(db, key);
			const now = seen ? found.folderNumbered(seen.ino) : undefined;
			if (now !== undefined && now !== seen!.path) db.set(`${LEFT_BEHIND}${seen!.ino}`, now);
			db.set(key, null);
		}
		const first = found;
		const away = new Map<string, string>();
		const isHere = (own: OwnFolder) =>
			found.folder(own.path)?.ino === ownFolderSeen(db, own.key)?.ino;
		/** The ones that are somewhere else. `Shared` goes with its workspace's folder. */
		const misplaced = () => {
			const others: { own: OwnFolder; seen: OwnFolderSeen; now: string }[] = [];
			for (const own of owns) {
				const seen = ownFolderSeen(db, own.key);
				if (!seen || away.has(own.key) || isHere(own)) continue;
				const above = (other: OwnFolder) =>
					other.above === null && other.workspace.id === own.workspace.id;
				if (own.above && owns.some((other) => above(other) && away.has(other.key))) continue;
				if (own.above && others.some((other) => above(other.own))) continue;
				const now = found.folderNumbered(seen.ino);
				if (now === undefined || !found.holdsPages(db, own, seen, now)) continue;
				others.push({ own, seen, now });
			}
			return others;
		};
		/** Its pages stay known where they are, so nothing in it looks new. */
		const leave = ({ own, seen, now }: { own: OwnFolder; seen: OwnFolderSeen; now: string }) => {
			engine.pathsMoved(seen.path, now, own.workspace.id);
			seeOwnFolder(db, own, seen.ino, now);
			away.set(own.key, now);
		};
		// Each goes back once, or twice when another waits for its place. A folder that is still somewhere
		// else after that stays there, so that a look always ends.
		let tries = owns.length * 3;
		for (let others = misplaced(); others.length > 0; others = misplaced()) {
			if (tries-- <= 0) {
				for (const other of others) leave(other);
				break;
			}
			const numbers = new Set(owns.map((own) => ownFolderSeen(db, own.key)?.ino));
			const inTheWay = ({ own }: { own: OwnFolder }) => found.folder(own.path);
			const next =
				others.find((other) => !inTheWay(other)) ??
				others.find((other) => !numbers.has(inTheWay(other)!.ino));
			if (!next) {
				// Each waits for the place of another, so what is in the way of the first makes room.
				const [one] = others;
				const { path } = inTheWay(one!)!;
				let spare = 2;
				while (found.folder(`${path} ${spare}`)) spare++;
				if (!(await engine.moveBack(path, `${path} ${spare}`))) leave(one!);
			} else {
				const { own, seen, now } = next;
				const here = inTheWay(next);
				if (here && !(await disk.remove(here.path))) {
					// Something else was put in its place, which is its folder from now on. What is still in
					// the old one goes back by itself, and the old one is never taken for a new page.
					if (!found.holdsPages(db, own, seen, here.path)) db.set(`${LEFT_BEHIND}${seen.ino}`, now);
					if (seen.path !== own.path) engine.pathsMoved(seen.path, own.path, own.workspace.id);
					seeOwnFolder(db, own, here.ino);
					continue;
				}
				if (await engine.moveBack(now, own.path)) {
					if (seen.path !== own.path) engine.pathsMoved(seen.path, own.path, own.workspace.id);
					seeOwnFolder(db, own, seen.ino);
					// One that is where it was last seen has another name in Compound now.
					if (first.folderNumbered(seen.ino) !== seen.path) this.#tellOwnFolder(own, 'own-place');
				} else leave(next);
			}
			scan = await this.#scan();
			found = new Whereabouts(scan);
		}
		const lost: OwnFolder[] = [];
		for (const own of owns) {
			if (away.has(own.key)) continue;
			const here = found.folder(own.path);
			const seen = ownFolderSeen(db, own.key);
			if (!here) {
				if (!scan.truncated) lost.push(own);
				// In a folder too large to look through, nothing can tell where it went.
				else if (seen && !(await disk.stat(own.path))) db.set(own.key, null);
				continue;
			}
			// It was moved back, and the client stopped before it could note that.
			if (seen?.ino === here.ino && seen.path !== own.path) {
				engine.pathsMoved(seen.path, own.path, own.workspace.id);
			}
			seeOwnFolder(db, own, here.ino);
		}
		return { scan, away: [...away.values()], lost };
	}

	#tellOwnFolder(own: OwnFolder, reason: 'own-place' | 'removed'): void {
		const { db, now } = this.#deps;
		this.#putBacks++;
		db.addNotice({
			kind: 'put-back',
			page: null,
			parent: null,
			name: own.name,
			detail: JSON.stringify({
				reason,
				path: own.path,
				...(own.above ? { from: own.above } : {}),
				group: { items: 1, folders: 0, pages: 1 }
			}),
			at: now(),
			key: `put-back|${own.path}|${now()}`
		});
	}

	/** Workspaces' folders, and `Shared` in them, that the person removed and that aren't back yet. */
	readonly removedFolders = new Set<string>();

	/** How many files and folders of pages were missing at the last look. */
	#missingBefore = 0;

	/**
	 * A teamspace's folder, Private, or a file from another of them, dropped over a page of the same
	 * name with "Replace", goes back where it was before anything is read. Its text would be saved as
	 * the other page's. That page is written again. So does a file from the same teamspace, when somebody
	 * could then read it who can't open its own page. Says whether there were any.
	 */
	async #undoReplaced(scan: Scan): Promise<boolean> {
		const { db } = this.#deps;
		const keyed = new Map([...scan].map(([path, entry]) => [nameKey(path), { path, entry }]));
		const parts = db
			.nodes()
			.flatMap((node) => [
				{ node, part: 'dir' as const, path: node.dirPath, ino: node.dirIno },
				{ node, part: 'file' as const, path: node.filePath, ino: node.ino }
			])
			.flatMap((item) => (item.path === null ? [] : [{ ...item, path: item.path }]))
			.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
		const isAt = (item: (typeof parts)[number]) => {
			const found = keyed.get(nameKey(item.path));
			return found?.entry.ino === item.ino && found.entry.dir === (item.part === 'dir');
		};
		const away = new Map<string, (typeof parts)[number]>();
		for (const item of parts) {
			if (item.ino !== null && !isAt(item)) {
				away.set(`${item.part === 'dir' ? 'd' : 'f'}${item.ino}`, item);
			}
		}
		if (away.size === 0) return false;
		const back: string[] = [];
		const goBack = async (path: string, item: (typeof parts)[number], over: typeof item) => {
			const moved = await this.#moveHome(path, item.path, (at) => {
				const there = keyed.get(nameKey(at));
				return there && !back.includes(there.path) ? away.get(identity(there.entry)) : undefined;
			});
			if (!moved) return;
			back.push(...moved);
			// What was there wasn't deleted by anyone, so it is written again.
			for (const node of over.part === 'dir'
				? [over.node, ...db.below(over.node.id)]
				: [over.node]) {
				if (node.state === 'live') db.set(CAME_BACK + node.id, '1');
			}
			const { id, title, kind } = item.node;
			const to = over.node.parent === null ? null : db.node(over.node.parent);
			this.#putBackNotice(
				id,
				title,
				'put-back',
				kind === 'teamspace' || kind === 'private'
					? { reason: 'own-place' }
					: to
						? { reason: 'changes-access', place: this.#placeName(to.id) ?? to.title }
						: { reason: 'moved-back' }
			);
		};
		const nearby: { path: string; item: (typeof parts)[number]; over: (typeof parts)[number] }[] =
			[];
		for (const over of parts) {
			const found = keyed.get(nameKey(over.path));
			if (!found || found.entry.dir !== (over.part === 'dir')) continue;
			if (back.some((path) => found.path.startsWith(`${path}/`))) continue;
			const item = away.get(identity(found.entry));
			if (!item || item.node.id === over.node.id) continue;
			const { kind } = item.node;
			const own = kind === 'teamspace' || kind === 'private';
			if (!own && item.node.state === 'live' && over.node.state !== 'live') {
				const isSameRoot = rootOf(db, item.node).id === rootOf(db, over.node).id;
				if (isSameRoot || item.part === 'dir') {
					// What was there is on its way out, so its place is free and this is a move like any other.
					db.putNode({
						id: over.node.id,
						...(over.part === 'dir' ? { dirPath: null } : { filePath: null })
					});
					continue;
				}
			}
			// A page's folder is a move like any other, which Compound asks about.
			if (!own && item.part === 'dir') continue;
			if (!own && rootOf(db, item.node).id === rootOf(db, over.node).id) {
				nearby.push({ path: found.path, item, over });
				continue;
			}
			await goBack(found.path, item, over);
		}
		// After the others, which need no connection. Until Compound has said who could read it, the file
		// stays, and what it says isn't sent.
		const inQuestion = nearby.filter(
			({ item, over }) =>
				item.node.state === 'live' &&
				over.node.ino !== item.ino &&
				rootOf(db, over.node).kind !== 'private'
		);
		const shown = await this.#copies.shownOver(
			inQuestion.map(({ item, over }) => ({ node: over.node, pages: [item.node.id] }))
		);
		for (const { path, item, over } of inQuestion) {
			if (!shown.over.has(over.node.id) || back.includes(path)) continue;
			if (back.some((dir) => path.startsWith(`${dir}/`))) continue;
			await goBack(path, item, over);
		}
		return back.length > 0;
	}

	/**
	 * Moves something back to its place. When that has the file of another page in it, that one goes
	 * back too, and so on, as when two pages' files were swapped. Gives the paths they were at, or null
	 * when nothing was moved.
	 */
	async #moveHome(
		path: string,
		home: string,
		awayAt: (path: string) => { path: string } | undefined
	): Promise<string[] | null> {
		const { disk } = this.#deps;
		const steps = [{ from: path, to: home }];
		for (let at = home; ;) {
			const other = awayAt(at);
			if (!other || steps.length > MOST_SWAPPED) break;
			steps.push({ from: at, to: other.path });
			if (nameKey(other.path) === nameKey(path)) break;
			at = other.path;
		}
		const last = steps.at(-1)!;
		const isSwapped = steps.length > 1 && nameKey(last.to) === nameKey(path);
		// Each waits for the place of another, so one makes room, under another name in its own folder.
		const spare = isSwapped ? await this.#spareName(last.to) : last.to;
		if (!(await this.#engine.moveBack(last.from, spare))) return null;
		const moved = [last.from];
		for (const { from, to } of steps.slice(0, -1).reverse()) {
			if (!(await this.#engine.moveBack(from, to))) break;
			moved.push(from);
		}
		if (isSwapped && (await disk.stat(last.to)) === null) {
			await this.#engine.moveBack(spare, last.to);
		}
		return moved.includes(path) ? moved : null;
	}

	async #spareName(path: string): Promise<string> {
		const { disk } = this.#deps;
		const [, name, ending] = /^(.*?)(\.[^./]+)?$/s.exec(path)!;
		for (let number = 2; ; number++) {
			const spare = `${name} ${number}${ending ?? ''}`;
			if ((await disk.stat(spare)) === null) return spare;
		}
	}

	/** False when some wait because Compound is busy. The next look sends those. */
	async #delete(
		items: { node: NodeRow; part: 'file' | 'dir'; path: string; since: number }[]
	): Promise<boolean> {
		const { db } = this.#deps;
		if (items.length === 0) return true;
		const { going, affected } = this.#going(items);
		const total = Math.max(1, db.countNodes());
		const newFolders = items.some(
			(item) => item.part === 'dir' && this.#newFolderAt >= item.since - syncLimits.safeSaveHoldMs
		);
		let isCopied = false;
		for (const item of going) isCopied ||= await this.#copies.isInWaiting(item.node);
		if (
			newFolders ||
			isCopied ||
			affected > syncLimits.deleteAskOver ||
			(affected > syncLimits.deleteAskLeast && affected / total > syncLimits.deleteAskShare)
		) {
			this.#askDelete(going, affected);
			return true;
		}
		for (const item of going) {
			const held = [item.node, ...db.below(item.node.id)].map((node) => node.id);
			if ((await this.deleteOne(item.node, item.file, item.dir)) === 'waits') return false;
			for (const id of held) {
				this.#engine.holding.delete(id);
				db.set(DELETE_DUE + id, null);
			}
		}
		return true;
	}

	/** Writes pages again that were taken off the disk and aren't deleted after all. */
	writeAgain(nodes: readonly NodeRow[]): void {
		const { db } = this.#deps;
		db.inTransaction(() => {
			for (const { id } of nodes) if (db.node(id)?.state === 'live') db.set(CAME_BACK + id, '1');
		});
	}

	/**
	 * What Compound refuses is put back, and what it is too busy for is sent again later. `agreed` is
	 * what the person said yes to, so a page that has come into the folder since isn't deleted with it.
	 */
	async deleteOne(
		node: NodeRow,
		file: boolean,
		dir: boolean,
		agreed?: Record<string, string>
	): Promise<'deleted' | 'waits' | NotDeleted> {
		const { db } = this.#deps;
		if (node.kind === 'teamspace' || node.kind === 'private' || node.state !== 'live') {
			this.#putBack(node, 'put-back');
			return 'failed';
		}
		const fileGone = file || !node.filePath;
		const dirGone = dir || !node.dirPath;
		if (fileGone && !dirGone && node.kind === 'note') {
			await this.#saveAll([{ node, path: '', text: '' }]);
			db.putNode({ id: node.id, filePath: null });
			return 'deleted';
		}
		let said: 'deleted' | NotDeleted = 'deleted';
		const targets =
			dirGone && !fileGone
				? db.children(node.id).filter((child) => child.state === 'live')
				: [node];
		for (const target of targets) {
			if (this.#isBusy('delete')) return 'waits';
			const going = [target, ...db.below(target.id)];
			const seen = agreed ?? Object.fromEntries(going.map((item) => [item.id, seenOf(item)]));
			const wasSent = db.get(DELETE_SENT + target.id) !== null;
			db.set(DELETE_SENT + target.id, String(this.#deps.now()));
			if (!wasSent) await this.#saveRecords?.();
			const answer = await this.#deps.api.call('syncDelete', { pageId: target.id, seen });
			if (this.#holdsBusy('delete', answer)) {
				if (!wasSent) db.set(DELETE_SENT + target.id, null);
				return 'waits';
			}
			if (answer.access === 'unavailable') throw Trouble.of('syncDelete', answer);
			// Another program on this device may have deleted it in the same moment.
			if (answer.access === 'refused' && !db.node(target.id)) {
				db.set(DELETE_SENT + target.id, null);
				continue;
			}
			// An earlier try went through when its answer was lost and the page is gone now.
			const isGone = answer.access === 'refused' && answer.reason === 'no-access' && wasSent;
			if (answer.access === 'refused' && !isGone) {
				this.#deps.log('sync_delete_refused', { page: target.id, reason: answer.reason });
				this.#comesBack(target);
				db.set(DELETE_SENT + target.id, null);
				const reason = whyNotDeleted(answer.reason);
				this.#putBack(target, 'put-back', { reason });
				said = reason;
				continue;
			}
			for (const below of db.below(target.id).reverse()) db.removeNode(below.id);
			db.removeNode(target.id);
			db.set(DELETE_SENT + target.id, null);
			this.#engine.report.deleted++;
		}
		if (dirGone && !fileGone) db.putNode({ id: node.id, dirPath: null, folder: 0, count: 0 });
		return said;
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

	/** A page by its folder on this device, as the lines in the panel name it. */
	#placeName(id: string): string | null {
		const node = this.#deps.db.node(id);
		return node && folderFor(node);
	}

	#putBackNotice(page: string, title: string, kind: 'put-back', why?: PutBackWhy): void {
		const { db } = this.#deps;
		this.#putBacks++;
		const node = db.node(page);
		const from = why && node?.parent ? this.#placeName(node.parent) : null;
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

	/** Writes a page again that no one deleted. Until it is there, it is still to be written. */
	#putBackGone(
		item: { node: NodeRow; part: 'file' | 'dir' },
		movedAway: ReadonlySet<string>
	): void {
		const { db, now } = this.#deps;
		const rewrite = (node: NodeRow) => {
			// A copy of it that turns up elsewhere is still known as one.
			rememberText(db, node, now());
			db.putNode({ id: node.id, diskHash: REWRITE });
		};
		db.set(CAME_BACK + item.node.id, WRITTEN_AGAIN);
		if (item.part === 'file') {
			rewrite(item.node);
			return;
		}
		db.set(`${PUT_BACK}${item.node.id}`, '1');
		for (const below of db.below(item.node.id)) {
			if (movedAway.has(below.id)) continue;
			if (below.filePath) rewrite(below);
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

	#keepLocal(
		path: string,
		kind: 'not-uploaded' | 'kept-on-mac',
		page: string | null = null,
		isTold = false
	): void {
		const { db, now } = this.#deps;
		if (!db.keepLocal(path, kind, now()) || isTold) return;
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
		if (!pageId) return null;
		const { workspace } = JSON.parse(notice.detail ?? '{}') as Partial<DeleteAsk>;
		const workspaceId = db.node(pageId)?.workspace ?? workspace;
		if (!workspaceId) return null;
		return JSON.stringify({ kind: notice.kind, workspaceId, pageId });
	}

	answered(notice: NoticeRow, done: string | null = this.inboxDone(notice)): void {
		if (done) this.#deps.db.set(`${INBOX_DONE}${notice.id}`, done);
	}
}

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
