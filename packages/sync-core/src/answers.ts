import {
	sharedLimits,
	type MoveAsk,
	type MoveYes,
	type PluginDeleted,
	type PluginMoved
} from '@compound/client-contract';
import type { Api } from './cloud.ts';
import { answerCopies } from './copies.ts';
import { hashText, type SyncFolder } from './disk.ts';
import type { Engine } from './engine.ts';
import {
	groupFrom,
	moveQuestionParts,
	notDeletedLine,
	refusedDeleteLine,
	refusedMoveLine
} from './lines.ts';
import { plainLines } from './live/held.ts';
import type { Pusher } from './push.ts';
import { DELETING, FROM_BEFORE, type NodeRow, type SyncStore } from './store.ts';

export interface AnswerParts {
	db: SyncStore;
	api: Api;
	engine: Engine;
	disk: SyncFolder;
	pusher: Pusher;
	/**
	 * What the file of a page open in Obsidian has in it, once all of that is in Compound. Null while
	 * some isn't.
	 */
	openText?(page: string): string | null;
	ensureSignedIn(): Promise<void>;
}

export interface AnswerWords {
	nothingWaiting(id: number): string;
	keptHere: string;
	leftAsItIs: string;
	couldNotReach: string;
	moveRefused: string;
	accessChanged: string;
	moved: string;
	adding: string;
	deleted: string;
	syncingAgain: string;
	nothingToAnswer: string;
	notAccepted: string;
	textIn: string;
}

/**
 * True when Compound asks again about exactly the move the person said yes to: the same people,
 * changing in the same way, as when the yes ran out. A question from an older server can't be told
 * apart, so it is asked again.
 */
function sameQuestion(asked: Record<string, unknown>, now: MoveAsk): boolean {
	return typeof asked.plan === 'string' && asked.plan === now.plan;
}

export async function answerNotice(
	client: AnswerParts,
	id: number,
	yes: boolean,
	words: AnswerWords
): Promise<string> {
	const { db } = client;
	const notice = db.notice(id);
	if (!notice || !notice.open) return words.nothingWaiting(id);
	const detail = notice.detail ? (JSON.parse(notice.detail) as Record<string, unknown>) : {};
	if (!yes) {
		if (notice.kind === 'copy-ask') answerCopies(db, notice, false);
		db.markNotice(id, { open: 0 });
		client.pusher.answered(notice);
		return notice.kind === 'add-local' || notice.kind === 'copy-ask'
			? words.keptHere
			: words.leftAsItIs;
	}
	if (notice.kind === 'move-ask' && notice.page && notice.parent) {
		await client.ensureSignedIn();
		const pages = Array.isArray(detail.pageIds) ? (detail.pageIds as string[]) : [notice.page];
		const send = (token: string) =>
			pages.length > 1
				? client.api.call('syncMoves', { pageIds: pages, parentId: notice.parent!, token })
				: client.api.call('syncMove', { pageId: notice.page!, parentId: notice.parent!, token });
		let moved = await send(String(detail.token));
		// A yes is good for a while only. Asked about exactly the same move again, the yes still stands.
		if (
			moved.access === 'allowed' &&
			moved.value.status === 'confirm' &&
			sameQuestion(detail, moved.value.ask)
		) {
			moved = await send(moved.value.ask.token);
		}
		if (moved.access === 'refused') return words.moveRefused;
		if (moved.access !== 'allowed') return words.couldNotReach;
		if (moved.value.status === 'confirm') {
			db.addNotice({
				...notice,
				detail: JSON.stringify({
					...moved.value.ask,
					...(pages.length > 1 ? { pageIds: pages } : {})
				}),
				key: null,
				at: Date.now()
			});
			db.markNotice(id, { open: 0 });
			return words.accessChanged;
		}
		db.markNotice(id, { open: 0 });
		client.pusher.answered(notice);
		const workspaces = new Set<string>();
		for (const page of pages) {
			const node = db.node(page);
			if (!node) continue;
			db.putNode({ id: page, parent: notice.parent, shared: 0 });
			workspaces.add(node.workspace);
		}
		for (const workspace of workspaces) await client.engine.render(workspace);
		return words.moved;
	}
	if (notice.kind === 'add-local') {
		db.inTransaction(() => {
			const kept = db.localWith('from-before');
			for (const path of db.localWith('not-uploaded')) {
				if (!kept.some((folder) => path.startsWith(`${folder}/`))) continue;
				db.forgetLocal(path);
				db.closeNotice(`not-uploaded|${path}`);
			}
			for (const path of kept) db.forgetLocal(path);
			for (const key of db.keys(FROM_BEFORE)) db.set(key, null);
			db.markNotice(id, { open: 0 });
		});
		return words.adding;
	}
	if (notice.kind === 'copy-ask') {
		return answerCopies(db, notice, true) ? words.adding : words.nothingWaiting(id);
	}
	if (notice.kind === 'delete-ask') {
		await client.ensureSignedIn();
		const done = client.pusher.inboxDone(notice);
		const left = await deleteThese(client, (detail.pages ?? []) as DeletedPage[]);
		db.markNotice(id, { open: 0 });
		client.pusher.answered(notice, done);
		return whyLeft(db, left) ?? words.deleted;
	}
	if (notice.kind === 'stopped' && notice.page) {
		db.putNode({ id: notice.page, stopped: 0 });
		db.markNotice(id, { open: 0 });
		return words.syncingAgain;
	}
	return words.nothingToAnswer;
}

/** A page to delete: its file, its folder with the pages in it, or both unless one is said to stay. */
interface DeletedPage {
	id: string;
	file?: boolean;
	dir?: boolean;
}

/** Pages that were to be deleted and are still there. */
interface Left {
	/** They hold edits that aren't in Compound yet. */
	changed: NodeRow[];
	/** Compound didn't take it. */
	refused: NodeRow[];
}

function whyLeft(db: SyncStore, { changed, refused }: Left): string | null {
	const group = (nodes: NodeRow[]) => ({ title: nodes[0]!.title, ...groupFrom(db, nodes) });
	if (changed.length) return notDeletedLine(group(changed));
	return refused.length ? refusedDeleteLine(group(refused)) : null;
}

/** Deletes pages here and in Compound. Gives the ones that are still there. */
async function deleteThese(client: AnswerParts, pages: readonly DeletedPage[]): Promise<Left> {
	const { db } = client;
	const marked: string[] = [];
	const left: Left = { changed: [], refused: [] };
	db.inTransaction(() => {
		const at = String(client.engine.deps.now());
		for (const page of pages) {
			const node = db.node(page.id);
			if (!node) continue;
			for (const item of [node, ...db.below(node.id)]) {
				db.set(DELETING + item.id, at);
				marked.push(item.id);
			}
		}
	});
	try {
		await client.pusher.grouped(async () => {
			for (const page of pages) {
				const node = db.node(page.id);
				if (!node) continue;
				const dir = page.dir !== false || !node.dirPath;
				const file = page.file !== false || !node.filePath;
				const going = dir ? [...db.below(node.id).reverse(), node] : [node];
				if (await changedSince(client, going)) {
					left.changed.push(node);
					continue;
				}
				let isChanged = false;
				for (const item of going) {
					if (item.filePath && (file || item !== node)) {
						// Another app may have saved it while the ones before it were removed.
						isChanged = await changedSince(client, [item]);
						if (isChanged) break;
						await client.disk.remove(item.filePath);
					}
					if (item.dirPath && dir) await client.engine.removeFolder(item.dirPath);
				}
				const isDeleted = !isChanged && (await client.pusher.deleteOne(node, file, dir));
				if (isDeleted) continue;
				client.pusher.writeAgain(going);
				(isChanged ? left.changed : left.refused).push(node);
			}
		});
	} finally {
		db.inTransaction(() => {
			for (const item of marked) db.set(DELETING + item, null);
		});
	}
	return left;
}

/**
 * Deletes pages picked in the plugin's list of pages, once the person has said yes there. `counted`
 * has the pages inside them that the question was about: with others in there, nothing is deleted.
 */
export async function deletePages(
	client: AnswerParts,
	pages: readonly string[],
	counted: readonly string[],
	words: AnswerWords
): Promise<PluginDeleted> {
	const { db } = client;
	const picked = [...new Set(pages)].flatMap((id) => db.node(id) ?? []);
	const inside = new Set(picked.flatMap((node) => db.below(node.id).map((below) => below.id)));
	const going = picked.filter((node) => !inside.has(node.id));
	const canGo = ({ kind, state }: NodeRow) =>
		state === 'live' && kind !== 'teamspace' && kind !== 'private';
	const [first] = going;
	if (!first || !going.every(canGo)) return { isDeleted: false, text: words.nothingToAnswer };
	const known = new Set([...pages, ...counted]);
	if ([...inside].some((id) => !known.has(id) || db.node(id)?.state !== 'live')) {
		const them = going.length > 1 ? 'these pages' : `“${first.title || 'Untitled'}”`;
		const was = going.length > 1 ? "they weren't" : "it wasn't";
		return {
			isDeleted: false,
			text: `The pages inside ${them} have changed, so ${was} deleted. Try again in a moment.`
		};
	}
	await client.ensureSignedIn();
	// Nothing leaves the disk unless Compound can be reached to delete it there too.
	const reached = await client.api.call('syncPages', { pageIds: [first.id] });
	if (reached.access === 'unavailable') return { isDeleted: false, text: words.couldNotReach };
	const why = whyLeft(db, await deleteThese(client, going));
	return { isDeleted: why === null, text: why ?? words.deleted };
}

/** Closes questions about pages that have moved since. Pages that haven't are still asked about. */
function closeMoveQuestions(client: AnswerParts, moved: readonly string[]): void {
	const { db } = client;
	for (const notice of db.notices(true)) {
		if (notice.kind !== 'move-ask' || !notice.page) continue;
		const detail = JSON.parse(notice.detail ?? '{}') as { pageIds?: string[] };
		const pages = detail.pageIds ?? [notice.page];
		const rest = pages.filter((id) => !moved.includes(id));
		if (rest.length === pages.length) continue;
		db.markNotice(notice.id, { open: 0 });
		const [first] = rest;
		if (first !== notice.page) client.pusher.answered(notice);
		if (!first) continue;
		db.addNotice({
			...notice,
			page: first,
			name: db.node(first)?.title ?? null,
			detail: JSON.stringify({ ...detail, pageIds: rest }),
			key: `move-ask|${[...rest].sort().join(',')}|${notice.parent}`
		});
	}
}

/**
 * Moves pages under another one from the plugin's list of pages. Compound is asked before anything
 * moves on disk, so a move that changes who can open the pages waits for a yes with nothing changed.
 */
export async function movePages(
	client: AnswerParts,
	pages: readonly string[],
	parent: string,
	yes: MoveYes | null,
	words: AnswerWords
): Promise<PluginMoved> {
	const { db } = client;
	const to = db.node(parent);
	const picked = [...new Set(pages)].flatMap((id) => db.node(id) ?? []);
	const inside = new Set(picked.flatMap((node) => db.below(node.id).map((below) => below.id)));
	const going = picked.filter((node) => !inside.has(node.id) && node.parent !== parent);
	const canMove = (node: NodeRow) =>
		node.state === 'live' &&
		node.workspace === to?.workspace &&
		node.id !== parent &&
		node.kind !== 'teamspace' &&
		node.kind !== 'private';
	const canHold = to?.state === 'live' && to.kind !== 'file' && !inside.has(parent);
	const isWhole = picked.length === new Set(pages).size;
	if (!isWhole || !canHold || !going.every(canMove)) {
		return { isMoved: false, text: words.moveRefused };
	}
	const [first] = going;
	if (!first) return { isMoved: true, text: words.moved };
	const most = sharedLimits.syncMovesPerCall;
	if (going.length > most) {
		return { isMoved: false, text: `You can move up to ${most} pages at a time.` };
	}
	await client.ensureSignedIn();
	const pageIds = going.map((node) => node.id);
	const send = (token?: string) => {
		const rest = { parentId: parent, canAsk: true as const, ...(token ? { token } : {}) };
		return going.length > 1
			? client.api.call('syncMoves', { pageIds, ...rest })
			: client.api.call('syncMove', { pageId: first.id, ...rest });
	};
	let moved = await send(yes?.token);
	if (
		yes &&
		moved.access === 'allowed' &&
		moved.value.status === 'confirm' &&
		sameQuestion({ plan: yes.plan }, moved.value.ask)
	) {
		moved = await send(moved.value.ask.token);
	}
	if (moved.access === 'unavailable') return { isMoved: false, text: words.couldNotReach };
	const group = { title: first.title, ...groupFrom(db, going) };
	const place = to.title || 'Untitled';
	if (moved.access === 'refused') {
		return { isMoved: false, text: refusedMoveLine(group, place, moved.reason) };
	}
	if (moved.value.status === 'confirm') {
		const { ask } = moved.value;
		return {
			isMoved: false,
			...moveQuestionParts(group, place, ask),
			ask: { token: ask.token, plan: ask.plan ?? null }
		};
	}
	closeMoveQuestions(client, pageIds);
	for (const id of pageIds) db.putNode({ id, parent, shared: 0 });
	await client.engine.render(to.workspace);
	return { isMoved: true, text: words.moved };
}

async function changedSince(client: AnswerParts, pages: NodeRow[]): Promise<boolean> {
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

export async function useMineNotice(
	client: AnswerParts,
	id: number,
	words: AnswerWords
): Promise<string> {
	const { db } = client;
	const notice = db.notice(id);
	if (!notice || notice.kind !== 'use-mine' || !notice.page) return words.nothingWaiting(id);
	const { versionId } = JSON.parse(notice.detail ?? '{}') as { versionId?: string };
	await client.ensureSignedIn();
	const used = await client.api.call('useMine', {
		pageId: notice.page,
		versionId: versionId ?? ''
	});
	if (used.access === 'unavailable') return words.couldNotReach;
	if (used.access === 'refused') return words.notAccepted;
	client.engine.noteSaved(notice.page, used.value.text);
	const node = db.node(notice.page);
	if (node) await client.engine.render(node.workspace);
	db.markNotice(id, { open: 0 });
	return words.textIn;
}
