// Pages the person lost access to go to the trash, or to "Kept by Compound" if they have unsent edits.
import {
	syncLimits,
	type NoticeGroup,
	type SyncPageState,
	type TreeNode
} from '@compound/client-contract';
import { baseName, dirName, joinPath, nameKey, splitExtension } from '@compound/text/safe-paths';
import type { Engine } from './engine.ts';
import { hashText, KEPT_FOLDER, REWRITE } from './disk.ts';
import { GONE, SHARED } from './layout.ts';
import type { RemovedDetail } from './lines.ts';
import {
	BRAKE,
	CAME_BACK,
	DELETE_SENT,
	DELETE_YES,
	GOING,
	GOING_WORKSPACE,
	OWN_FOLDER,
	LOST,
	LOST_WORKSPACE,
	MOVED_OUT,
	PUT_BACK,
	REMOVED,
	UNSENT_IN_FILE,
	UNSENT_TEXT,
	forgetWalk,
	unsentKey,
	type NodeRow,
	type WorkspaceRow
} from './store.ts';
import { holdMoved, rememberText } from './copies.ts';
import { StopsSync, Trouble } from './trouble.ts';

export type LossWhy = 'refused' | 'trash' | 'not-kept' | 'below';

export interface SettleReport {
	/** The folder was looked at on the way, so what that look left waiting needs another. */
	looked?: boolean;
	more: boolean;
	nextAt: number | null;
}

interface LostMark {
	at: number;
	why: LossWhy;
	braked?: boolean;
	/** Kept from a removal that had begun, while access is asked about again. */
	file?: FileGone;
}

interface GoingMark {
	why: 'refused' | 'trash';
	braked?: boolean;
	at?: number;
	/** What became of the page's file, once it is off its place, for when the rest is tried again. */
	file?: FileGone;
}

interface FileGone {
	/** Where the file, or text that never reached it, is kept. */
	path: string | null;
	edits: boolean;
	trashed: boolean;
	/** Whether text that never reached the file has been looked for. */
	isTextKept: boolean;
}

interface Brake {
	until: number;
	workspace: boolean;
}

interface Round {
	group: NoticeGroup;
	/** Pages whose file went to the Trash. */
	trashed?: number;
	kept: number;
	keptEdits?: number;
	keptFolders: number;
	keptPath: string | null;
	title: string | null;
	/** The first page that went, for when the page above it didn't go after all. */
	first?: string;
	/** The person was no longer in the workspace. */
	whole?: boolean;
	paths: string[];
}

const PAGE_KEYS = [
	CAME_BACK,
	DELETE_SENT,
	DELETE_YES,
	LOST,
	GOING,
	MOVED_OUT,
	PUT_BACK,
	'deleteDue:',
	'file-refused:',
	'big-file:',
	unsentKey(''),
	UNSENT_IN_FILE,
	UNSENT_TEXT,
	'heldText:',
	'unsentWriting:'
];

function parsed<T>(value: string | null): T | null {
	if (value === null) return null;
	try {
		return JSON.parse(value) as T;
	} catch {
		return null;
	}
}

export function dayOf(at: number): string {
	const date = new Date(at);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function inside(path: string, folder: string): boolean {
	const key = nameKey(path);
	const dir = nameKey(folder);
	return key === dir || key.startsWith(`${dir}/`);
}

/** The key of the notice that a workspace's folder is about to go. */
export const leavingKey = (workspace: string): string => `leaving|${workspace}`;

export const joinedTeamspace = (node: TreeNode): boolean =>
	node.teamspace?.type === 'default' || node.teamspace?.canLeave === true;

export class Losses {
	readonly #engine: Engine;
	readonly #waitLogged = new Set<string>();
	#retryAt: number | null = null;
	/** When to try again to remove each page that the disk refused, by its id. */
	readonly #lockedUntil = new Map<string, number>();
	readonly #oldDone = new Set<string>();
	#oldRetryAt: number | null = null;
	#oldGoneTold = false;

	constructor(engine: Engine) {
		this.#engine = engine;
	}

	get #deps() {
		return this.#engine.deps;
	}

	async settle(): Promise<SettleReport> {
		if (!this.#engine.caughtUp) return { more: false, nextAt: this.nextAt() };
		this.#retryAt = null;
		this.#looked = false;
		this.#isBlind = false;
		try {
			await this.#checkWorkspaces();
			await this.#checkPages();
			await this.#oldCopies();
			const more = await this.#removePart();
			// What is left waits for something else, such as a page still inside it.
			if (!more && this.#underWay().length > 0) this.#tryAgainIn(syncLimits.removalBrakeMs);
			return { more, nextAt: this.nextAt(), ...(this.#looked ? { looked: true } : {}) };
		} catch (error) {
			this.#tryAgainIn(syncLimits.lossCheckMs);
			throw error;
		}
	}

	#looked = false;
	/** Since when each look before a removal has failed, and when the last one did. */
	#lookFails: { since: number; last: number } | null = null;
	/** The removal goes on without a look, so what is in a folder now isn't known. */
	#isBlind = false;

	/**
	 * Looks at the folder once before anything is removed. When looks go on failing for other
	 * reasons, as when one new file can't go up, the removal goes on without: what it removes is
	 * remembered, so a copy is still known at the next look that works. Folders that hold anything
	 * else then stay until such a look, as a live page may have been moved into one.
	 */
	async #lookFirst(): Promise<void> {
		if (this.#looked) return;
		const { now, log } = this.#deps;
		try {
			await this.#engine.lookFirst?.();
			this.#lookFails = null;
		} catch (error) {
			if (error instanceof StopsSync && !(error instanceof Trouble)) throw error;
			const before = this.#lookFails;
			// Failures from long ago were about something else that went.
			const goesOn = before !== null && now() - before.last <= 2 * syncLimits.removalBrakeMs;
			this.#lookFails = { since: goesOn ? before.since : now(), last: now() };
			if (now() - this.#lookFails.since < syncLimits.removalBrakeMs) throw error;
			this.#isBlind = true;
			log('sync_removal_without_look', { error: String(error) });
		}
		this.#looked = true;
	}

	/** Whether something in a workspace could go now, so that a look is worth its time. */
	#canGo(id: string, whole: boolean): boolean {
		const { db, now } = this.#deps;
		const going = this.#going(id);
		if (going.length === 0) return whole;
		return going.some(
			({ node }) =>
				!this.#held(node) &&
				(this.#lockedUntil.get(node.id) ?? 0) <= now() &&
				db.children(node.id).length === 0
		);
	}

	/**
	 * What the person moved out of the workspace's folder is no longer the page's file. It stays where
	 * they put it, and isn't uploaded unasked.
	 */
	async #letGo(workspace: WorkspaceRow): Promise<void> {
		const { db, disk, now } = this.#deps;
		const { folder } = workspace;
		if (!folder) return;
		const parts = this.#going(workspace.id)
			.flatMap(({ node }) => [
				{ node, path: node.dirPath, dir: true },
				{ node, path: node.filePath, dir: false }
			])
			.flatMap((part) => (part.path === null ? [] : [{ ...part, path: part.path }]))
			// A workspace that was renamed can leave them in its old folder, which nobody moved.
			.filter(({ path }) => !inside(path, folder))
			.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
		const tops: string[] = [];
		for (const { node, path, dir } of parts) {
			const isInMoved = tops.some((top) => inside(path, top));
			if (!isInMoved && db.get(MOVED_OUT + node.id) === null) continue;
			const stat = await disk.stat(path);
			if (stat?.dir !== dir) continue;
			db.inTransaction(() => {
				if (!isInMoved) holdMoved(db, node, stat, path);
				if (dir) db.putNode({ id: node.id, dirPath: null });
				else {
					rememberText(db, node, now());
					db.putNode({ id: node.id, filePath: null });
				}
			});
			if (dir) tops.push(path);
		}
	}

	#tryAgainIn(ms: number): void {
		this.#retryAt = Math.min(this.#retryAt ?? Infinity, this.#deps.now() + ms);
	}

	nextAt(): number | null {
		const { db } = this.#deps;
		const times: number[] = this.#retryAt === null ? [] : [this.#retryAt];
		for (const [key, value] of db.entries(LOST)) {
			const mark = parsed<LostMark>(value);
			if (!mark) continue;
			const id = key.slice(LOST.length);
			const node = db.node(id);
			if (node && db.workspace(node.workspace)?.state !== 'live') continue;
			times.push(this.#ownDelete(id, mark) ? mark.at : mark.at + syncLimits.lossCheckMs);
		}
		if (this.#oldPending().length > 0) times.push(this.#oldRetryAt ?? this.#deps.now());
		for (const [, value] of db.entries(LOST_WORKSPACE)) {
			times.push(Number(value) + syncLimits.lossCheckMs);
		}
		for (const [, value] of db.entries(BRAKE)) {
			const brake = parsed<Brake>(value);
			if (brake) times.push(brake.until);
		}
		// A removal that was stopped halfway, as by a restart, goes on.
		if (this.#retryAt === null) times.push(...this.#underWay());
		return times.length ? Math.min(...times) : null;
	}

	/** When to go on with each removal that has begun and waits for nothing. */
	#underWay(): number[] {
		const { db } = this.#deps;
		const times: number[] = [];
		for (const [key, at] of db.entries(GOING_WORKSPACE)) {
			const id = key.slice(GOING_WORKSPACE.length);
			if (db.workspace(id) && db.get(BRAKE + id) === null) times.push(Number(at));
		}
		for (const [key, value] of db.entries(GOING)) {
			const id = db.node(key.slice(GOING.length))?.workspace;
			if (!id || db.workspace(id)?.state !== 'live' || db.get(BRAKE + id) !== null) continue;
			times.push(parsed<GoingMark>(value)?.at ?? 0);
		}
		return times;
	}

	#ownDelete(id: string, mark: LostMark): boolean {
		return mark.why === 'trash' && this.#deps.db.get(DELETE_SENT + id) !== null;
	}

	async #listed(): Promise<Set<string>> {
		const answer = await this.#deps.api.call('me', {});
		if (answer.access === 'unavailable') throw new Trouble('me', answer.retryAfterMs);
		if (answer.access === 'refused') throw new Trouble('me');
		return new Set(answer.value.workspaces.map((workspace) => workspace.id));
	}

	#brake(workspace: string, whole: boolean, files: number): void {
		const { db, now, log } = this.#deps;
		const brake: Brake = { until: now() + syncLimits.removalBrakeMs, workspace: whole };
		db.set(BRAKE + workspace, JSON.stringify(brake));
		log('sync_removal_waits', { workspace, whole, files });
	}

	#going(workspace: string): { node: NodeRow; mark: GoingMark }[] {
		const { db } = this.#deps;
		const found: { node: NodeRow; mark: GoingMark }[] = [];
		for (const [key, value] of db.entries(GOING)) {
			const node = db.node(key.slice(GOING.length));
			if (node?.workspace !== workspace) continue;
			found.push({ node, mark: parsed<GoingMark>(value) ?? { why: 'refused' } });
		}
		return found;
	}

	async #checkWorkspaces(): Promise<void> {
		const { db, now } = this.#deps;
		const due = db
			.entries(LOST_WORKSPACE)
			.filter(([, at]) => now() - Number(at) >= syncLimits.lossCheckMs)
			.map(([key]) => key.slice(LOST_WORKSPACE.length));
		const waited = db
			.entries(BRAKE)
			.map(([key, value]) => ({ id: key.slice(BRAKE.length), brake: parsed<Brake>(value) }))
			.filter(({ brake }) => (brake?.until ?? 0) <= now());
		if (due.length === 0 && waited.length === 0) return;
		const listed = await this.#listed();
		for (const id of due) {
			db.set(LOST_WORKSPACE + id, null);
			if (listed.has(id) || !db.workspace(id)?.folder) continue;
			this.#brake(id, true, db.nodes(id).filter((node) => node.filePath).length);
			this.#addRemoved(db.workspace(id)!, leavingKey(id), { leaving: true });
		}
		// Every page is marked in one go. One left out would hold the folder for good.
		for (const { id, brake } of waited) {
			db.inTransaction(() => {
				db.set(BRAKE + id, null);
				if (listed.has(id)) {
					db.closeNotice(leavingKey(id));
					for (const { node, mark } of this.#going(id)) {
						db.set(GOING + node.id, JSON.stringify({ ...mark, braked: true }));
					}
					return;
				}
				if (!brake?.workspace) return;
				db.set(GOING_WORKSPACE + id, String(now()));
				for (const node of db.nodes(id)) {
					const before =
						parsed<GoingMark>(db.get(GOING + node.id)) ?? parsed<LostMark>(db.get(LOST + node.id));
					db.set(LOST + node.id, null);
					const mark: GoingMark = {
						why: 'refused',
						braked: true,
						at: now(),
						...(before?.file ? { file: before.file } : {})
					};
					db.set(GOING + node.id, JSON.stringify(mark));
				}
			});
		}
	}

	async #checkPages(): Promise<void> {
		const { db, now } = this.#deps;
		const due = new Map<string, NodeRow[]>();
		const marks = new Map<string, LostMark>();
		for (const [key, value] of db.entries(LOST)) {
			const node = db.node(key.slice(LOST.length));
			if (!node) {
				db.set(key, null);
				continue;
			}
			const mark = parsed<LostMark>(value) ?? { at: 0, why: 'refused' };
			marks.set(node.id, mark);
			if (!this.#ownDelete(node.id, mark) && now() - mark.at < syncLimits.lossCheckMs) continue;
			if (db.workspace(node.workspace)?.state !== 'live') continue;
			const list = due.get(node.workspace);
			if (list) list.push(node);
			else due.set(node.workspace, [node]);
		}
		for (const [workspace, nodes] of due) await this.#checkIn(workspace, nodes, marks);
	}

	async #checkIn(workspace: string, nodes: NodeRow[], marks: Map<string, LostMark>): Promise<void> {
		const engine = this.#engine;
		const { db, log, now } = this.#deps;
		const sure = new Map<string, GoingMark['why']>();
		let back = false;
		const later = (id: string) => {
			const mark: LostMark = { ...(marks.get(id) ?? { why: 'refused' }), at: now() };
			db.set(LOST + id, JSON.stringify(mark));
		};
		const places = nodes.filter((node) => node.kind === 'teamspace' || node.kind === 'private');
		if (places.length) {
			const answer = await engine.must('sidebar', { workspaceId: workspace });
			if (answer.access !== 'allowed') {
				if (answer.reason !== 'no-access') throw new Trouble('sidebar');
				for (const node of nodes) later(node.id);
				return;
			}
			const sidebar = answer.value as {
				teamspaces: TreeNode[] | null;
				privateSpaceId: string | null;
			};
			for (const node of places) {
				const listed =
					node.kind === 'private'
						? sidebar.privateSpaceId === node.id
						: (sidebar.teamspaces ?? []).some(
								(teamspace) => teamspace.id === node.id && joinedTeamspace(teamspace)
							);
				if (!listed) {
					sure.set(node.id, 'refused');
					continue;
				}
				await engine.placeBack(workspace, node.id);
				back = true;
			}
		}
		const pages = nodes.filter((node) => node.kind === 'note' || node.kind === 'file');
		const states = new Map<string, SyncPageState>();
		for (let at = 0; at < pages.length; at += 100) {
			const ids = pages.slice(at, at + 100).map((node) => node.id);
			const answer = await engine.must('syncPages', { pageIds: ids });
			if (answer.access !== 'allowed') throw new Trouble('syncPages');
			for (const state of (answer.value as { pages: SyncPageState[] }).pages) {
				if (state.access === 'unavailable') throw new Trouble('syncPages', state.retryAfterMs);
				states.set(state.id, state);
			}
		}
		const depth = this.#depthOf();
		for (const node of [...pages].sort((a, b) => depth(a.id) - depth(b.id))) {
			const state = states.get(node.id);
			if (!state || state.access === 'unavailable') {
				later(node.id);
				continue;
			}
			if (state.access !== 'allowed') {
				sure.set(node.id, state.access);
				continue;
			}
			if (state.workspaceId !== workspace) {
				sure.set(node.id, 'refused');
				continue;
			}
			const parent = state.parentId === null ? null : db.node(state.parentId);
			if (state.parentId !== null && !parent) {
				sure.set(node.id, 'refused');
				continue;
			}
			if (parent && parent.state !== 'live') {
				const above = parsed<LostMark>(db.get(LOST + parent.id));
				if (above && !sure.has(parent.id)) {
					db.set(LOST + node.id, JSON.stringify({ ...marks.get(node.id), at: above.at }));
					continue;
				}
				await engine.placeFound(workspace, { ...state, parentId: null });
				back = true;
				continue;
			}
			await engine.placeFound(workspace, state);
			back = true;
		}
		for (const [id, why] of sure) {
			db.set(LOST + id, null);
			const mark: GoingMark = {
				why,
				at: now(),
				...(marks.get(id)?.braked ? { braked: true } : {}),
				...(marks.get(id)?.file ? { file: marks.get(id)!.file } : {})
			};
			db.set(GOING + id, JSON.stringify(mark));
		}
		if (sure.size) log('sync_access_lost', { workspace, pages: sure.size });
		if (back) {
			await engine.fetchMissing(workspace);
			await engine.render(workspace);
		}
		const waiting = this.#going(workspace).filter(({ mark }) => !mark.braked);
		const files = waiting.filter(({ node }) => node.filePath).length;
		if (files > syncLimits.removalBrakeFiles && db.get(BRAKE + workspace) === null) {
			this.#brake(workspace, false, files);
		}
	}

	async #askAgain(workspace: string, going: { node: NodeRow; mark: GoingMark }[]): Promise<void> {
		const { db } = this.#deps;
		const marks = new Map<string, LostMark>();
		for (const { node, mark } of going) {
			const lost: LostMark = {
				at: mark.at ?? 0,
				why: mark.why,
				...(mark.braked ? { braked: true } : {}),
				...(mark.file ? { file: mark.file } : {})
			};
			db.set(GOING + node.id, null);
			db.set(LOST + node.id, JSON.stringify(lost));
			marks.set(node.id, lost);
		}
		await this.#checkIn(
			workspace,
			going.map(({ node }) => node),
			marks
		);
	}

	async #stillOut(workspace: WorkspaceRow): Promise<boolean> {
		const { db, now } = this.#deps;
		const read = Number(db.get(GOING_WORKSPACE + workspace.id) ?? 0);
		if (now() - read < syncLimits.lossCheckMs) return true;
		if (this.#going(workspace.id).every(({ node }) => this.#held(node))) return true;
		await this.#engine.refreshWorkspaces();
		if (db.workspace(workspace.id)?.state === 'live') return false;
		db.set(GOING_WORKSPACE + workspace.id, String(now()));
		return true;
	}

	#held(node: NodeRow): boolean {
		const engine = this.#engine;
		return (
			engine.leased.has(node.id) ||
			(node.filePath !== null && engine.isOpen?.(node.filePath) === true)
		);
	}

	#depthOf(): (id: string) => number {
		const { db } = this.#deps;
		const memo = new Map<string, number>();
		const depth = (id: string, guard = 0): number => {
			const known = memo.get(id);
			if (known !== undefined) return known;
			const parent = db.node(id)?.parent ?? null;
			const value = parent === null || guard > 1_000 ? 0 : 1 + depth(parent, guard + 1);
			memo.set(id, value);
			return value;
		};
		return depth;
	}

	async #oldCopies(): Promise<void> {
		const { now } = this.#deps;
		if (this.#oldRetryAt !== null && now() < this.#oldRetryAt) return;
		this.#oldRetryAt = null;
		const pending = this.#oldPending();
		for (const workspace of pending) {
			const done = await this.#unlessLocked(workspace.id, () => this.#oldCopiesOf(workspace));
			if (done === true) this.#oldDone.add(workspace.id);
			else this.#oldRetryAt = now() + syncLimits.removalBrakeMs;
		}
		if (pending.length > 0 && !this.#oldGoneTold) await this.#oldGone();
	}

	/** Whether nothing is left to do for the copies in one workspace's folder. */
	async #oldCopiesOf(workspace: WorkspaceRow): Promise<boolean> {
		const engine = this.#engine;
		const { db, disk } = this.#deps;
		const id = workspace.id;
		const folder = joinPath(workspace.folder!, GONE);
		const inOld = (node: NodeRow) =>
			[node.filePath, node.dirPath].some((path) => path !== null && inside(path, folder));
		const unmarked = (node: NodeRow) =>
			node.state !== 'live' && db.get(LOST + node.id) === null && db.get(GOING + node.id) === null;
		const old = db.nodes(id).filter(unmarked);
		const stat = await disk.stat(folder);
		if (old.length === 0 && !stat?.dir) return true;
		const pages = old.filter((node) => node.kind === 'note' || node.kind === 'file');
		let back = false;
		for (let at = 0; at < pages.length; at += 100) {
			const ids = pages.slice(at, at + 100).map((node) => node.id);
			const answer = await engine.must('syncPages', { pageIds: ids });
			if (answer.access !== 'allowed') throw new Trouble('syncPages');
			for (const state of (answer.value as { pages: SyncPageState[] }).pages) {
				if (state.access === 'unavailable') throw new Trouble('syncPages', state.retryAfterMs);
				if (state.access !== 'allowed' || state.workspaceId !== id) continue;
				if (await engine.placeFound(id, state)) back = true;
			}
		}
		for (const node of old) {
			const now = db.node(node.id);
			if (now && unmarked(now) && !inOld(now)) engine.lost(now.id, 'refused');
		}
		if (back) {
			await engine.fetchMissing(id);
			await engine.render(id);
		}
		let to: string | null = null;
		if ((await disk.stat(folder))?.dir && !(await disk.remove(folder))) {
			to = await this.#keptPlace(folder, true, true);
			if (!to || !(await disk.move(folder, to))) return false;
			this.#forgetLocalUnder(folder);
			this.#deps.log('sync_old_copies_kept', { workspace: id });
			this.#addRemoved(workspace, `old-copies|${id}`, { oldCopies: true, keptPath: to });
		}
		let isAllKept = true;
		for (const node of db.nodes(id)) {
			if (!unmarked(node) || !inOld(node)) continue;
			const moved = to && node.filePath ? to + node.filePath.slice(folder.length) : null;
			if ((await this.#keepUnsentText(node, moved)) === 'failed') isAllKept = false;
			else this.#forgetRow(node.id);
		}
		await this.#removeEmptyShared(workspace);
		return isAllKept;
	}

	#oldPending(): WorkspaceRow[] {
		const engine = this.#engine;
		if (!engine.caughtUp) return [];
		const { db } = this.#deps;
		return [...engine.caughtUpHere]
			.filter((id) => !this.#oldDone.has(id))
			.map((id) => db.workspace(id))
			.filter(
				(workspace): workspace is WorkspaceRow =>
					workspace !== null && workspace.folder !== null && workspace.state === 'live'
			);
	}

	async #oldGone(): Promise<void> {
		const { db, disk } = this.#deps;
		for (const workspace of db.workspaces()) {
			if (!workspace.folder || workspace.state !== 'live') continue;
			if ((await disk.stat(joinPath(workspace.folder, GONE)))?.dir) return;
		}
		this.#oldGoneTold = true;
		await this.#engine.onOldCopiesGone?.();
	}

	/** Takes away the folder for pages shared on their own, once there are none. */
	async #removeEmptyShared(workspace: WorkspaceRow): Promise<void> {
		const { db } = this.#deps;
		const isUsed = db.nodes(workspace.id).some((node) => node.shared && node.state === 'live');
		const shared = workspace.folder && !isUsed ? joinPath(workspace.folder, SHARED) : null;
		if (!shared) return;
		const isGone = await this.#unlessLocked(workspace.id, () => this.#removeFolder(shared));
		if (isGone === true) db.set(`${OWN_FOLDER}${workspace.id}/${SHARED}`, null);
	}

	/** Removes a folder once nothing is left in it. A file or link of that name is the person's own. */
	async #removeFolder(path: string): Promise<boolean> {
		const { disk } = this.#deps;
		return (await disk.stat(path))?.dir === true && disk.remove(path);
	}

	/** Adds a notice about a workspace's folder that isn't about pages one by one. */
	#addRemoved(workspace: WorkspaceRow, key: string, detail: Partial<RemovedDetail>): void {
		const { db, now } = this.#deps;
		const notice = db.addNotice({
			kind: 'removed',
			page: null,
			parent: null,
			name: null,
			detail: JSON.stringify({ workspace: workspace.name, ...detail }),
			at: now(),
			key
		});
		this.#engine.onRemoved?.(notice);
	}

	async #removePart(): Promise<boolean> {
		const engine = this.#engine;
		const { db } = this.#deps;
		let budget = syncLimits.removalPartFiles;
		let more = false;
		const workspaces = new Set<string>();
		for (const [key] of db.entries(GOING)) {
			const node = db.node(key.slice(GOING.length));
			if (node) workspaces.add(node.workspace);
			else db.set(key, null);
		}
		for (const [key] of db.entries(GOING_WORKSPACE)) {
			workspaces.add(key.slice(GOING_WORKSPACE.length));
		}
		if (workspaces.size === 0) this.#lookFails = null;
		for (const id of workspaces) {
			let workspace = db.workspace(id);
			if (!workspace) continue;
			const whole = db.get(GOING_WORKSPACE + id) !== null;
			if ((!whole && workspace.state !== 'live') || db.get(BRAKE + id) !== null) continue;
			if (budget <= 0) {
				more = true;
				break;
			}
			// Before access is checked, as a look can take a while.
			if (this.#canGo(id, whole)) await this.#lookFirst();
			if (whole) {
				if (!(await this.#stillOut(workspace))) continue;
			} else {
				const stale = this.#going(id).filter(
					({ node, mark }) =>
						this.#deps.now() - (mark.at ?? 0) >= syncLimits.lossCheckMs && !this.#held(node)
				);
				if (stale.length > 0) await this.#askAgain(id, stale);
				if (db.get(BRAKE + id) !== null) continue;
			}
			await engine.render(id);
			// Its folder can have another name now, as when another workspace of that name has gone.
			workspace = db.workspace(id);
			if (!workspace) continue;
			const going = workspace;
			await this.#letGo(going);
			const depth = this.#depthOf();
			const place = (node: NodeRow) => nameKey(node.filePath ?? node.dirPath ?? '');
			const order = this.#going(id)
				.map(({ node }) => node)
				.sort((a, b) => depth(b.id) - depth(a.id) || place(a).localeCompare(place(b), 'en'));
			let removed = false;
			let partFull = false;
			for (const node of order) {
				const now = db.node(node.id);
				if (!now || db.get(GOING + node.id) === null) continue;
				if (budget <= 0) {
					partFull = true;
					break;
				}
				if (db.children(node.id).length > 0) continue;
				const lockedUntil = this.#lockedUntil.get(node.id) ?? 0;
				if (lockedUntil > this.#deps.now()) {
					this.#tryAgainIn(lockedUntil - this.#deps.now());
					continue;
				}
				if (this.#waitsForEditor(now)) {
					this.#tryAgainIn(syncLimits.lossCheckMs);
					if (whole) this.#tellStuck(going);
					continue;
				}
				const done = await this.#unlessLocked(now.id, () => this.#removeOne(going, now, whole));
				if (typeof done === 'string') {
					// Each try costs time too, so it counts towards this part.
					budget--;
					if (done === 'locked') {
						this.#lockedUntil.set(node.id, this.#deps.now() + syncLimits.removalBrakeMs);
					} else this.#tryAgainIn(syncLimits.lossCheckMs);
					if (whole && done !== 'unwritten') this.#tellStuck(going);
					continue;
				}
				budget -= done;
				removed = true;
			}
			if (partFull) {
				more = true;
				continue;
			}
			if (whole && this.#going(id).length === 0) {
				const done = await this.#unlessLocked(id, () => this.#finishWorkspace(going));
				if (done === 'locked') this.#tellStuck(going);
				continue;
			}
			if (!removed) continue;
			await this.#removeEmptyShared(going);
			if (!whole) this.#tell(going);
		}
		this.#tellLeftOver();
		return more;
	}

	/** Whether the page is open in Obsidian, so its file can't go yet. */
	#waitsForEditor(node: NodeRow): boolean {
		if (!this.#held(node)) {
			this.#waitLogged.delete(node.id);
			return false;
		}
		if (!this.#waitLogged.has(node.id)) {
			this.#waitLogged.add(node.id);
			this.#deps.log('sync_removal_waits_for_editor', { page: node.id });
		}
		return true;
	}

	async #removeOne(
		workspace: WorkspaceRow,
		node: NodeRow,
		whole: boolean
	): Promise<number | 'waits' | 'unwritten'> {
		const engine = this.#engine;
		const { db, disk, log } = this.#deps;
		const mark = parsed<GoingMark>(db.get(GOING + node.id)) ?? { why: 'refused' };
		if (this.#waitsForEditor(node)) return 'waits';
		const oldFolder = workspace.folder ? joinPath(workspace.folder, GONE) : null;
		const old = (path: string) => oldFolder !== null && inside(path, oldFolder);
		let done = 0;
		let file: FileGone = mark.file ?? {
			path: null,
			edits: false,
			trashed: false,
			isTextKept: false
		};
		const keep = (gone: FileGone) => {
			file = gone;
			db.set(GOING + node.id, JSON.stringify({ ...mark, file }));
		};
		if (node.filePath || db.get(UNSENT_TEXT + node.id) !== null) {
			const found = node.filePath ? await disk.stat(node.filePath) : null;
			// Another page's file, put over this one, isn't this page's to remove.
			const isOther =
				found !== null &&
				found.ino !== node.ino &&
				db.nodes().some((other) => other.state === 'live' && other.ino === found.ino);
			const stat = isOther ? null : found;
			if (node.filePath && stat && !stat.dir) {
				const against = old(node.filePath) ? 'old' : await this.#against(node);
				const trashed = against === 'same' && (await disk.trash([node.filePath])).length > 0;
				const path = trashed ? null : await this.#keep(node.filePath, false);
				if (!trashed && path === null) {
					log('sync_removal_failed', { page: node.id });
					return 'waits';
				}
				keep({ path, edits: !trashed && against === 'edits', trashed, isTextKept: false });
				done++;
			}
			if (!file.isTextKept) {
				const text = await this.#keepUnsentText(node, file.path, workspace.folder);
				if (text === 'failed') return 'unwritten';
				keep({
					...file,
					path: text ?? file.path,
					edits: file.edits || text !== null,
					isTextKept: true
				});
			}
		}
		let keptPath = file.path;
		let keptFolder = false;
		if (node.dirPath) {
			const stat = await disk.stat(node.dirPath);
			const ours = stat?.dir === true && (node.dirIno === null || stat.ino === node.dirIno);
			// Another folder of that name is the person's own, and what is in it is new.
			if (stat?.dir && !ours) this.#forgetLocalUnder(node.dirPath);
			if (ours && !(await disk.remove(node.dirPath))) {
				const dir = node.dirPath;
				const holdsLive = db
					.nodes()
					.some(
						(other) =>
							other.state === 'live' &&
							[other.filePath, other.dirPath].some((path) => path !== null && inside(path, dir))
					);
				const page = node.kind === 'note' || node.kind === 'file';
				const to = page && !holdsLive && !this.#isBlind ? await this.#keep(dir, true) : null;
				if (to) {
					if (keptPath === null) keptFolder = true;
					keptPath ??= to;
				} else await engine.leaveBehind(dir);
			}
			done++;
		}
		rememberText(db, node, this.#deps.now());
		this.#forgetRow(node.id);
		engine.report.removed++;
		// One the person moved out of the workspace's folder stays where it is now.
		const isHere = node.filePath !== null || node.dirPath !== null || file.path !== null;
		if (isHere && (node.kind === 'note' || node.kind === 'file')) {
			this.#noteRemoved(
				workspace,
				node,
				mark,
				{ path: keptPath, folder: keptFolder, edits: file.edits, trashed: file.trashed },
				whole
			);
		}
		return Math.max(done, 1);
	}

	#forgetRow(id: string): void {
		const { db } = this.#deps;
		db.removeNode(id);
		this.#lockedUntil.delete(id);
		for (const prefix of PAGE_KEYS) db.set(prefix + id, null);
		this.#engine.forgetPage(id);
	}

	async #against(node: NodeRow): Promise<'same' | 'edits' | 'unsure'> {
		const { db, disk } = this.#deps;
		if (db.get(unsentKey(node.id)) !== null || db.get(UNSENT_IN_FILE + node.id) !== null) {
			return 'edits';
		}
		if (!node.filePath || node.diskHash === null || node.diskHash === REWRITE) return 'unsure';
		return hashText(await disk.read(node.filePath)) === node.diskHash ? 'same' : 'edits';
	}

	/**
	 * Writes down text that never reached the page's file or Compound, unless the kept file has it.
	 * Says where it is, or nothing when there was none to write. While it can't be written, as on a
	 * full disk, the page's record has to stay, since the text is nowhere else.
	 */
	async #keepUnsentText(
		node: NodeRow,
		keptFile: string | null,
		folder: string | null = null
	): Promise<string | 'failed' | null> {
		const { db, disk, log } = this.#deps;
		const held = parsed<{ text: string; unsent: string }>(db.get(UNSENT_TEXT + node.id));
		const unsent = db.get(unsentKey(node.id));
		if (!held || unsent === null || hashText(unsent) !== held.unsent) {
			return null;
		}
		const inFile = keptFile === null ? null : await disk.readText(keptFile).catch(() => null);
		if (inFile !== null && inFile.replace(/\r\n?/g, '\n') === held.text) return null;
		const place = node.filePath ?? joinPath(folder ?? '', `${node.name ?? 'Untitled'}.md`);
		const to = await this.#keptPlace(place, false);
		try {
			if (to && (await disk.write(to, held.text, { over: null }))) return to;
		} catch (error) {
			if (error instanceof StopsSync) throw error;
			log('sync_removal_unsent_unkept', { page: node.id, error: String(error) });
		}
		if (to) await this.#dropEmpty(dirName(to));
		return 'failed';
	}

	async #keep(path: string, dir: boolean): Promise<string | null> {
		const to = await this.#keptPlace(path, dir);
		if (!to) return null;
		let isMoved = false;
		try {
			isMoved = await this.#deps.disk.move(path, to);
		} finally {
			if (!isMoved) await this.#dropEmpty(dirName(to));
		}
		if (!isMoved) return null;
		if (dir) this.#forgetLocalUnder(path);
		this.#deps.log('sync_removal_kept', { dir });
		return to;
	}

	/** Takes away folders made for something that then couldn't be kept there. */
	async #dropEmpty(folder: string): Promise<void> {
		for (let at = folder; at === KEPT_FOLDER || inside(at, KEPT_FOLDER); at = dirName(at)) {
			if (!(await this.#removeFolder(at).catch(() => false))) return;
		}
	}

	async #keptPlace(path: string, dir: boolean, plain = false): Promise<string | null> {
		const { disk, now } = this.#deps;
		const parent = dirName(path);
		const { name, ext } = dir ? { name: baseName(path), ext: '' } : splitExtension(baseName(path));
		const day = dayOf(now());
		for (let n = plain ? 0 : 1; n < 1_000; n++) {
			const stem = n === 0 ? name : `${name} ${day}${n > 1 ? ` (${n})` : ''}`;
			const candidate = joinPath(KEPT_FOLDER, parent, stem + ext);
			if (!(await disk.stat(candidate))) return candidate;
		}
		return null;
	}

	#forgetLocalUnder(folder: string): void {
		const { db } = this.#deps;
		for (const row of db.localFiles()) if (inside(row.path, folder)) db.forgetLocal(row.path);
	}

	#noteRemoved(
		workspace: WorkspaceRow,
		node: NodeRow,
		mark: GoingMark,
		kept: { path: string | null; folder: boolean; edits: boolean; trashed: boolean },
		whole: boolean
	): void {
		const { db, now } = this.#deps;
		const { path: keptPath, folder: keptFolder } = kept;
		const edits = keptPath !== null && !keptFolder && kept.edits;
		const above = node.parent ? db.node(node.parent) : null;
		const own =
			above === null ||
			above.kind === 'teamspace' ||
			above.kind === 'private' ||
			db.get(GOING + above.id) === null;
		const isFolder = node.dirPath !== null;
		if (mark.why === 'trash' && !whole) {
			if (keptPath === null) return;
			const detail: RemovedDetail = {
				workspace: workspace.name,
				group: { items: 1, folders: isFolder ? 1 : 0, pages: 1 },
				kept: keptFolder ? 0 : 1,
				...(edits ? { keptEdits: 1 } : {}),
				...(keptFolder ? { keptFolders: 1 } : {}),
				keptPath,
				trash: true,
				...(node.filePath ? { paths: [node.filePath] } : {})
			};
			const notice = db.addNotice({
				kind: 'removed',
				page: null,
				parent: null,
				name: node.title,
				detail: JSON.stringify(detail),
				at: now(),
				key: `removed|${node.id}|${now()}`
			});
			this.#engine.onRemoved?.(notice);
			return;
		}
		const key = REMOVED + workspace.id;
		const round = parsed<Round>(db.get(key)) ?? {
			group: { items: 0, folders: 0, pages: 0 },
			kept: 0,
			keptFolders: 0,
			keptPath: null,
			title: null,
			paths: []
		};
		round.group.pages++;
		round.first ??= node.title ?? undefined;
		if (whole) round.whole = true;
		if (kept.trashed) round.trashed = (round.trashed ?? 0) + 1;
		if (own) {
			round.group.items++;
			if (isFolder) round.group.folders++;
			if (round.group.items === 1) round.title = node.title;
		}
		if (keptPath) {
			if (keptFolder) round.keptFolders++;
			else round.kept++;
			if (edits) round.keptEdits = (round.keptEdits ?? 0) + 1;
			round.keptPath = keptPath;
		}
		const path = node.filePath ?? node.dirPath;
		if (path && round.paths.length < 3) round.paths.push(path);
		db.set(key, JSON.stringify(round));
	}

	/** Tells about pages that went before the rest came back, which nothing would speak of any more. */
	#tellLeftOver(): void {
		const { db } = this.#deps;
		for (const [key, value] of db.entries(REMOVED)) {
			const id = key.slice(REMOVED.length);
			const workspace = db.workspace(id);
			const round = parsed<Round>(value);
			if (workspace?.state !== 'live' || !round || this.#going(id).length > 0) continue;
			if (round.whole) {
				db.set(key, null);
				if (round.kept + round.keptFolders === 0) continue;
				const { group, kept, keptEdits, keptFolders } = round;
				const keptPath = joinPath(KEPT_FOLDER, workspace.folder ?? workspace.name);
				const counts = { group, kept, keptEdits: keptEdits ?? 0, keptFolders, keptPath };
				this.#addRemoved(workspace, `back|${id}|${this.#deps.now()}`, { back: true, ...counts });
				continue;
			}
			if (round.group.items === 0) {
				round.group.items = round.group.pages;
				round.title = round.first ?? null;
				db.set(key, JSON.stringify(round));
			}
			this.#tell(workspace);
		}
	}

	#tell(workspace: WorkspaceRow, whole = false, leftPath?: string): void {
		const { db, now } = this.#deps;
		const key = REMOVED + workspace.id;
		const round = parsed<Round>(db.get(key));
		// Only pages inside one that is still to go: they are told about with it.
		if (round && !whole && round.group.items === 0) return;
		db.set(key, null);
		if (!round && !whole) return;
		const group = round?.group ?? { items: 0, folders: 0, pages: 0 };
		const kept = round?.kept ?? 0;
		const keptEdits = round?.keptEdits ?? 0;
		const keptFolders = round?.keptFolders ?? 0;
		const single = group.pages === 1 && group.items === 1 && !whole;
		const keptPath =
			kept + keptFolders === 0
				? null
				: single
					? round!.keptPath
					: joinPath(KEPT_FOLDER, workspace.folder ?? workspace.name);
		const detail: RemovedDetail = {
			workspace: workspace.name,
			group,
			kept,
			trashed: round?.trashed ?? 0,
			...(keptEdits > 0 ? { keptEdits } : {}),
			...(keptFolders > 0 ? { keptFolders } : {}),
			keptPath,
			...(whole ? { whole: true } : {}),
			...(leftPath ? { leftPath } : {}),
			...(round?.paths.length ? { paths: round.paths } : {})
		};
		const notice = db.addNotice({
			kind: 'removed',
			page: null,
			parent: null,
			name: group.items === 1 && !whole ? round!.title : null,
			detail: JSON.stringify(detail),
			at: now(),
			key: `removed|${workspace.id}|${now()}`
		});
		this.#engine.onRemoved?.(notice);
	}

	/**
	 * Does one part of a removal. One that the disk refuses, such as a file locked in Finder, is tried
	 * again later, and the rest goes on.
	 */
	async #unlessLocked<T>(id: string, work: () => Promise<T>): Promise<T | 'locked'> {
		try {
			return await work();
		} catch (error) {
			if (error instanceof StopsSync) throw error;
			this.#deps.log('sync_removal_locked', { page: id, error: String(error) });
			return 'locked';
		}
	}

	/** Says once that something in a workspace the person has left can't go yet. */
	#tellStuck(workspace: WorkspaceRow): void {
		const { db } = this.#deps;
		const key = leavingKey(workspace.id);
		const told = [...db.notices(true), ...db.notices(false)].find((notice) => notice.key === key);
		if (told && parsed<RemovedDetail>(told.detail)?.isStuck) return;
		db.closeNotice(key);
		this.#addRemoved(workspace, key, { leaving: true, isStuck: true });
	}

	/** Whether a page the person still has was moved into this folder since the last look. */
	async #holdsLivePages(folder: string): Promise<boolean> {
		const { db, disk } = this.#deps;
		const live = new Set<number>();
		for (const node of db.nodes()) {
			if (node.state !== 'live') continue;
			if (node.ino !== null) live.add(node.ino);
			if (node.dirIno !== null) live.add(node.dirIno);
		}
		for (const [path, entry] of await disk.scan()) {
			if (inside(path, folder) && live.has(entry.ino)) return true;
		}
		return false;
	}

	async #finishWorkspace(workspace: WorkspaceRow): Promise<void> {
		const engine = this.#engine;
		const { db, disk } = this.#deps;
		const folder = workspace.folder;
		let leftPath: string | undefined;
		if (folder) {
			for (const own of [SHARED, GONE]) await this.#removeFolder(joinPath(folder, own));
			if ((await disk.stat(folder))?.dir && !(await disk.remove(folder))) {
				if (this.#isBlind) return;
				// The next look puts a page the person still has back in its place first.
				if (await this.#holdsLivePages(folder)) {
					this.#tryAgainIn(syncLimits.lossCheckMs);
					return;
				}
				const to = await this.#keptPlace(folder, true, true);
				if (to && (await disk.move(folder, to))) {
					leftPath = to;
					this.#forgetLocalUnder(folder);
				} else await engine.leaveBehind(folder);
			}
		}
		db.closeNotice(leavingKey(workspace.id));
		this.#tell(workspace, true, leftPath);
		db.set(GOING_WORKSPACE + workspace.id, null);
		db.set(`sidebar:${workspace.id}`, null);
		forgetWalk(db, workspace.id);
		db.putWorkspace({ id: workspace.id, folder: null, walked: 0, cursor: null });
		this.#deps.log('sync_workspace_removed', { workspace: workspace.id });
	}
}
