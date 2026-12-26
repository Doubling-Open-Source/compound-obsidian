// The folder of each workspace, and `Shared` in it. Where they sit follows from Compound, so one that
// was moved or renamed goes back as a whole, before the pages in it are looked at one by one. Each is
// known by its number on disk.
import { nameKey } from '@compound/text/safe-paths';
import type { Scan } from './disk.ts';
import { SHARED } from './layout.ts';
import { OWN_FOLDER, type SyncStore, type WorkspaceRow } from './store.ts';

export interface OwnFolder {
	/** Where its number is kept. */
	key: string;
	path: string;
	/** What it is called on disk. */
	name: string;
	workspace: WorkspaceRow;
	/** The workspace's folder, for `Shared`. */
	above: string | null;
}

/** Where a folder was last seen in its place, and its number then. */
export interface OwnFolderSeen {
	ino: number;
	path: string;
}

/** These folders of the workspaces the person is in, each workspace's own before its `Shared`. */
export function ownFolders(db: SyncStore): OwnFolder[] {
	return db.workspaces().flatMap((workspace) => {
		const { folder, id, state } = workspace;
		if (!folder || state !== 'live') return [];
		return [
			{ key: OWN_FOLDER + id, path: folder, name: folder, workspace, above: null },
			{
				key: `${OWN_FOLDER}${id}/${SHARED}`,
				path: `${folder}/${SHARED}`,
				name: SHARED,
				workspace,
				above: folder
			}
		];
	});
}

export function ownFolderSeen(db: SyncStore, key: string): OwnFolderSeen | null {
	const seen = db.get(key);
	return seen === null ? null : (JSON.parse(seen) as OwnFolderSeen);
}

/** Notes where a folder is, by its number: in its place, or where the disk wouldn't move it from. */
export function seeOwnFolder(db: SyncStore, own: OwnFolder, ino: number, path = own.path): void {
	const seen = JSON.stringify({ ino, path } satisfies OwnFolderSeen);
	if (db.get(own.key) !== seen) db.set(own.key, seen);
}

/** Where each folder and file of a scan is, by its number and by its path. */
export class Whereabouts {
	readonly #scan: Scan;
	#dirs: Map<number, string> | null = null;
	#files: Map<number, string> | null = null;
	#keyed: Map<string, string> | null = null;

	constructor(scan: Scan) {
		this.#scan = scan;
	}

	/** The folder at a path, however its name is written. */
	folder(path: string): { path: string; ino: number } | null {
		const at = this.#scan.has(path) ? path : this.#paths().get(nameKey(path));
		const entry = at === undefined ? undefined : this.#scan.get(at);
		return entry?.dir ? { path: at!, ino: entry.ino } : null;
	}

	folderNumbered(ino: number): string | undefined {
		if (!this.#dirs) this.#number();
		return this.#dirs!.get(ino);
	}

	/**
	 * Whether a folder has a workspace's pages in it: one of its files, by its number or where it was.
	 * The folder's own number could have been given to another one since. A workspace with no files is
	 * known by its folders.
	 */
	holdsPages(db: SyncStore, own: OwnFolder, seen: OwnFolderSeen | null, at: string): boolean {
		if (!this.#files) this.#number();
		const was = seen?.path ?? own.path;
		const nodes = db.nodes(own.workspace.id).filter((node) => node.state === 'live');
		const isUnder = (path: string | null): path is string =>
			path !== null && nameKey(path).startsWith(`${nameKey(was)}/`);
		const isIn = (path: string | undefined) => path?.startsWith(`${at}/`) === true;
		const isThere = (path: string) => this.#paths().has(nameKey(at + path.slice(was.length)));
		const files = nodes.filter((node) => isUnder(node.filePath));
		if (files.length > 0) {
			return files.some(
				({ ino, filePath }) => (ino !== null && isIn(this.#files!.get(ino))) || isThere(filePath!)
			);
		}
		const dirs = nodes.filter((node) => isUnder(node.dirPath));
		if (dirs.length === 0) return true;
		return dirs.some(
			({ dirIno, dirPath }) =>
				(dirIno !== null && isIn(this.#dirs!.get(dirIno))) || isThere(dirPath!)
		);
	}

	#paths(): Map<string, string> {
		return (this.#keyed ??= new Map([...this.#scan.keys()].map((path) => [nameKey(path), path])));
	}

	#number(): void {
		this.#dirs = new Map();
		this.#files = new Map();
		for (const [path, { dir, ino }] of this.#scan) (dir ? this.#dirs : this.#files).set(ino, path);
	}
}
