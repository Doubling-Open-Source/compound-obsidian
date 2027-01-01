import {
	syncLimits,
	type Answer,
	type DeviceCallInput,
	type DeviceCallName,
	type DeviceCallOutput,
	type RefusedReason,
	type SyncNode,
	type SyncPageState,
	type TreeNode
} from '@compound/client-contract';
import { toDisk } from '@compound/text/disk-links';
import { textHash } from '@compound/text/rows';
import { nameKey } from '@compound/text/safe-paths';
import type { Api } from './cloud.ts';
import type { SyncConfig } from './config.ts';
import {
	BRAKE,
	CAME_BACK,
	CHILD_ORDER,
	topOrder,
	DELETE_SENT,
	GOING,
	GOING_WORKSPACE,
	LEFT_BEHIND,
	LOST,
	LOST_WORKSPACE,
	MOVED_OUT,
	OWN_FOLDER,
	PUT_BACK,
	PUT_OVER,
	SAME_FOLDER,
	WALK,
	WALK_READ,
	forgetWalk,
	type NodeRow,
	type NoticeRow,
	type SyncStore,
	type WorkspaceRow
} from './store.ts';
import { sha256Hex } from './hash.ts';
import { ownFolders, ownFolderSeen, seeOwnFolder } from './own-folders.ts';
import { hashText, REWRITE, type SyncFolder } from './disk.ts';
import { layoutWorkspace, nameWorkspaces, type NameRule, type Placed } from './layout.ts';
import { waitsHere } from './create-key.ts';
import { sameBytes, utf8Length } from './bytes.ts';
import type { Progress } from './progress.ts';
import { agreedPages } from './deletes.ts';
import { joinedTeamspace, Losses, type LossWhy, type SettleReport } from './losses.ts';
import { StopsSync, Trouble } from './trouble.ts';

export { StopsSync, Trouble };

export interface EngineDeps {
	db: SyncStore;
	api: Api;
	config: SyncConfig;
	disk: SyncFolder;
	now: () => number;
	log: (event: string, fields?: Record<string, unknown>) => void;
	nameOf?: NameRule;
}

class WorkspaceRefused extends Error {}

/** Where a workspace's feed was as a look over all its pages began. */
interface WalkFrom {
	cursor: number;
	signalKey: string | null;
}

export interface PassReport {
	walked: number;
	entries: number;
	texts: number;
	written: number;
	moved: number;
	removed: number;
	saved: number;
	created: number;
	deleted: number;
	conflicts: number;
}

export const emptyReport = (): PassReport => ({
	walked: 0,
	entries: 0,
	texts: 0,
	written: 0,
	moved: 0,
	removed: 0,
	saved: 0,
	created: 0,
	deleted: 0,
	conflicts: 0
});

/** How many looks in a row the disk may refuse to move a folder back before it is left where it is. */
const REFUSED_LOOKS = 5;

export class Engine {
	readonly deps: EngineDeps;
	report = emptyReport();
	readonly holding = new Set<string>();
	caughtUp = false;
	readonly #rendered = new Map<
		string,
		{ cloud: string; file: string; layout: string; hash: string }
	>();
	readonly leased = new Set<string>();
	openRename: ((from: string, to: string) => Promise<boolean>) | null = null;
	isLateSave: ((id: string, text: string) => boolean) | null = null;
	editorBusy: ((path: string) => boolean) | null = null;
	skipsFailed: ((id: string, error: unknown) => Promise<boolean>) | null = null;
	readonly skipped = new Set<string>();
	movedAway: ((path: string) => boolean) | null = null;
	/**
	 * Looks at the folder before pages the person lost access to are removed, so what was copied or
	 * moved is still known by them.
	 */
	lookFirst: (() => Promise<void>) | null = null;
	readonly waitedForEditor = new Set<string>();
	onLayout: (() => void) | null = null;
	onFeed: ((workspace: string, entries: { id: string; tree?: boolean }[]) => void) | null = null;
	onWorkspace: ((workspace: string) => void) | null = null;
	progress: Progress | null = null;
	isOpen: ((path: string) => boolean) | null = null;
	readonly losses: Losses;
	readonly caughtUpHere = new Set<string>();
	onRemoved: ((notice: NoticeRow) => void) | null = null;
	onOldCopiesGone: (() => void | Promise<void>) | null = null;
	/** Called now and then during a long look over a workspace, once another part of it is held. */
	partDone: (() => Promise<void>) | null = null;

	constructor(deps: EngineDeps) {
		this.deps = deps;
		this.losses = new Losses(this);
	}

	settleLosses(): Promise<SettleReport> {
		return this.losses.settle();
	}

	nextLossAt(): number | null {
		return this.losses.nextAt();
	}

	async must<K extends DeviceCallName>(
		name: K,
		input: DeviceCallInput<K>
	): Promise<Exclude<Answer<DeviceCallOutput<K>>, { access: 'unavailable' }>> {
		const answer = await this.deps.api.call(name, input);
		if (answer.access === 'unavailable') throw Trouble.of(name, answer);
		return answer;
	}

	readonly #listing = new Set<string>();
	/** Levels read by looks over every page, for the parts they are saved in. */
	#levelsRead = 0;

	async refreshWorkspaces(): Promise<WorkspaceRow[]> {
		const { db, now } = this.deps;
		const answer = await this.deps.api.call('me', {});
		if (answer.access !== 'allowed') this.caughtUpHere.clear();
		if (answer.access === 'unavailable') throw Trouble.of('me', answer);
		if (answer.access === 'refused') throw new Error('Signed out.');
		const seen = new Set<string>();
		for (const summary of answer.value.workspaces) {
			seen.add(summary.id);
			const held = db.workspace(summary.id);
			if (held && held.role !== summary.role) this.onWorkspace?.(summary.id);
			if (held && held.state !== 'live') this.#workspaceBack(held.id);
			db.putWorkspace({
				id: summary.id,
				name: summary.name,
				slug: summary.slug,
				role: summary.role,
				state: 'live'
			});
		}
		for (const held of db.workspaces()) {
			if (seen.has(held.id)) continue;
			if (held.state === 'live') {
				db.putWorkspace({ id: held.id, state: 'gone' });
				for (const node of db.nodes(held.id)) db.putNode({ id: node.id, state: 'gone' });
			}
			const waiting = [LOST_WORKSPACE, BRAKE, GOING_WORKSPACE].some(
				(prefix) => db.get(prefix + held.id) !== null
			);
			if (held.folder && !waiting) db.set(LOST_WORKSPACE + held.id, String(now()));
		}
		const named = db
			.workspaces()
			.filter((workspace) => workspace.state === 'live' || workspace.folder);
		const names = nameWorkspaces(named, this.deps.nameOf);
		let renamed = named.filter(({ id, folder }) => folder && folder !== names.get(id));
		for (const { id, folder } of [...renamed]) {
			const isThere = (await this.deps.disk.stat(folder!))?.dir === true;
			if (isThere && !(await this.#isAnother(OWN_FOLDER + id, folder!))) continue;
			// It isn't there now. Its pages are known by its new name until the next look finds it.
			this.#workspaceRenamed(id, folder!, names.get(id)!);
			renamed = renamed.filter((one) => one.id !== id);
		}
		for (let before = -1; before !== renamed.length;) {
			before = renamed.length;
			for (const { id, folder } of [...renamed]) {
				if (!(await this.deps.disk.move(folder!, names.get(id)!))) continue;
				this.#workspaceRenamed(id, folder!, names.get(id)!);
				renamed = renamed.filter((one) => one.id !== id);
			}
		}
		for (const workspace of named) {
			const name = names.get(workspace.id)!;
			db.putWorkspace({ id: workspace.id, folder: name });
			// One that isn't where it was seen is looked for first. The next look puts it back.
			const isAway =
				db.get(OWN_FOLDER + workspace.id) !== null && !(await this.deps.disk.stat(name));
			if (workspace.state === 'live' && !isAway && !this.movedAway?.(name)) {
				await this.deps.disk.ensureDir(name);
			}
		}
		return db.workspaces().filter((workspace) => workspace.state === 'live');
	}

	/**
	 * A workspace's pages, and its own folders, are known by its new name. Each folder keeps its number,
	 * so `Shared` is still found and put back when it is somewhere else.
	 */
	#workspaceRenamed(id: string, from: string, to: string): void {
		const { db } = this.deps;
		for (const own of ownFolders(db).filter((folder) => folder.workspace.id === id)) {
			const seen = ownFolderSeen(db, own.key);
			if (seen) seeOwnFolder(db, own, seen.ino, to + own.path.slice(from.length));
		}
		this.#movedPrefix(from, to, id);
	}

	/** Whether a folder at this path isn't the one last seen as this workspace's, or as its `Shared`. */
	async #isAnother(key: string, path: string): Promise<boolean> {
		const { db, disk } = this.deps;
		const seen = ownFolderSeen(db, key);
		const stat = seen && (await disk.stat(path));
		if (!stat?.dir || stat.ino === seen?.ino) return false;
		// Some disks give a folder another number each time it is asked for.
		return (await disk.stat(path))?.ino === stat.ino;
	}

	#workspaceBack(id: string): void {
		const { db } = this.deps;
		this.deps.log('sync_workspace_back', { workspace: id });
		db.putWorkspace({ id, walked: 0, cursor: null });
		forgetWalk(db, id);
		db.set(`sidebar:${id}`, null);
		for (const prefix of [LOST_WORKSPACE, BRAKE, GOING_WORKSPACE]) db.set(prefix + id, null);
		for (const key of db.keys(OWN_FOLDER + id)) db.set(key, null);
		db.closeNotice(`leaving|${id}`);
		for (const node of db.nodes(id)) {
			db.putNode({ id: node.id, state: 'live', childrenVersion: null });
			this.#clearLoss(node.id);
		}
	}

	#movedPrefix(from: string, to: string, workspace?: string): void {
		const { db } = this.deps;
		db.moveLocalUnder(from, to);
		const swap = (path: string | null) =>
			path && (path === from || path.startsWith(`${from}/`)) ? to + path.slice(from.length) : path;
		for (const node of db.nodes(workspace)) {
			const dirPath = swap(node.dirPath);
			const filePath = swap(node.filePath);
			if (dirPath !== node.dirPath || filePath !== node.filePath) {
				db.putNode({ id: node.id, dirPath, filePath });
			}
		}
	}

	async walk(workspace: WorkspaceRow): Promise<void> {
		try {
			await this.#walk(workspace);
		} catch (error) {
			this.caughtUpHere.delete(workspace.id);
			if (!(error instanceof WorkspaceRefused)) throw error;
		}
	}

	async #walk(workspace: WorkspaceRow): Promise<void> {
		const { db } = this.deps;
		this.progress?.lookingDown(workspace.id);
		const cutShort = this.#walkCutShort(workspace.id);
		const feed = cutShort ?? (await this.#startWalk(workspace));
		await this.#readTop(workspace);
		const hasLevel = (node: NodeRow) =>
			node.state === 'live' &&
			(node.kind === 'teamspace' ||
				node.kind === 'private' ||
				node.count > 0 ||
				node.folder ||
				this.#hasLive(node.id));
		const queue = db
			.nodes(workspace.id)
			.filter(hasLevel)
			.map((node) => node.id);
		const listed = new Set<string>();
		for (let at = 0; at < queue.length; at++) {
			const id = queue[at]!;
			if (listed.has(id) && !this.#forgotten(id)) continue;
			listed.add(id);
			await this.#listOnce(workspace.id, id);
			for (const child of db.children(id)) if (hasLevel(child)) queue.push(child.id);
		}
		if (!cutShort) {
			this.progress?.lastPart();
			await this.fetchMissing(workspace.id);
			await this.render(workspace.id);
		}
		forgetWalk(db, workspace.id);
		db.putWorkspace({ id: workspace.id, cursor: feed.cursor, walked: 1, feedKey: feed.signalKey });
		this.report.walked++;
		// What was read before it was cut short may have changed since, and the feed says what did.
		if (cutShort) await this.#catchUp(db.workspace(workspace.id)!);
		else this.caughtUpHere.add(workspace.id);
		this.onWorkspace?.(workspace.id);
	}

	/** One that was lost and found in another place since its level was read has it read again. */
	#forgotten(id: string): boolean {
		return (this.deps.db.node(id)?.childrenVersion ?? null) === null;
	}

	/**
	 * Reads a level for a look over every page, unless that look has read it, also before it was cut
	 * short. In full, as a level that hasn't changed can still hold a note whose text has.
	 */
	async #listOnce(workspace: string, id: string): Promise<NodeRow[]> {
		const { db } = this.deps;
		const key = `${WALK_READ}${workspace}:${id}`;
		if (this.#listing.has(id) || (db.get(key) !== null && !this.#forgotten(id))) return [];
		const rows = await this.#list(workspace, id);
		db.set(key, '1');
		if (++this.#levelsRead % syncLimits.walkPartLevels === 0) await this.partDone?.();
		return rows;
	}

	#hasLive(id: string): boolean {
		return this.deps.db.children(id).some((child) => child.state === 'live');
	}

	async #startWalk(workspace: WorkspaceRow): Promise<WalkFrom> {
		const { db, now } = this.deps;
		const start = await this.must('syncChanges', { workspaceId: workspace.id });
		if (start.access !== 'allowed') this.#refused(workspace, 'syncChanges', start.reason);
		const { cursor, signalKey } = start.value as WalkFrom;
		forgetWalk(db, workspace.id);
		// The list of shared pages is read in full too, for the same reason as each level.
		db.set(`sidebar:${workspace.id}`, null);
		db.set(WALK + workspace.id, JSON.stringify({ at: now(), cursor, signalKey }));
		return { cursor, signalKey };
	}

	/**
	 * A look that was cut short. One so old that the feed may no longer reach back to where it began
	 * is started again now, rather than once Compound says so at its end.
	 */
	#walkCutShort(workspace: string): WalkFrom | null {
		const kept = this.deps.db.get(WALK + workspace);
		if (kept === null) return null;
		const { at, cursor, signalKey } = JSON.parse(kept) as WalkFrom & { at: number };
		const age = Math.abs(this.deps.now() - at);
		return age < syncLimits.walkKeptMs ? { cursor, signalKey } : null;
	}

	async #readTop(workspace: WorkspaceRow): Promise<void> {
		const { db } = this.deps;
		const have = db.get(`sidebar:${workspace.id}`);
		const answer = await this.must('sidebar', {
			workspaceId: workspace.id,
			...(have ? { have } : {})
		});
		if (answer.access !== 'allowed') this.#refused(workspace, 'sidebar', answer.reason);
		const sidebar = answer.value as {
			teamspaces: TreeNode[] | null;
			shared: TreeNode[];
			privateSpaceId: string | null;
			version?: string;
			unchanged?: boolean;
		};
		if (sidebar.unchanged) return;
		const top = new Set<string>();
		for (const node of sidebar.teamspaces ?? []) {
			if (!joinedTeamspace(node)) continue;
			top.add(node.id);
			const back = db.node(node.id)?.state === 'gone';
			db.putNode({
				id: node.id,
				workspace: workspace.id,
				kind: 'teamspace',
				parent: null,
				shared: 0,
				title: node.title,
				level: node.level,
				count: node.count,
				state: 'live'
			});
			if (back) await this.#placeBack(workspace.id, node.id);
		}
		if (sidebar.privateSpaceId) {
			top.add(sidebar.privateSpaceId);
			const back = db.node(sidebar.privateSpaceId)?.state === 'gone';
			db.putNode({
				id: sidebar.privateSpaceId,
				workspace: workspace.id,
				kind: 'private',
				parent: null,
				shared: 0,
				title: 'Private',
				level: 'full',
				state: 'live'
			});
			db.putWorkspace({ id: workspace.id, privateId: sidebar.privateSpaceId });
			if (back) await this.#placeBack(workspace.id, sidebar.privateSpaceId);
		}
		for (const held of db.nodes(workspace.id)) {
			const place = held.kind === 'teamspace' || held.kind === 'private';
			if (place && held.state === 'live' && !top.has(held.id)) this.lost(held.id, 'refused');
		}
		const sharedIds = sidebar.shared.map((node) => node.id);
		this.#keepOrder(topOrder(workspace.id, 'shared'), sharedIds);
		this.#keepOrder(
			topOrder(workspace.id, 'teamspaces'),
			(sidebar.teamspaces ?? []).map((node) => node.id).filter((id) => top.has(id))
		);
		const listed = new Set(sharedIds);
		const left = db
			.nodes(workspace.id)
			.filter((node) => node.shared === 1 && node.state === 'live' && !listed.has(node.id))
			.map((node) => node.id);
		const ids = [...sharedIds, ...left];
		for (let at = 0; at < ids.length; at += 100) {
			await this.lookUp(workspace.id, ids.slice(at, at + 100));
		}
		db.set(`sidebar:${workspace.id}`, sidebar.version ?? null);
	}

	#refused(workspace: WorkspaceRow, route: string, reason: RefusedReason): never {
		if (reason !== 'no-access') throw new Trouble(route);
		this.deps.log('sync_workspace_refused', { workspace: workspace.id, route });
		throw new WorkspaceRefused(route);
	}

	async #placeBack(workspace: string, id: string): Promise<void> {
		this.#clearLoss(id);
		this.deps.db.putNode({ id, state: 'live', childrenVersion: null });
		await this.#readBack(workspace, id);
	}

	async #readBack(workspace: string, id: string): Promise<void> {
		const gone = new Set(
			this.deps.db
				.below(id)
				.filter((node) => node.state !== 'live')
				.map((node) => node.id)
		);
		// A look over every page can come here for hundreds of shared pages before anything else.
		const looking = this.deps.db.get(WALK + workspace) !== null;
		const queue = [id];
		for (let at = 0; at < queue.length; at++) {
			const rows = looking
				? await this.#listOnce(workspace, queue[at]!)
				: await this.#list(workspace, queue[at]!);
			for (const row of rows) {
				if (gone.has(row.id) && (row.count > 0 || row.folder)) queue.push(row.id);
			}
		}
	}

	async #list(workspace: string, parentId: string, have?: number): Promise<NodeRow[]> {
		if (this.#listing.has(parentId)) return [];
		this.#listing.add(parentId);
		try {
			return await this.#listLevel(workspace, parentId, have);
		} finally {
			this.#listing.delete(parentId);
		}
	}

	async #listLevel(workspace: string, parentId: string, have?: number): Promise<NodeRow[]> {
		const { db } = this.deps;
		const rows: SyncNode[] = [];
		let after: string | undefined;
		let version = 0;
		for (let page = 0; page < 1_000; page++) {
			const answer = await this.must('syncChildren', {
				parentId,
				...(after ? { after } : have !== undefined ? { have } : {})
			});
			if (answer.access !== 'allowed') {
				if (answer.reason !== 'no-access') throw new Trouble('syncChildren');
				const held = db.node(parentId);
				if (held?.kind === 'teamspace' || held?.kind === 'private') {
					if (held.state === 'live') this.lost(parentId, 'refused');
				} else await this.lookUp(workspace, [parentId]);
				return [];
			}
			const level = answer.value as {
				children: SyncNode[];
				unchanged?: boolean;
				more?: boolean;
				childrenVersion: number;
			};
			if (level.unchanged) return [];
			version = level.childrenVersion;
			rows.push(...level.children);
			if (!level.more || level.children.length === 0) break;
			after = level.children[level.children.length - 1]!.id;
		}
		// Lost while this was being asked, or before it: nothing is put under a page that is gone.
		if (db.node(parentId)?.state !== 'live') return [];
		const seen = new Set(rows.map((row) => row.id));
		const stored = rows.map((row) => this.#putRow(workspace, parentId, row));
		this.#keepOrder(CHILD_ORDER + parentId, [...seen]);
		// Looking up what left can put others here, which then have to be looked up too.
		for (;;) {
			const left = db
				.children(parentId)
				.filter((node) => !seen.has(node.id) && node.state === 'live')
				.map((node) => node.id)
				.slice(0, 100);
			if (left.length === 0) break;
			for (const id of left) seen.add(id);
			await this.lookUp(workspace, left);
		}
		// Only now, so a level cut short before this is read in full again.
		if (db.node(parentId)?.state === 'live') db.putNode({ id: parentId, childrenVersion: version });
		return stored;
	}

	#keepOrder(key: string, ids: string[]): void {
		const order = JSON.stringify(ids);
		if (this.deps.db.get(key) !== order) this.deps.db.set(key, order);
	}

	/**
	 * Asks for the order of a few levels it isn't known for, as after an update from a version that
	 * didn't keep it. Says whether there are more.
	 */
	async learnOrder(most: number): Promise<boolean> {
		const { db } = this.deps;
		let left = most;
		for (const workspace of db.workspaces()) {
			if (workspace.state !== 'live' || !workspace.walked) continue;
			if (db.get(topOrder(workspace.id, 'teamspaces')) === null) {
				db.set(`sidebar:${workspace.id}`, null);
				await this.#readTop(workspace);
			}
			for (const node of db.nodes(workspace.id)) {
				const isLevel =
					node.kind === 'teamspace' || node.kind === 'private' || node.count > 0 || node.folder;
				if (node.state !== 'live' || !isLevel || db.get(CHILD_ORDER + node.id) !== null) continue;
				if (left-- <= 0) return true;
				await this.#list(workspace.id, node.id);
				// Without an answer it isn't asked for again and again.
				if (db.get(CHILD_ORDER + node.id) === null) db.set(CHILD_ORDER + node.id, '[]');
			}
		}
		return false;
	}

	#putRow(workspace: string, parent: string | null, row: SyncNode, shared = false): NodeRow {
		const held = this.deps.db.node(row.id);
		if (held && held.state !== 'live') this.#clearLoss(row.id);
		if (held && held.parent !== parent) this.#stepAside(held, parent);
		const stale = held !== null && held.version !== row.version && row.kind === 'note';
		if (row.file && held?.cloudHash !== `gen:${row.file.generation}`)
			this.progress?.coming([row.id]);
		return this.deps.db.putNode({
			...(stale ? { cloudHash: null } : {}),
			id: row.id,
			workspace,
			kind: row.kind === 'teamspace' ? 'teamspace' : row.kind,
			parent,
			shared: shared ? 1 : 0,
			title: row.title,
			level: row.level,
			version: row.version,
			count: row.count,
			folder: row.folder ? 1 : 0,
			fileGen: row.file?.generation ?? null,
			fileSize: row.file?.size ?? null,
			fileType: row.file?.type ?? null,
			state: 'live',
			childrenVersion: held?.childrenVersion ?? null
		});
	}

	/**
	 * A page can go under one that is still held below it, as when two pages trade places. Each would
	 * then be below the other, and nothing could reach them. So the one below takes the page's old
	 * place, and that level is read again to learn where it went.
	 */
	#stepAside(held: NodeRow, parent: string | null): void {
		const { db } = this.deps;
		const passed = new Set<string>();
		let below: NodeRow | null = null;
		let at = parent;
		while (at !== null && at !== held.id && !passed.has(at)) {
			passed.add(at);
			below = db.node(at);
			at = below?.parent ?? null;
		}
		if (at !== held.id || !below) return;
		db.putNode({ id: below.id, parent: held.parent, shared: held.shared });
		if (held.parent === null) db.set(`sidebar:${held.workspace}`, null);
		else db.putNode({ id: held.parent, childrenVersion: null });
	}

	async lookUp(workspace: string, ids: string[]): Promise<void> {
		if (ids.length === 0) return;
		const answer = await this.must('syncPages', { pageIds: ids });
		if (answer.access !== 'allowed') return;
		const { db } = this.deps;
		for (const state of (answer.value as { pages: SyncPageState[] }).pages) {
			if (state.access === 'unavailable') throw new Trouble('syncPages', state.retryAfterMs);
			const held = db.node(state.id);
			if (state.access === 'trash' || state.access === 'refused') {
				// A teamspace or Private is never a page, so this lookup always says no to it. Whether it
				// stays is for the list of teamspaces to say.
				if (held?.kind === 'teamspace' || held?.kind === 'private') continue;
				if (held?.state === 'live') this.lost(state.id, state.access);
				continue;
			}
			if (state.workspaceId !== workspace) continue;
			if (!(await this.placeFound(workspace, state)) && held?.state === 'live') {
				this.lost(state.id, 'not-kept');
			}
		}
	}

	async placeFound(
		workspace: string,
		state: Extract<SyncPageState, { access: 'allowed' }>
	): Promise<boolean> {
		const { db } = this.deps;
		const known = state.parentId !== null && db.node(state.parentId)?.state === 'live';
		if (state.parentId !== null && !known) return false;
		this.#putRow(workspace, known ? state.parentId : null, state.node, !known);
		// One that is empty now is read too while pages are still held under it, as nothing else says
		// what became of them.
		if (state.node.count > 0 || state.node.folder || this.#hasLive(state.id)) {
			await this.#readBack(workspace, state.id);
		}
		return true;
	}

	lost(id: string, why: LossWhy): void {
		const { db, now } = this.deps;
		const node = db.node(id);
		if (!node) return;
		this.deps.log('sync_access_lost_sign', { page: id, why });
		// The page itself last: until then it is still live, and is looked up again after a stop.
		for (const item of [node, ...db.below(id)].reverse()) {
			db.putNode({ id: item.id, state: 'gone', childrenVersion: null });
			if (db.get(LOST + item.id) === null && db.get(GOING + item.id) === null) {
				const mark = { at: now(), why: item.id === id ? why : 'below' };
				db.set(LOST + item.id, JSON.stringify(mark));
			}
		}
	}

	#clearLoss(id: string): void {
		const { db } = this.deps;
		db.set(LOST + id, null);
		db.set(GOING + id, null);
		db.set(MOVED_OUT + id, null);
		db.set(DELETE_SENT + id, null);
		db.set(CAME_BACK + id, '1');
	}

	async fetchMissing(workspace: string): Promise<void> {
		await this.#fetchTexts(
			this.deps.db
				.nodes(workspace)
				.filter((node) => node.kind === 'note' && node.state === 'live' && node.cloudHash === null)
				.map((node) => node.id)
		);
	}

	forgetPage(id: string): void {
		this.#rendered.delete(id);
		this.holding.delete(id);
		this.skipped.delete(id);
		this.#refusals.delete(id);
	}

	async placeBack(workspace: string, id: string): Promise<void> {
		await this.#placeBack(workspace, id);
	}

	async removeFolder(path: string, isSure = false): Promise<void> {
		if (!(await this.deps.disk.remove(path, isSure))) await this.leaveBehind(path);
	}

	async leaveBehind(path: string): Promise<void> {
		const stat = await this.deps.disk.stat(path);
		if (stat?.dir) this.deps.db.set(`${LEFT_BEHIND}${stat.ino}`, path);
	}

	/** Notes that a folder is somewhere else now, for one workspace's pages in it or for all. */
	pathsMoved(from: string, to: string, workspace?: string): void {
		this.#movedPrefix(from, to, workspace);
	}

	async #tidyLeftBehind(): Promise<void> {
		const { db, disk } = this.deps;
		const marks = db
			.entries(LEFT_BEHIND)
			.sort(([, a], [, b]) => b.split('/').length - a.split('/').length);
		if (marks.length === 0) return;
		const owned = new Set(
			db
				.nodes()
				.filter((node) => node.dirPath)
				.map((node) => nameKey(node.dirPath!))
		);
		for (const [key, path] of marks) {
			const stat = await disk.stat(path).catch(() => null);
			if (!stat?.dir || `${LEFT_BEHIND}${stat.ino}` !== key) continue;
			if (owned.has(nameKey(path)) || (await disk.remove(path))) db.set(key, null);
		}
	}

	#keep(path: string, kind: 'kept-on-mac' | 'not-uploaded', page: string | null): void {
		const { db, now } = this.deps;
		if (db.keepLocal(path, kind, now())) {
			db.addNotice({
				kind,
				page,
				parent: null,
				name: path.split('/').pop() ?? path,
				detail: JSON.stringify({ path }),
				at: now(),
				key: `${kind}|${path}`
			});
		}
	}

	async #unchanged(node: NodeRow): Promise<boolean> {
		if (!node.filePath) return true;
		const stat = await this.deps.disk.stat(node.filePath);
		if (!stat) return true;
		if (stat.ino === node.ino && stat.size === node.size && stat.mtimeMs === node.mtimeMs) {
			return true;
		}
		// A file that waits to be written again was saved since. The next look reads it first.
		if (node.diskHash === REWRITE) return false;
		const bytes = await this.deps.disk.read(node.filePath);
		return hashText(bytes) === node.diskHash;
	}

	async hereUnchanged(node: NodeRow): Promise<boolean> {
		if (!node.filePath || node.diskHash === REWRITE) return false;
		const stat = await this.deps.disk.stat(node.filePath);
		return stat !== null && !stat.dir && (await this.#unchanged(node));
	}

	async catchUp(workspace: WorkspaceRow): Promise<boolean> {
		try {
			return await this.#catchUp(workspace);
		} catch (error) {
			this.caughtUpHere.delete(workspace.id);
			if (!(error instanceof WorkspaceRefused)) throw error;
			return false;
		}
	}

	async #catchUp(workspace: WorkspaceRow): Promise<boolean> {
		const { db } = this.deps;
		this.progress?.lookingDown(workspace.id);
		let cursor = workspace.cursor ?? 0;
		let changed = false;
		for (let page = 0; page < 200; page++) {
			const answer = await this.must('syncChanges', { workspaceId: workspace.id, cursor });
			if (answer.access !== 'allowed') this.#refused(workspace, 'syncChanges', answer.reason);
			const changes = answer.value as {
				cursor: number;
				entries: { id: string; tree?: true; text?: true; hash?: string }[];
				more: boolean;
				reset: boolean;
				signalKey: string | null;
			};
			if (changes.reset) {
				forgetWalk(db, workspace.id);
				db.putWorkspace({ id: workspace.id, walked: 0 });
				await this.#walk({ ...workspace, cursor: changes.cursor });
				return changed;
			}
			this.report.entries += changes.entries.length;
			const texts: string[] = [];
			const lookups: string[] = [];
			for (const entry of changes.entries) {
				if (entry.id === workspace.id) {
					await this.#readTop(workspace);
					continue;
				}
				const held = db.node(entry.id);
				if (!held && entry.tree) lookups.push(entry.id);
				if (!held) continue;
				if (held.state !== 'live') {
					const page = held.kind === 'note' || held.kind === 'file';
					if (page && held.workspace === workspace.id) lookups.push(held.id);
					continue;
				}
				if (entry.tree) {
					if (held.kind === 'teamspace' || held.kind === 'private') {
						await this.#list(workspace.id, held.id, held.childrenVersion ?? undefined);
					} else {
						lookups.push(held.id);
					}
				}
				if (entry.text && held.kind === 'note' && entry.hash !== held.cloudHash)
					texts.push(held.id);
			}
			for (let at = 0; at < lookups.length; at += 100) {
				await this.lookUp(workspace.id, lookups.slice(at, at + 100));
			}
			// Anything with pages below it that hasn't been listed yet, including a teamspace that has
			// just appeared in the list of teamspaces: one joined, or restored after it was deleted. A
			// level can bring in others, so this goes on until none is left.
			const tried = new Set<string>();
			for (let from = -1; from < tried.size;) {
				from = tried.size;
				const nodes = db.nodes(workspace.id);
				const above = new Set(
					nodes.filter((node) => node.state === 'live').map((node) => node.parent)
				);
				for (const node of nodes) {
					const top = node.kind === 'teamspace' || node.kind === 'private';
					const holds = node.count > 0 || node.folder || above.has(node.id);
					if (
						node.state === 'live' &&
						(top || (node.kind === 'note' && holds)) &&
						node.childrenVersion === null &&
						!tried.has(node.id)
					) {
						tried.add(node.id);
						await this.#list(workspace.id, node.id);
					}
				}
			}
			if (!changes.more) this.progress?.lastPart();
			const took = await this.#fetchTexts([
				...texts,
				...db
					.nodes(workspace.id)
					.filter(
						(node) => node.kind === 'note' && node.state === 'live' && node.cloudHash === null
					)
					.map((node) => node.id)
			]);
			changed ||= took;
			await this.render(workspace.id);
			this.onFeed?.(workspace.id, changes.entries);
			cursor = changes.cursor;
			db.putWorkspace({ id: workspace.id, cursor, feedKey: changes.signalKey });
			if (!changes.more) {
				this.caughtUpHere.add(workspace.id);
				return changed;
			}
		}
		return changed;
	}

	async #fetchTexts(ids: string[]): Promise<boolean> {
		const { db } = this.deps;
		const queue = [...new Set(ids)];
		this.progress?.coming(queue);
		let changed = false;
		for (let at = 0; at < queue.length; at += 50) {
			const batch = queue.slice(at, at + 50);
			const answer = await this.must('syncTexts', { pageIds: batch });
			if (answer.access !== 'allowed') continue;
			const value = answer.value as {
				texts: {
					id: string;
					access: string;
					text?: string;
					hash?: string;
					retryAfterMs?: number;
				}[];
				more: string[];
			};
			for (const item of value.texts) {
				if (item.access === 'unavailable') throw new Trouble('syncTexts', item.retryAfterMs);
				if (item.access !== 'allowed') continue;
				const held = db.node(item.id)?.cloudText ?? null;
				if (held !== null && held !== item.text) changed = true;
				db.putNode({ id: item.id, cloudText: item.text!, cloudHash: item.hash! });
				this.report.texts++;
			}
			const again = new Set(value.more);
			this.progress?.came(batch.filter((id) => !again.has(id)));
			queue.push(...value.more);
			if (at + 50 < queue.length) await this.partDone?.();
		}
		return changed;
	}

	placedPaths(): Set<string> {
		const { db, config } = this.deps;
		const paths = new Set<string>();
		const rootBytes = utf8Length(config.root);
		for (const workspace of db.workspaces()) {
			if (!workspace.folder) continue;
			paths.add(nameKey(workspace.folder));
			for (const place of layoutWorkspace(
				db,
				workspace,
				rootBytes,
				this.deps.nameOf
			).placed.values()) {
				if (place.dir) paths.add(nameKey(place.dir));
				if (place.file) paths.add(nameKey(place.file));
			}
		}
		return paths;
	}

	async render(workspaceId: string): Promise<void> {
		const { db, disk, config } = this.deps;
		const workspace = db.workspace(workspaceId);
		if (!workspace?.folder || workspace.state !== 'live') return;
		// Another folder is in the place of this one, or it isn't there. The next look sorts that out
		// before anything in it is taken for this workspace's, and before a new one is made in its place.
		for (const own of ownFolders(db).filter((folder) => folder.workspace.id === workspaceId)) {
			if (await this.#isAnother(own.key, own.path)) return;
			if (db.get(own.key) !== null && !(await disk.stat(own.path))) return;
		}
		const rootBytes = utf8Length(config.root);
		const { placed, tooLong } = layoutWorkspace(db, workspace, rootBytes, this.deps.nameOf);
		for (const id of tooLong) {
			const node = db.node(id);
			if (node) {
				db.addNotice({
					kind: 'not-synced',
					page: id,
					parent: null,
					name: node.title,
					detail: JSON.stringify({ why: 'path-too-long' }),
					at: this.deps.now(),
					key: `too-long|${id}`
				});
			}
		}
		/** Folders the disk wouldn't move back. */
		const refused: string[] = [];
		const away: string[] = [];
		const isAway = (path: string | null) => {
			if (path === null) return false;
			const key = nameKey(path);
			return away.some((gone) => key === gone || key.startsWith(`${gone}/`));
		};
		const depths = new Map([...placed].map(([id, place]) => [id, depth(place)]));
		const ordered = [...placed.entries()].sort(([a], [b]) => depths.get(a)! - depths.get(b)!);
		// The Mac app's window can take a yes to a delete that the background sync then finds here.
		for (const id of agreedPages(db)) this.holding.add(id);
		for (const [id, place] of ordered) {
			const node = db.node(id)!;
			if (node.state !== 'live') continue;
			if (this.holding.has(id) || this.#isMovedAway(node, place)) continue;
			if (isAway(place.dir) || isAway(node.dirPath) || isAway(place.file)) continue;
			if (place.dir && node.dirPath && node.dirPath !== place.dir) {
				const moved = await this.#moveOrStay(node, node.dirPath, place.dir, refused);
				if (moved === 'later') {
					away.push(nameKey(node.dirPath), nameKey(place.dir));
					continue;
				}
				if (moved) {
					this.#movedPrefix(node.dirPath, place.dir);
					this.#folderIsBack(node);
					this.report.moved++;
				} else if (await this.#isBack(node, place.dir)) {
					// Someone put it back first.
					this.#movedPrefix(node.dirPath, place.dir);
					this.#folderIsBack(node);
				} else if (await this.#folderGone(node)) {
					away.push(nameKey(node.dirPath), nameKey(place.dir));
					continue;
				} else {
					await this.leaveBehind(node.dirPath);
					if (node.kind !== 'note') this.#keep(node.dirPath, 'not-uploaded', null);
				}
			}
			const now = db.node(id)!;
			const changed: Partial<NodeRow> = {};
			if (place.dir) {
				let stat = await disk.stat(place.dir);
				if (!stat?.dir && now.dirPath === place.dir && !this.#isMadeAgain(id)) {
					away.push(nameKey(place.dir));
					continue;
				}
				if (!stat?.dir || now.dirPath !== place.dir || stat.ino !== now.dirIno) {
					await disk.ensureDir(place.dir);
					stat = await disk.stat(place.dir);
				}
				if (stat?.dir) db.set(`${PUT_BACK}${id}`, null);
				if (now.dirPath !== place.dir) changed.dirPath = place.dir;
				if (now.dirIno !== (stat?.ino ?? null)) changed.dirIno = stat?.ino ?? null;
			} else if (now.dirPath) {
				await this.removeFolder(now.dirPath);
				changed.dirPath = null;
				changed.dirIno = null;
			}
			if (now.name !== place.name) changed.name = place.name;
			if (now.suffix !== place.suffix) changed.suffix = place.suffix;
			if (Object.keys(changed).length > 0) db.putNode({ id, ...changed });
		}
		const { pathOf, webLink, layoutKey } = this.#linksIn(placed);
		for (const [id, place] of placed) {
			const node = db.node(id)!;
			if (node.kind !== 'note' && node.kind !== 'file') continue;
			if (node.state !== 'live' || this.#isMovedAway(node, place)) continue;
			if (isAway(place.file) || isAway(node.filePath)) continue;
			if (node.filePath && node.filePath !== place.file) {
				if (place.file && (await this.#moveOrStay(node, node.filePath, place.file, refused))) {
					db.putNode({ id, filePath: place.file });
					this.report.moved++;
				} else if (place.file && (await this.#fileGone(node))) {
					continue;
				} else if (!place.file && !this.leased.has(id) && (await this.#unchanged(node))) {
					if (await disk.remove(node.filePath)) {
						db.putNode({ id, filePath: null, diskHash: null });
					}
				}
			}
			if (!place.file || node.stopped || this.holding.has(id) || this.leased.has(id)) continue;
			if (this.skipped.has(id)) continue;
			try {
				if (node.kind === 'note') {
					await this.#writeNote(db.node(id)!, place, pathOf, webLink, layoutKey);
				} else await this.#writeFile(db.node(id)!, place);
			} catch (error) {
				if (!(await this.skipsFailed?.(id, error))) throw error;
				this.skipped.add(id);
			}
		}
		await this.#tidyLeftBehind();
		// Folders just made are known by their number at once, so a move before the next look is seen.
		for (const own of ownFolders(db)) {
			if (own.workspace.id !== workspaceId || db.get(own.key) !== null) continue;
			const stat = await disk.stat(own.path);
			// One that is known as another's was dragged here, and the next look puts it back.
			const isAnothers = ownFolders(db).some(
				({ key }) => ownFolderSeen(db, key)?.ino === stat?.ino
			);
			if (stat?.dir && !isAnothers) seeOwnFolder(db, own, stat.ino);
		}
		this.onLayout?.();
	}

	/** How links are written, with every page in its place. */
	#linksIn(placed: ReadonlyMap<string, Placed>) {
		const { db, config } = this.deps;
		const pathOf = (id: string): string | null => {
			const place = placed.get(id);
			if (!place) return null;
			if (place.file) return place.file;
			const node = db.node(id);
			return place.dir && node?.kind === 'note' ? `${place.dir}.md` : place.dir;
		};
		const webLink = (id: string) => `${config.site.replace(/\/$/, '')}/p/${id}`;
		const layoutKey = sha256Hex(
			[...placed].map(([id, place]) => `${id}|${place.dir}|${place.file}\n`).join('')
		);
		return { pathOf, webLink, layoutKey };
	}

	/** Writes these pages' own text again at once, and nothing else. What can't be written now waits. */
	async writeAgain(ids: readonly string[]): Promise<void> {
		const { db, config } = this.deps;
		const nodes = ids.flatMap((id) => db.node(id) ?? []);
		for (const id of new Set(nodes.map((node) => node.workspace))) {
			const workspace = db.workspace(id);
			if (!workspace?.folder || workspace.state !== 'live') continue;
			const rootBytes = utf8Length(config.root);
			const { placed } = layoutWorkspace(db, workspace, rootBytes, this.deps.nameOf);
			const { pathOf, webLink, layoutKey } = this.#linksIn(placed);
			for (const node of nodes) {
				const place = placed.get(node.id);
				if (node.workspace !== id || !place?.file || place.file !== node.filePath) continue;
				await this.#writeNote(node, place, pathOf, webLink, layoutKey).catch(() => undefined);
			}
		}
	}

	/** Whether a folder that isn't there is to be made again, and not looked for. */
	#isMadeAgain(id: string): boolean {
		const mark = this.deps.db.get(`${PUT_BACK}${id}`);
		return mark !== null && mark !== SAME_FOLDER;
	}

	/** A folder found away from its place is back in it, with every folder in it. */
	#folderIsBack(node: NodeRow): void {
		const { db } = this.deps;
		if (db.get(`${PUT_BACK}${node.id}`) !== SAME_FOLDER) return;
		for (const { id } of [node, ...db.below(node.id)]) {
			if (db.get(`${PUT_BACK}${id}`) === SAME_FOLDER) db.set(`${PUT_BACK}${id}`, null);
		}
	}

	/** Whether a folder is no longer where it was last seen. The next look finds where it went. */
	async #folderGone(node: NodeRow): Promise<boolean> {
		if (!node.dirPath || this.#isMadeAgain(node.id)) return false;
		return !(await this.deps.disk.stat(node.dirPath))?.dir;
	}

	/** Whether the folder in this place is this page's own, and no longer where it was last seen. */
	async #isBack(node: NodeRow, place: string): Promise<boolean> {
		if (!node.dirPath || node.dirIno === null) return false;
		const there = await this.deps.disk.stat(place);
		if (!there?.dir || there.ino !== node.dirIno) return false;
		return (await this.deps.disk.stat(node.dirPath)) === null;
	}

	/** Moves a folder or file back where it was. False when the disk won't. */
	async moveBack(from: string, to: string): Promise<boolean> {
		const { disk } = this.deps;
		if ((await disk.stat(to)) !== null) return false;
		try {
			const above = to.split('/').slice(0, -1).join('/');
			if (above) await disk.ensureDir(above);
			return await this.#move(from, to);
		} catch {
			return false;
		}
	}

	async #fileGone(node: NodeRow): Promise<boolean> {
		if (!node.filePath || node.diskHash === REWRITE) return false;
		const stat = await this.deps.disk.stat(node.filePath);
		return !stat || stat.dir;
	}

	#isMovedAway(node: NodeRow, place: Placed): boolean {
		return [node.dirPath, node.filePath, place.dir, place.file].some(
			(path) => path !== null && this.movedAway?.(path) === true
		);
	}

	/** How many looks in a row the disk wouldn't move a teamspace's folder back, by its id. */
	readonly #refusals = new Map<string, number>();

	/**
	 * Moves a folder or file to its place. A teamspace's folder that is to go back, and that the disk
	 * won't move, waits for the next looks: until then it is still that teamspace's, where it is. If
	 * the disk keeps refusing, it stays, with anything in it that won't move by itself. Any other
	 * error ends the look, and the next one tries again.
	 */
	async #moveOrStay(
		node: NodeRow,
		from: string,
		to: string,
		refused: string[]
	): Promise<boolean | 'later'> {
		const above = (path: string) => nameKey(path.split('/').slice(0, -1).join('/'));
		const goesBack =
			(node.kind === 'teamspace' || node.kind === 'private') &&
			(this.deps.db.get(`${PUT_BACK}${node.id}`) === SAME_FOLDER || above(from) !== above(to));
		try {
			const moved = await this.#move(from, to);
			if (!moved && goesBack) {
				const { disk } = this.deps;
				// An editor with one of its notes open may say no for a moment.
				const isStill = (await disk.stat(from))?.dir === true && (await disk.stat(to)) === null;
				if (isStill) throw new Error('The folder was not moved.');
			}
			this.#refusals.delete(node.id);
			return moved;
		} catch (error) {
			if (goesBack) {
				const times = (this.#refusals.get(node.id) ?? 0) + 1;
				this.#refusals.set(node.id, times);
				if (times < REFUSED_LOOKS) return 'later';
				refused.push(`${from}/`);
			} else if (!refused.some((folder) => from.startsWith(folder))) throw error;
			this.deps.log('sync_folder_not_moved', {
				page: node.id,
				code: (error as { code?: string }).code ?? null
			});
			return false;
		}
	}

	/** Whether a folder waits for the disk to let it be moved back. */
	get waitsToMoveBack(): boolean {
		return [...this.#refusals].some(
			([id, times]) => times < REFUSED_LOOKS && this.deps.db.node(id)?.state === 'live'
		);
	}

	async #move(from: string, to: string): Promise<boolean> {
		const held = [...this.leased].some((id) => {
			const node = this.deps.db.node(id);
			const path = node?.filePath ?? '';
			return path === from || path.startsWith(`${from}/`);
		});
		if (held && this.openRename) {
			if (await this.openRename(from, to)) return true;
			return false;
		}
		return this.deps.disk.move(from, to);
	}

	async #writeNote(
		node: NodeRow,
		place: Placed,
		pathOf: (id: string) => string | null,
		webLink: (id: string) => string,
		layout: string
	): Promise<void> {
		const { db, disk } = this.deps;
		const file = place.file!;
		if (node.cloudText === null) return;
		const cloud = node.cloudText;
		let made: ReturnType<typeof toDisk> | null = null;
		const rendered = () => (made ??= toDisk(cloud, { from: file, pathOf, webLink }));
		const memo = this.#rendered.get(node.id);
		let hash: string;
		if (memo && memo.cloud === cloud && memo.file === file && memo.layout === layout) {
			hash = memo.hash;
		} else {
			hash = hashText(rendered().text);
			this.#rendered.set(node.id, { cloud, file, layout, hash });
		}
		const stat = await disk.stat(file);
		if (!stat && node.filePath === file && node.diskHash !== REWRITE) return;
		// It was gone and is there again. The next look reads it before anything is written over it.
		if (
			stat &&
			node.filePath === file &&
			node.diskHash === REWRITE &&
			db.get(CAME_BACK + node.id) !== null
		) {
			return;
		}
		const others = node.diskHash === REWRITE && node.ino === null;
		if (stat && node.filePath === file && !others) {
			if (hash === node.diskHash && stat.ino === node.ino && stat.size === node.size) {
				if (node.baseText !== node.cloudText) db.putNode({ id: node.id, baseText: node.cloudText });
				return;
			}
			// Moved away since, perhaps with an edit in it. The next look finds where it went.
			if (!(await this.#unchanged(node)) || !(await disk.stat(file))) return;
			if (hash === node.diskHash) {
				db.putNode({
					id: node.id,
					ino: stat.ino,
					size: stat.size,
					mtimeMs: stat.mtimeMs,
					baseText: node.cloudText
				});
				return;
			}
		} else if (stat) {
			const same =
				!stat.dir &&
				stat.size === utf8Length(rendered().text) &&
				hashText(await disk.read(file)) === hash;
			if (same) {
				db.putNode({
					id: node.id,
					filePath: file,
					baseText: node.cloudText ?? '',
					diskHash: hash,
					links: JSON.stringify(
						Object.fromEntries(rendered().links.map((link) => [link.href, link.id]))
					),
					ino: stat.ino,
					size: stat.size,
					mtimeMs: stat.mtimeMs
				});
				return;
			}
			if (!stat.dir && (others || db.get('adopting'))) {
				if (this.#waitsForEditor(node, file)) return;
				if (!(await this.#setAside(node, file, true))) return;
			} else if (!stat.dir && waitsHere(db, file, stat.ino)) {
				return;
			} else {
				this.#keep(file, 'not-uploaded', null);
				return;
			}
		}
		const over = stat && node.filePath === file && !others ? stat : null;
		if (this.#waitsForEditor(node, file)) return;
		const written = await disk.write(file, rendered().text, { over, fromCompound: true });
		if (!written) {
			this.deps.log('write_skipped_changed', { page: node.id });
			return;
		}
		db.putNode({
			id: node.id,
			filePath: file,
			baseText: node.cloudText ?? '',
			diskHash: hash,
			links: JSON.stringify(
				Object.fromEntries(rendered().links.map((link) => [link.href, link.id]))
			),
			ino: written.ino,
			size: written.size,
			mtimeMs: written.mtimeMs
		});
		// What is typed from here on is typed in the page's own text.
		if (node.diskHash === REWRITE) db.set(PUT_OVER + node.id, null);
		this.report.written++;
	}

	#waitsForEditor(node: NodeRow, file: string): boolean {
		if (!this.editorBusy?.(file)) {
			this.waitedForEditor.delete(file);
			return false;
		}
		if (!this.waitedForEditor.has(file)) this.deps.log('write_waits_for_editor', { page: node.id });
		this.waitedForEditor.add(file);
		return true;
	}

	async #setAside(node: NodeRow, file: string, different = false): Promise<boolean> {
		const { db, disk, now } = this.deps;
		const aside = await disk.setAside(file, now());
		if (!aside) return false;
		db.addNotice({
			kind: 'set-aside',
			page: node.id,
			parent: null,
			name: node.title,
			detail: JSON.stringify({ path: aside, ...(different ? { different: true } : {}) }),
			at: now(),
			key: `set-aside|${aside}`
		});
		return true;
	}

	#keepsChanging(node: NodeRow): boolean {
		const { db, now } = this.deps;
		const at = now();
		const gen = node.fileGen ?? 0;
		const key = `big-file:${node.id}`;
		for (const old of db.keys(`wait:${node.id}:`)) db.set(old, null);
		let heard: [number, number][] = [];
		try {
			const parsed: unknown = JSON.parse(db.get(key) ?? '[]');
			if (Array.isArray(parsed)) heard = parsed as [number, number][];
		} catch {
			heard = [];
		}
		heard = heard.filter(
			([copy, first]) => copy === gen || at - first < syncLimits.largeFileBusyWindowMs
		);
		let current = heard.find(([copy]) => copy === gen);
		if (!current) {
			current = [gen, at];
			heard.push(current);
			db.set(key, JSON.stringify(heard));
		}
		const recent = heard.filter(([, first]) => at - first < syncLimits.largeFileBusyWindowMs);
		return (
			recent.length >= syncLimits.largeFileBusyCopies &&
			at - current[1] < syncLimits.largeFileQuietMs
		);
	}

	async #writeFile(node: NodeRow, place: Placed): Promise<void> {
		const { db, disk, api } = this.deps;
		const file = place.file!;
		const want = `gen:${node.fileGen}`;
		if (node.diskHash !== REWRITE && node.filePath === file) {
			if (!(await disk.stat(file))) return;
			if (node.cloudHash === want) return;
		}
		if ((node.fileSize ?? 0) > syncLimits.largeFileBytes && this.#keepsChanging(node)) return;
		const stat = await disk.stat(file);
		if (stat?.dir) {
			this.#keep(file, 'not-uploaded', null);
			return;
		}
		if (stat && node.filePath !== file && waitsHere(db, file, stat.ino)) return;
		const untouched = async () =>
			node.diskHash === REWRITE
				? stat!.ino === node.ino && stat!.size === node.size && stat!.mtimeMs === node.mtimeMs
				: await this.#unchanged(node);
		const occupied = stat !== null && (node.filePath !== file || !(await untouched()));
		const refusedKey = `file-refused:${node.id}`;
		if (db.get(refusedKey) === String(node.fileGen)) return;
		const got = await api.file('GET', `/${node.id}`, {});
		if (!got.bytes) {
			const answer = got.answer;
			if (answer?.access === 'refused') {
				db.set(refusedKey, String(node.fileGen));
				return;
			}
			if (answer?.access === 'unavailable' && answer.reason === 'busy' && got.status !== 0) return;
			throw new Trouble(
				'files',
				answer?.access === 'unavailable' ? answer.retryAfterMs : undefined
			);
		}
		this.progress?.came([node.id]);
		if (this.movedAway?.(file)) return;
		if (occupied && stat) {
			const same = stat.size === got.bytes.length && sameBytes(await disk.read(file), got.bytes);
			if (same) {
				db.putNode({
					id: node.id,
					filePath: file,
					cloudHash: want,
					diskHash: hashText(got.bytes),
					ino: stat.ino,
					size: stat.size,
					mtimeMs: stat.mtimeMs
				});
				return;
			}
			if (!(await this.#setAside(node, file, node.filePath !== file))) return;
		}
		const over = stat && !occupied ? stat : null;
		let written = await disk.write(file, got.bytes, { downloaded: true, over });
		if (!written) {
			this.deps.log('write_skipped_changed', { page: node.id });
			if (!(await this.#setAside(node, file))) return;
			written = await disk.write(file, got.bytes, { downloaded: true, over: null });
			if (!written) return;
		}
		db.putNode({
			id: node.id,
			filePath: file,
			cloudHash: want,
			diskHash: hashText(got.bytes),
			ino: written.ino,
			size: written.size,
			mtimeMs: written.mtimeMs
		});
		this.report.written++;
	}

	noteSaved(id: string, text: string): void {
		this.deps.db.putNode({ id, cloudText: text, cloudHash: textHash(text) });
	}

	static key(path: string): string {
		return nameKey(path);
	}
}

const depth = (place: Placed): number => (place.dir ?? place.file ?? '').split('/').length;
