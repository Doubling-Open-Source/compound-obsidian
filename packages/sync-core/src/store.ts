import { stopReasons, type Level, type StopReason } from '@compound/client-contract';

export type NodeKind = 'teamspace' | 'private' | 'note' | 'file';
export type NodeState = 'live' | 'gone';

export interface NodeRow {
	id: string;
	workspace: string;
	kind: NodeKind;
	parent: string | null;
	shared: number;
	title: string;
	level: Level;
	version: number;
	childrenVersion: number | null;
	count: number;
	folder: number;
	fileGen: number | null;
	fileSize: number | null;
	fileType: string | null;
	state: NodeState;
	name: string | null;
	suffix: number;
	dirPath: string | null;
	filePath: string | null;
	cloudText: string | null;
	cloudHash: string | null;
	baseText: string | null;
	diskHash: string | null;
	links: string | null;
	ino: number | null;
	size: number | null;
	mtimeMs: number | null;
	dirIno: number | null;
	stopped: number;
}

export interface WorkspaceRow {
	id: string;
	name: string;
	slug: string;
	role: string;
	folder: string | null;
	cursor: number | null;
	walked: number;
	privateId: string | null;
	feedKey: string | null;
	state: NodeState;
}

export interface NoticeRow {
	id: number;
	kind: string;
	page: string | null;
	parent: string | null;
	name: string | null;
	detail: string | null;
	at: number;
	open: number;
	sent: number;
	key: string | null;
}

export function stopDetail(reason: StopReason): string {
	return JSON.stringify({ reason });
}

export function stopReasonOf(notice: NoticeRow): StopReason | null {
	const { reason } = JSON.parse(notice.detail ?? '{}') as { reason?: unknown };
	return stopReasons.find((known) => known === reason) ?? null;
}

export const nodeFields = [
	'id',
	'workspace',
	'kind',
	'parent',
	'shared',
	'title',
	'level',
	'version',
	'childrenVersion',
	'count',
	'folder',
	'fileGen',
	'fileSize',
	'fileType',
	'state',
	'name',
	'suffix',
	'dirPath',
	'filePath',
	'cloudText',
	'cloudHash',
	'baseText',
	'diskHash',
	'links',
	'ino',
	'size',
	'mtimeMs',
	'dirIno',
	'stopped'
] as const satisfies readonly (keyof NodeRow)[];

export const FROM_BEFORE = 'fromBefore:';

export const LEFT_BEHIND = 'leftBehind:';

export const PUT_BACK = 'putBack:';
/**
 * What `PUT_BACK` holds for a folder found away from its place. That same folder goes back, and no
 * new one is made while it is somewhere else.
 */
export const SAME_FOLDER = 'same';
/** Why a file or folder stays here: it is a copy the person hasn't said yes to, or is in one. */
export const COPY_HELD = 'copy-held';
/** By number on disk, a copied folder or note that waits for an answer, or stays here after a no. */
export const COPY = 'copy:';
/** What a note that waits says, or one that stays, by its number on disk. */
export const COPY_TEXT = 'copyText:';
/** By number on disk, a copied folder or note that the person said may go up. */
export const COPY_YES = 'copyYes:';
/**
 * By page, the text of one that left the device a moment ago because the person lost access, as a
 * copy of it may only be found now.
 */
export const LEFT_HERE = 'leftHere:';
/**
 * The text of a page from another place whose file replaced this page's, until this page's own text is
 * written again.
 */
export const PUT_OVER = 'putOver:';
/** By page, the number its file had before a new file with an edit not sent yet took its place. */
export const OLD_NUMBER = 'oldNumber:';
/** By page, one the person moved out of its workspace's folder after losing access to it there. */
export const MOVED_OUT = 'movedOut:';
/** By page, a folder made here a moment ago, as more of the same copy may be on its way into it. */
export const MADE_HERE = 'madeHere:';

/** By workspace, the number on disk of its folder, or of `Shared` in it, and where it was seen. */
export const OWN_FOLDER = 'ownFolder:';

export const LOST = 'lost:';

export const LOST_WORKSPACE = 'lostWorkspace:';

export const GOING = 'going:';

export const GOING_WORKSPACE = 'goingWorkspace:';

export const BRAKE = 'brake:';

export const DELETE_SENT = 'deleteSent:';

export const CAME_BACK = 'cameBack:';

/** The pages under a page, a teamspace or Private, in the website's order. */
export const CHILD_ORDER = 'order:';

export const topOrder = (workspace: string, part: 'teamspaces' | 'shared'): string =>
	`${CHILD_ORDER}${part}:${workspace}`;

/**
 * A look over all of a workspace's pages that hasn't ended: when it began, and where the feed was
 * then.
 */
export const WALK = 'walk:';

/** A level that look has read, as `walkRead:<workspace>:<page>`. */
export const WALK_READ = 'walkRead:';

export function forgetWalk(db: Pick<SyncStore, 'set' | 'keys'>, workspace: string): void {
	db.set(WALK + workspace, null);
	for (const key of db.keys(`${WALK_READ}${workspace}:`)) db.set(key, null);
}

/** A live page, teamspace or Private, without its text. */
export type TreeRow = Pick<
	NodeRow,
	'id' | 'workspace' | 'kind' | 'parent' | 'shared' | 'title' | 'level' | 'filePath' | 'dirPath'
>;

/**
 * By page, a delete the person said yes to, kept until it is done: whether its file goes, its folder,
 * or both, and what it and each page in it was then.
 */
export const DELETE_YES = 'deleteYes:';

/** By running program, when it last deleted something the person said yes to. Two never do so at once. */
export const DELETES_BY = 'deletesBy:';

export const REMOVED = 'removed:';

export const unsentKey = (pageId: string): string => `unsent:${pageId}`;

export const UNSENT_IN_FILE = 'unsentInFile:';

export const UNSENT_TEXT = 'unsentText:';

export const ASK_KINDS = [
	'use-mine',
	'move-ask',
	'delete-ask',
	'add-local',
	'copy-ask',
	'stopped',
	'changed-ask',
	'same-note-ask'
];

export interface SyncStore {
	close(): void;
	inTransaction<T>(work: () => T): T;
	get(key: string): string | null;
	set(key: string, value: string | null): void;
	entries(prefix: string): [string, string][];
	keys(prefix: string): string[];
	workspaces(): WorkspaceRow[];
	workspace(id: string): WorkspaceRow | null;
	putWorkspace(row: Partial<WorkspaceRow> & Pick<WorkspaceRow, 'id'>): void;
	node(id: string): NodeRow | null;
	nodes(workspace?: string): NodeRow[];
	paths(): Pick<NodeRow, 'id' | 'kind' | 'filePath' | 'dirPath'>[];
	tree(): TreeRow[];
	/** Grows with every write, so nothing is worked out again when nothing changed. */
	writes(): number | string;
	children(parent: string): NodeRow[];
	putNode(row: Partial<NodeRow> & Pick<NodeRow, 'id'>): NodeRow;
	removeNode(id: string): void;
	below(id: string): NodeRow[];
	countNodes(state?: NodeState): number;
	addNotice(notice: Omit<NoticeRow, 'id' | 'open' | 'sent'>): NoticeRow;
	notice(id: number): NoticeRow | null;
	asks(): number;
	notices(open?: boolean): NoticeRow[];
	unsentNotices(): NoticeRow[];
	closeNotice(key: string): void;
	markNotice(id: number, fields: { open?: number; sent?: number; detail?: string }): void;
	keepLocal(path: string, reason: string, at: number): boolean;
	localReason(path: string): string | null;
	moveLocalUnder(from: string, to: string): void;
	localWith(reason: string): string[];
	forgetLocal(path: string): void;
	localFiles(): { path: string; reason: string; at: number }[];
	noteSave(page: string, at: number, size: number, hash: string, windowMs: number): void;
	recentSaves(page: string, since: number): { at: number; size: number; hash: string }[];
	noteFight(page: string, at: number, hash: string, windowMs: number): void;
	recentFights(page: string, since: number): { at: number; hash: string }[];
	noteOwnText(page: string, at: number, hash: string, windowMs: number): void;
	ownTexts(page: string, since: number): Set<string>;
	recordStart(at: number): number;
	recordCleanStop(id: number): void;
	forgetStarts(): void;
	crashesSince(since: number, current: number): number;
}

export function budgetStorage(db: SyncStore) {
	const prefix = 'budget:';
	return {
		getItem: (key: string) => db.get(prefix + key),
		setItem: (key: string, value: string) => db.set(prefix + key, value),
		removeItem: (key: string) => db.set(prefix + key, null),
		key: (index: number) => db.keys(prefix)[index]?.slice(prefix.length) ?? null,
		get length() {
			return db.keys(prefix).length;
		}
	};
}
