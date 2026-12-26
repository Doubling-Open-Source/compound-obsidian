import type { Level } from './access.ts';

export const API_BASE = '/api/v1';

export const apiBuild = 1;
export const BUILD_HEADER = 'x-compound-build';
export const READS_HEADER = 'x-compound-reads';

export type Role = 'owner' | 'admin' | 'member' | 'guest';
export type TeamspaceType = 'default' | 'open' | 'closed' | 'private';
export type PageKind = 'note' | 'file';

export type RefusedReason =
	| 'signed-out'
	| 'not-verified'
	| 'no-access'
	| 'needs-edit'
	| 'needs-full'
	| 'changes-access'
	| 'own-subpage'
	| 'other-workspace'
	| 'too-deep'
	| 'already-requested'
	| 'request-wait'
	| 'no-private-space'
	| 'default-teamspace'
	| 'too-many-teamspaces'
	| 'too-many-deleted-teamspaces'
	| 'not-on-allowlist'
	| 'name-reserved'
	| 'invite-over'
	| 'workspace-people-today'
	| 'not-in-workspace'
	| 'too-many-workspaces-today'
	| 'too-many-workspaces'
	| 'needs-manage'
	| 'needs-owner'
	| 'bad-input'
	| 'in-trash'
	| 'last-owner'
	| 'joined-long-ago'
	| 'needs-comment'
	| 'needs-edit-above'
	| 'changed-since'
	| 'save-limit'
	| 'email-limit'
	| 'invites-today'
	| 'workspace-invites-today'
	| 'outside-shares-today'
	| 'public-links-today'
	| 'public-links-not-yet'
	| 'public-link-removed'
	| 'reports-today'
	| 'requests-today'
	| 'page-requests-today'
	| 'asking-off'
	| 'wrong-name'
	| 'already-answered'
	| 'not-a-form'
	| 'form-closed'
	| 'form-full'
	| 'form-changed'
	| 'cannot-answer'
	| 'needs-results'
	| 'answer-invalid'
	| 'cannot-change'
	| 'too-few-answers'
	| 'too-many-files'
	| 'too-large'
	| 'storage-full'
	| 'uploads-today'
	| 'own-uploads-today'
	| 'phone-not-allowed'
	| 'no-room-in-order'
	| 'not-let-in'
	| 'captcha-failed'
	| 'link-expired'
	| 'waitlist-wait';

export type NoAnswerReason =
	| 'network'
	| 'offline'
	| 'server'
	| 'busy'
	| 'blocked'
	| 'paused'
	| 'budget-hour'
	| 'budget-stopped'
	| 'old-build'
	| 'read-only';

export interface Allowed<T> {
	access: 'allowed';
	value: T;
}

export interface Refused {
	access: 'refused';
	reason: RefusedReason;
	requestOpen?: boolean;
	canRestore?: boolean;
}

export interface Unavailable {
	access: 'unavailable';
	reason: NoAnswerReason;
	retryAfterMs?: number;
}

export type Answer<T> = Allowed<T> | Refused | Unavailable;

export interface Person {
	id: string;
	name: string;
	initials: string;
	email: string;
	verified: boolean;
}

export interface WorkspaceSummary {
	id: string;
	slug: string;
	name: string;
	role: Role;
	waitlist?: true;
}

export interface Me {
	person: Person;
	workspaces: WorkspaceSummary[];
	canCreateWorkspace: boolean;
	macDownloadUrl: string | null;
	signalKey: string | null;
	notifications?: { comments: boolean; mentions: boolean; shares?: boolean };
	/** Which emails this Compound sends at all, whatever someone chose. An older server leaves it out. */
	emails?: { comments: boolean; mentions: boolean; shares: boolean; invites: boolean };
	/** The day the terms of service take effect, for someone who hasn't agreed to them yet. */
	termsFrom?: string;
	invites?: number;
	claimed?: number;
	waiting?: true;
}

export interface TreeNode {
	id: string;
	kind: 'teamspace' | PageKind;
	title: string;
	link: string;
	count: number;
	childrenVersion: number;
	level: Level;
	createdAt: string;
	editedAt: string;
	teamspace?: { type: TeamspaceType; canLeave: boolean };
}

export interface Sidebar {
	teamspaces: TreeNode[] | null;
	shared: TreeNode[];
	private: TreeNode[] | null;
	privateSpaceId: string | null;
	unread: number;
	signalKey: string;
	version?: string;
	unchanged?: boolean;
	privateVersion?: number;
	handedOver?: { spaceId: string; nodes: TreeNode[] }[];
	sharedMore?: number;
}

export interface Crumb {
	id: string;
	title: string;
	link: string;
}

export interface PageDetails {
	id: string;
	kind: 'teamspace' | PageKind;
	title: string;
	link: string;
	shareLink: string;
	workspaceId: string;
	level: Level;
	editedAt: string;
	restricted: boolean;
	sharing?: PageSharing;
	sharingUnknown?: true;
	public?: true;
}

export interface SharingName {
	kind: 'person' | 'everyone' | 'teamspace';
	name: string;
	hidden?: true;
}

export interface PageSharing {
	teamspace: string | null;
	names: SharingName[];
	more: number;
	others: boolean;
	from: { kind: 'this' } | { kind: 'above'; title: string | null } | { kind: 'several' };
}

export interface PagePass {
	epoch: number;
	expiresAt: string;
	readOnly?: true;
}

export interface PageOpen {
	page: PageDetails;
	breadcrumbs: Crumb[];
	pass: PagePass | null;
	children?: TreeNode[];
}

export interface Created {
	node: TreeNode;
	parentId: string;
}

export interface Renamed {
	title: string;
	link: string;
}

export type PassRenewal =
	| { pageId: string; access: 'allowed'; pass: PagePass; level: Level }
	| { pageId: string; access: 'refused' }
	| { pageId: string; access: 'unavailable'; retryAfterMs?: number };

export interface PassBatch {
	passes: PassRenewal[];
}
