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
	| { reason: 'other-workspace' | 'moved-back' }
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
	if (Array.isArray(detail.pageIds)) return detail.pageIds as string[];
	return notice.page ? [notice.page] : [];
}

export function groupFrom(store: SyncStore, nodes: NodeRow[]): NoticeGroup {
	return {
		items: nodes.length,
		folders: nodes.filter((node) => node.dirPath !== null).length,
		pages: nodes.reduce(
			(sum, node) => sum + 1 + (node.dirPath !== null ? store.below(node.id).length : 0),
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
	return groupNamed(group, `“${group.title ?? 'A page'}”`);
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

export function whoChanges(ask: {
	gains?: unknown;
	loses?: unknown;
	changes?: unknown;
	links?: unknown;
}): string {
	const gains = Number(ask.gains) || 0;
	const loses = Number(ask.loses) || 0;
	const changes = Number(ask.changes) || 0;
	const links = Number(ask.links) || 0;
	const parts: string[] = [];
	const who = (count: number) => plural(count, 'person or group', 'people or groups');
	if (gains > 0) parts.push(`${who(gains)} ${gains === 1 ? 'gets' : 'get'} access`);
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

export function moveQuestion(
	group: Group,
	place: string,
	from: string | null,
	ask: { gains?: unknown; loses?: unknown; changes?: unknown; links?: unknown }
): string {
	const { it, stays } = forms(group);
	const who = whoChanges(ask);
	const until = from ? ` Until you answer, ${stays} in “${from}”.` : '';
	return `Move ${namedGroup(group)} to “${place}”? This changes who can open ${it}${who ? `: ${who}` : ''}.${until}`;
}

export function deleteQuestion(group: Group, folder: FolderWords): string {
	const { it, was, isBack } = forms(group);
	return `${capital(namedGroup(group))} ${was} removed from ${folder.yours}. Delete ${it} in Compound too? Until you answer, ${isBack} back in ${folder.the}.`;
}

export function movedBackLine(group: Group, from: string | null, why: MovedBack): string {
	const { it, was } = forms(group);
	const back = `${capital(namedGroup(group))} ${was} moved back${from ? ` to “${from}”` : ''}`;
	switch (why.reason) {
		case 'other-workspace':
			return `${back}. Pages can't move to another workspace.`;
		case 'changes-access':
			return `${back}. Moving ${it} to “${why.place}” changes who can open ${it}. Make this move on the Compound website.`;
		case 'needs-full':
			return `${back}. Moving ${it} to “${why.place}” changes who can open ${it}, which needs Full access. Ask someone with Full access to move ${it}.`;
		default:
			return `${back}, because Compound didn't accept the move.`;
	}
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
	if (reason === 'other-workspace' || reason === 'moved-back') return { reason };
	if (
		(reason === 'changes-access' || reason === 'needs-full') &&
		typeof detail.place === 'string'
	) {
		return { reason, place: detail.place };
	}
	return null;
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
	keptEdits?: number;
	keptFolders?: number;
	keptPath: string | null;
	whole?: boolean;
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
	const rest = kept > 0 && kept < group.pages ? `, and the rest are in ${folder.trash}` : '';
	const keptSome = parts.length ? ` ${capital(parts.join(' and '))} ${are} in ${at}${rest}.` : '';
	if (detail.whole) {
		const none = group.pages === 0;
		const left = detail.leftPath
			? ` ${none ? 'Files' : 'Other files'} that were in its folder are in “${detail.leftPath}”.`
			: '';
		if (none) return `You're no longer in ${workspace}.${left}`;
		if (kept > 0) return `You're no longer in ${workspace}.${keptSome}${left}`;
		const went = group.pages === 1 ? 'its page was' : 'its pages were';
		return `You're no longer in ${workspace}, so ${went} moved from ${folder.yours} to ${folder.trash}.${keptSome}${left}`;
	}
	const lost = `You no longer have access to ${namedGroup(group)} in ${workspace}`;
	if (kept > 0) return single ? `${lost}. ${keptOne}` : `${lost}.${keptSome}`;
	const went = group.items <= 1 ? 'it was' : 'they were';
	const moved = `${lost}, so ${went} moved from ${folder.yours} to ${folder.trash}.`;
	if (keptFolders === 0) return moved;
	return single ? `${moved} ${keptOne}` : `${moved}${keptSome}`;
}
