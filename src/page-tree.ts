// The pages in Compound's list on the left: what Compound sent, and which rows show.
import type { ClientMessage, PluginRow, PluginTop } from '@compound/client-contract/plugin';
import { nameKey } from '@compound/text/safe-paths';

type Pages = Extract<ClientMessage, { t: 'pages' }>;

export type PageSort = 'manual' | 'name-asc' | 'name-desc';

/** What the person chose, kept on this device for this vault. */
export interface ListChoices {
	workspace: string | null;
	open: string[];
	sort: PageSort;
}

export const firstChoices = (): ListChoices => ({ workspace: null, open: [], sort: 'manual' });

/** A file or folder in the vault, as Obsidian lists it. */
export interface VaultItem {
	path: string;
	name: string;
	children?: VaultItem[];
}

export interface ShownRow {
	key: string;
	kind: 'section' | 'teamspace' | 'page' | 'file' | 'folder';
	title: string;
	depth: number;
	/** Null when nothing is under it. */
	isOpen: boolean | null;
	/** Its note or file, or the folder of one that isn't in Compound. */
	path: string | null;
	id: string | null;
	/** How many pages are right inside it. */
	count: number;
	/** Its place among the rows beside it, for a screen reader. */
	at: number;
	of: number;
	/** A note that isn't in Compound yet, shown where Compound will put it. */
	isNew?: true;
}

/** What a page is called, and where it is in the vault. */
type Names = Pick<PluginRow, 'title' | 'file' | 'folder'>;
const NAMES = ['title', 'file', 'folder'] as const;

/** A page whose name changed on this device: what Compound last called it, and its name here. */
export interface Renamed {
	id: string;
	from: Names;
	to: Names;
}

export const LOCAL = 'local:';

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const namesOf = ({ title, file, folder }: Names): Names => ({ title, file, folder });
const isSame = (a: Names, b: Names) => NAMES.every((name) => a[name] === b[name]);
const upFrom = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const lastOf = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
const hasNote = (item: VaultItem): boolean =>
	item.children ? item.children.some(hasNote) : item.name.endsWith('.md');

/** Folders first, then by name. */
const sorted = (items: readonly VaultItem[]): VaultItem[] =>
	[...items].sort(
		(a, b) => Number(!a.children) - Number(!b.children) || order.compare(a.name, b.name)
	);

export class PageTree {
	tops: PluginTop[] = [];
	readonly #rows = new Map<string, PluginRow>();
	readonly #levels = new Map<string, string[]>();
	readonly #above = new Map<string, string>();
	/** The parts of a whole new list that have come. The one before stays until the last part is here. */
	#parts: Pages[] = [];
	#byPath: Map<string, string> | null = null;
	/** Every folder with a page in it, at any depth. Made together with `#byPath`. */
	#folders = new Set<string>();
	readonly #renamed = new Map<string, Renamed>();
	/** Where pages were and still have a file, as a file moves a moment after its page does. */
	readonly #were = new Set<string>();
	/** Whether all of it has arrived, so a page that is missing is really not there. */
	isWhole = false;

	take(message: Pages): void {
		if (message.all) this.#parts = [];
		if (message.all || this.#parts.length) this.#parts.push(message);
		if (!this.#parts.length) return this.#add(message);
		if (message.more) return;
		for (const kept of [this.#rows, this.#levels, this.#above]) kept.clear();
		const parts = this.#parts;
		this.#parts = [];
		for (const part of parts) this.#add(part);
	}

	#add(message: Pages): void {
		this.#byPath = null;
		for (const row of message.rows) {
			this.#rows.set(row.id, this.#withNewName(row));
			for (const path of [row.file, row.folder]) if (path) this.#were.add(nameKey(path));
		}
		for (const { id, ids } of message.levels ?? []) {
			for (const was of this.#levels.get(id) ?? []) {
				if (this.#above.get(was) === id) this.#above.delete(was);
			}
			if (ids.length) this.#levels.set(id, ids);
			else this.#levels.delete(id);
			for (const child of ids) this.#above.set(child, id);
		}
		for (const id of message.gone ?? []) this.#rows.delete(id);
		if (message.tops) this.tops = message.tops;
		if (message.more) return;
		this.isWhole = true;
		for (const id of this.#renamed.keys()) if (!this.#rows.has(id)) this.#renamed.delete(id);
	}

	/** The pages with a name that Compound hasn't taken yet. */
	get renamed(): Renamed[] {
		return [...this.#renamed.values()];
	}

	/** Takes up the new names kept from before Obsidian closed. */
	keepRenamed(kept: readonly Renamed[]): void {
		for (const one of kept) {
			if (this.#renamed.has(one.id)) continue;
			this.#renamed.set(one.id, one);
			const row = this.#rows.get(one.id);
			if (row) this.#rows.set(one.id, this.#withNewName(row));
		}
		this.#byPath = null;
	}

	/**
	 * A note or folder has another path. Its page goes by that until Compound says otherwise. Says
	 * whether any page did.
	 */
	rename(from: string, to: string, isFolder: boolean): boolean {
		const inside = `${nameKey(from)}/`;
		this.#were.delete(nameKey(from));
		const id = this.idAt(from);
		// What is in a folder moves with it. Obsidian then names each of those as well, with nothing left to do.
		const isPlace = isFolder && this.#folders.has(nameKey(from));
		const ids = isPlace ? [...this.#rows.keys()] : id === null ? [] : [id];
		let isRenamed = false;
		const moved = (path: string | null): string | null => {
			if (path === null) return null;
			if (nameKey(path) === nameKey(from)) return to;
			return nameKey(path).startsWith(inside) ? to + path.slice(from.length) : path;
		};
		for (const each of ids) {
			const row = this.#rows.get(each)!;
			const names = { title: row.title, file: moved(row.file), folder: moved(row.folder) };
			if (isSame(names, row)) continue;
			const was = row.file ?? row.folder!;
			const now = names.file ?? names.folder!;
			const isPlace = row.kind === 'teamspace' || row.kind === 'private';
			if (!isPlace && lastOf(was) !== lastOf(now)) names.title = lastOf(now);
			const known = this.#renamed.get(each)?.from ?? namesOf(row);
			// The name Compound has, given back.
			if (names.file === known.file && names.folder === known.folder) names.title = known.title;
			this.#renamed.set(each, { id: each, from: known, to: names });
			this.#rows.set(each, this.#withNewName({ ...row, ...known }));
			isRenamed = true;
		}
		if (isRenamed) this.#byPath = null;
		return isRenamed;
	}

	/**
	 * Nothing is at a path any more, as when Compound refuses a new name and puts the old one back. Says
	 * whether a page has its old name again.
	 */
	gone(path: string): boolean {
		this.#were.delete(nameKey(path));
		const id = this.idAt(path);
		const renamed = id === null ? undefined : this.#renamed.get(id);
		if (!renamed || nameKey(renamed.to.file ?? renamed.to.folder ?? '') !== nameKey(path)) {
			return false;
		}
		this.#renamed.delete(id!);
		this.#rows.set(id!, { ...this.#rows.get(id!)!, ...renamed.from });
		this.#byPath = null;
		return true;
	}

	/** The row Compound sent, with the name it has here for as long as Compound sends the old one. */
	#withNewName(row: PluginRow): PluginRow {
		const renamed = this.#renamed.get(row.id);
		if (!renamed) return row;
		const { from, to } = { from: { ...renamed.from }, to: { ...renamed.to } };
		const settle = <K extends (typeof NAMES)[number]>(name: K) => {
			if (row[name] !== from[name]) from[name] = to[name] = row[name];
		};
		NAMES.forEach(settle);
		if (isSame(from, to)) this.#renamed.delete(row.id);
		else this.#renamed.set(row.id, { id: row.id, from, to });
		return { ...row, ...to };
	}

	/** The workspace the person chose, or else the first one. */
	top(choices: ListChoices): PluginTop | null {
		return this.tops.find((top) => top.id === choices.workspace) ?? this.tops[0] ?? null;
	}

	row(id: string): PluginRow | null {
		return this.#rows.get(id) ?? null;
	}

	/** The page a note or a folder in the vault belongs to. Capitals make no difference. */
	idAt(path: string): string | null {
		if (!this.#byPath) {
			this.#byPath = new Map();
			this.#folders.clear();
			const add = (path: string, id: string) => {
				const key = nameKey(path);
				this.#byPath!.set(key, id);
				for (let up = upFrom(key); up && !this.#folders.has(up); up = upFrom(up)) {
					this.#folders.add(up);
				}
			};
			for (const { id, file, folder } of this.#rows.values()) {
				if (folder) {
					add(folder, id);
					this.#folders.add(nameKey(folder));
				}
				if (file) add(file, id);
			}
		}
		return this.#byPath.get(nameKey(path)) ?? null;
	}

	/** The page that a folder in the vault holds the pages of, also before its first one is in Compound. */
	#pageOf(folder: string): string | null {
		return this.idAt(folder) ?? this.idAt(`${folder}.md`);
	}

	/** The row for a note, and every row above it. Null for one that is apart from the pages. */
	place(path: string): { key: string; above: string[]; workspace: string } | null {
		const above: string[] = [];
		let id = this.idAt(path);
		if (id === null && !(this.isWhole && this.#isNew({ path, name: path }))) return null;
		const key = id ?? LOCAL + path;
		for (let up = upFrom(path); id === null; up = upFrom(up)) {
			if (up === '') return null;
			id = this.#pageOf(up);
			if (id !== null && !this.canHold(id)) return null;
			above.push(id ?? LOCAL + up);
		}
		return { key, above: [...above, ...this.above(id)], workspace: this.#rows.get(id)!.workspace };
	}

	/** Every row above a page, so opening them shows it. */
	above(id: string): string[] {
		const found: string[] = [];
		for (let at = this.#above.get(id); at && this.#rows.has(at); at = this.#above.get(at)) {
			if (found.includes(at)) break;
			found.push(at);
		}
		return found;
	}

	/** The pages inside these, at any depth, without any that are among them. */
	inside(ids: readonly string[]): string[] {
		const found = new Set<string>();
		const look = (id: string) => {
			for (const child of this.#levels.get(id) ?? []) {
				if (found.has(child) || !this.#rows.has(child)) continue;
				found.add(child);
				look(child);
			}
		};
		ids.forEach(look);
		return [...found].filter((id) => !ids.includes(id));
	}

	/** Whether these can go under a row: it takes pages, and it isn't one of them or inside one. */
	canHold(parent: string, ids: readonly string[] = []): boolean {
		const row = this.#rows.get(parent);
		if (!row || row.kind === 'file' || (row.level !== 'edit' && row.level !== 'full')) return false;
		const up = [parent, ...this.above(parent)];
		return ids.every((id) => !up.includes(id) && this.#rows.get(id)?.workspace === row.workspace);
	}

	/** Whether the person may rename, move or delete it. */
	canChange(id: string): boolean {
		const row = this.#rows.get(id);
		if (!row || row.kind === 'teamspace' || row.kind === 'private') return false;
		return row.level === 'edit' || row.level === 'full';
	}

	/** Every place these pages can move to, in the list's order, with the rows above each one. */
	placesFor(ids: readonly string[]): { id: string; path: string }[] {
		const workspace = this.#rows.get(ids[0] ?? '')?.workspace;
		const top = this.tops.find(({ id }) => id === workspace);
		if (!top) return [];
		const at = new Set(ids.map((id) => this.#above.get(id)));
		const here = at.size === 1 ? [...at][0] : undefined;
		const found: { id: string; path: string }[] = [];
		const look = (id: string, before: string) => {
			const row = this.#rows.get(id);
			if (!row || ids.includes(id)) return;
			const path = `${before}${row.title || 'Untitled'}`;
			if (id !== here && this.canHold(id, ids)) found.push({ id, path });
			for (const child of this.#levels.get(id) ?? []) look(child, `${path} / `);
		};
		for (const level of [`teamspaces:${top.id}`, `shared:${top.id}`]) {
			for (const id of this.#levels.get(level) ?? []) look(id, '');
		}
		if (top.privateId) look(top.privateId, '');
		return found;
	}

	/** The rows on show, from the top, with what is open under each. */
	shown(choices: ListChoices, local: { title: string; items: VaultItem[] }): ShownRow[] {
		const top = this.top(choices);
		const open = new Set(choices.open);
		const out: ShownRow[] = [];
		const section = (key: string, title: string, isOpen: boolean | null = null) =>
			out.push({
				key,
				kind: 'section',
				title,
				depth: 0,
				isOpen,
				path: null,
				id: null,
				count: 0,
				at: 1,
				of: 1
			});
		const { apart, inside } = this.#notInCompound(this.isWhole ? local.items : []);
		const level = (parent: string, depth: number) => {
			const kids: { title: string; id?: string; item?: VaultItem }[] = [
				...(this.#levels.get(parent) ?? [])
					.filter((id) => this.#rows.has(id))
					.map((id) => ({ id, title: this.#rows.get(id)!.title })),
				...sorted(inside.get(parent) ?? []).map((item) => ({ item, title: lastOf(item.path) }))
			];
			if (choices.sort !== 'manual') {
				const way = choices.sort === 'name-asc' ? 1 : -1;
				kids.sort((a, b) => way * order.compare(a.title, b.title));
			}
			kids.forEach(({ id, item }, at) => {
				const place = { depth, at: at + 1, of: kids.length };
				if (item) return this.#localRow(item, { ...place, isNew: true }, open, out);
				const row = this.#rows.get(id!)!;
				const count = (this.#levels.get(id!)?.length ?? 0) + (inside.get(id!)?.length ?? 0);
				const isOpen = count ? open.has(id!) : null;
				out.push({
					...place,
					key: id!,
					kind: row.kind === 'teamspace' ? 'teamspace' : row.kind === 'file' ? 'file' : 'page',
					title: row.title || 'Untitled',
					isOpen,
					path: row.file,
					id: id!,
					count
				});
				if (isOpen) level(id!, depth + 1);
			});
		};
		if (top) {
			const [teamspaces, shared] = [`teamspaces:${top.id}`, `shared:${top.id}`];
			if (this.#levels.has(teamspaces)) {
				section(teamspaces, 'Teamspaces');
				level(teamspaces, 0);
			}
			if (this.#levels.has(shared)) {
				section(shared, 'Shared with me');
				level(shared, 0);
			}
			if (top.privateId) {
				section(top.privateId, 'Private');
				level(top.privateId, 0);
			}
		}
		if (apart.length) {
			section(LOCAL, local.title, open.has(LOCAL));
			if (open.has(LOCAL)) this.#local(apart, { depth: 0 }, open, out);
		}
		return out;
	}

	#local(
		items: VaultItem[],
		{ depth, ...rest }: Pick<ShownRow, 'depth' | 'isNew'>,
		open: ReadonlySet<string>,
		out: ShownRow[]
	): void {
		sorted(items).forEach((item, at) =>
			this.#localRow(item, { ...rest, depth, at: at + 1, of: items.length }, open, out)
		);
	}

	#localRow(
		item: VaultItem,
		place: Pick<ShownRow, 'depth' | 'at' | 'of' | 'isNew'>,
		open: ReadonlySet<string>,
		out: ShownRow[]
	): void {
		const key = LOCAL + item.path;
		const isOpen = item.children?.length ? open.has(key) : null;
		out.push({
			...place,
			key,
			kind: item.children ? 'folder' : 'file',
			title: item.name.replace(/\.md$/, ''),
			isOpen,
			path: item.path,
			id: null,
			count: 0
		});
		if (!isOpen) return;
		const { depth, isNew } = place;
		this.#local(item.children!, { depth: depth + 1, ...(isNew ? { isNew } : {}) }, open, out);
	}

	/** Whether it is a note, or a folder with one, that no page had before. */
	#isNew(item: VaultItem): boolean {
		return hasNote(item) && !this.#were.has(nameKey(item.path));
	}

	/**
	 * Files and folders with no page in Compound. Notes in a folder where the person can add pages are
	 * on their way there, so they go with the pages inside that one. Everything else is apart.
	 */
	#notInCompound(items: VaultItem[]): { apart: VaultItem[]; inside: Map<string, VaultItem[]> } {
		const places = new Set(this.tops.flatMap(({ folder }) => [folder, `${folder}/Shared`]));
		const apart: VaultItem[] = [];
		const inside = new Map<string, VaultItem[]>();
		const look = (item: VaultItem, parent: string | null) => {
			const id = item.children ? this.#pageOf(item.path) : this.idAt(item.path);
			if (id !== null || places.has(item.path)) {
				for (const child of item.children ?? []) look(child, id);
			} else if (parent !== null && this.#isNew(item) && this.canHold(parent)) {
				const found = inside.get(parent);
				if (found) found.push(item);
				else inside.set(parent, [item]);
			} else apart.push(item);
		};
		for (const item of items) look(item, null);
		return { apart, inside };
	}
}
