import type { MoveAsk } from '@compound/client-contract';
import type { Api } from './cloud.ts';
import { hashText, type SyncFolder } from './disk.ts';
import type { Engine } from './engine.ts';
import type { Pusher } from './push.ts';
import { DELETING, FROM_BEFORE, type NodeRow, type SyncStore } from './store.ts';

export interface AnswerParts {
	db: SyncStore;
	api: Api;
	engine: Engine;
	disk: SyncFolder;
	pusher: Pusher;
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
		db.markNotice(id, { open: 0 });
		client.pusher.answered(notice);
		return notice.kind === 'add-local' ? words.keptHere : words.leftAsItIs;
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
	if (notice.kind === 'delete-ask') {
		await client.ensureSignedIn();
		const pages = (detail.pages ?? []) as { id: string; file?: boolean; dir?: boolean }[];
		const done = client.pusher.inboxDone(notice);
		const marked: string[] = [];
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
					if (await changedSince(client, going)) continue;
					for (const item of going) {
						if (item.filePath && (file || item !== node)) await client.disk.remove(item.filePath);
						if (item.dirPath && dir) await client.engine.removeFolder(item.dirPath);
					}
					await client.pusher.deleteOne(node, file, dir);
				}
			});
		} finally {
			db.inTransaction(() => {
				for (const item of marked) db.set(DELETING + item, null);
			});
		}
		db.markNotice(id, { open: 0 });
		client.pusher.answered(notice, done);
		return words.deleted;
	}
	if (notice.kind === 'stopped' && notice.page) {
		db.putNode({ id: notice.page, stopped: 0 });
		db.markNotice(id, { open: 0 });
		return words.syncingAgain;
	}
	return words.nothingToAnswer;
}

async function changedSince(client: AnswerParts, pages: NodeRow[]): Promise<boolean> {
	for (const page of pages) {
		if (!page.filePath) continue;
		const stat = await client.disk.stat(page.filePath);
		if (!stat || stat.dir) continue;
		const bytes = await client.disk.read(page.filePath).catch(() => null);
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
