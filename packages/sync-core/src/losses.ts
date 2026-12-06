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
	DELETING,
	GOING,
	GOING_WORKSPACE,
	LOST,
	LOST_WORKSPACE,
	PUT_BACK,
	REMOVED,
	UNSENT_IN_FILE,
	UNSENT_TEXT,
	unsentKey,
	type NodeRow,
	type WorkspaceRow
} from './store.ts';
import { Trouble } from './trouble.ts';

export type LossWhy = 'refused' | 'trash' | 'not-kept' | 'below';

export interface SettleReport {
	more: boolean;
	nextAt: number | null;
}

interface LostMark {
	at: number;
	why: LossWhy;
	braked?: boolean;
}

interface GoingMark {
	why: 'refused' | 'trash';
	braked?: boolean;
	at?: number;
}

interface Brake {
	until: number;
	workspace: boolean;
}

interface Round {
	group: NoticeGroup;
	kept: number;
	keptEdits?: number;
	keptFolders: number;
	keptPath: string | null;
	title: string | null;
	paths: string[];
}

const PAGE_KEYS = [
	CAME_BACK,
	DELETE_SENT,
	DELETING,
	LOST,
	GOING,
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

export const joinedTeamspace = (node: TreeNode): boolean =>
	node.teamspace?.type === 'default' || node.teamspace?.canLeave === true;

export class Losses {
	readonly #engine: Engine;
	readonly #waitLogged = new Set<string>();
	#retryAt: number | null = null;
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
		await this.#checkWorkspaces();
		await this.#checkPages();
		await this.#oldCopies();
		const more = await this.#removePart();
		return { more, nextAt: this.nextAt() };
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
		return times.length ? Math.min(...times) : null;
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
		}
		for (const { id, brake } of waited) {
			db.set(BRAKE + id, null);
			if (listed.has(id)) {
				for (const { node, mark } of this.#going(id)) {
					db.set(GOING + node.id, JSON.stringify({ ...mark, braked: true }));
				}
				continue;
			}
			if (!brake?.workspace) continue;
			db.set(GOING_WORKSPACE + id, String(now()));
			for (const node of db.nodes(id)) {
				db.set(LOST + node.id, null);
				const mark: GoingMark = { why: 'refused', braked: true, at: now() };
				db.set(GOING + node.id, JSON.stringify(mark));
			}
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
				...(marks.get(id)?.braked ? { braked: true } : {})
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
				...(mark.braked ? { braked: true } : {})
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
		const engine = this.#engine;
		const { db, disk, now } = this.#deps;
		if (this.#oldRetryAt !== null && now() < this.#oldRetryAt) return;
		this.#oldRetryAt = null;
		const pending = this.#oldPending();
		for (const workspace of pending) {
			const id = workspace.id;
			const folder = joinPath(workspace.folder!, GONE);
			const inOld = (node: NodeRow) =>
				[node.filePath, node.dirPath].some((path) => path !== null && inside(path, folder));
			const unmarked = (node: NodeRow) =>
				node.state !== 'live' &&
				db.get(LOST + node.id) === null &&
				db.get(GOING + node.id) === null;
			const old = db.nodes(id).filter(unmarked);
			const stat = await disk.stat(folder);
			if (old.length === 0 && !stat?.dir) {
				this.#oldDone.add(id);
				continue;
			}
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
			if ((await disk.stat(folder))?.dir) {
				const to = await this.#keptPlace(folder, true, true);
				if (!to || !(await disk.move(folder, to))) {
					this.#oldRetryAt = now() + syncLimits.lossCheckMs;
					continue;
				}
				this.#forgetLocalUnder(folder);
				this.#deps.log('sync_old_copies_kept', { workspace: id });
			}
			for (const node of db.nodes(id)) {
				if (unmarked(node) && inOld(node)) this.#forgetRow(node.id);
			}
			this.#oldDone.add(id);
		}
		if (pending.length > 0 && !this.#oldGoneTold) await this.#oldGone();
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

	async #removePart(): Promise<boolean> {
		const engine = this.#engine;
		const { db, disk } = this.#deps;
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
		for (const id of workspaces) {
			const workspace = db.workspace(id);
			if (!workspace) continue;
			const whole = db.get(GOING_WORKSPACE + id) !== null;
			if ((!whole && workspace.state !== 'live') || db.get(BRAKE + id) !== null) continue;
			if (budget <= 0) {
				more = true;
				break;
			}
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
				const done = await this.#removeOne(workspace, now, whole);
				if (done === 'waits') {
					this.#retryAt ??= this.#deps.now() + syncLimits.lossCheckMs;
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
				await this.#finishWorkspace(workspace);
				continue;
			}
			if (!removed) continue;
			if (workspace.folder && !db.nodes(id).some((node) => node.shared && node.state === 'live')) {
				await disk.remove(joinPath(workspace.folder, SHARED));
			}
			if (!whole) this.#tell(workspace);
		}
		return more;
	}

	async #removeOne(
		workspace: WorkspaceRow,
		node: NodeRow,
		whole: boolean
	): Promise<number | 'waits'> {
		const engine = this.#engine;
		const { db, disk, log } = this.#deps;
		const mark = parsed<GoingMark>(db.get(GOING + node.id)) ?? { why: 'refused' };
		if (this.#held(node)) {
			if (!this.#waitLogged.has(node.id)) {
				this.#waitLogged.add(node.id);
				log('sync_removal_waits_for_editor', { page: node.id });
			}
			return 'waits';
		}
		this.#waitLogged.delete(node.id);
		const oldFolder = workspace.folder ? joinPath(workspace.folder, GONE) : null;
		const old = (path: string) => oldFolder !== null && inside(path, oldFolder);
		let done = 0;
		let keptPath: string | null = null;
		let keptFolder = false;
		let edits = false;
		if (node.filePath) {
			const stat = await disk.stat(node.filePath);
			if (stat && !stat.dir) {
				const against = old(node.filePath) ? 'old' : await this.#against(node);
				const trashed = against === 'same' && (await disk.trash([node.filePath])).length > 0;
				if (!trashed) {
					const keptFile = await this.#keep(node.filePath, false);
					if (keptFile === null) {
						log('sync_removal_failed', { page: node.id });
						return 'waits';
					}
					const unsent = await this.#keepUnsentText(node, keptFile);
					keptPath = unsent ?? keptFile;
					edits = against === 'edits' || unsent !== null;
				}
				done++;
			}
		}
		if (node.dirPath) {
			const stat = await disk.stat(node.dirPath);
			const ours = stat?.dir === true && (node.dirIno === null || stat.ino === node.dirIno);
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
				const to = page && !holdsLive ? await this.#keep(dir, true) : null;
				if (to) {
					if (keptPath === null) keptFolder = true;
					keptPath ??= to;
				} else await engine.leaveBehind(dir);
			}
			done++;
		}
		this.#forgetRow(node.id);
		engine.report.removed++;
		if (node.kind === 'note' || node.kind === 'file') {
			this.#noteRemoved(
				workspace,
				node,
				mark,
				{ path: keptPath, folder: keptFolder, edits },
				whole
			);
		}
		return Math.max(done, 1);
	}

	#forgetRow(id: string): void {
		const { db } = this.#deps;
		db.removeNode(id);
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

	async #keepUnsentText(node: NodeRow, keptFile: string): Promise<string | null> {
		const { db, disk, log } = this.#deps;
		const held = parsed<{ text: string; unsent: string }>(db.get(UNSENT_TEXT + node.id));
		const unsent = db.get(unsentKey(node.id));
		if (!held || unsent === null || hashText(unsent) !== held.unsent || !node.filePath) {
			return null;
		}
		const inFile = await disk.readText(keptFile).catch(() => null);
		if (inFile !== null && inFile.replace(/\r\n?/g, '\n') === held.text) return null;
		const to = await this.#keptPlace(node.filePath, false);
		if (!to) return null;
		try {
			if (!(await disk.write(to, held.text, { over: null }))) return null;
		} catch (error) {
			log('sync_removal_unsent_unkept', { page: node.id, error: String(error) });
			return null;
		}
		return to;
	}

	async #keep(path: string, dir: boolean): Promise<string | null> {
		const to = await this.#keptPlace(path, dir);
		if (!to || !(await this.#deps.disk.move(path, to))) return null;
		if (dir) this.#forgetLocalUnder(path);
		this.#deps.log('sync_removal_kept', { dir });
		return to;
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
		kept: { path: string | null; folder: boolean; edits: boolean },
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

	#tell(workspace: WorkspaceRow, whole = false, leftPath?: string): void {
		const { db, now } = this.#deps;
		const key = REMOVED + workspace.id;
		const round = parsed<Round>(db.get(key));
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

	async #finishWorkspace(workspace: WorkspaceRow): Promise<void> {
		const engine = this.#engine;
		const { db, disk } = this.#deps;
		const folder = workspace.folder;
		let leftPath: string | undefined;
		if (folder) {
			for (const own of [SHARED, GONE]) await disk.remove(joinPath(folder, own));
			if ((await disk.stat(folder))?.dir && !(await disk.remove(folder))) {
				const to = await this.#keptPlace(folder, true, true);
				if (to && (await disk.move(folder, to))) {
					leftPath = to;
					this.#forgetLocalUnder(folder);
				} else await engine.leaveBehind(folder);
			}
		}
		this.#tell(workspace, true, leftPath);
		db.set(GOING_WORKSPACE + workspace.id, null);
		db.set(`sidebar:${workspace.id}`, null);
		db.putWorkspace({ id: workspace.id, folder: null, walked: 0, cursor: null });
		this.#deps.log('sync_workspace_removed', { workspace: workspace.id });
	}
}
