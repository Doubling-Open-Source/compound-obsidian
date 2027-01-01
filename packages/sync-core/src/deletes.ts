import { syncLimits } from '@compound/client-contract';
import { textHash } from '@compound/text/rows';
import type { AnswerParts } from './answers.ts';
import { newCreateKey } from './create-key.ts';
import { hashText } from './disk.ts';
import { deletingLine, groupNow, pagesOf } from './lines.ts';
import { plainLines } from './live/held.ts';
import {
	DELETES_BY,
	DELETE_YES,
	GOING,
	LOST,
	type NodeRow,
	type NoticeRow,
	type SyncStore
} from './store.ts';
import { StopsSync, Trouble } from './trouble.ts';

/** The line in the panel while pages the person said yes to deleting are still to be deleted. */
const DELETING = 'deleting';

/** A page to delete: its file, its folder with the pages in it, or both unless one is said to stay. */
export interface DeletedPage {
	id: string;
	file?: boolean;
	dir?: boolean;
	hasFile?: boolean;
}

/** A delete the person said yes to. */
interface Agreed {
	file: boolean;
	dir: boolean;
	/** Each page in it has a yes of its own, and it goes after them. */
	isLast?: boolean;
	parent: string | null;
	title: string;
	/** How often Compound couldn't delete it, and when to ask again. */
	tries?: number;
	notBefore?: number;
	/** The page, and each one in it that goes too, as this device had it then. */
	seen: Record<string, string>;
}

/**
 * Why a page is kept after a yes: it changed, a file of it can't be removed here, the person isn't
 * allowed to delete it, or Compound couldn't do it.
 */
export type NotDeleted = 'changed' | 'stuck' | 'not-allowed' | 'failed';

export interface Kept extends DeletedPage {
	node: NodeRow;
	why: NotDeleted;
	/** The panel already has a line for it. */
	isTold: boolean;
}

export interface Finished {
	kept: Kept[];
	/** How long until the rest can be deleted, or null when none are left. */
	againMs: number | null;
}

/** The version of a page this device has. Compound deletes the page only when its own is the same. */
export const seenOf = (node: NodeRow): string =>
	node.kind === 'file'
		? (node.cloudHash ?? `gen:${node.fileGen ?? 0}`)
		: (node.cloudHash ?? textHash(''));

function agreedOf(value: string | null): Agreed | null {
	if (value === null) return null;
	try {
		const held = JSON.parse(value) as Partial<Agreed>;
		return held.seen && typeof held.seen === 'object' ? (held as Agreed) : null;
	} catch {
		return null;
	}
}

const goingWith = (db: SyncStore, node: NodeRow, dir: boolean): NodeRow[] =>
	dir ? [...db.below(node.id).reverse(), node] : [node];

const isLive = (db: SyncStore, { state, workspace }: NodeRow): boolean =>
	state === 'live' && db.workspace(workspace)?.state === 'live';

/** Whether a page is there, or may be: one that can't be opened now is asked about again first. */
function mayBeThere(db: SyncStore, id: string): boolean {
	const node = db.node(id);
	if (!node) return false;
	if (node.state === 'live' || db.workspace(node.workspace)?.state !== 'live') return true;
	return db.get(LOST + id) !== null || db.get(GOING + id) !== null;
}

const pagesIn = (db: SyncStore, node: NodeRow): NodeRow[] =>
	db.children(node.id).filter((child) => mayBeThere(db, child.id));

/** Every page the person said yes to deleting, with the pages in it. */
export function agreedPages(db: SyncStore): Set<string> {
	const pages = new Set<string>();
	for (const [key, value] of db.entries(DELETE_YES)) {
		pages.add(key.slice(DELETE_YES.length));
		for (const id of Object.keys(agreedOf(value)?.seen ?? {})) pages.add(id);
	}
	return pages;
}

/** The pages the person said yes to deleting that aren't deleted yet, each one once. */
export function deletesLeft(db: SyncStore): DeletedPage[] {
	const left = new Map<string, Agreed>();
	for (const [key, value] of db.entries(DELETE_YES)) {
		const agreed = agreedOf(value);
		// A folder whose own page stays is told about by the pages in it.
		if (agreed?.file) left.set(key.slice(DELETE_YES.length), agreed);
	}
	const isInAnother = ({ parent }: Agreed) => {
		for (let at = parent; at !== null; at = db.node(at)?.parent ?? null) {
			if (left.get(at)?.dir) return true;
		}
		return false;
	};
	return [...left].flatMap(([id, agreed]) =>
		isInAnother(agreed) ? [] : [{ id, file: true, dir: agreed.dir }]
	);
}

/** What is still to be deleted, in words, or null for nothing. */
export function deletingNow(db: SyncStore): string | null {
	if (db.keys(DELETE_YES).length === 0) return null;
	return deletingLine(groupNow(db, deletesLeft(db)));
}

/**
 * Keeps the person's yes to deleting these pages, through a restart too, until they are deleted. The
 * question it answers, if there was one, is closed with it.
 */
export function agreeToDelete(
	client: AnswerParts,
	pages: readonly DeletedPage[],
	question: NoticeRow | null = null
): void {
	const { db, engine, pusher } = client;
	db.inTransaction(() => {
		// While Compound is asked again whether a page can be opened, a question that lists others
		// leaves that page out. The yes isn't about it, so there is a new question about it.
		const isListed = (id: string) => db.node(id)?.state === 'live';
		const isLeftOut = (id: string) =>
			!isListed(id) && mayBeThere(db, id) && pages.some((page) => isListed(page.id));
		const named = question ? pages.filter(({ id }) => !isLeftOut(id)) : pages;
		if (question) pusher.askAboutTheRest(question, isLeftOut);
		const agree = (node: NodeRow, file: boolean, dir: boolean) => {
			const going = goingWith(db, node, dir);
			for (const item of going) engine.holding.add(item.id);
			const isLast = !file || going.length > syncLimits.deletePagesAtOnce;
			if (isLast) for (const child of pagesIn(db, node)) agree(child, true, true);
			const agreed: Agreed = {
				file,
				dir,
				...(isLast ? { isLast } : {}),
				parent: node.parent,
				title: node.title,
				seen: Object.fromEntries((isLast ? [node] : going).map((item) => [item.id, seenOf(item)]))
			};
			db.set(DELETE_YES + node.id, JSON.stringify(agreed));
		};
		for (const page of named) {
			const node = db.node(page.id);
			if (!node || !mayBeThere(db, page.id)) continue;
			// A page with a file of its own, now or when it was asked about, stays when only its folder goes.
			const hasFile = node.filePath !== null || page.hasFile === true;
			agree(node, page.file !== false || !hasFile, page.dir !== false || !node.dirPath);
		}
		showWhatIsLeft(db, engine.deps.now());
	});
}

/** Shows the line about what is still to be deleted, or takes it away when nothing is. */
function showWhatIsLeft(db: SyncStore, now: number): void {
	if (db.keys(DELETE_YES).length === 0) {
		db.closeNotice(DELETING);
		return;
	}
	db.addNotice({
		kind: DELETING,
		page: null,
		parent: null,
		name: null,
		detail: null,
		at: now,
		key: DELETING
	});
}

/** An id for each running program. The Mac app's window and its background sync share one database. */
const programs = new WeakMap<SyncStore, string>();

function programOf(db: SyncStore): string {
	const held = programs.get(db);
	if (held) return held;
	const made = newCreateKey();
	programs.set(db, made);
	return made;
}

/** False while another program is deleting. */
function claim(db: SyncStore, by: string, now: number): boolean {
	return db.inTransaction(() => {
		// Written before the others are read, so that of two at once the second sees the first.
		db.set(by, String(now));
		for (const [key, at] of db.entries(DELETES_BY)) {
			if (key === by) continue;
			// A time still to come was written before this device's clock was set back.
			if (Number(at) <= now && now - Number(at) < syncLimits.deleteClaimMs) {
				db.set(by, null);
				return false;
			}
			db.set(key, null);
		}
		return true;
	});
}

/** Another program is deleting now, as after this device slept for longer than a claim lasts. */
class ClaimLost extends Error {}

/** The folder above a page that was renamed or moved after the yes to deleting it, if there is one. */
function changedAbove(db: SyncStore, page: NodeRow): NodeRow | null {
	let at = page.parent === null ? null : db.node(page.parent);
	while (at) {
		const agreed = agreedOf(db.get(DELETE_YES + at.id));
		if (agreed && (agreed.parent !== at.parent || agreed.title !== at.title)) return at;
		at = at.parent === null ? null : db.node(at.parent);
	}
	return null;
}

/**
 * Takes a page, and the pages in it, off this device. Says why it stays when it changed after the
 * yes, or when a file of it can't be removed.
 */
async function takeAway(
	client: AnswerParts,
	node: NodeRow,
	agreed: Agreed,
	keepClaim: () => void
): Promise<'changed' | 'stuck' | null> {
	const { db, disk, engine } = client;
	const going = goingWith(db, node, agreed.dir);
	const isSame =
		node.parent === agreed.parent &&
		node.title === agreed.title &&
		going.every((item) => agreed.seen[item.id] === seenOf(item));
	if (!isSame) return 'changed';
	for (const item of going) {
		keepClaim();
		if (await changedSince(client, [item])) return 'changed';
	}
	for (const item of going) {
		keepClaim();
		try {
			if (item.filePath && (agreed.file || item !== node)) {
				// Another app may have saved it while the ones before it were removed.
				if (await changedSince(client, [item])) return 'changed';
				if (!(await disk.remove(item.filePath, true))) return 'changed';
			}
			if (item.dirPath && agreed.dir) await engine.removeFolder(item.dirPath, true);
		} catch (error) {
			if (error instanceof StopsSync) throw error;
			engine.deps.log('delete_stuck', { page: item.id, error: String(error) });
			return 'stuck';
		}
	}
	return null;
}

/** Whether only this page can't be deleted, and Compound answers about it otherwise. */
async function isItsFault({ api }: AnswerParts, page: string, error: unknown): Promise<boolean> {
	if (!(error instanceof Trouble)) return false;
	// Any other reason is about this device or about all of Compound.
	if (error.reason !== 'server' && error.reason !== 'network') return false;
	return (await api.call('syncPages', { pageIds: [page] })).access !== 'unavailable';
}

/**
 * Once the pages in a folder are deleted, the folder goes too: here when its own page stays, and
 * with its page otherwise. It stays when a page in it was kept. Says whether there is a page to delete.
 */
async function goOnWithFolders(client: AnswerParts): Promise<boolean> {
	const { db, engine, pusher } = client;
	let hasMore = false;
	for (const [key, value] of db.entries(DELETE_YES)) {
		const agreed = agreedOf(value);
		const node = db.node(key.slice(DELETE_YES.length));
		if (!agreed?.isLast || !node || !isLive(db, node)) continue;
		const inside = pagesIn(db, node);
		if (inside.some((child) => db.get(DELETE_YES + child.id) !== null)) continue;
		if (inside.length === 0 && agreed.file) {
			db.set(key, JSON.stringify({ ...agreed, isLast: false }));
			hasMore = true;
			continue;
		}
		db.set(key, null);
		engine.holding.delete(node.id);
		if (inside.length > 0) {
			pusher.writeAgain(await missingOf(client, [node]));
			continue;
		}
		try {
			if (node.dirPath) await engine.removeFolder(node.dirPath, true);
			db.putNode({ id: node.id, dirPath: null, folder: 0, count: 0 });
		} catch (error) {
			if (error instanceof StopsSync) throw error;
			engine.deps.log('delete_stuck', { page: node.id, error: String(error) });
		}
	}
	return hasMore;
}

/** What there is a yes for, with what Compound has most often failed to delete last. */
const leastTried = (db: SyncStore): string[] =>
	db
		.entries(DELETE_YES)
		.map(([key, value]) => ({ key, tries: agreedOf(value)?.tries ?? 0 }))
		.sort((a, b) => a.tries - b.tries)
		.map(({ key }) => key);

/**
 * Deletes what the person said yes to, here and in Compound, for up to a few seconds. What is left
 * then, or when Compound is too busy, is deleted later. A page that changed is kept.
 */
export async function finishDeletes(client: AnswerParts): Promise<Finished> {
	const { db, engine, pusher } = client;
	const { now } = engine.deps;
	const done: Finished = { kept: [], againMs: null };
	if (db.keys(DELETE_YES).length === 0) {
		db.closeNotice(DELETING);
		return done;
	}
	const by = DELETES_BY + programOf(db);
	if (!claim(db, by, now())) return { ...done, againMs: syncLimits.deletePartMs };
	let claimedAt = now();
	const keepClaim = () => {
		const heldMs = now() - claimedAt;
		if (heldMs >= 0 && heldMs < syncLimits.deletePartMs) return;
		if (!claim(db, by, now())) throw new ClaimLost();
		claimedAt = now();
	};
	const until = now() + syncLimits.deletePartMs;
	const again = (ms: number) => {
		done.againMs = Math.min(ms, done.againMs ?? ms);
	};
	let failsInARow = 0;
	try {
		await pusher.grouped(async () => {
			for (const key of leastTried(db)) {
				const agreed = agreedOf(db.get(key));
				const node = db.node(key.slice(DELETE_YES.length));
				if (!agreed || !node || !mayBeThere(db, node.id)) {
					db.set(key, null);
					continue;
				}
				if (agreed.isLast) continue;
				if (!isLive(db, node)) {
					again(syncLimits.deleteTryAgainMs);
					continue;
				}
				const above = changedAbove(db, node);
				if (above) {
					const file = agreedOf(db.get(DELETE_YES + above.id))?.file ?? true;
					const kept = [above, ...db.below(above.id)];
					for (const { id } of kept) {
						db.set(DELETE_YES + id, null);
						engine.holding.delete(id);
					}
					pusher.writeAgain(await missingOf(client, kept));
					done.kept.push({
						id: above.id,
						file,
						dir: true,
						node: above,
						why: 'changed',
						isTold: false
					});
					continue;
				}
				const heldMs = (agreed.notBefore ?? 0) - now();
				if (heldMs > 0 && heldMs <= syncLimits.deleteTryAgainMs) {
					again(heldMs);
					continue;
				}
				const waitMs = pusher.deleteWaitMs();
				if (waitMs > 0 || now() >= until) {
					again(waitMs);
					break;
				}
				const { file, dir, seen } = agreed;
				let said: 'deleted' | 'waits' | NotDeleted;
				let isTold = false;
				try {
					const stays = await takeAway(client, node, agreed, keepClaim);
					keepClaim();
					said = stays ?? (await pusher.deleteOne(node, file, dir, seen));
					isTold = stays === null;
					failsInARow = 0;
				} catch (error) {
					// One page Compound can't delete doesn't keep the others waiting.
					if (!(await isItsFault(client, node.id, error))) throw error;
					const tries = (agreed.tries ?? 0) + 1;
					if (tries < syncLimits.deleteTries) {
						const notBefore = now() + syncLimits.deleteTryAgainMs;
						db.set(key, JSON.stringify({ ...agreed, tries, notBefore }));
						again(syncLimits.deleteTryAgainMs);
						if (++failsInARow < syncLimits.deleteFailsInARow) continue;
						break;
					}
					said = 'failed';
				}
				if (said === 'waits') {
					again(pusher.deleteWaitMs());
					break;
				}
				db.set(key, null);
				for (const id of [node.id, ...Object.keys(seen)]) engine.holding.delete(id);
				if (said === 'deleted') continue;
				const kept = goingWith(db, node, dir);
				pusher.writeAgain(isTold ? kept : await missingOf(client, kept));
				done.kept.push({ id: node.id, file, dir, node, why: said, isTold });
			}
			if (await goOnWithFolders(client)) again(0);
		});
	} catch (error) {
		if (!(error instanceof ClaimLost)) throw error;
		again(syncLimits.deletePartMs);
	} finally {
		db.set(by, null);
		showWhatIsLeft(db, now());
	}
	return done;
}

/** A line in the panel for the pages that were kept and don't have one yet. */
export function tellKept(db: SyncStore, kept: Finished['kept'], at: number): void {
	for (const why of ['changed', 'stuck', 'failed'] as const) {
		const pages = kept.filter((page) => page.why === why && !page.isTold);
		const group = groupNow(db, pages);
		if (!group) continue;
		db.addNotice({
			kind: 'not-deleted',
			page: pages[0]!.id,
			parent: null,
			name: group.title,
			detail: JSON.stringify({
				why,
				group,
				pages: pages.map(({ id, file, dir }) => ({ id, file, dir }))
			}),
			at,
			key: `not-deleted|${pages[0]!.id}|${at}`
		});
	}
}

/** Closes a delete question once none of its pages are there any more. */
function closeGoneQuestions({ db, pusher }: AnswerParts): void {
	for (const notice of db.notices(true)) {
		if (notice.kind !== 'delete-ask') continue;
		if (pagesOf(notice).some((id) => mayBeThere(db, id))) continue;
		db.markNotice(notice.id, { open: 0 });
		pusher.answered(notice);
	}
}

/**
 * Deletes more of what was left, in the background. A page that changed gets a line in the panel.
 * Returns how long until the rest can be deleted, or null when none are left.
 */
export async function goOnDeleting(client: AnswerParts): Promise<number | null> {
	const { db, engine } = client;
	closeGoneQuestions(client);
	const { kept, againMs } = await finishDeletes(client);
	tellKept(db, kept, engine.deps.now());
	return againMs;
}

/** Those with a file or folder that isn't on this device. */
async function missingOf(client: AnswerParts, pages: readonly NodeRow[]): Promise<NodeRow[]> {
	const missing: NodeRow[] = [];
	for (const page of pages) {
		for (const path of [page.filePath, page.dirPath]) {
			if (path === null || (await client.disk.stat(path))) continue;
			missing.push(page);
			break;
		}
	}
	return missing;
}

export async function changedSince(client: AnswerParts, pages: NodeRow[]): Promise<boolean> {
	for (const page of pages) {
		if (!page.filePath) continue;
		const stat = await client.disk.stat(page.filePath);
		if (!stat || stat.dir) continue;
		const bytes = await client.disk.read(page.filePath).catch(() => null);
		if (client.engine.leased.has(page.id)) {
			// Open in Obsidian: what is typed goes to Compound at once, and to the file a little later.
			const sent = client.openText?.(page.id) ?? null;
			if (!bytes || sent === null) return true;
			if (plainLines(new TextDecoder().decode(bytes)) !== sent) return true;
			continue;
		}
		if (!bytes || page.diskHash === null || hashText(bytes) !== page.diskHash) return true;
	}
	return false;
}
