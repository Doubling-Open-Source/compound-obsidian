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
	DELETE_SENT,
	GOING,
	GOING_WORKSPACE,
	LEFT_BEHIND,
	LOST,
	LOST_WORKSPACE,
	PUT_BACK,
	type NodeRow,
	type NoticeRow,
	type SyncStore,
	type WorkspaceRow
} from './store.ts';
import { sha256Hex } from './hash.ts';
import { hashText, REWRITE, type SyncFolder } from './disk.ts';
import { layoutWorkspace, nameWorkspaces, type NameRule, type Placed } from './layout.ts';
import { waitsHere } from './create-key.ts';
import { sameBytes, utf8Length } from './bytes.ts';
import type { Progress } from './progress.ts';
import { joinedTeamspace, Losses, type LossWhy, type SettleReport } from './losses.ts';
import { Trouble } from './trouble.ts';

export { Trouble };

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
		if (answer.access === 'unavailable') throw new Trouble(name, answer.retryAfterMs);
		return answer;
	}

	readonly #listing = new Set<string>();

	async refreshWorkspaces(): Promise<WorkspaceRow[]> {
		const { db, now } = this.deps;
		const answer = await this.deps.api.call('me', {});
		if (answer.access !== 'allowed') this.caughtUpHere.clear();
		if (answer.access === 'unavailable') throw new Trouble('me', answer.retryAfterMs);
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
		for (const workspace of named) {
			const name = names.get(workspace.id)!;
			if (workspace.folder && workspace.folder !== name) {
				if (await this.deps.disk.move(workspace.folder, name))
					this.#movedPrefix(workspace.folder, name);
			}
			db.putWorkspace({ id: workspace.id, folder: name });
			if (workspace.state === 'live' && !this.movedAway?.(name)) {
				await this.deps.disk.ensureDir(name);
			}
		}
		return db.workspaces().filter((workspace) => workspace.state === 'live');
	}

	#workspaceBack(id: string): void {
		const { db } = this.deps;
		this.deps.log('sync_workspace_back', { workspace: id });
		db.putWorkspace({ id, walked: 0, cursor: null });
		db.set(`sidebar:${id}`, null);
		for (const prefix of [LOST_WORKSPACE, BRAKE, GOING_WORKSPACE]) db.set(prefix + id, null);
		for (const node of db.nodes(id)) {
			db.putNode({ id: node.id, state: 'live', childrenVersion: null });
			this.#clearLoss(node.id);
		}
	}

	#movedPrefix(from: string, to: string): void {
		const { db } = this.deps;
		db.moveLocalUnder(from, to);
		const swap = (path: string | null) =>
			path && (path === from || path.startsWith(`${from}/`)) ? to + path.slice(from.length) : path;
		for (const node of db.nodes()) {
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
		const start = await this.must('syncChanges', { workspaceId: workspace.id });
		if (start.access !== 'allowed') this.#refused(workspace, 'syncChanges', start.reason);
		const feed = start.value as { cursor: number; signalKey: string | null };
		await this.#readTop(workspace);
		const levels = db
			.nodes(workspace.id)
			.filter(
				(node) =>
					node.state === 'live' &&
					(node.kind === 'teamspace' || node.kind === 'private' || node.count > 0 || node.folder)
			);
		const queue = levels.map((node) => node.id);
		const listed = new Set<string>();
		for (let at = 0; at < queue.length; at++) {
			const id = queue[at]!;
			if (listed.has(id)) continue;
			listed.add(id);
			await this.#list(workspace.id, id, db.node(id)?.childrenVersion ?? undefined);
			for (const child of db.children(id)) {
				if (child.state === 'live' && (child.count > 0 || child.folder)) queue.push(child.id);
			}
		}
		this.progress?.lastPart();
		await this.#fetchTexts(
			db
				.nodes(workspace.id)
				.filter((node) => node.kind === 'note' && node.state === 'live' && node.cloudHash === null)
				.map((node) => node.id)
		);
		await this.render(workspace.id);
		db.putWorkspace({ id: workspace.id, cursor: feed.cursor, walked: 1, feedKey: feed.signalKey });
		this.caughtUpHere.add(workspace.id);
		this.report.walked++;
		this.onWorkspace?.(workspace.id);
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
		const queue = [id];
		for (let at = 0; at < queue.length; at++) {
			for (const row of await this.#list(workspace, queue[at]!)) {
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
		const seen = new Set(rows.map((row) => row.id));
		const left = db
			.children(parentId)
			.filter((node) => !seen.has(node.id) && node.state === 'live')
			.map((node) => node.id);
		const stored = rows.map((row) => this.#putRow(workspace, parentId, row));
		db.putNode({ id: parentId, childrenVersion: version });
		if (left.length) {
			for (let at = 0; at < left.length; at += 100) {
				await this.lookUp(workspace, left.slice(at, at + 100));
			}
		}
		return stored;
	}

	#putRow(workspace: string, parent: string | null, row: SyncNode, shared = false): NodeRow {
		const held = this.deps.db.node(row.id);
		if (held && held.state !== 'live') this.#clearLoss(row.id);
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
		if (state.node.count > 0 || state.node.folder) {
			await this.#readBack(workspace, state.id);
		}
		return true;
	}

	lost(id: string, why: LossWhy): void {
		const { db, now } = this.deps;
		const node = db.node(id);
		if (!node) return;
		this.deps.log('sync_access_lost_sign', { page: id, why });
		for (const item of [node, ...db.below(id)]) {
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
	}

	async placeBack(workspace: string, id: string): Promise<void> {
		await this.#placeBack(workspace, id);
	}

	async removeFolder(path: string): Promise<void> {
		if (!(await this.deps.disk.remove(path))) await this.leaveBehind(path);
	}

	async leaveBehind(path: string): Promise<void> {
		const stat = await this.deps.disk.stat(path);
		if (stat?.dir) this.deps.db.set(`${LEFT_BEHIND}${stat.ino}`, path);
	}

	pathsMoved(from: string, to: string): void {
		this.#movedPrefix(from, to);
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
		if (!node.filePath || node.diskHash === REWRITE) return true;
		const stat = await this.deps.disk.stat(node.filePath);
		if (!stat) return true;
		if (stat.ino === node.ino && stat.size === node.size && stat.mtimeMs === node.mtimeMs) {
			return true;
		}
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
			// just appeared in the list of teamspaces: one joined, or restored after it was deleted.
			for (const node of db.nodes(workspace.id)) {
				const top = node.kind === 'teamspace' || node.kind === 'private';
				if (
					node.state === 'live' &&
					(top || (node.kind === 'note' && (node.count > 0 || node.folder))) &&
					node.childrenVersion === null
				) {
					await this.#list(workspace.id, node.id);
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
		const away: string[] = [];
		const isAway = (path: string | null) => {
			if (path === null) return false;
			const key = nameKey(path);
			return away.some((gone) => key === gone || key.startsWith(`${gone}/`));
		};
		const depths = new Map([...placed].map(([id, place]) => [id, depth(place)]));
		const ordered = [...placed.entries()].sort(([a], [b]) => depths.get(a)! - depths.get(b)!);
		for (const [id, place] of ordered) {
			const node = db.node(id)!;
			if (node.state !== 'live') continue;
			if (this.holding.has(id) || this.#isMovedAway(node, place)) continue;
			if (isAway(place.dir) || isAway(node.dirPath) || isAway(place.file)) continue;
			if (place.dir && node.dirPath && node.dirPath !== place.dir) {
				if (await this.#move(node.dirPath, place.dir)) {
					this.#movedPrefix(node.dirPath, place.dir);
					this.report.moved++;
				} else if (await this.#folderGone(node)) {
					away.push(nameKey(node.dirPath), nameKey(place.dir));
					continue;
				} else {
					await this.leaveBehind(node.dirPath);
				}
			}
			const now = db.node(id)!;
			const changed: Partial<NodeRow> = {};
			if (place.dir) {
				let stat = await disk.stat(place.dir);
				if (!stat?.dir && now.dirPath === place.dir && db.get(`${PUT_BACK}${id}`) === null) {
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
		for (const [id, place] of placed) {
			const node = db.node(id)!;
			if (node.kind !== 'note' && node.kind !== 'file') continue;
			if (node.state !== 'live' || this.#isMovedAway(node, place)) continue;
			if (isAway(place.file) || isAway(node.filePath)) continue;
			if (node.filePath && node.filePath !== place.file) {
				if (place.file && (await this.#move(node.filePath, place.file))) {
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
		this.onLayout?.();
	}

	async #folderGone(node: NodeRow): Promise<boolean> {
		if (!node.dirPath || this.deps.db.get(`${PUT_BACK}${node.id}`) !== null) return false;
		return !(await this.deps.disk.stat(node.dirPath))?.dir;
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
		const others = node.diskHash === REWRITE && node.ino === null;
		if (stat && node.filePath === file && !others) {
			if (hash === node.diskHash && stat.ino === node.ino && stat.size === node.size) {
				if (node.baseText !== node.cloudText) db.putNode({ id: node.id, baseText: node.cloudText });
				return;
			}
			if (!(await this.#unchanged(node))) return;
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
