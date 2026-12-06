import {
	diskName,
	fitsPath,
	joinPath,
	nameKey,
	splitExtension,
	uniqueName
} from '@compound/text/safe-paths';
import { KEPT_FOLDER } from './disk.ts';
import type { NodeRow, SyncStore, WorkspaceRow } from './store.ts';

export const PRIVATE = 'Private';
export const SHARED = 'Shared';
export const GONE = 'No longer shared';
export const RESERVED = [PRIVATE, SHARED, GONE];

export interface Placed {
	dir: string | null;
	file: string | null;
	name: string;
	suffix: number;
}

export function shapeOf(node: NodeRow, hasChildren: boolean): { dir: boolean; file: boolean } {
	if (node.kind === 'file') return { dir: false, file: true };
	if (node.kind !== 'note') return { dir: true, file: false };
	const dir = hasChildren || node.count > 0 || node.folder === 1;
	const text = (node.cloudText ?? '') !== '';
	return { dir, file: !dir || text };
}

interface Slot {
	node: NodeRow;
	base: string;
	ext: string;
}

function nameLevel(
	slots: Slot[],
	taken: Set<string>
): Map<string, { name: string; suffix: number }> {
	const named = new Map<string, { name: string; suffix: number }>();
	const keep = slots.filter(
		(slot) => slot.node.name !== null && nameKey(slot.node.name) === nameKey(slot.base)
	);
	const kept = new Set(keep);
	const fresh = slots.filter((slot) => !kept.has(slot));
	const order = (a: Slot, b: Slot) =>
		a.node.title.localeCompare(b.node.title) || a.node.id.localeCompare(b.node.id);
	for (const slot of [...keep.sort(order), ...fresh.sort(order)]) {
		const { name, n } = uniqueName(slot.base, slot.ext, (key) => taken.has(key));
		taken.add(nameKey(name + slot.ext));
		taken.add(nameKey(name));
		named.set(slot.node.id, { name, suffix: n });
	}
	return named;
}

export type NameRule = (title: string) => string;

function slotOf(node: NodeRow, nameOf: NameRule): Slot {
	if (node.kind === 'file') {
		const { name, ext } = splitExtension(nameOf(node.title));
		return { node, base: nameOf(name || 'Untitled'), ext };
	}
	return { node, base: nameOf(node.title), ext: '' };
}

export function layoutWorkspace(
	db: SyncStore,
	workspace: WorkspaceRow,
	rootBytes: number,
	nameOf: NameRule = diskName
): { placed: Map<string, Placed>; tooLong: string[] } {
	const placed = new Map<string, Placed>();
	const tooLong: string[] = [];
	const folder = workspace.folder!;
	const nodes = db.nodes(workspace.id);
	const byParent = new Map<string | null, NodeRow[]>();
	for (const node of nodes) {
		const key = node.shared ? '#shared' : node.parent;
		const list = byParent.get(key);
		if (list) list.push(node);
		else byParent.set(key, [node]);
	}

	const top = (byParent.get(null) ?? []).filter((node) => node.kind === 'teamspace');
	const taken = new Set(RESERVED.map((name) => nameKey(name)));
	const topNames = nameLevel(
		top.map((node) => slotOf(node, nameOf)),
		taken
	);
	const containers: { id: string; dir: string }[] = [];
	for (const node of top) {
		const { name, suffix } = topNames.get(node.id)!;
		const dir = joinPath(folder, name);
		placed.set(node.id, { dir, file: null, name, suffix });
		containers.push({ id: node.id, dir });
	}
	for (const node of byParent.get(null) ?? []) {
		if (node.kind !== 'private') continue;
		const dir = joinPath(folder, PRIVATE);
		placed.set(node.id, { dir, file: null, name: PRIVATE, suffix: 1 });
		containers.push({ id: node.id, dir });
	}
	containers.push({ id: '#shared', dir: joinPath(folder, SHARED) });

	const queue = [...containers];
	for (let at = 0; at < queue.length; at++) {
		const { id, dir } = queue[at]!;
		const kids = (byParent.get(id) ?? []).filter(
			(node) => node.kind === 'note' || node.kind === 'file'
		);
		const names = nameLevel(
			kids.map((node) => slotOf(node, nameOf)),
			new Set()
		);
		for (const node of kids) {
			const { name, suffix } = names.get(node.id)!;
			const hasChildren = (byParent.get(node.id) ?? []).length > 0;
			const shape = shapeOf(node, hasChildren);
			const ext = node.kind === 'file' ? slotOf(node, nameOf).ext : '.md';
			const nodeDir = shape.dir ? joinPath(dir, name) : null;
			const file = shape.file ? joinPath(dir, name + ext) : null;
			if ((nodeDir && !fitsPath(nodeDir, rootBytes)) || (file && !fitsPath(file, rootBytes))) {
				tooLong.push(node.id);
				continue;
			}
			placed.set(node.id, { dir: nodeDir, file, name, suffix });
			if (nodeDir) queue.push({ id: node.id, dir: nodeDir });
		}
	}
	return { placed, tooLong };
}

export function nameWorkspaces(
	workspaces: WorkspaceRow[],
	nameOf: NameRule = diskName
): Map<string, string> {
	const slots = workspaces.map((workspace) => ({
		node: {
			id: workspace.id,
			title: workspace.name,
			name: workspace.folder
		} as NodeRow,
		base: nameOf(workspace.name),
		ext: ''
	}));
	const named = nameLevel(slots, new Set([nameKey(KEPT_FOLDER)]));
	return new Map([...named].map(([id, { name }]) => [id, name]));
}

export function folderOwners(placed: Map<string, Placed>): Map<string, string> {
	const owners = new Map<string, string>();
	for (const [id, place] of placed) if (place.dir) owners.set(nameKey(place.dir), id);
	return owners;
}
