// Compound's own list of pages in Obsidian: what is in it, and what changed since it was last sent.
import type {
	ClientMessage,
	PluginLevel,
	PluginRow,
	PluginTop
} from '@compound/client-contract/plugin';
import { CHILD_ORDER, topOrder, type SyncStore } from '../store.ts';
import type { Conn } from './link.ts';

/** Rows in one message, so a long list doesn't hold up what people type. */
const ROWS_AT_ONCE = 500;

interface List {
	tops: Map<string, PluginTop>;
	rows: Map<string, PluginRow>;
	levels: Map<string, string[]>;
}

/** The pages of every workspace on this device, each level in the website's order. */
export function pageList(db: SyncStore): List {
	const tops = new Map<string, PluginTop>();
	for (const { id, name, folder, privateId, state } of db.workspaces()) {
		if (state === 'live' && folder) tops.set(id, { id, name, folder, privateId });
	}
	const rows = new Map<string, PluginRow>();
	const found = new Map<string, string[]>();
	for (const row of db.tree()) {
		if (!tops.has(row.workspace)) continue;
		rows.set(row.id, {
			id: row.id,
			workspace: row.workspace,
			kind: row.kind,
			title: row.title,
			level: row.level,
			file: row.filePath,
			folder: row.dirPath
		});
		const at =
			row.kind === 'teamspace'
				? topOrder(row.workspace, 'teamspaces')
				: row.shared === 1
					? topOrder(row.workspace, 'shared')
					: row.parent === null
						? null
						: CHILD_ORDER + row.parent;
		if (at === null) continue;
		const level = found.get(at);
		if (level) level.push(row.id);
		else found.set(at, [row.id]);
	}
	const levels = new Map<string, string[]>();
	for (const [key, ids] of found) {
		const places = new Map(orderOf(db, key).map((id, at) => [id, at]));
		// One whose place isn't known yet goes last, by name.
		const placeOf = (id: string) => places.get(id) ?? Infinity;
		const titleOf = (id: string) => rows.get(id)!.title;
		ids.sort((a, b) => {
			const [first, second] = [placeOf(a), placeOf(b)];
			return first === second ? titleOf(a).localeCompare(titleOf(b)) : first - second;
		});
		levels.set(key.slice(CHILD_ORDER.length), ids);
	}
	return { tops, rows, levels };
}

function orderOf(db: SyncStore, key: string): string[] {
	const kept = db.get(key);
	return kept === null ? [] : (JSON.parse(kept) as string[]);
}

type Sent = { tops: string; rows: Map<string, string>; levels: Map<string, string> };

/** Keeps the list in step in each Obsidian window that shows it. */
export class PageLists {
	readonly #db: SyncStore;
	readonly #send: (conn: Conn, message: ClientMessage) => void;
	readonly #sent = new Map<Conn, Sent | null>();
	#writes: number | string = -1;

	constructor(db: SyncStore, send: (conn: Conn, message: ClientMessage) => void) {
		this.#db = db;
		this.#send = send;
	}

	get shown(): boolean {
		return this.#sent.size > 0;
	}

	/** Sends all of it, then what changes, for as long as the list is open there. */
	show(conn: Conn): void {
		this.#sent.set(conn, null);
		this.#writes = -1;
		this.push();
	}

	hide(conn: Conn): void {
		this.#sent.delete(conn);
	}

	push(): void {
		if (!this.shown) return;
		const writes = this.#db.writes();
		if (writes === this.#writes) return;
		this.#writes = writes;
		const list = pageList(this.#db);
		const now: Sent = {
			tops: JSON.stringify([...list.tops.values()]),
			rows: new Map([...list.rows].map(([id, row]) => [id, JSON.stringify(row)])),
			levels: new Map([...list.levels].map(([key, ids]) => [key, ids.join(' ')]))
		};
		for (const [conn, before] of this.#sent) {
			this.#sent.set(conn, now);
			const changed = <T>(
				all: Map<string, T>,
				is: Map<string, string>,
				was?: Map<string, string>
			) => [...all].filter(([key]) => was?.get(key) !== is.get(key));
			const rows = changed(list.rows, now.rows, before?.rows).map(([, row]) => row);
			const levels: PluginLevel[] = changed(list.levels, now.levels, before?.levels).map(
				([id, ids]) => ({ id, ids })
			);
			for (const id of before?.levels.keys() ?? []) {
				if (!list.levels.has(id)) levels.push({ id, ids: [] });
			}
			const gone = [...(before?.rows.keys() ?? [])].filter((id) => !list.rows.has(id));
			const isSameTop = before?.tops === now.tops;
			if (before && isSameTop && !rows.length && !levels.length && !gone.length) continue;
			// The levels come last, once every row in them is there.
			const parts = Math.max(1, Math.ceil(rows.length / ROWS_AT_ONCE));
			for (let part = 0; part < parts; part++) {
				const isLast = part === parts - 1;
				this.#send(conn, {
					t: 'pages',
					...(part === 0 && !before ? { all: true } : {}),
					rows: rows.slice(part * ROWS_AT_ONCE, (part + 1) * ROWS_AT_ONCE),
					...(isLast ? { levels, gone } : { more: true }),
					...(isLast && !isSameTop ? { tops: [...list.tops.values()] } : {})
				});
			}
		}
	}
}
