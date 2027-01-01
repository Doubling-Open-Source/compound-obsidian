// Folders and notes copied on the device to where other people can open them. A copy waits on the
// device, and the person is asked, before anything in it goes up. Copies are known by their number on
// disk, so a rename, or a move of a folder above them, changes nothing about the answer.
import type { CopyPlace } from '@compound/client-contract';
import { baseName, dirName, nameKey } from '@compound/text/safe-paths';
import { waitingCreates, type WaitingCreate } from './create-key.ts';
import { hashText, REWRITE, type FileFacts, type Scan } from './disk.ts';
import { folderFor, folderOf, type Copied } from './lines.ts';
import type { ShownFrom } from './shown.ts';
import {
	COPY,
	COPY_HELD,
	COPY_TEXT,
	COPY_YES,
	LEFT_HERE,
	MADE_HERE,
	OLD_NUMBER,
	PUT_OVER,
	type NodeRow,
	type NoticeRow,
	type SyncStore
} from './store.ts';

type Entry = FileFacts & { dir: boolean };
type NewPath = [path: string, entry: Entry];

/** How long a folder made here may still be filling up, after the last thing that arrived in it. */
const STILL_COPYING_MS = 10 * 60_000;

/** How much of a copy's text is kept to know it by. */
const TEXT_KEPT = 100_000;

/** The number on disk of a file or folder. */
export const identity = (entry: { dir: boolean; ino: number }): string =>
	`${entry.dir ? 'd' : 'f'}${entry.ino}`;

const canEdit = (node: NodeRow) => node.level === 'edit' || node.level === 'full';

/** A folder or note that waits, by its number on disk. */
interface Copy {
	path: string;
	/** Where its pages were copied from: teamspaces, Private, or pages shared on their own. */
	from: string[];
	/** What those places are called, by id, for when they are no longer on the device. */
	names?: Record<string, string>;
	/** The person said no: it stays here, and isn't asked about again. */
	stays?: true;
}

/** What a yes covers: this place, and copies from these places. */
interface Allowed {
	root: string;
	from: string[];
}

/** What a question about copies says. */
interface Asked {
	/** Numbers on disk of the folders and notes it is about. */
	tops: string[];
	from: string[];
	place: string;
	copied: Copied[];
	group: { items: number; folders: number; pages: number };
}

/** The teamspace, Private, or page shared on its own that a page is in. */
export function rootOf(db: SyncStore, node: NodeRow): NodeRow {
	let at = node;
	while (!at.shared && at.parent !== null) {
		const above = db.node(at.parent);
		if (!above) break;
		at = above;
	}
	return at;
}

/**
 * Whether a file's time is the one another was copied from. Some disks and tools keep it only to two
 * seconds, or to a millisecond. Two that were saved one after the other have different times.
 */
function isSameTime(one: number | null | undefined, other: number): boolean {
	if (one === null || one === undefined) return false;
	const isIn = (unit: number) => one % unit === 0 || other % unit === 0;
	const within = isIn(1_000) ? 2_000 : isIn(1) ? 1 : 0.01;
	return Math.abs(one - other) < within;
}

type Words = ReadonlySet<string>;

const wordsIn = (text: string | null): Words => new Set(text?.match(/[\p{L}\p{N}]+/gu) ?? []);

/**
 * How many of a page's words are still in this text, from 0 to 1, leaving out the words that another
 * page had too. Null when that leaves none.
 */
function shareLeft(now: Words, before: Words, others?: Words): number | null {
	const words = [...before].filter((word) => !others?.has(word));
	return words.length === 0 ? null : words.filter((word) => now.has(word)).length / words.length;
}

/** How much of all a page said before is still in this text, from 0 to 1. */
const allLeft = (text: string, before: string | null) =>
	shareLeft(wordsIn(text), wordsIn(before)) ?? 0;

/** A note whose file is gone, and what it said. */
interface GoneNote {
	node: NodeRow;
	words: Words;
}

/** How many notes that are gone a text is compared with, for its name and for its words. */
const MOST_LIKE = 8;
/** How many notes are counted for one text, starting from its rarest words. */
const MOST_COUNTED = 50_000;

/**
 * Of the notes that are gone, those a file may be: of the ones with its name, and of all of them, the
 * few that are most like it. Null when none are gone.
 */
function goneNotes(gone: readonly NodeRow[]): ((path: string, text: Words) => GoneNote[]) | null {
	const notes = gone
		.filter((node) => node.kind === 'note')
		.map((node) => ({ node, words: wordsIn(node.cloudText) }));
	if (notes.length === 0) return null;
	const byName = new Map<string, GoneNote[]>();
	const byWord = new Map<string, GoneNote[]>();
	const add = (map: Map<string, GoneNote[]>, key: string, note: GoneNote) => {
		const there = map.get(key);
		if (there) there.push(note);
		else map.set(key, [note]);
	};
	for (const note of notes) {
		add(byName, nameKey(baseName(note.node.filePath!)), note);
		for (const word of note.words) add(byWord, word, note);
	}
	return (path, text) => {
		const counts = new Map<GoneNote, number>();
		const having = [...text]
			.map((word) => byWord.get(word) ?? [])
			.sort((one, other) => one.length - other.length);
		let left = MOST_COUNTED;
		for (const some of having) {
			if (left <= 0) break;
			left -= some.length;
			for (const note of some) counts.set(note, (counts.get(note) ?? 0) + 1);
		}
		const likeness = (note: GoneNote) => counts.get(note)! / Math.sqrt(note.words.size);
		const like = [...counts.keys()].sort((one, other) => likeness(other) - likeness(one));
		const named = new Set(byName.get(nameKey(baseName(path))));
		// Of those with its name that share nothing with it, one says as much as all of them.
		const others = [...named].filter((note) => !counts.has(note));
		const some = [
			others.find(({ words }) => words.size > 0),
			others.find(({ words }) => words.size === 0)
		];
		return [
			...new Set([
				...like.filter((note) => named.has(note)).slice(0, MOST_LIKE),
				...like.slice(0, MOST_LIKE),
				...some.filter((note) => note !== undefined)
			])
		];
	};
}

/** Whether this text comes from `was`, which was put over a page, more than from the page's own. */
function isStillOver(text: string, was: string, own: string | null): boolean {
	if (allLeft(text, own) <= allLeft(text, was)) return true;
	const [before, others] = [wordsIn(own), wordsIn(was)];
	const added = [...wordsIn(text)].filter((word) => !before.has(word));
	return added.filter((word) => others.has(word)).length * 2 > added.length;
}

/** The number a page's file had when it was last known to have the page's own text. */
function ownNumber(db: SyncStore, node: NodeRow): number | null {
	const old = db.get(OLD_NUMBER + node.id);
	if (old === null) return node.ino;
	const { ino, hash } = JSON.parse(old) as { ino: number; hash: string | null };
	return hash === node.diskHash ? ino : node.ino;
}

/** Keeps the number a page's file had, as a new file with an edit that isn't sent yet is in its place. */
export function rememberNumber(db: SyncStore, node: NodeRow): void {
	if (node.ino === null || ownNumber(db, node) !== node.ino) return;
	db.set(OLD_NUMBER + node.id, JSON.stringify({ ino: node.ino, hash: node.diskHash }));
}

/** What this needs from the folder and from what sends the changes. */
interface Host {
	read: (path: string) => Promise<Uint8Array>;
	numbersArePaths: boolean;
	/** The hash a note's text is sent with. */
	sentHash: (path: string, text: string) => string;
	/** Asks Compound which copies somebody could read who can't open the page itself. */
	shown: (copies: CopyPlace[]) => Promise<(copy: CopyPlace) => ShownFrom>;
}

/**
 * A page whose file has the text of others in the same place, and those pages, or the teamspace that
 * the text was written in.
 */
export interface MaybeOver {
	node: NodeRow;
	pages: string[];
}

/** What a look at new files and folders came to. */
export interface Held {
	/** Those that can go up now. */
	send: NewPath[];
	/** Whether others wait for Compound to say who could read them. */
	isUnsure: boolean;
}

/** The note or folder a new one here is from, when its page was asked for and no answer came. */
interface Unanswered {
	create: WaitingCreate;
	/** It is the same file or text, and not only one of its name. */
	isSame: boolean;
}

/** A copy that waited, or was to stay, and that is no longer where it was. */
interface Gone {
	copy: Copy;
	dir: boolean;
	text: string | null;
}

export class Copies {
	readonly #db: SyncStore;
	readonly #host: Host;
	/** Pages whose files were gone already when the folder was last looked at. */
	#goneBefore: ReadonlySet<string> = new Set();
	/** Copies that this look didn't find in their places. */
	#lost: Gone[] = [];
	/** The size and time of each file whose text is kept, by the key it is kept under. */
	readonly #textsKept = new Map<string, string>();

	constructor(db: SyncStore, host: Host) {
		this.#db = db;
		this.#host = host;
	}

	/**
	 * Finds each held copy again, wherever it is now, and holds everything in it. `known` has the
	 * places of pages, which are never copies.
	 */
	follow(scan: Scan, known: ReadonlySet<string>, nodes: readonly NodeRow[], time: number): void {
		const db = this.#db;
		this.#lost = [];
		const copies = this.#copies();
		const rows = db.localWith(COPY_HELD);
		const yes = scan.truncated ? [] : db.keys(COPY_YES);
		if (yes.length > 0) {
			const here = new Set([...scan.values()].map(identity));
			for (const key of yes) if (!here.has(key.slice(COPY_YES.length))) db.set(key, null);
		}
		if (copies.size === 0 && rows.length === 0) return;
		const pages = new Set(
			nodes.flatMap((node) => [
				...(node.dirPath && node.dirIno !== null ? [`d${node.dirIno}`] : []),
				...(node.filePath && node.ino !== null ? [`f${node.ino}`] : [])
			])
		);
		const places = new Map<string, string>();
		for (const [path, entry] of scan) {
			const id = identity(entry);
			if (copies.has(id)) places.set(id, path);
		}
		const tops = new Map<string, Copy>();
		const isPrivate = inPrivate(db, nodes);
		db.inTransaction(() => {
			for (const [id, copy] of copies) {
				let path = places.get(id);
				let now = id;
				if (path === undefined) {
					// An editor may save by putting a new file in its place, and a copy may be made again.
					const there = scan.get(copy.path);
					const same = there && there.dir === id.startsWith('d') && !pages.has(identity(there));
					// A new folder with the name of one that was to stay here has nothing of that one in it.
					const isNew =
						copy.stays &&
						there?.dir &&
						!rows.some((row) => dirName(row) === copy.path && scan.has(row));
					if (same && !isNew) [path, now] = [copy.path, identity(there)];
					else if (scan.truncated) path = copy.path;
				}
				if (now !== id || path === undefined || known.has(nameKey(path))) db.set(COPY + id, null);
				if (path === undefined) {
					this.#lost.push({ copy, dir: id.startsWith('d'), text: db.get(COPY_TEXT + id) });
					continue;
				}
				// In Private nobody else can read it, so it is a new page like any other.
				if (isPrivate(path)) {
					db.set(COPY + now, null);
					continue;
				}
				if (known.has(nameKey(path))) {
					// A page took its place. What was copied stays as it was, and what comes next is new.
					for (const row of rows) {
						const entry = dirName(row) === copy.path && scan.get(row);
						if (!entry || known.has(nameKey(row))) continue;
						const inside = { ...copy, path: row };
						db.set(COPY + identity(entry), JSON.stringify(inside));
						tops.set(row, inside);
					}
					continue;
				}
				if (now !== id || path !== copy.path) {
					db.set(COPY + now, JSON.stringify({ ...copy, path }));
				}
				tops.set(path, { ...copy, path });
			}
			for (const row of rows) if (!topOf(row, tops)) db.forgetLocal(row);
			if (tops.size === 0) return;
			for (const path of scan.keys()) {
				if (!known.has(nameKey(path)) && topOf(path, tops)) db.keepLocal(path, COPY_HELD, time);
			}
		});
	}

	/**
	 * Holds the copies among what is new here, asks about them, and returns the rest. A single copied
	 * note goes up as before, as does a copy into Private or one of what people there can open already.
	 * `notes` has the pages that a new folder could belong to, by the folder's place.
	 */
	async hold(
		newPaths: NewPath[],
		owners: ReadonlyMap<string, NodeRow>,
		notes: ReadonlyMap<string, NodeRow>,
		scan: Scan,
		time: number
	): Promise<Held> {
		const db = this.#db;
		/** The page something goes under: for a folder beside a note of its name, that note's page. */
		const placeOf = (path: string) =>
			(scan.get(path)?.dir ? notes.get(nameKey(path)) : undefined) ??
			owners.get(nameKey(dirName(path)));
		for (const [key, made] of db.entries(MADE_HERE)) {
			if (time - (JSON.parse(made) as { at: number }).at >= STILL_COPYING_MS) db.set(key, null);
		}
		const again = await this.#foundAgain(newPaths);
		const waiting = new Map<string, Copy>();
		for (const copy of this.#copies().values()) if (!copy.stays) waiting.set(copy.path, copy);
		const news = new Map(newPaths);
		/** The highest folder that is new here and has this in it, or this. */
		const topFor = (path: string) => {
			let top = path;
			while (news.get(dirName(top))?.dir) top = dirName(top);
			return top;
		};
		const carried = await this.#carriedOff(newPaths, news, topFor, placeOf, scan);
		const finds: Find[] = [];
		const sources = this.#sources(scan);
		// What was added to a copy that waits may be from somewhere else, which its question then says.
		const added = db.localFiles().filter((row) => row.reason === COPY_HELD && row.at === time);
		for (const { path } of added) {
			const entry = scan.get(path);
			const top = topOf(path, waiting);
			if (!top || !entry || entry.dir) continue;
			const place = placeOf(top.path);
			const { from } = await this.#copiedFrom(path, entry, sources, place && rootOf(db, place).id);
			for (const id of from) if (!top.from.includes(id)) top.from.push(id);
		}
		for (const [path, entry] of newPaths) {
			if (entry.dir) continue;
			const top = topFor(path);
			const place = placeOf(top);
			if (!place || place.state !== 'live' || !canEdit(place)) continue;
			const root = rootOf(db, place);
			if (root.kind === 'private') continue;
			const { from, here, text } = await this.#copiedFrom(path, entry, sources, root.id);
			if (from.length + here.length === 0) continue;
			const allowed = this.#allowed(path, news, place, root.id);
			const others = from.filter((id) => !allowed.has(id));
			if (others.length + here.length === 0) continue;
			const filling = top === path && this.#isFilling(path, entry, place, scan, sources);
			// More may still come after this one, however long the whole copy takes.
			const above = filling ? this.#madeAt(place) : null;
			if (above) db.set(MADE_HERE + above.id, JSON.stringify({ ...above.made, at: time }));
			const name = nameKey(baseName(path));
			const isNamedSo = sources(entry.size).some((one) => nameKey(baseName(one.path)) === name);
			finds.push({
				path,
				top,
				from: others,
				here,
				allowed,
				place,
				root: root.id,
				filling,
				isNamedSo,
				text
			});
		}
		const found = await this.#shownOf(finds);
		const held = new Map([...again, ...carried.held]);
		for (const [path, copy] of togetherIn(found.finds)) {
			const from = [...new Set([...(held.get(path)?.from ?? []), ...copy.from])];
			held.set(path, { ...copy, ...held.get(path), from });
		}
		const isHeld = (path: string) => topOf(path, held) !== null;
		const unsure = new Set([...carried.unsure, ...found.unsure]);
		const isUnsure = (path: string) => !isHeld(path) && unsure.has(topFor(path));
		const left = waiting.size + held.size > 0 ? leftNames(db) : new Map<string, string>();
		db.inTransaction(() => {
			for (const [path, copy] of [...waiting, ...held]) {
				const entry = scan.get(path);
				if (entry) db.set(COPY + identity(entry), JSON.stringify(named(db, copy, left)));
			}
			for (const [path] of newPaths) if (isHeld(path)) db.keepLocal(path, COPY_HELD, time);
			this.#ask(placeOf, scan, time);
			this.#forgetLeft(time);
		});
		await this.#keepTexts(scan);
		return {
			send: newPaths.filter(([path]) => !isHeld(path) && !isUnsure(path)),
			isUnsure: newPaths.some(([path]) => isUnsure(path))
		};
	}

	/**
	 * Leaves out the copies that everyone who can open their new place can read already. Within one
	 * teamspace only Compound knows, as a page there can keep its own people or be shared with more. It
	 * is asked about those that would wait. Until it has said so, all that came with them waits too, as
	 * one of several copies isn't taken for a single note.
	 */
	async #shownOf(finds: Find[]): Promise<{ finds: Find[]; unsure: Set<string> }> {
		const held = togetherIn(finds);
		const asked = finds.filter(({ path, here }) => here.length > 0 && topOf(path, held));
		const copiesOf = ({ here, place }: Find) =>
			here.map((pageId) => ({ pageId, placeId: place.id }));
		const shown = await this.#host.shown(asked.flatMap(copiesOf));
		const open = new Set<Find>();
		const unsureIn = new Set<string>();
		for (const find of asked) {
			const from = copiesOf(find).map(shown);
			if (from.includes(null)) open.add(find);
			else if (from.includes(undefined)) unsureIn.add(find.root);
			else {
				const all = new Set([...find.from, ...from.filter((id) => typeof id === 'string')]);
				find.from = [...all].filter((id) => !find.allowed.has(id));
				if (find.from.length === 0) open.add(find);
			}
		}
		const tops = finds.filter(({ path, root }) => unsureIn.has(root) && topOf(path, held));
		return {
			finds: finds.filter((find) => !open.has(find) && !unsureIn.has(find.root)),
			unsure: new Set(tops.map(({ top }) => top))
		};
	}

	/**
	 * Finds what each file and folder is from among those whose page was asked for with no answer yet.
	 * One that is gone from its place is known by its text or its name, as an app may have saved it as
	 * a new file, and on a phone everything that is moved has another number.
	 */
	#unanswered(scan: Scan): ((path: string, entry: Entry) => Promise<Unanswered | null>) | null {
		const creates = waitingCreates(this.#db);
		if (creates.length === 0) return null;
		const byNumber = new Map(creates.map((create) => [identity(create), create]));
		const numbers = new Set([...scan.values()].map(identity));
		const paths = new Set([...scan.keys()].map(nameKey));
		const gone = creates.filter(
			(create) =>
				!numbers.has(identity(create)) &&
				!paths.has(nameKey(create.path)) &&
				(!create.dir || this.#host.numbersArePaths)
		);
		return async (path, entry) => {
			const own = byNumber.get(identity(entry));
			if (own) return { create: own, isSame: true };
			const some = gone.filter((create) => create.dir === entry.dir);
			if (some.length === 0) return null;
			if (!entry.dir && entry.size > 0) {
				const bytes = await this.#host.read(path).catch(() => null);
				const sent = bytes && this.#host.sentHash(path, new TextDecoder().decode(bytes));
				const same = some.find((create) => sent !== null && create.sent.includes(sent));
				if (same) return { create: same, isSame: true };
			}
			const name = nameKey(baseName(path));
			const create = some.find((one) => nameKey(baseName(one.path)) === name);
			return create ? { create, isSame: false } : null;
		};
	}

	/**
	 * New notes and folders whose page was asked for in one place, with no answer yet, and that are now
	 * where other people can open them, by themselves or in a new folder. They wait as a copy does.
	 */
	async #carriedOff(
		newPaths: NewPath[],
		news: ReadonlyMap<string, Entry>,
		topFor: (path: string) => string,
		placeOf: (path: string) => NodeRow | undefined,
		scan: Scan
	): Promise<{ held: Map<string, Copy>; unsure: Set<string> }> {
		const db = this.#db;
		const held = new Map<string, Copy>();
		const unsure = new Set<string>();
		const unanswered = newPaths.length > 0 ? this.#unanswered(scan) : null;
		if (!unanswered) return { held, unsure };
		const hold = (path: string, from: string) => {
			const all = new Set([...(held.get(path)?.from ?? []), from]);
			held.set(path, { path, from: [...all] });
		};
		const near: { top: string; allowed: Set<string>; copy: CopyPlace }[] = [];
		for (const [path, entry] of newPaths) {
			const parent = (await unanswered(path, entry))?.create.parents.at(-1);
			const top = topFor(path);
			const place = placeOf(top);
			if (!parent || parent === place?.id) continue;
			if (place?.state !== 'live' || !canEdit(place)) continue;
			const root = rootOf(db, place);
			if (root.kind === 'private') continue;
			const allowed = this.#allowed(path, news, place, root.id);
			const was = db.node(parent);
			const from = was ? rootOf(db, was).id : parent;
			if (from === root.id) {
				near.push({ top, allowed, copy: { pageId: parent, placeId: place.id } });
			} else if (!allowed.has(from)) hold(top, from);
		}
		const shown = await this.#host.shown(near.map(({ copy }) => copy));
		for (const { top, allowed, copy } of near) {
			const from = shown(copy);
			if (from === undefined) unsure.add(top);
			else if (from !== null && !allowed.has(from)) hold(top, from);
		}
		return { held, unsure };
	}

	/**
	 * Copies that waited, or were to stay, and that aren't in their places any more: a new file or folder
	 * of the same name, or with most of the same words, is the same copy, and what was said about it
	 * still holds.
	 */
	async #foundAgain(newPaths: NewPath[]): Promise<Map<string, Copy>> {
		const found = new Map<string, Copy>();
		for (const { copy, dir, text } of this.#lost) {
			if (dir && !this.#host.numbersArePaths) continue;
			for (const [path, entry] of newPaths) {
				if (entry.dir !== dir || found.has(path)) continue;
				let isSame = nameKey(baseName(path)) === nameKey(baseName(copy.path));
				if (!isSame && !dir && text && entry.size > 0) {
					const bytes = await this.#host.read(path).catch(() => null);
					const now = bytes ? new TextDecoder().decode(bytes) : '';
					isSame = now === text || allLeft(now, text) >= 0.5;
				}
				if (!isSame) continue;
				found.set(path, { ...copy, path });
				break;
			}
		}
		this.#lost = [];
		return found;
	}

	/** Keeps what the notes that wait or stay say, to know them by when they are moved as new files. */
	async #keepTexts(scan: Scan): Promise<void> {
		const db = this.#db;
		const copies = this.#copies();
		for (const key of db.keys(COPY_TEXT)) {
			if (!copies.has(key.slice(COPY_TEXT.length))) db.set(key, null);
		}
		for (const [id, copy] of copies) {
			const entry = scan.get(copy.path);
			if (!entry || entry.dir || identity(entry) !== id) continue;
			const key = COPY_TEXT + id;
			const seen = `${entry.size}|${entry.mtimeMs}`;
			if (this.#textsKept.get(key) === seen && db.get(key) !== null) continue;
			const bytes = await this.#host.read(copy.path).catch(() => null);
			if (!bytes) continue;
			db.set(key, new TextDecoder().decode(bytes).slice(0, TEXT_KEPT));
			this.#textsKept.set(key, seen);
		}
	}

	/**
	 * Forgets the text of pages that left the device a while ago, once it has served in a look. It
	 * stays while something from the same place is held here, as that can be copied or moved on.
	 */
	#forgetLeft(time: number): void {
		const db = this.#db;
		const left = db.entries(LEFT_HERE);
		if (left.length === 0) return;
		const held = new Set([...this.#copies().values()].flatMap((copy) => copy.from));
		for (const [key, value] of left) {
			const { at, from } = JSON.parse(value) as LeftHere;
			if (time - at >= STILL_COPYING_MS && !held.has(from)) db.set(key, null);
		}
	}

	/** Notes what became a page here, as more of the same copy may still be on its way into it. */
	made(node: NodeRow, entry: Entry | undefined, time: number): void {
		const db = this.#db;
		const yes = entry ? db.get(COPY_YES + identity(entry)) : null;
		const allowed = yes === null ? null : (JSON.parse(yes) as Allowed);
		if (entry) db.set(COPY_YES + identity(entry), null);
		const parent = node.parent === null ? null : db.node(node.parent);
		const above = parent && this.#madeAt(parent);
		if (above) {
			db.set(MADE_HERE + above.id, JSON.stringify({ ...above.made, at: time }));
		}
		if (!entry?.dir) return;
		const from = [...(allowed?.from ?? []), ...(above?.made.from ?? [])];
		db.set(MADE_HERE + node.id, JSON.stringify({ at: time, from }));
	}

	/** Notes that a page got a folder here, as a copy may still be on its way into it. */
	joined(node: NodeRow, entry: Entry, time: number): void {
		const isAnswered = this.#db.get(COPY_YES + identity(entry)) !== null;
		if (isAnswered || this.#db.get(MADE_HERE + node.id) === null) this.made(node, entry, time);
	}

	/**
	 * Which changed files aren't edits, but the file of a page in another place that was put over this
	 * one, as with "Replace" or "Merge" in Finder. Such a file keeps its time or its number. Sending it
	 * would show that page to everyone who can open this one, and take this one's own text away. A copy
	 * put into Private shows it to nobody else, so that is an edit. `gone` has the pages whose files are no
	 * longer in their places. Gives the ids of the pages they are in, and those with the text of a page
	 * in the same place, which only Compound can tell about.
	 */
	async putOver(
		changes: { node: NodeRow; path: string }[],
		scan: Scan,
		gone: readonly NodeRow[]
	): Promise<{ over: Set<string>; maybe: MaybeOver[] }> {
		const db = this.#db;
		const over = new Set<string>();
		const maybe: MaybeOver[] = [];
		for (const key of db.keys(PUT_OVER)) {
			const node = db.node(key.slice(PUT_OVER.length));
			const file = node?.filePath ? scan.get(node.filePath) : undefined;
			// The file is as it was when it was last known to have the page's own text.
			const isOwn =
				node?.diskHash !== REWRITE &&
				file?.ino === node?.ino &&
				file?.size === node?.size &&
				file?.mtimeMs === node?.mtimeMs;
			if (node?.state !== 'live' || !node.filePath || isOwn) db.set(key, null);
		}
		for (const key of db.keys(OLD_NUMBER)) {
			const node = db.node(key.slice(OLD_NUMBER.length));
			if (!node || ownNumber(db, node) === node.ino) db.set(key, null);
		}
		if (changes.length === 0) return { over, maybe };
		const byNumber = new Map<number, NodeRow>();
		for (const node of db.nodes()) {
			if (node.filePath && node.ino !== null && node.state === 'live') byNumber.set(node.ino, node);
		}
		const sources = this.#sources(scan);
		const unanswered = this.#unanswered(scan);
		const lately = gone.filter((node) => node.state === 'live' && !this.#goneBefore.has(node.id));
		let goneLike: ReturnType<typeof goneNotes> | undefined;
		for (const { node, path } of changes) {
			const entry = scan.get(path);
			if (!entry || entry.size === 0 || node.state !== 'live') continue;
			const root = rootOf(db, node);
			const its = byNumber.get(entry.ino);
			const moved = its && its.id !== node.id ? its : null;
			if (moved && rootOf(db, moved).id !== root.id) {
				over.add(node.id);
				continue;
			}
			const was = db.get(PUT_OVER + node.id);
			if (was !== null) {
				// Typed in the other page's text, before this page's own could be written again. It may have
				// been written just as the client stopped, and then this is an edit like any other.
				const bytes = await this.#host.read(path).catch(() => null);
				const text = bytes ? new TextDecoder().decode(bytes) : was;
				if (isStillOver(text, was, node.cloudText)) over.add(node.id);
				continue;
			}
			if (root.kind === 'private') continue;
			const same = sources(entry.size).filter(
				(source) =>
					(source.from !== root.id || (source.page !== null && source.page !== node.id)) &&
					isSameTime(source.mtimeMs, entry.mtimeMs)
			);
			const mayBeMoved = this.#mayBeMoved(node, entry);
			if (mayBeMoved && lately.length > 0) goneLike ??= goneNotes(lately);
			const made = mayBeMoved && !moved ? await unanswered?.(path, entry) : null;
			if (same.length === 0 && !(mayBeMoved && goneLike) && !moved && !made) continue;
			const bytes = await this.#host.read(path).catch(() => null);
			if (!bytes) continue;
			const text = new TextDecoder().decode(bytes);
			const [words, before] = [wordsIn(text), wordsIn(node.cloudText)];
			const missing = (mayBeMoved && goneLike?.(path, words)) || [];
			const pages: string[] = [];
			const hash = hashText(bytes);
			for (const source of same) {
				if ((source.hash ?? (await this.#hashOf(source.path))) !== hash) continue;
				// When both have changed, one of them is the edit, and the other a copy of it.
				if (source.changed && this.#isEditOf(node, source.changed, text, scan)) continue;
				if (source.from !== root.id) over.add(node.id);
				else pages.push(source.page!);
			}
			for (const other of missing) {
				if (other.node.id === node.id) continue;
				if (!this.#wasMovedOver(node, other, words, before)) continue;
				if (rootOf(db, other.node).id !== root.id) over.add(node.id);
				else pages.push(other.node.id);
			}
			// A note that never became a page. With only its name, the text has to have left the page's.
			const parent = made?.create.parents.at(-1);
			const isFrom = made?.isSame || (shareLeft(words, before) ?? 0) < 0.5;
			if (parent && isFrom && nameKey(made!.create.path) !== nameKey(path)) {
				const was = db.node(parent);
				if ((was ? rootOf(db, was).id : parent) !== root.id) over.add(node.id);
				else pages.push(parent);
			}
			// With another page's number, it is that page's file, whatever it says now.
			const from = moved ? [moved.id] : pages;
			if (from.length > 0 && !over.has(node.id)) maybe.push({ node, pages: from });
		}
		return { over, maybe };
	}

	/**
	 * Of the pages with another's text in the same teamspace, those that somebody can read who can't
	 * open the other page, or that have a public link. Their text isn't sent either. Each is given with
	 * that page. Those that Compound hasn't said it about yet are given apart.
	 */
	async shownOver(
		maybe: readonly MaybeOver[]
	): Promise<{ over: Set<string>; unsure: Set<string> }> {
		const over = new Set<string>();
		const unsure = new Set<string>();
		const copiesOf = ({ node, pages }: MaybeOver) =>
			pages.map((pageId) => ({ pageId, placeId: node.id, over: true as const }));
		const shown = await this.#host.shown(maybe.flatMap(copiesOf));
		for (const one of maybe) {
			const from = copiesOf(one).map(shown);
			if (from.includes(null)) continue;
			(from.includes(undefined) ? unsure : over).add(one.node.id);
		}
		return { over, unsure };
	}

	/**
	 * Two pages' files changed to the same text at the same time: whether this page's is the edit, and
	 * the other's a copy of it. A file that was put in the place of another has a new number, but so does
	 * one saved by an app that makes a new file each time. Of two new files, the copy is the newer one,
	 * with the higher number. So text that is clearly from a page in Private is never taken for an edit
	 * here, nor is text that may be from one when the numbers don't tell. Otherwise the edit has more of
	 * what its page said before. Two pages that said the same are made the same again, so both are edits.
	 */
	#isEditOf(node: NodeRow, other: NodeRow, text: string, scan: Scan): boolean {
		const db = this.#db;
		const isPrivate = rootOf(db, other).kind === 'private';
		const own = allLeft(text, node.cloudText);
		const its = allLeft(text, other.cloudText);
		if (isPrivate && its - own > 0.5) return false;
		const ownIno = scan.get(node.filePath!)?.ino;
		const itsIno = scan.get(other.filePath!)?.ino;
		const isOwnFile = ownIno === ownNumber(db, node);
		if (isOwnFile !== (itsIno === ownNumber(db, other))) return isOwnFile;
		if (!isOwnFile && ownIno && itsIno && (!isPrivate || own >= its)) return ownIno < itsIno;
		if (isPrivate) return false;
		return own === its ? node.cloudText === other.cloudText : own > its;
	}

	/**
	 * Whether another file may be in this page's place. A file that is still the one this page had was
	 * written in, and one that a new page was made from has nothing to replace. Where a number belongs
	 * to the path, it says nothing.
	 */
	#mayBeMoved(node: NodeRow, entry: Entry): boolean {
		if (node.diskHash === null) return false;
		return this.#host.numbersArePaths || entry.ino !== ownNumber(this.#db, node);
	}

	/**
	 * Whether a changed file may be that of another page, which was edited and then put here while
	 * Compound wasn't looking. Only its words can tell, as that page's own file is gone: those that one
	 * of the two pages had and the other didn't. When they don't tell and both have the same name,
	 * nothing says that it is this page's own edit. With another name, it takes more of the other
	 * page's words than of its own.
	 */
	#wasMovedOver(node: NodeRow, other: GoneNote, text: Words, before: Words): boolean {
		const own = shareLeft(text, before, other.words);
		const its = shareLeft(text, other.words, before);
		if (nameKey(baseName(node.filePath!)) !== nameKey(baseName(other.node.filePath!))) {
			// A phone's Files app, like Finder, only replaces a file with one of the same name.
			if (this.#host.numbersArePaths || its === null) return false;
			return own === null ? its >= 0.5 : its >= 0.2 && its > own;
		}
		if (own === null) return its === null || its >= 0.5;
		if (its === null) return own < 0.5;
		return its > own || (its === own && own < 0.5);
	}

	/**
	 * Notes which pages' files are gone, once a look has judged what changed. An edit made after that
	 * isn't one of those files.
	 */
	noteGone(gone: readonly NodeRow[]): void {
		this.#goneBefore = new Set(gone.map((node) => node.id));
	}

	/** Whether a page's text is also in a copy that waits for an answer. */
	async isInWaiting(node: NodeRow): Promise<boolean> {
		const db = this.#db;
		const waiting = new Map(
			[...this.#copies().values()].filter((copy) => !copy.stays).map((copy) => [copy.path, copy])
		);
		if (waiting.size === 0) return false;
		const hashes = new Set([node, ...db.below(node.id)].map((item) => item.diskHash));
		for (const path of db.localWith(COPY_HELD)) {
			if (!topOf(path, waiting)) continue;
			const bytes = await this.#host.read(path).catch(() => null);
			if (bytes && bytes.length > 0 && hashes.has(hashText(bytes))) return true;
		}
		return false;
	}

	#copies(): Map<string, Copy> {
		return new Map(
			this.#db
				.entries(COPY)
				.map(([key, value]) => [key.slice(COPY.length), JSON.parse(value) as Copy])
		);
	}

	/** One question for each place with copies that wait, saying what is there now. */
	#ask(placeOf: (path: string) => NodeRow | undefined, scan: Scan, time: number): void {
		const db = this.#db;
		const byPlace = new Map<string, { place: NodeRow; copies: Copy[] }>();
		const waiting = new Map<string, Copy>();
		for (const copy of this.#copies().values()) {
			const place = copy.stays ? undefined : placeOf(copy.path);
			if (!place) continue;
			waiting.set(copy.path, copy);
			const group = byPlace.get(place.id) ?? { place, copies: [] };
			group.copies.push(copy);
			byPlace.set(place.id, group);
		}
		const inside = new Map<string, string[]>();
		for (const path of waiting.size > 0 ? db.localWith(COPY_HELD) : []) {
			// One moved on elsewhere is no longer part of what is asked about.
			const top = scan.truncated || scan.has(path) ? topOf(path, waiting) : null;
			if (top) inside.set(top.path, [...(inside.get(top.path) ?? []), path]);
		}
		const open = db.notices(true).filter((notice) => notice.kind === 'copy-ask');
		const asked = new Set<string>();
		for (const { place, copies } of byPlace.values()) {
			const paths = copies.map((copy) => copy.path).sort();
			const all = paths.flatMap((path) => inside.get(path) ?? []);
			const isFolder = (path: string) => scan.get(path)?.dir === true;
			const folders = new Set(all.filter(isFolder).map((path) => nameKey(`${path}.md`)));
			const from = [...new Set(copies.flatMap((copy) => copy.from))];
			const detail: Asked = {
				tops: paths.flatMap((path) => {
					const entry = scan.get(path);
					return entry ? [identity(entry)] : [];
				}),
				from: from
					.map((id) => folderOf(db, id) ?? copies.find((copy) => copy.names?.[id])?.names?.[id])
					.filter((name) => name !== undefined),
				place: place.title,
				copied: paths.map((path) => {
					const within = (inside.get(path) ?? []).filter((below) => below.startsWith(`${path}/`));
					const dirs = within.filter(isFolder);
					const notes = new Set(
						within.filter((below) => /\.md$/i.test(below) && !isFolder(below)).map(nameKey)
					);
					return {
						path,
						dir: isFolder(path),
						pages: notes.size,
						files: within.length - dirs.length - notes.size,
						folders: dirs.filter((below) => !notes.has(nameKey(`${below}.md`))).length
					};
				}),
				group: {
					items: paths.length,
					folders: paths.filter(isFolder).length,
					// A folder and the note of its name are one page.
					pages: all.filter((path) => isFolder(path) || !folders.has(nameKey(path))).length
				}
			};
			const key = `copy-ask|${place.id}|${paths.join('|')}`;
			asked.add(key);
			const text = JSON.stringify(detail);
			const now = open.find((notice) => notice.key === key);
			if (now) {
				if (now.detail !== text) db.markNotice(now.id, { detail: text });
				continue;
			}
			db.addNotice({
				kind: 'copy-ask',
				page: null,
				parent: place.id,
				name: baseName(paths[0]!).replace(/\.md$/i, ''),
				detail: text,
				at: time,
				key
			});
		}
		for (const notice of open) {
			if (!asked.has(notice.key ?? '')) db.markNotice(notice.id, { open: 0 });
		}
	}

	/** Pages with a file here, by the size of the file as it is now and as it was last known. */
	#sources(scan: Scan): (size: number) => Source[] {
		let sizes: Map<number, Source[]> | null = null;
		return (size) => {
			if (!sizes) {
				sizes = new Map();
				const add = (at: number, source: Source) => {
					const same = sizes!.get(at);
					if (same) same.push(source);
					else sizes!.set(at, [source]);
				};
				for (const [, left] of this.#db.entries(LEFT_HERE)) {
					const { size, ...source } = JSON.parse(left) as LeftHere;
					add(size, { ...source, page: null });
				}
				for (const node of this.#db.nodes()) {
					if (!node.filePath) continue;
					const from = rootOf(this.#db, node).id;
					const its = { from, path: node.filePath, page: node.state === 'live' ? node.id : null };
					if (node.size && node.diskHash && node.diskHash !== REWRITE) {
						add(node.size, { ...its, hash: node.diskHash, mtimeMs: node.mtimeMs });
					}
					const now = scan.get(node.filePath);
					const isSame = now?.size === node.size && now?.mtimeMs === node.mtimeMs;
					if (now && !now.dir && now.size > 0 && !isSame) {
						add(now.size, { ...its, hash: null, mtimeMs: now.mtimeMs, changed: node });
					}
				}
			}
			return sizes.get(size) ?? [];
		};
	}

	/**
	 * Ids of the other places this file was copied from, and of the pages it is from in this one. None
	 * when it is from a page of this place that has just left the device. The text is the same for files
	 * that hold the same.
	 */
	async #copiedFrom(
		path: string,
		entry: Entry,
		sources: (size: number) => Source[],
		root: string | undefined
	): Promise<{ from: string[]; here: string[]; text: string }> {
		const same = sources(entry.size);
		if (same.length === 0) return { from: [], here: [], text: path };
		const bytes = await this.#host.read(path).catch(() => null);
		// One that can't be read now may be a copy, so it isn't sent unasked.
		if (!bytes) {
			const all = new Set(same.map(({ from }) => from).filter((from) => from !== root));
			return { from: [...all], here: [], text: path };
		}
		const hash = hashText(bytes);
		const found = new Set<string>();
		const here = new Set<string>();
		for (const source of same) {
			const its = source.hash ?? (await this.#hashOf(source.path));
			if (its !== hash) continue;
			if (source.from !== root) found.add(source.from);
			else if (source.page !== null) here.add(source.page);
			else return { from: [], here: [], text: hash };
		}
		return { from: [...found], here: [...here], text: hash };
	}

	async #hashOf(path: string): Promise<string | null> {
		const bytes = await this.#host.read(path).catch(() => null);
		return bytes && hashText(bytes);
	}

	/** The places the person already said yes to copies from, here. */
	#allowed(
		path: string,
		news: ReadonlyMap<string, Entry>,
		place: NodeRow,
		root: string
	): Set<string> {
		const db = this.#db;
		const allowed = new Set<string>();
		for (let at = path; news.has(at); at = dirName(at)) {
			const yes = db.get(COPY_YES + identity(news.get(at)!));
			if (yes === null) continue;
			const said = JSON.parse(yes) as Allowed;
			if (said.root === root) for (const id of said.from) allowed.add(id);
		}
		for (let at: NodeRow | null = place; at; at = at.parent === null ? null : db.node(at.parent)) {
			const made = db.get(MADE_HERE + at.id);
			if (made !== null) for (const id of (JSON.parse(made) as Made).from) allowed.add(id);
		}
		return allowed;
	}

	/**
	 * Whether a note is one of several on their way into a page: its folder was made here a moment ago
	 * and the note has the name it was copied from, or its folder was replaced by another one.
	 */
	#isFilling(
		path: string,
		entry: Entry,
		place: NodeRow,
		scan: Scan,
		sources: (size: number) => Source[]
	): boolean {
		const folder = place.dirPath ? scan.get(place.dirPath) : undefined;
		if (folder?.dir && place.dirIno !== null && folder.ino !== place.dirIno) return true;
		if (!this.#madeAt(place)) return false;
		const name = nameKey(baseName(path));
		return sources(entry.size).some((source) => nameKey(baseName(source.path)) === name);
	}

	/** This page, or the nearest one above it, that was made here a moment ago. */
	#madeAt(node: NodeRow): { id: string; made: Made } | null {
		const db = this.#db;
		let at: NodeRow | null = node;
		while (at) {
			const made = db.get(MADE_HERE + at.id);
			if (made !== null) return { id: at.id, made: JSON.parse(made) as Made };
			at = at.parent === null ? null : db.node(at.parent);
		}
		return null;
	}
}

/** The copies that wait: whole folders, and notes that came several at a time. */
function togetherIn(finds: readonly Find[]): Map<string, Copy> {
	// Notes started from the same text as a page elsewhere, as from a template, have other names.
	// Copies of several pages have several texts, whatever they are called now.
	const isCopied = (some: Find[]) =>
		some.some((find) => find.isNamedSo) || new Set(some.map((find) => find.text)).size > 1;
	const copiedBy = (key: 'top' | 'root') => {
		const groups = new Map<string, Find[]>();
		for (const find of finds) {
			const group = groups.get(find[key]);
			if (group) group.push(find);
			else groups.set(find[key], [find]);
		}
		return new Set([...groups].filter(([, group]) => isCopied(group)).map(([name]) => name));
	};
	const copied = copiedBy('top');
	const copiedInto = copiedBy('root');
	const together = new Map<string, Set<string>>();
	for (const { root, top } of finds) {
		together.set(root, (together.get(root) ?? new Set()).add(top));
	}
	const held = new Map<string, Copy>();
	for (const { path, top, from, root, filling } of finds) {
		const isAlone = together.get(root)!.size < 2 || !copiedInto.has(root);
		if (top === path && !filling && isAlone) continue;
		if (top !== path && !copied.has(top)) continue;
		const copy = held.get(top) ?? { path: top, from: [] };
		copy.from = [...new Set([...copy.from, ...from])];
		held.set(top, copy);
	}
	return held;
}

/** Something new here with the text of a page elsewhere. */
interface Find {
	path: string;
	/** The highest folder that is new here and has this in it, or this. */
	top: string;
	/** Where the same text is, apart from here. */
	from: string[];
	/** The pages with the same text in this place. */
	here: string[];
	/** The places a yes covers already. */
	allowed: ReadonlySet<string>;
	/** The page it was put under. */
	place: NodeRow;
	/** The teamspace, or page shared on its own, that this is in. */
	root: string;
	/** It landed in a folder made here a while ago, which may still be filling up. */
	filling: boolean;
	/** A page with the same text has the same name. */
	isNamedSo: boolean;
	/** The same for files that hold the same. */
	text: string;
}

/** A page whose text a copy may have. The hash is null for one changed since it was last known. */
interface Source {
	/** The place it is in: a teamspace, Private, or a page shared on its own. */
	from: string;
	path: string;
	/** The page, unless it is leaving the device or has left it. */
	page: string | null;
	hash: string | null;
	/** The file's time, which a copy of it may have too. */
	mtimeMs: number | null;
	/** The page, when its file has changed since it was last known. */
	changed?: NodeRow;
}

/** The text of a page that left the device a moment ago. */
interface LeftHere extends Omit<Source, 'page'> {
	size: number;
	/** What the place it was in is called. */
	name: string;
	at: number;
}

/** Says whether a path is somewhere in Private. */
function inPrivate(db: SyncStore, nodes: readonly NodeRow[]): (path: string) => boolean {
	const places = new Map<string, NodeRow>();
	for (const node of nodes) {
		if (node.state === 'live' && node.dirPath) places.set(nameKey(node.dirPath), node);
	}
	return (path) => {
		for (let at = dirName(path); at !== ''; at = dirName(at)) {
			const place = places.get(nameKey(at));
			if (place) return rootOf(db, place).kind === 'private';
		}
		return false;
	};
}

/** What the places are called whose pages left the device a moment ago, by id. */
function leftNames(db: SyncStore): Map<string, string> {
	const names = new Map<string, string>();
	for (const [, left] of db.entries(LEFT_HERE)) {
		const { from, name } = JSON.parse(left) as LeftHere;
		if (name) names.set(from, name);
	}
	return names;
}

/** The copy with the names of the places it is from, as far as they are known now. */
function named(db: SyncStore, copy: Copy, left: ReadonlyMap<string, string>): Copy {
	const names = { ...copy.names };
	for (const id of copy.from) {
		const name = folderOf(db, id) ?? names[id] ?? left.get(id);
		if (name) names[id] = name;
	}
	return { ...copy, names };
}

/**
 * Holds what the person moved out of a workspace after losing it there. It stays on the device, and
 * goes up only after a yes.
 */
export function holdMoved(db: SyncStore, node: NodeRow, entry: Entry, path: string): void {
	const root = rootOf(db, node);
	const from = folderFor(root);
	// When the whole place was moved, its folder is already the new one.
	const isMoved = from !== null && `${from}/`.startsWith(`${path}/`);
	const name = isMoved ? root.title : from;
	const copy: Copy = { path, from: [root.id], ...(name ? { names: { [root.id]: name } } : {}) };
	db.set(COPY + identity(entry), JSON.stringify(copy));
}

/** Remembers a page's text as it leaves the device, so a copy found later is still known as one. */
export function rememberText(db: SyncStore, node: NodeRow, at: number): void {
	const { filePath: path, size, mtimeMs, diskHash: hash } = node;
	if (!path || !size || !hash || hash === REWRITE) return;
	const root = rootOf(db, node);
	const left: LeftHere = {
		from: root.id,
		name: folderFor(root) ?? '',
		path,
		size,
		mtimeMs,
		hash,
		at
	};
	db.set(LEFT_HERE + node.id, JSON.stringify(left));
}

/** When something last arrived in a folder made here, and where copies into it may be from. */
interface Made {
	at: number;
	from: string[];
}

/** The copy that this path is, or is in. */
function topOf(path: string, tops: ReadonlyMap<string, Copy>): Copy | null {
	for (let at = path; at !== ''; at = dirName(at)) {
		const top = tops.get(at);
		if (top) return top;
	}
	return null;
}

/**
 * Notes the answer to a question about copies: a yes lets them go up, a no keeps them here. False
 * when a yes came too late, as the place they were to go is no longer there.
 */
export function answerCopies(db: SyncStore, notice: NoticeRow, yes: boolean): boolean {
	const { tops } = JSON.parse(notice.detail ?? '{"tops":[]}') as Asked;
	const place = notice.parent ? db.node(notice.parent) : null;
	// The place went meanwhile. The copies go on waiting, wherever they are.
	if (yes && place?.state !== 'live') {
		db.markNotice(notice.id, { open: 0 });
		return false;
	}
	db.inTransaction(() => {
		const answered = new Map<string, Copy>();
		for (const id of tops) {
			const copy = db.get(COPY + id);
			if (copy === null) continue;
			const { path, from } = JSON.parse(copy) as Copy;
			if (yes && place) {
				answered.set(path, { path, from });
				db.set(COPY + id, null);
				db.set(COPY_YES + id, JSON.stringify({ root: rootOf(db, place).id, from }));
			} else db.set(COPY + id, JSON.stringify({ path, from, stays: true }));
		}
		for (const path of answered.size > 0 ? db.localWith(COPY_HELD) : []) {
			if (topOf(path, answered)) db.forgetLocal(path);
		}
		db.markNotice(notice.id, { open: 0 });
	});
	return true;
}
