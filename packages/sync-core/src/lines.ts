import {
	groupNamed,
	type MovedBackReason,
	type NoticeGroup,
	type SyncProgress
} from '@compound/client-contract';
import { ASK_KINDS, type NodeRow, type NoticeRow, type SyncStore } from './store.ts';

export function questionCount(notices: NoticeRow[]): number {
	return notices.filter((notice) => notice.open && ASK_KINDS.includes(notice.kind)).length;
}

export interface Group extends NoticeGroup {
	title: string | null;
}

export type MovedBack =
	| { reason: 'other-workspace' | 'own-place' | 'removed' | 'moved-back' }
	| { reason: 'changes-access' | 'needs-full'; place: string };

interface Detail {
	group?: NoticeGroup;
	pageIds?: unknown;
	pages?: unknown;
	count?: unknown;
}

const detailOf = (notice: NoticeRow): Detail & Record<string, unknown> =>
	notice.detail ? (JSON.parse(notice.detail) as Detail & Record<string, unknown>) : {};

export function pagesOf(notice: NoticeRow): string[] {
	const detail = detailOf(notice);
	if (notice.kind === 'delete-ask' && Array.isArray(detail.pages)) {
		return (detail.pages as { id: string }[]).map((page) => page.id);
	}
	// A page moved with both its folder and its note is one page.
	if (Array.isArray(detail.pageIds)) return [...new Set(detail.pageIds as string[])];
	return notice.page ? [notice.page] : [];
}

export function groupFrom(store: SyncStore, nodes: NodeRow[]): NoticeGroup {
	return {
		items: nodes.length,
		folders: nodes.filter((node) => node.dirPath !== null).length,
		pages: nodes.reduce(
			(sum, node) =>
				sum +
				(node.kind === 'teamspace' || node.kind === 'private' ? 0 : 1) +
				(node.dirPath !== null ? store.below(node.id).length : 0),
			0
		)
	};
}

export function groupOf(store: SyncStore, notice: NoticeRow): Group {
	const detail = detailOf(notice);
	const ids = pagesOf(notice);
	const first = ids[0] ? store.node(ids[0]) : null;
	const title = notice.name ?? first?.title ?? null;
	if (detail.group) return { title, ...detail.group };
	if (notice.kind === 'delete-ask' && Array.isArray(detail.pages)) {
		const pages = detail.pages as { id: string; dir?: boolean }[];
		return {
			title,
			items: pages.length,
			folders: pages.filter((page) => page.dir === true).length,
			pages: Number(detail.count) || pages.length
		};
	}
	const nodes = ids.map((id) => store.node(id)).filter((node) => node !== null);
	if (nodes.length === ids.length && nodes.length > 0) return { title, ...groupFrom(store, nodes) };
	return { title, items: Math.max(1, ids.length), folders: 0, pages: Math.max(1, ids.length) };
}

const plural = (count: number, one: string, many: string) =>
	`${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

export function progressWords(progress: SyncProgress): string {
	if (progress.way === 'up') return `Uploading ${plural(progress.left, 'file', 'files')}`;
	const { done, total } = progress;
	if (total === undefined) return `Downloading ${plural(done, 'file', 'files')}`;
	if (total === 1) return 'Downloading 1 file';
	return `Downloading ${done.toLocaleString('en-US')} of ${plural(total, 'file', 'files')}`;
}

export function namedGroup(group: Group): string {
	return groupNamed(group, `“${group.title === '' ? 'Untitled' : (group.title ?? 'A page')}”`);
}

export function forms(group: Group) {
	const one = group.items <= 1;
	return {
		it: one ? 'it' : 'them',
		was: one ? 'was' : 'were',
		isBack: one ? "it's" : "they're",
		stays: one ? 'it stays' : 'they stay',
		where: one ? 'where it was' : 'where they were'
	};
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export interface FolderWords {
	yours: string;
	the: string;
	trash: string;
}

export function whoChanges(
	ask: { gains?: unknown; loses?: unknown; changes?: unknown; links?: unknown },
	place = ''
): string {
	const gains = Number(ask.gains) || 0;
	const loses = Number(ask.loses) || 0;
	const changes = Number(ask.changes) || 0;
	const links = Number(ask.links) || 0;
	const parts: string[] = [];
	const who = (count: number) => plural(count, 'person or group', 'people or groups');
	if (gains > 0) {
		const through = place ? ` who can open “${place}”` : '';
		parts.push(`${who(gains)}${through} ${gains === 1 ? 'gets' : 'get'} access`);
	}
	if (loses > 0) {
		parts.push(
			parts.length === 0
				? `${who(loses)} ${loses === 1 ? 'loses' : 'lose'} access`
				: `${loses.toLocaleString('en-US')} ${loses === 1 ? 'loses' : 'lose'} it`
		);
	}
	if (changes > 0) {
		parts.push(
			parts.length === 0
				? `${who(changes)} ${changes === 1 ? 'gets' : 'get'} a different level of access`
				: `${changes.toLocaleString('en-US')} ${changes === 1 ? 'gets' : 'get'} a different level`
		);
	}
	if (links > 0) {
		parts.push(
			`${plural(links, 'public link', 'public links')} ${links === 1 ? 'stops' : 'stop'} working`
		);
	}
	if (parts.length <= 1) return parts.join('');
	return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)!}`;
}

type AccessChange = { gains?: unknown; loses?: unknown; changes?: unknown; links?: unknown };

/** The question and what goes under it, apart, as a page's name can hold any words. */
export function moveQuestionParts(
	group: Group,
	place: string,
	ask: AccessChange
): { title: string; text: string } {
	const who = whoChanges(ask, place);
	return {
		title: `Move ${namedGroup(group)} to “${place}”?`,
		text: `This changes who can open ${forms(group).it}${who ? `: ${who}` : ''}.`
	};
}

export function moveQuestion(
	group: Group,
	place: string,
	from: string | null,
	ask: AccessChange
): string {
	const { title, text } = moveQuestionParts(group, place, ask);
	const until = from ? ` Until you answer, ${forms(group).stays} in “${from}”.` : '';
	return `${title} ${text}${until}`;
}

export function copyQuestion(
	group: Group,
	place: string,
	from: readonly string[],
	device: string
): string {
	const names = from.map((name) => `“${name}”`);
	const listed = [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ');
	const { stays } = forms(group);
	const isOneNote = group.items === 1 && group.folders === 0;
	const has = group.items <= 1 ? 'It has' : 'They have';
	const what =
		isOneNote && listed
			? `It's from ${listed}`
			: `${has} copies of pages${listed ? ` from ${listed}` : ''}`;
	return `Add ${namedGroup(group)} to “${place}”? ${what}, and everyone who can open “${place}” will be able to read ${isOneNote ? 'it' : 'them'}. Until you answer, ${stays} on this ${device}.`;
}

export function deleteQuestion(group: Group, folder: FolderWords): string {
	const { it, was, isBack } = forms(group);
	return `${capital(namedGroup(group))} ${was} removed from ${folder.yours}. Delete ${it} in Compound too? Until you answer, ${isBack} back in ${folder.the}.`;
}

export function movedBackLine(
	group: Group,
	from: string | null,
	why: MovedBack,
	folder: FolderWords
): string {
	const { it, was } = forms(group);
	if (why.reason === 'removed') {
		return `${capital(namedGroup(group))} ${was} removed from ${folder.yours}, so ${it === 'it' ? 'it was' : 'they were'} put back. Nothing was deleted in Compound.`;
	}
	const back = `${capital(namedGroup(group))} ${was} moved back${from ? ` to “${from}”` : ''}`;
	switch (why.reason) {
		case 'other-workspace':
			return `${back}. Pages can't move to another workspace.`;
		case 'own-place':
			return `${back}. ${group.items <= 1 ? 'This folder' : 'These folders'} can't be moved or renamed.`;
		case 'changes-access':
			return `${back}. Moving ${it} to “${why.place}” changes who can open ${it}. Make this move on the Compound website.`;
		case 'needs-full':
			return `${back}. Moving ${it} to “${why.place}” changes who can open ${it}, which needs Full access. Ask someone with Full access to move ${it}.`;
		default:
			return `${back}, because Compound didn't accept the move.`;
	}
}

/** Why Compound didn't take a move that was asked for before anything moved. */
export function refusedMoveLine(group: Group, place: string, reason?: string): string {
	const { it } = forms(group);
	const changes = `Moving ${namedGroup(group)} to “${place}” changes who can open ${it}`;
	if (reason === 'changes-access') return `${changes}. Make this move on the Compound website.`;
	if (reason === 'needs-full') {
		return `${changes}, which needs Full access. Ask someone with Full access to move ${it}.`;
	}
	return `Compound didn't accept the move, so ${namedGroup(group)} stayed where ${it === 'it' ? 'it was' : 'they were'}.`;
}

export function notDeletedLine(group: Group): string {
	const one = group.items <= 1;
	return `${capital(namedGroup(group))} ${one ? 'has' : 'have'} changes that aren't in Compound yet, so ${one ? "it wasn't" : "they weren't"} deleted. Try again in a moment.`;
}

/** Said when Compound doesn't take a delete. The pages are put back. */
export function refusedDeleteLine(group: Group): string {
	return `Compound didn't accept this, so ${namedGroup(group)} ${group.items <= 1 ? "wasn't" : "weren't"} deleted.`;
}

export function putBackLine(group: Group, kept?: string): string {
	const one = group.items <= 1;
	const line = one
		? `Your change to ${namedGroup(group)} wasn't saved in Compound, so it was put back.`
		: `Your changes to ${namedGroup(group)} weren't saved in Compound, so they were put back.`;
	return kept ? `${line} Your text is kept in “${kept}”.` : line;
}

export function waitingMoveLine(group: Group, place: string): string {
	const { it, where } = forms(group);
	return `Waiting to reach Compound: ${namedGroup(group)} moved to “${place}”. Until then, Compound still has ${it} ${where}.`;
}

export function movedBackOf(notice: NoticeRow): MovedBack | null {
	const detail = detailOf(notice);
	const reason = detail.reason as MovedBackReason | undefined;
	if (
		reason === 'other-workspace' ||
		reason === 'own-place' ||
		reason === 'removed' ||
		reason === 'moved-back'
	) {
		return { reason };
	}
	if (
		(reason === 'changes-access' || reason === 'needs-full') &&
		typeof detail.place === 'string'
	) {
		return { reason, place: detail.place };
	}
	return null;
}

/** The folder beside the workspaces that something staying on the device is in, if it is in one. */
export function besideOf(store: SyncStore, notice: NoticeRow): string | null {
	const { path } = detailOf(notice);
	const parts = typeof path === 'string' ? path.split('/') : [];
	if (parts.length < 2) return null;
	const isInWorkspace = store.workspaces().some(({ folder }) => folder === parts[0]);
	return isInWorkspace ? null : parts.at(-2)!;
}

export function fromOf(notice: NoticeRow): string | null {
	const from = detailOf(notice).from;
	return typeof from === 'string' ? from : null;
}

export function shownBeside(notices: NoticeRow[]): NoticeRow[] {
	const held = new Set<string>();
	for (const notice of notices) {
		if (notice.open && (notice.kind === 'move-ask' || notice.kind === 'delete-ask')) {
			for (const id of pagesOf(notice)) held.add(id);
		}
	}
	return notices.filter(
		(notice) =>
			!(notice.kind === 'put-back' || notice.kind === 'move-waiting') ||
			!pagesOf(notice).some((id) => held.has(id))
	);
}

export interface RemovedDetail {
	workspace: string;
	group: NoticeGroup;
	kept: number;
	/** Pages whose file went to the Trash. */
	trashed?: number;
	keptEdits?: number;
	keptFolders?: number;
	keptPath: string | null;
	whole?: boolean;
	/** The person is no longer in the workspace, and its folder goes after a wait. */
	leaving?: boolean;
	/** Some of that folder's files are open or locked, so they can't go yet. */
	isStuck?: boolean;
	/** The person is in the workspace again, and some pages had gone meanwhile. */
	back?: boolean;
	/** Pages an older version of the app had set aside in the workspace's folder were moved. */
	oldCopies?: boolean;
	leftPath?: string;
	trash?: boolean;
	paths?: string[];
}

export function removedLine(notice: NoticeRow, folder: FolderWords): string {
	const detail = detailOf(notice) as Partial<RemovedDetail>;
	const group: Group = {
		title: notice.name,
		...(detail.group ?? { items: 1, folders: 0, pages: 1 })
	};
	const workspace = detail.workspace ?? 'a workspace';
	const at = `“${detail.keptPath}”`;
	if (detail.leaving) {
		return detail.isStuck
			? `You're no longer in ${workspace}. Some of its files are open or locked, so they stay in ${folder.yours} until you close or unlock them.`
			: `You're no longer in ${workspace}. Its folder leaves ${folder.yours} in about 10 minutes.`;
	}
	if (detail.oldCopies) {
		return `Copies of pages in ${workspace} that you no longer have access to are now in ${at}.`;
	}
	const kept = detail.keptPath ? (detail.kept ?? 0) : 0;
	const keptFolders = detail.keptPath ? (detail.keptFolders ?? 0) : 0;
	const edits = kept > 0 && (detail.keptEdits ?? 0) >= kept;
	const single = group.pages <= 1 && group.items <= 1;
	const keptOne =
		keptFolders > 0 && kept === 0
			? `Files you added to it are in ${at}.`
			: edits
				? `Your unsent edits are in ${at}.`
				: `A copy is in ${at}.`;
	if (detail.trash) {
		return `${capital(namedGroup(group))} was moved to Trash in Compound. ${keptOne}`;
	}
	const parts: string[] = [];
	if (kept > 0) {
		parts.push(
			edits
				? `unsent edits in ${plural(kept, 'page', 'pages')}`
				: kept === 1
					? 'a copy of 1 page'
					: `copies of ${plural(kept, 'page', 'pages')}`
		);
	}
	if (keptFolders > 0) parts.push(`files you added to ${plural(keptFolders, 'folder', 'folders')}`);
	const are = parts.length === 1 && parts[0] === 'a copy of 1 page' ? 'is' : 'are';
	const rest =
		kept > 0 && (detail.trashed ?? group.pages - kept) > 0
			? `, and the rest are in ${folder.trash}`
			: '';
	if (detail.back) {
		return `You're in ${workspace} again. ${capital(parts.join(' and '))} ${are} in ${at}.`;
	}
	const keptSome = parts.length ? ` ${capital(parts.join(' and '))} ${are} in ${at}${rest}.` : '';
	if (detail.whole) {
		const none = group.pages === 0;
		const left = detail.leftPath
			? ` ${none ? 'Files' : 'Other files'} that were in its folder are in “${detail.leftPath}”.`
			: '';
		if (none) return `You're no longer in ${workspace}.${left}`;
		if (kept > 0 || detail.trashed === 0) {
			return `You're no longer in ${workspace}.${keptSome}${left}`;
		}
		const went = group.pages === 1 ? 'its page was' : 'its pages were';
		return `You're no longer in ${workspace}, so ${went} moved from ${folder.yours} to ${folder.trash}.${keptSome}${left}`;
	}
	const lost = `You no longer have access to ${namedGroup(group)} in ${workspace}`;
	if (kept > 0) return single ? `${lost}. ${keptOne}` : `${lost}.${keptSome}`;
	const went = group.items <= 1 ? 'it was' : 'they were';
	if (detail.trashed === 0) {
		return single && keptFolders > 0 ? `${lost}. ${keptOne}` : `${lost}.${keptSome}`;
	}
	const moved = `${lost}, so ${went} moved from ${folder.yours} to ${folder.trash}.`;
	if (keptFolders === 0) return moved;
	return single ? `${moved} ${keptOne}` : `${moved}${keptSome}`;
}
