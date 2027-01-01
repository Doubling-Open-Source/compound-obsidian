// What the Obsidian plugin and the Compound Mac app send each other over a local socket.

import type { Level } from './access.ts';
import type { PageKind } from './api.ts';

export const pluginProtocol = 1;
export const oldestPluginProtocol = 1;

export function sharedProtocol(
	plugin: { oldest: number; newest: number },
	client: { oldest: number; newest: number }
): number | null {
	const newest = Math.min(plugin.newest, client.newest);
	return newest >= Math.max(plugin.oldest, client.oldest) ? newest : null;
}

export type ChangesJson = (number | [number, ...string[]])[];

export interface PluginSelection {
	anchor: number;
	head: number;
}

export interface PluginCursor extends PluginSelection {
	name: string;
	colour: number;
	typing: boolean;
}

export interface PluginPage {
	path: string;
	mode: 'live' | 'alone' | 'paused' | 'read-only' | 'waiting' | 'files' | 'stopped';
	people: string[];
	unsent: number;
	until?: number;
}

export type NoticeChoice = 'yes' | 'no' | 'use-mine' | 'download';

/** One of the folders, pages and files a question is about. */
export interface ListedItem {
	/** Not there for a line that counts what the list leaves out. */
	kind?: 'folder' | 'page' | 'file';
	name: string;
	/** What is in it, such as "145 files". */
	has?: string;
	/** The folder it is in, such as "In Acme/General". */
	place?: string;
	/** What is kept of it. */
	kept?: string;
}

export interface PluginNotice {
	id: number;
	text: string;
	/** What a yes does. Not sent by older versions, and neither are the next two. */
	does?: 'delete' | 'move' | 'add';
	/** The end of `text`, shown in grey. */
	under?: string;
	list?: ListedItem[];
	actions: NoticeChoice[];
	buttons?: Partial<Record<NoticeChoice, string>>;
}

export type SyncProgress =
	{ way: 'down'; done: number; total?: number } | { way: 'up'; left: number };

export interface PluginStatus {
	state: 'synced' | 'offline' | 'unavailable' | 'signed-out' | 'stopped';
	lastSyncAt: number | null;
	pages: PluginPage[];
	asks: PluginNotice[];
	told: PluginNotice[];
	questions?: number;
	progress?: SyncProgress;
}

export type PluginShows = 'paused' | 'removed';

/** A workspace at the top of the list of pages. */
export interface PluginTop {
	id: string;
	name: string;
	folder: string;
	privateId: string | null;
}

/** A teamspace, Private or a page in the list. A page can have a file, a folder with pages in it, or both. */
export interface PluginRow {
	id: string;
	workspace: string;
	kind: 'teamspace' | 'private' | PageKind;
	title: string;
	level: Level;
	file: string | null;
	folder: string | null;
}

/**
 * What is under one row, in the website's order. A workspace's teamspaces are under
 * `teamspaces:<workspace>`, and the pages shared with the person under `shared:<workspace>`.
 */
export interface PluginLevel {
	id: string;
	ids: string[];
}

export type PluginMessage =
	| {
			t: 'hello';
			proto: number;
			newest?: number;
			plugin: string;
			obsidian: string;
			pid: number;
			shows?: PluginShows[];
	  }
	| { t: 'hb' }
	| { t: 'bind'; id: number; seq: number; path: string; hash: string; rev?: number }
	| {
			t: 'change';
			id: number;
			opId: string;
			baseRev: number;
			typed: boolean;
			changes: ChangesJson;
	  }
	| { t: 'release'; id: number; path: string; rev: number; hash: string }
	| { t: 'version'; path: string; text: string }
	| { t: 'rename'; oldPath: string; newPath: string; folder: boolean }
	| { t: 'deleted'; path: string }
	| { t: 'rename-done'; reqId: string; error: string | null }
	| { t: 'cursor'; id: number; rev: number; selection: PluginSelection | null }
	| { t: 'ask-page'; reqId: string; path: string }
	| { t: 'ask-sharing'; reqId: string; path: string }
	| { t: 'answer'; reqId: string; notice: number; choice: NoticeChoice }
	| { t: 'open'; paths: string[] }
	/** Only to a client whose welcome names `pages`. */
	| { t: 'show-pages'; on: boolean }
	/** Moves pages under another one. `yes` is what the question that came back said yes to. */
	| { t: 'move-pages'; reqId: string; pages: string[]; parent: string; yes?: MoveYes }
	/** `inside` has every page in them that the question counted, so no others are deleted. */
	| { t: 'delete-pages'; reqId: string; pages: string[]; inside: string[] };

export interface MoveYes {
	token: string;
	plan: string | null;
}

/**
 * With `ask`, nothing has moved: the move changes who can open the pages, and waits for a yes. `title`
 * is then the question, and `text` what goes under it.
 */
export interface PluginMoved {
	isMoved: boolean;
	title?: string;
	text: string;
	ask?: MoveYes;
}

export interface PluginDeleted {
	isDeleted: boolean;
	text: string;
}

export type PluginFeature = 'sharing' | 'pages';

export type ClientMessage =
	| {
			t: 'welcome';
			proto: number;
			leaseMs: number;
			site: string;
			features?: PluginFeature[];
	  }
	| { t: 'refuse'; why: string }
	| {
			t: 'bound';
			id: number;
			seq: number;
			rev: number;
			text: string;
			lastOpId: string | null;
			reset?: boolean;
			kept?: boolean;
			took?: string;
			readOnly?: boolean;
	  }
	| { t: 'bound'; id: number; seq: number; error: 'not-a-page' | 'wait' | 'stopped' }
	| { t: 'remote'; id: number; rev: number; changes: ChangesJson }
	| { t: 'ack'; id: number; opId: string; rev: number; hash: string }
	| { t: 'lease-lost'; id: number }
	| { t: 'do-rename'; reqId: string; oldPath: string; newPath: string }
	| { t: 'stopped'; id: number; path: string; why: string }
	| { t: 'locked'; id: number; path: string }
	| { t: 'removed'; text: string }
	| { t: 'cursors'; id: number; rev: number; cursors: PluginCursor[] }
	| { t: 'status'; status: PluginStatus }
	| {
			t: 'page';
			reqId: string;
			page: { id: string; link: string; level: string } | null;
	  }
	| { t: 'answered'; reqId: string; text: string; quiet?: boolean }
	| { t: 'sharing'; reqId: string; label: string | null; public?: true }
	| { t: 'sharing-changed' }
	| ({ t: 'pages-moved'; reqId: string } & PluginMoved)
	| ({ t: 'pages-deleted'; reqId: string } & PluginDeleted)
	/** With `all`, what was there before goes. With `more`, the rest of the same change follows. */
	| {
			t: 'pages';
			all?: true;
			more?: true;
			rows: PluginRow[];
			levels?: PluginLevel[];
			gone?: string[];
			tops?: PluginTop[];
	  };
