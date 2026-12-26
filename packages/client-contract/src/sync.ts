import type { Level } from './access.ts';
import type { PageKind, RefusedReason, TeamspaceType } from './api.ts';

export type DeviceKind = 'mac' | 'iphone' | 'ipad' | 'android';

export const phoneKinds = ['iphone', 'ipad', 'android'] as const satisfies readonly DeviceKind[];

export type PhoneKind = (typeof phoneKinds)[number];

export interface DeviceSecret {
	deviceId: string;
	secret: string;
}

export interface DeviceExchange extends DeviceSecret {
	person: string;
}

export interface DeviceSession {
	token: string;
	person: string;
	readOnly?: true;
}

export interface DeviceSignedOut {
	signedOut: true;
}

export interface SyncNode {
	id: string;
	kind: 'teamspace' | PageKind;
	title: string;
	level: Level;
	count: number;
	childrenVersion: number;
	version: number;
	folder: boolean;
	file?: { size: number; generation: number; type: string; hash?: string };
	teamspace?: { type: TeamspaceType; joined: boolean };
}

export interface SyncChildren {
	parentId: string;
	childrenVersion: number;
	children: SyncNode[];
	unchanged?: boolean;
	more?: boolean;
}

export type SyncPageState =
	| {
			id: string;
			access: 'allowed';
			node: SyncNode;
			workspaceId: string;
			parentId: string | null;
	  }
	| { id: string; access: 'trash' }
	| { id: string; access: 'refused' }
	| { id: string; access: 'unavailable'; retryAfterMs?: number };

export type SyncText =
	| { id: string; access: 'allowed'; text: string; hash: string }
	| { id: string; access: 'refused' }
	| { id: string; access: 'unavailable'; retryAfterMs?: number };

export interface SyncTexts {
	texts: SyncText[];
	more: string[];
}

export interface SyncEntry {
	id: string;
	tree?: true;
	text?: true;
	hash?: string;
}

export interface SyncChanges {
	cursor: number;
	entries: SyncEntry[];
	more: boolean;
	reset: boolean;
	signalKey: string | null;
}

export interface TextSave {
	pageId: string;
	base: string | null;
	text: string;
}

export type SaveResult =
	| { pageId: string; result: 'saved'; text: string; hash: string }
	| { pageId: string; result: 'conflict'; text: string; hash: string; versionId: string }
	| { pageId: string; result: 'refused'; reason: RefusedReason }
	| { pageId: string; result: 'unavailable'; retryAfterMs?: number };

export interface SaveResults {
	results: SaveResult[];
}

export interface MoveAsk {
	token: string;
	gains: number;
	loses: number;
	changes: number;
	links?: number;
	pages: number;
	titles: string[];
	/**
	 * Stands for exactly who changes and how, so two questions with the same counts can still be told
	 * apart. Older servers leave it out.
	 */
	plan?: string;
}

/**
 * A copy a device is about to send: a page, or a teamspace or Private that something was made in, and
 * where the copy goes. With `over`, it takes the place of that page's own text.
 */
export interface CopyPlace {
	pageId: string;
	placeId: string;
	over?: true;
}

/**
 * Of those copies, the ones that somebody could read there who can't open the page itself. `from` is
 * the page above that keeps its own people, or the page itself.
 */
export interface SyncCopies {
	shown: { pageId: string; placeId: string; from?: string }[];
}

export type SyncMoved = { status: 'moved' } | { status: 'confirm'; ask: MoveAsk };

export type SyncNoticeKind =
	'not-uploaded' | 'put-back' | 'kept-on-mac' | 'move-ask' | 'stopped' | 'delete-ask';

export type StopReason = 'back-and-forth' | 'too-often';

export const stopReasons = ['back-and-forth', 'too-often'] as const satisfies readonly StopReason[];

export function stoppedBecause(reason: StopReason | null | undefined): string {
	return reason === 'back-and-forth'
		? 'it kept being changed back and forth'
		: 'it changed too often';
}

export type MovedBackReason =
	'other-workspace' | 'changes-access' | 'needs-full' | 'own-place' | 'removed' | 'moved-back';

export const movedBackReasons = [
	'other-workspace',
	'changes-access',
	'needs-full',
	'own-place',
	'removed',
	'moved-back'
] as const satisfies readonly MovedBackReason[];

export interface NoticeGroup {
	items: number;
	folders: number;
	pages: number;
}

const counted = (count: number, one: string, many: string) =>
	`${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

export function groupNamed(group: NoticeGroup, named: string): string {
	if (group.items <= 1) {
		return group.folders > 0 && group.pages > 1
			? `${named} (${counted(group.pages, 'page', 'pages')})`
			: named;
	}
	if (group.folders === 0) return counted(Math.max(group.items, group.pages), 'page', 'pages');
	if (group.folders >= group.items) {
		return `${counted(group.items, 'folder', 'folders')} (${counted(group.pages, 'page', 'pages')})`;
	}
	const others = group.items - group.folders;
	return `${counted(group.folders, 'folder', 'folders')} and ${counted(others, 'page', 'pages')} (${counted(group.pages, 'page', 'pages')} in all)`;
}

export interface SyncNotice {
	kind: SyncNoticeKind;
	workspaceId: string;
	pageId?: string;
	parentId?: string;
	name?: string;
	reason?: StopReason | MovedBackReason;
	group?: NoticeGroup;
	done?: true;
}
