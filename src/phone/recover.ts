// Puts right file changes cut short, as when iOS closes Obsidian in the middle of a write.
import { REWRITE, sameFacts, type FileFacts } from '@compound/sync-core/disk';
import { hashText } from '@compound/sync-core/hash';
import { sameBytes } from '@compound/sync-core/bytes';
import type { NodeRow, SyncStore } from '@compound/sync-core/store';
import { INTENT, inKept, intentKey, isStart, type FileIntent, type PhoneFolder } from './folder.ts';

export interface Recovered {
	finished: number;
	kept: number;
	moved: number;
}

export async function recover(
	store: SyncStore,
	folder: PhoneFolder,
	now: number
): Promise<Recovered> {
	const done: Recovered = { finished: 0, kept: 0, moved: 0 };
	for (const [key, value] of store.entries(INTENT)) {
		let intent: FileIntent;
		try {
			intent = JSON.parse(value) as FileIntent;
		} catch {
			store.set(key, null);
			continue;
		}
		if (intent.op === 'write') await recoverWrite(store, folder, intent, now, done);
		if (intent.op === 'move') await recoverMove(store, folder, intent, now, done);
		store.set(key, null);
	}
	return done;
}

async function recoverWrite(
	store: SyncStore,
	folder: PhoneFolder,
	intent: Extract<FileIntent, { op: 'write' }>,
	now: number,
	done: Recovered
): Promise<void> {
	const facts = await folder.stat(intent.path);
	const node = store.nodes().find((row) => row.filePath === intent.path) ?? null;
	const failed = folder.failedWrite(intent.path);
	if (!facts) {
		await keepWas(store, folder, node, intent, now, done);
		const going = intent.starts ? node?.diskHash !== intent.hash : failed && !intent.before;
		if (node && going) comesAgain(store, node);
		return;
	}
	if (facts.dir) return;
	const held: FileFacts = { ino: facts.ino, size: facts.size, mtimeMs: facts.mtimeMs };
	const found = await folder.read(intent.path);
	const hash = hashText(found);
	if (hash === intent.hash) {
		if (node && intent.starts && node.diskHash !== hash) {
			store.putNode({ id: node.id, diskHash: hash, ...held });
			done.finished++;
		}
		if (!node && intent.starts && !intent.before && !inKept(intent.path)) {
			await folder.removePart(intent.path);
		}
		return;
	}
	if (intent.before && sameFacts(intent.before, held)) return;
	if (node?.diskHash === hash) return;
	await keepWas(store, folder, node, intent, now, done);
	if (failed?.bytes ? startsWith(failed.bytes, found) : isStart(intent.starts, found)) {
		if (node) comesAgain(store, node);
		await folder.removePart(intent.path);
		return;
	}
	if (inKept(intent.path)) return;
	if (node) comesAgain(store, node);
	const aside = await folder.setAside(intent.path, now);
	if (!aside) return;
	store.set(intentKey({ op: 'move', from: intent.path, to: aside }), null);
	noteAside(store, node, intent.path, aside, now, done);
}

async function keepWas(
	store: SyncStore,
	folder: PhoneFolder,
	node: NodeRow | null,
	intent: Extract<FileIntent, { op: 'write' }>,
	now: number,
	done: Recovered
): Promise<void> {
	if (intent.was === undefined) return;
	const name = intent.path.split('/').at(-1)!;
	const copy = await folder.keepCopy(name, intent.was, now);
	store.set(intentKey({ op: 'write', path: copy, hash: '', before: null }), null);
	noteAside(store, node, intent.path, copy, now, done);
}

const comesAgain = (store: SyncStore, node: NodeRow): void => {
	store.putNode({ id: node.id, diskHash: REWRITE, ino: null });
};

const startsWith = (whole: Uint8Array, start: Uint8Array): boolean =>
	start.length <= whole.length && sameBytes(whole.subarray(0, start.length), start);

function noteAside(
	store: SyncStore,
	node: NodeRow | null,
	from: string,
	to: string,
	now: number,
	done: Recovered
): void {
	done.kept++;
	store.addNotice({
		kind: 'set-aside',
		page: node?.id ?? null,
		parent: null,
		name: node?.title ?? from.split('/').at(-1) ?? null,
		detail: JSON.stringify({ path: to }),
		at: now,
		key: `set-aside|${to}`
	});
}

async function recoverMove(
	store: SyncStore,
	folder: PhoneFolder,
	intent: Extract<FileIntent, { op: 'move' }>,
	now: number,
	done: Recovered
): Promise<void> {
	const [from, to] = await Promise.all([folder.stat(intent.from), folder.stat(intent.to)]);
	if (!from && to) {
		folder.renamed(intent.from, intent.to);
		if (inKept(intent.to)) {
			const node = store.nodes().find((row) => row.filePath === intent.from) ?? null;
			if (node) comesAgain(store, node);
			noteAside(store, node, intent.from, intent.to, now, done);
			return;
		}
		const moved = (path: string | null): string | null =>
			path === intent.from || path?.startsWith(`${intent.from}/`)
				? intent.to + path.slice(intent.from.length)
				: path;
		for (const row of store.nodes()) {
			const filePath = moved(row.filePath);
			const dirPath = moved(row.dirPath);
			if (filePath !== row.filePath || dirPath !== row.dirPath) {
				store.putNode({ id: row.id, filePath, dirPath });
			}
		}
		done.moved++;
	}
}
