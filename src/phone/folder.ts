import { hashText } from '@compound/sync-core/hash';
import {
	inKept,
	KEPT_FOLDER,
	sameFacts,
	type FileFacts,
	type Scan,
	type SyncFolder
} from '@compound/sync-core/disk';
import type { SyncStore } from '@compound/sync-core/store';
import { isHiddenName, isSafeRelative } from '@compound/text/safe-paths';

export interface PhoneFiles {
	stat(path: string): Promise<{ type: 'file' | 'folder'; mtime: number; size: number } | null>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	read(path: string): Promise<string>;
	readBinary(path: string): Promise<ArrayBuffer>;
	write(path: string, data: string): Promise<void>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	remove(path: string): Promise<void>;
	rmdir(path: string, recursive: boolean): Promise<void>;
	mkdir(path: string): Promise<void>;
	trashLocal(path: string): Promise<void>;
}

export type FileIntent =
	| {
			op: 'write';
			path: string;
			hash: string;
			before: FileFacts | null;
			starts?: Starts;
			was?: string;
	  }
	| { op: 'move'; from: string; to: string }
	| { op: 'remove'; path: string };

export { inKept, KEPT_FOLDER };

export interface Starts {
	size: number;
	blocks: string[];
}

function* blockEnds(size: number): Generator<number> {
	for (let end = 4096; end <= size; end += end < 256 * 1024 ? 4096 : 64 * 1024) yield end;
}

const blockHash = (bytes: Uint8Array): string => hashText(bytes).slice(0, 16);

function startsOf(bytes: Uint8Array): Starts {
	const blocks: string[] = [];
	let from = 0;
	for (const end of blockEnds(bytes.length)) {
		blocks.push(blockHash(bytes.subarray(from, end)));
		from = end;
	}
	return { size: bytes.length, blocks };
}

export function isStart(starts: Starts | undefined, found: Uint8Array): boolean {
	if (!starts || found.length >= starts.size) return false;
	let [from, at] = [0, 0];
	for (const end of blockEnds(found.length)) {
		if (blockHash(found.subarray(from, end)) !== starts.blocks[at++]) return false;
		from = end;
	}
	return from === found.length;
}

const ID = 'phoneId:';
const NEXT_ID = 'phoneNextId';
export const INTENT = 'phoneIntent:';

export function intentKey(intent: FileIntent): string {
	if (intent.op !== 'move') return INTENT + intent.path;
	return INTENT + (inKept(intent.to) ? intent.to : intent.from);
}
export const SAME_ASK = 'phoneSameAsk:';
const MATCH_LEAST_BYTES = 32;

export interface FolderNotices {
	sameName?: (paths: string[]) => void;
	sameNote?: (from: string, to: string) => void;
}

const joinPath = (...parts: string[]): string => parts.filter(Boolean).join('/');
const parentOf = (path: string): string =>
	path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

export class UnsafePhonePath extends Error {
	constructor(path: string) {
		super(`Not a safe place to write: ${path}`);
		this.name = 'UnsafePhonePath';
	}
}

export class PhoneFolder implements SyncFolder {
	readonly #files: PhoneFiles;
	readonly #store: SyncStore;
	readonly #record: (intent: FileIntent) => Promise<void>;
	readonly #whole = new Map<string, FileIntent['op']>();
	readonly #writing = new Map<string, { before: FileFacts | null; bytes: Uint8Array | null }>();

	#moving: { from: string; to: string } | null = null;
	readonly #removed = new Set<string>();

	readonly #notices: FolderNotices;

	constructor(
		files: PhoneFiles,
		store: SyncStore,
		record: (intent: FileIntent) => Promise<void>,
		notices: FolderNotices = {}
	) {
		this.#files = files;
		this.#store = store;
		this.#record = record;
		this.#notices = notices;
	}

	async #begin(intent: FileIntent): Promise<void> {
		this.#whole.delete(intentKey(intent));
		await this.#record(intent);
	}

	#made(intent: FileIntent): void {
		this.#whole.set(intentKey(intent), intent.op);
	}

	async #beginIf(intent: FileIntent, still: () => Promise<boolean>): Promise<boolean> {
		const key = intentKey(intent);
		const was = { record: this.#store.get(key), whole: this.#whole.get(key) };
		await this.#begin(intent);
		if (await still()) return true;
		this.#store.set(key, was.record);
		if (was.whole) this.#whole.set(key, was.whole);
		return false;
	}

	protected refuses(_path: string): boolean {
		return false;
	}

	isWhole(key: string): boolean {
		return this.#whole.has(key);
	}

	failedWrite(path: string): { bytes: Uint8Array | null } | null {
		return this.#writing.get(path) ?? null;
	}

	takeWholeWrites(): string[] {
		const keys = [...this.#whole].filter(([, op]) => op === 'write').map(([key]) => key);
		for (const key of keys) this.#whole.delete(key);
		return keys;
	}

	settled(): void {
		this.#whole.clear();
		this.#writing.clear();
	}

	readonly numbersArePaths = true;

	/** Phones have no inode numbers, so each path gets its own id, carried across renames. */
	idOf(path: string, dir: boolean): number {
		const key = `${ID}${dir ? 'd' : 'f'}:${path}`;
		const held = this.#store.get(key);
		if (held !== null) return Number(held);
		const id = Number(this.#store.get(NEXT_ID) ?? '1');
		this.#store.set(NEXT_ID, String(id + 1));
		this.#store.set(key, String(id));
		return id;
	}

	renamed(from: string, to: string): void {
		for (const [key, value] of this.#store.entries(ID)) {
			const [kind, ...rest] = key.slice(ID.length).split(':');
			const path = rest.join(':');
			if (path !== from && !path.startsWith(`${from}/`)) continue;
			this.#store.set(key, null);
			this.#store.set(`${ID}${kind}:${to}${path.slice(from.length)}`, value);
		}
	}

	isOthersMove(from: string, to: string): boolean {
		if (this.#moving && this.#moving.from === from && this.#moving.to === to) return false;
		return this.#store.entries(ID).some(([key]) => {
			const path = key.slice(ID.length).replace(/^[df]:/, '');
			return path === from || path.startsWith(`${from}/`);
		});
	}

	isOwnRemoval(path: string): boolean {
		return this.#removed.delete(path);
	}

	async #takeAway(path: string, remove: () => Promise<void>): Promise<void> {
		this.#removed.add(path);
		try {
			await remove();
		} catch (error) {
			this.#removed.delete(path);
			throw error;
		}
	}

	same(from: string, to: string): void {
		this.#store.set(`${SAME_ASK}${to}`, null);
		const id = this.#store.get(`${ID}f:${from}`);
		if (id === null) return;
		this.#store.set(`${ID}f:${from}`, null);
		this.#store.set(`${ID}f:${to}`, id);
	}

	notSame(to: string): void {
		this.#store.set(`${SAME_ASK}${to}`, null);
	}

	heldForAsk(path: string): boolean {
		return this.#store.entries(SAME_ASK).some(([, from]) => from === path);
	}

	forget(path: string): void {
		for (const [key] of this.#store.entries(ID)) {
			const held = key.slice(ID.length).replace(/^[df]:/, '');
			if (held === path || held.startsWith(`${path}/`)) this.#store.set(key, null);
		}
	}

	#checked(rel: string): string {
		if (rel !== '' && !isSafeRelative(rel)) throw new UnsafePhonePath(rel);
		return rel;
	}

	async ensureDir(rel: string): Promise<void> {
		const path = this.#checked(rel);
		let at = '';
		for (const part of path.split('/').filter(Boolean)) {
			at = joinPath(at, part);
			const found = await this.#files.stat(at);
			if (found?.type === 'file') throw new UnsafePhonePath(at);
			if (!found) await this.#files.mkdir(at);
		}
	}

	async stat(rel: string): Promise<(FileFacts & { dir: boolean }) | null> {
		const found = await this.#files.stat(this.#checked(rel));
		if (!found) return null;
		const dir = found.type === 'folder';
		return {
			ino: this.idOf(rel, dir),
			size: dir ? 0 : found.size,
			mtimeMs: found.mtime,
			dir
		};
	}

	async write(
		rel: string,
		data: string | Uint8Array,
		options: {
			downloaded?: boolean;
			fromCompound?: boolean;
			over?: FileFacts | null;
			onlyCopy?: string;
		} = {}
	): Promise<FileFacts | null> {
		const path = this.#checked(rel);
		const held = await this.stat(path);
		if (held?.dir) throw new UnsafePhonePath(path);
		const { over } = options;
		const may = (found: FileFacts | null) =>
			over === undefined || (sameFacts(over, found) && !this.refuses(path));
		if (!may(held)) return null;
		await this.ensureDir(parentOf(path));
		const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
		const elsewhere = options.downloaded || options.fromCompound || inKept(path);
		const failed = this.#writing.get(path);
		const before = held ? { ino: held.ino, size: held.size, mtimeMs: held.mtimeMs } : null;
		const intent: FileIntent = {
			op: 'write',
			path,
			hash: hashText(bytes),
			before: failed ? failed.before : before,
			...(elsewhere ? { starts: startsOf(bytes) } : {}),
			...(options.onlyCopy === undefined ? {} : { was: options.onlyCopy })
		};
		if (!(await this.#beginIf(intent, async () => may(await this.stat(path))))) return null;
		this.#writing.set(path, { before: intent.before, bytes: elsewhere ? bytes : null });
		if (typeof data === 'string') await this.#files.write(path, data);
		else await this.#files.writeBinary(path, data.slice().buffer);
		this.#removed.delete(path);
		const written = await this.stat(path);
		this.#writing.delete(path);
		this.#made(intent);
		if (!written) return null;
		return { ino: written.ino, size: written.size, mtimeMs: written.mtimeMs };
	}

	async read(rel: string): Promise<Uint8Array> {
		return new Uint8Array(await this.#files.readBinary(this.#checked(rel)));
	}

	async readText(rel: string): Promise<string> {
		return this.#files.read(this.#checked(rel));
	}

	async move(from: string, to: string): Promise<boolean> {
		this.#checked(from);
		this.#checked(to);
		if (!(await this.#files.stat(from)) || (await this.#files.stat(to))) return false;
		await this.ensureDir(parentOf(to));
		const intent: FileIntent = { op: 'move', from, to };
		await this.#begin(intent);
		this.#moving = intent;
		try {
			await this.#files.rename(from, to);
		} finally {
			this.#moving = null;
		}
		this.renamed(from, to);
		this.#made(intent);
		return true;
	}

	async remove(rel: string): Promise<boolean> {
		const path = this.#checked(rel);
		const intent: FileIntent = { op: 'remove', path };
		const found = await this.#files.stat(path);
		if (!found) return true;
		if (found.type === 'folder') {
			const inside = await this.#files.list(path);
			if (inside.files.length || inside.folders.length) return false;
			await this.#begin(intent);
			await this.#takeAway(path, () => this.#files.rmdir(path, false));
		} else {
			const same = (now: typeof found | null) =>
				now?.type === found.type && now.mtime === found.mtime && now.size === found.size;
			const still = async () => same(await this.#files.stat(path));
			if (!(await this.#beginIf(intent, still))) return !(await this.#files.stat(path));
			await this.#takeAway(path, () => this.#files.remove(path));
		}
		this.forget(path);
		this.#made(intent);
		return true;
	}

	async trash(rels: string[]): Promise<string[]> {
		const gone: string[] = [];
		for (const rel of rels) {
			const path = this.#checked(rel);
			const found = await this.#files.stat(path);
			if (!found) continue;
			const intent: FileIntent = { op: 'remove', path };
			const same = (now: typeof found | null) =>
				now?.type === found.type && now.mtime === found.mtime && now.size === found.size;
			if (!(await this.#beginIf(intent, async () => same(await this.#files.stat(path))))) continue;
			try {
				await this.#takeAway(path, () => this.#files.trashLocal(path));
			} catch {
				continue;
			}
			this.forget(path);
			this.#made(intent);
			if (!(await this.#files.stat(path))) gone.push(rel);
		}
		return gone;
	}

	async removePart(rel: string): Promise<void> {
		const path = this.#checked(rel);
		await this.#takeAway(path, () => this.#files.remove(path));
	}

	async #keptName(name: string, now: number): Promise<string> {
		await this.ensureDir(KEPT_FOLDER);
		const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
		const dot = name.lastIndexOf('.');
		const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
		for (let n = 1; ; n++) {
			const candidate = joinPath(KEPT_FOLDER, `${stem} ${stamp}${n > 1 ? ` (${n})` : ''}${ext}`);
			if (!(await this.#files.stat(candidate))) return candidate;
		}
	}

	async setAside(rel: string, now: number): Promise<string | null> {
		const path = this.#checked(rel);
		if (!(await this.#files.stat(path))) return null;
		const to = await this.#keptName(path.split('/').at(-1)!, now);
		return (await this.move(path, to)) ? to : null;
	}

	async keepCopy(name: string, text: string, now: number): Promise<string> {
		const to = await this.#keptName(name, now);
		await this.write(to, text);
		return to;
	}

	async scan(most = 200_000): Promise<Scan> {
		const before = new Set(this.#store.entries(ID).map(([key]) => key.slice(ID.length)));
		const found: Scan = new Map();
		const queue = [''];
		let at = 0;
		for (; at < queue.length && found.size < most; at++) {
			const dir = queue[at]!;
			const listed = await this.#files.list(dir);
			const nameOf = (path: string) => path.split('/').at(-1)!;
			for (const path of listed.folders) {
				const name = nameOf(path);
				// Obsidian's own folder, hidden names and the folder for kept copies never sync.
				if (isHiddenName(name) || (dir === '' && name === KEPT_FOLDER)) continue;
				const facts = await this.stat(path);
				if (!facts) continue;
				found.set(path, facts);
				queue.push(path);
			}
			for (const path of listed.files) {
				if (isHiddenName(nameOf(path))) continue;
				const facts = await this.stat(path);
				if (facts) found.set(path, facts);
				if (found.size >= most) break;
			}
		}
		if (at < queue.length) found.truncated = true;
		for (const path of this.#removed) if (found.has(path)) this.#removed.delete(path);
		// Compound can't tell apart names that differ only in capital letters, so neither is sent.
		const byName = new Map<string, string[]>();
		for (const path of found.keys()) {
			const key = path.toLowerCase();
			byName.set(key, [...(byName.get(key) ?? []), path]);
		}
		for (const paths of byName.values()) {
			if (paths.length < 2) continue;
			for (const path of paths) {
				found.delete(path);
				for (const inside of [...found.keys()]) {
					if (inside.startsWith(`${path}/`)) found.delete(inside);
				}
			}
			this.#notices.sameName?.(paths.sort());
		}
		if (!found.truncated) await this.#matchMoved(found, before);
		return found;
	}

	/** Finds files moved while Obsidian was closed, as in the Files app, by their text. */
	async #matchMoved(found: Scan, before: Set<string>): Promise<void> {
		const gone = { files: [] as string[], dirs: [] as string[] };
		for (const key of before) {
			const dir = key.startsWith('d:');
			const path = key.slice(2);
			if (found.has(path) || inKept(path)) continue;
			(dir ? gone.dirs : gone.files).push(path);
		}
		const fresh = [...found.entries()].filter(
			([path, facts]) => !before.has(`${facts.dir ? 'd' : 'f'}:${path}`)
		);
		for (const [key, from] of this.#store.entries(SAME_ASK)) {
			const to = key.slice(SAME_ASK.length);
			if (found.has(to) && gone.files.includes(from)) found.delete(to);
			else this.#store.set(key, null);
		}
		if (gone.files.length === 0 && gone.dirs.length === 0) return;
		const nodes = new Map(
			this.#store
				.nodes()
				.filter((node) => node.filePath)
				.map((node) => [node.filePath!, node])
		);
		const carried = new Map<string, string>();
		const wanted = new Map<string, string[]>();
		const sizes = new Set<number>();
		for (const path of gone.files) {
			const node = nodes.get(path);
			if (!node?.diskHash || (node.size ?? 0) < MATCH_LEAST_BYTES) continue;
			wanted.set(node.diskHash, [...(wanted.get(node.diskHash) ?? []), path]);
			sizes.add(node.size!);
		}
		if (wanted.size > 0) {
			const candidates = new Map<string, string[]>();
			for (const [path, facts] of fresh) {
				if (facts.dir || !sizes.has(facts.size)) continue;
				const hash = hashText(await this.read(path));
				if (wanted.has(hash)) candidates.set(hash, [...(candidates.get(hash) ?? []), path]);
			}
			for (const [hash, froms] of wanted) {
				const tos = candidates.get(hash) ?? [];
				if (froms.length !== 1 || tos.length !== 1) continue;
				this.#carry(froms[0]!, tos[0]!, false, found);
				carried.set(froms[0]!, tos[0]!);
			}
		}
		for (const dir of gone.dirs.sort((a, b) => a.length - b.length)) {
			const places = new Set<string>();
			for (const [from, to] of carried) {
				if (!from.startsWith(`${dir}/`)) continue;
				const rest = from.slice(dir.length);
				places.add(to.endsWith(rest) ? to.slice(0, to.length - rest.length) : '');
			}
			const [to] = places;
			if (places.size !== 1 || !to || !found.get(to)?.dir || this.#hasIdBefore(before, to, true)) {
				continue;
			}
			this.renamed(dir, to);
			for (const [path, facts] of found) {
				if (path === to || path.startsWith(`${to}/`)) facts.ino = this.idOf(path, facts.dir);
			}
			for (const from of gone.files) {
				if (from.startsWith(`${dir}/`)) carried.set(from, to + from.slice(dir.length));
			}
		}
		const byName = (paths: Iterable<string>) => {
			const names = new Map<string, string[]>();
			for (const path of paths) {
				if (!path.endsWith('.md')) continue;
				const name = path.split('/').at(-1)!;
				names.set(name, [...(names.get(name) ?? []), path]);
			}
			return names;
		};
		const goneByName = byName(gone.files.filter((path) => !carried.has(path)));
		const taken = new Set(carried.values());
		const freshByName = byName(
			fresh
				.filter(([path, facts]) => !facts.dir && !taken.has(path) && facts.size > 0)
				.map(([path]) => path)
		);
		for (const [name, froms] of goneByName) {
			const tos = freshByName.get(name) ?? [];
			if (froms.length !== 1 || tos.length !== 1) continue;
			const [from, to] = [froms[0]!, tos[0]!];
			if (this.#store.get(`${SAME_ASK}${to}`) !== null) continue;
			this.#store.set(`${SAME_ASK}${to}`, from);
			found.delete(to);
			this.#notices.sameNote?.(from, to);
		}
	}

	#hasIdBefore(before: Set<string>, path: string, dir: boolean): boolean {
		return before.has(`${dir ? 'd' : 'f'}:${path}`);
	}

	#carry(from: string, to: string, dir: boolean, found: Scan): void {
		const kind = dir ? 'd' : 'f';
		const id = this.#store.get(`${ID}${kind}:${from}`);
		if (id === null) return;
		this.#store.set(`${ID}${kind}:${from}`, null);
		this.#store.set(`${ID}${kind}:${to}`, id);
		const facts = found.get(to);
		if (facts) facts.ino = Number(id);
	}
}
