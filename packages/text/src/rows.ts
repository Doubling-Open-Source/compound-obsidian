import { sharedLimits } from '@compound/client-contract/limits';
import { digest } from 'lib0/hash/sha256';
import * as Y from 'yjs';

export const TEXT_NAME = 'text';

export interface RowBody {
	id: string;
	update: Uint8Array;
	updateId?: string;
	part?: number;
	parts?: number;
}

export function hashBytes(bytes: Uint8Array): string {
	let out = '';
	for (const byte of digest(bytes).subarray(0, 16)) out += byte.toString(16).padStart(2, '0');
	return out;
}

export function textHash(text: string): string {
	return hashBytes(new TextEncoder().encode(text));
}

export function rowsFor(
	update: Uint8Array,
	partBytes: number = sharedLimits.liveRowPartBytes
): RowBody[] {
	const id = hashBytes(update);
	if (update.length <= partBytes) return [{ id, update }];
	const parts = Math.ceil(update.length / partBytes);
	const rows: RowBody[] = [];
	for (let part = 0; part < parts; part++) {
		rows.push({
			id: `${id}-${part}`,
			update: update.slice(part * partBytes, (part + 1) * partBytes),
			updateId: id,
			part,
			parts
		});
	}
	return rows;
}

export function toBytes(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return value;
	const maybe = value as { toUint8Array?: () => Uint8Array } | null | undefined;
	if (typeof maybe?.toUint8Array === 'function') return maybe.toUint8Array();
	throw new Error('This row has no bytes.');
}

export function joinBytes(chunks: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

export function goodPartNumbers(part: unknown, parts: unknown): boolean {
	return (
		Number.isInteger(parts) &&
		Number.isInteger(part) &&
		(parts as number) >= 2 &&
		(parts as number) <= sharedLimits.liveRowPartsMax &&
		(part as number) >= 0 &&
		(part as number) < (parts as number)
	);
}

export class PartBuffer {
	#sets = new Map<string, { parts: number; got: Map<number, { id: string; bytes: Uint8Array }> }>();

	add(
		id: string,
		updateId: string,
		part: number,
		parts: number,
		bytes: Uint8Array
	): { bytes: Uint8Array; ids: string[] } | null {
		let set = this.#sets.get(updateId);
		if (!set) {
			set = { parts, got: new Map() };
			this.#sets.set(updateId, set);
		}
		set.got.set(part, { id, bytes });
		if (set.got.size < set.parts) return null;
		const ordered: { id: string; bytes: Uint8Array }[] = [];
		for (let at = 0; at < set.parts; at++) {
			const piece = set.got.get(at);
			if (!piece) return null;
			ordered.push(piece);
		}
		this.#sets.delete(updateId);
		return { bytes: joinBytes(ordered.map((piece) => piece.bytes)), ids: ordered.map((p) => p.id) };
	}

	incomplete(): string[] {
		const ids: string[] = [];
		for (const set of this.#sets.values()) for (const piece of set.got.values()) ids.push(piece.id);
		return ids;
	}
}

export function isPlainText(bytes: Uint8Array): boolean {
	const update = Y.decodeUpdate(bytes);
	for (const struct of update.structs) {
		if (!(struct instanceof Y.Item)) continue;
		if (
			!(struct.content instanceof Y.ContentString) &&
			!(struct.content instanceof Y.ContentDeleted)
		)
			return false;
		if (struct.parentSub !== null) return false;
		if (typeof struct.parent === 'string' && struct.parent !== TEXT_NAME) return false;
	}
	return true;
}

export function isWaiting(doc: Y.Doc): boolean {
	return doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
}

export function snapshotCovers(a: Y.Snapshot, b: Y.Snapshot): boolean {
	for (const [client, clock] of b.sv) if ((a.sv.get(client) ?? 0) < clock) return false;
	for (const [client, ranges] of b.ds.clients) {
		const mine = a.ds.clients.get(client) ?? [];
		for (const range of ranges) {
			const covered = mine.some(
				(have) => have.clock <= range.clock && have.clock + have.len >= range.clock + range.len
			);
			if (!covered) return false;
		}
	}
	return true;
}

export function joinSnapshots(a: Y.Snapshot, b: Y.Snapshot): Y.Snapshot {
	const vector = new Map(a.sv);
	for (const [client, clock] of b.sv) vector.set(client, Math.max(vector.get(client) ?? 0, clock));
	return Y.createSnapshot(Y.mergeDeleteSets([a.ds, b.ds]), vector);
}

export function encodeWithoutWaiting(doc: Y.Doc, vector?: Uint8Array): Uint8Array {
	const { pendingStructs, pendingDs } = doc.store;
	doc.store.pendingStructs = null;
	doc.store.pendingDs = null;
	try {
		return Y.encodeStateAsUpdate(doc, vector);
	} finally {
		doc.store.pendingStructs = pendingStructs;
		doc.store.pendingDs = pendingDs;
	}
}

export function missingFrom(doc: Y.Doc, server: Y.Snapshot): Uint8Array | null {
	if (snapshotCovers(server, Y.snapshot(doc))) return null;
	const vector = Y.encodeStateVector(server.sv);
	return encodeWithoutWaiting(doc, vector);
}

export function wordsIn(update: Uint8Array): string {
	const pieces: string[] = [];
	for (const struct of Y.decodeUpdate(update).structs) {
		if (struct instanceof Y.Item && struct.content instanceof Y.ContentString) {
			pieces.push(struct.content.str);
		}
	}
	return pieces.join('');
}

export function mainClientOf(update: Uint8Array): number | null {
	const { from, to } = Y.parseUpdateMeta(update);
	let best: number | null = null;
	let most = 0;
	for (const [client, end] of to) {
		const length = end - (from.get(client) ?? 0);
		if (length > most) {
			most = length;
			best = client;
		}
	}
	return best;
}

export function extendSnapshot(base: Y.Snapshot, updates: Uint8Array[]): Y.Snapshot {
	const vector = new Map(base.sv);
	const readable: Uint8Array[] = [];
	const metas: ReturnType<typeof Y.parseUpdateMeta>[] = [];
	for (const update of updates) {
		try {
			const meta = Y.parseUpdateMeta(update);
			Y.decodeUpdate(update);
			metas.push(meta);
			readable.push(update);
		} catch {
			// A row that can't be read is left out.
		}
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const { from, to } of metas) {
			for (const [client, end] of to) {
				const have = vector.get(client) ?? 0;
				if ((from.get(client) ?? 0) <= have && end > have) {
					vector.set(client, end);
					changed = true;
				}
			}
		}
	}
	const deletions = Y.mergeDeleteSets([base.ds, ...readable.map((u) => Y.decodeUpdate(u).ds)]);
	return Y.createSnapshot(deletions, vector);
}
