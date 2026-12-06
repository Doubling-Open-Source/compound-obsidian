// What the Obsidian plugin and the Compound Mac app send each other over a local socket.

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

export interface PluginNotice {
	id: number;
	text: string;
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
	| { t: 'open'; paths: string[] };

export type PluginFeature = 'sharing';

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
	| { t: 'sharing-changed' };
