import {
	groupNamed,
	type MovedBackReason,
	type NoticeGroup,
	type SyncProgress
} from '@compound/client-contract';
import type { ListedItem, PluginNotice } from '@compound/client-contract/plugin';
import { baseName, dirName } from '@compound/text/safe-paths';
import type { DeletedPage, NotDeleted } from './deletes.ts';
import {
	ASK_KINDS,
	FROM_BEFORE,
	type NodeRow,
	type NoticeRow,
	type SyncStore,
	type TreeRow
} from './store.ts';

export function questionCount(notices: NoticeRow[]): number {
	return notices.filter((notice) => notice.open && ASK_KINDS.includes(notice.kind)).length;
}

export interface Counted {
	pages: number;
	files: number;
	/** Folders that aren't also a page. */
	folders?: number;
}

export type Kind = 'folder' | 'page' | 'file';

/** What is kept of a page when only its text or only what is in it is deleted, in words. */
interface Keeps {
	isText: boolean;
	words: string;
}

/** What is in them, and the pages and files that are in none of them. */
export interface Contents {
	/** What it is, when it is only one. */
	kind?: Kind;
	/** How many are folders with no page of their own. */
	plainFolders?: number;
	inside?: Counted;
	loose?: Counted;
	/** Some of the pages have pages in them. */
	isInPages?: boolean;
	/** Of some of the pages, only the text was removed. */
	hasTextOnly?: boolean;
	keeps?: Keeps;
}

export interface Group extends NoticeGroup, Contents {
	title: string | null;
}

/** A file, or a folder with how much is in it, copied into Compound's folder. */
export interface Copied extends Counted {
	path: string;
	dir: boolean;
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
	if (Array.isArray(detail.pages)) {
		return (detail.pages as { id: string }[]).map((page) => page.id);
	}
	// A page moved with both its folder and its note is one page.
	if (Array.isArray(detail.pageIds)) return [...new Set(detail.pageIds as string[])];
	return notice.page ? [notice.page] : [];
}

export function groupFrom(store: SyncStore, nodes: NodeRow[]): NoticeGroup & Contents {
	const items = itemsOf(store, nodes);
	return {
		items: nodes.length,
		folders: nodes.filter((node) => node.dirPath !== null).length,
		pages: nodes.reduce(
			(sum, node) =>
				sum +
				(node.kind === 'teamspace' || node.kind === 'private' ? 0 : 1) +
				(node.dirPath !== null ? store.below(node.id).length : 0),
			0
		),
		...(items.length === nodes.length ? contentsOf(items) : {})
	};
}

export function groupOf(store: SyncStore, notice: NoticeRow): Group {
	const detail = detailOf(notice);
	const ids = pagesOf(notice);
	const first = ids[0] ? store.node(ids[0]) : null;
	const title = notice.name ?? first?.title ?? null;
	if (detail.group) {
		const copied = notice.kind === 'copy-ask' ? copiedIn(notice) : [];
		return { title, ...detail.group, ...(copied.length > 0 ? contentsOf(copied) : {}) };
	}
	if (notice.kind === 'delete-ask' && Array.isArray(detail.pages)) {
		const pages = detail.pages as DeletedPage[];
		return {
			title,
			items: pages.length,
			folders: pages.filter((page) => page.dir === true).length,
			pages: Number(detail.count) || pages.length,
			...countedIn(store, pages)
		};
	}
	const nodes = ids.map((id) => store.node(id)).filter((node) => node !== null);
	if (nodes.length === ids.length && nodes.length > 0) {
		const now = notice.kind === 'move-ask' ? countedIn(store, nodes) : null;
		return { title, ...groupFrom(store, nodes), ...now };
	}
	return { title, items: Math.max(1, ids.length), folders: 0, pages: Math.max(1, ids.length) };
}

/** One page, file or folder a question is about, with what is in it. */
interface Item {
	name: string;
	/** The folder it is in. */
	place: string | null;
	kind: Kind;
	inside: Counted;
	keeps?: Keeps | undefined;
}

/** The name of the file at a path. A note's name is given without ".md", as Obsidian shows it. */
const nameAt = (path: string): string => inOneRow(baseName(path).replace(/\.md$/i, ''));

const inOneRow = (name: string): string => name.replace(/\s+/g, ' ');

const isEmpty = ({ pages, files, folders = 0 }: Counted): boolean => pages + files + folders === 0;

/** A folder, or a page with others in it. */
const hasInside = ({ kind, inside }: Item): boolean => kind === 'folder' || !isEmpty(inside);

/** Each live page by its id, and the pages in each page. Kept until the next write to the store. */
interface Tree {
	writes: number | string;
	rows: Map<string, TreeRow>;
	under: Map<string, TreeRow[]>;
}
const trees = new WeakMap<SyncStore, Tree>();

function treeOf(store: SyncStore): Tree {
	const writes = store.writes();
	const held = trees.get(store);
	if (held?.writes === writes) return held;
	const tree: Tree = { writes, rows: new Map(), under: new Map() };
	for (const row of store.tree()) {
		tree.rows.set(row.id, row);
		if (!row.parent) continue;
		const beside = tree.under.get(row.parent);
		if (beside) beside.push(row);
		else tree.under.set(row.parent, [row]);
	}
	trees.set(store, tree);
	return tree;
}

/** The folder a page's own pages are in, as Finder and Obsidian show it. */
export const folderFor = (row: Pick<TreeRow, 'dirPath' | 'filePath' | 'title'>): string | null =>
	row.dirPath ?? row.filePath?.replace(/\.md$/i, '') ?? (row.title || null);

/** The same for a page by its id, or null when it isn't there any more. */
export function folderOf(store: SyncStore, id: string | null | undefined): string | null {
	const node = id ? store.node(id) : null;
	return node?.state === 'live' ? folderFor(node) : null;
}

/** The pages that are still there, each by the name of its file or folder on this device. */
function itemsOf(store: SyncStore, pages: readonly DeletedPage[]): Item[] {
	const { rows, under } = treeOf(store);
	const asked = new Set(pages.map(({ id }) => id));
	return pages.flatMap((page) => {
		const row = rows.get(page.id);
		if (!row) return [];
		const parent = row.parent ? rows.get(row.parent) : undefined;
		const dir = page.dir === false ? null : row.dirPath;
		const file = page.file === false ? null : row.filePath;
		const path = file ?? dir;
		const inside = { pages: 0, files: 0, folders: 0 };
		const isText = page.dir === false && row.dirPath !== null;
		// The set grows as it is read, and no page is read twice.
		const below = new Set(under.get(row.id));
		for (const child of below) {
			// What stays in a page whose text goes doesn't include what the question is about too.
			if (isText && asked.has(child.id)) continue;
			if (child.kind === 'file') inside.files++;
			else if (child.filePath !== null || child.dirPath === null) inside.pages++;
			else inside.folders++;
			for (const next of under.get(child.id) ?? []) below.add(next);
		}
		const isInside = page.file === false && row.filePath !== null;
		return [
			{
				name: path === null ? inOneRow(row.title || 'Untitled') : nameAt(path),
				place: (parent && folderFor(parent)) ?? (path === null ? null : dirName(path) || null),
				kind: row.kind === 'file' ? 'file' : file === null && dir !== null ? 'folder' : 'page',
				inside: isText ? { pages: 0, files: 0 } : inside,
				...(isText ? { keeps: keepsPage(inside) } : {}),
				...(isInside ? { keeps: keepsText(nameAt(row.filePath!)) } : {})
			}
		];
	});
}

/** When only a page's text is deleted. */
function keepsPage(inside: Counted): Keeps {
	const within = contents(inside);
	return {
		isText: true,
		words: `The page${within && ` and the ${within} in it`} won't be deleted.`
	};
}

/** When only what is in a page is deleted. */
const keepsText = (name: string): Keeps => ({
	isText: false,
	words: `The page “${name}” won't be deleted.`
});

function contentsOf(items: readonly Item[]) {
	const inside = { pages: 0, files: 0, folders: 0 };
	const loose = { pages: 0, files: 0 };
	for (const item of items) {
		inside.pages += item.inside.pages;
		inside.files += item.inside.files;
		inside.folders += item.inside.folders ?? 0;
		if (item.kind !== 'folder') loose[item.kind === 'file' ? 'files' : 'pages']++;
	}
	return {
		...(items.length === 1 ? { kind: items[0]!.kind } : {}),
		plainFolders: items.filter(({ kind }) => kind === 'folder').length,
		inside,
		loose,
		isInPages: items.some((item) => item.kind === 'page' && hasInside(item)),
		hasTextOnly: items.some(({ keeps }) => keeps?.isText)
	};
}

/** These as one group, or null for none. */
function groupedAs(items: readonly Item[]) {
	const [first] = items;
	if (!first) return null;
	return {
		title: first.name,
		items: items.length,
		folders: items.filter(hasInside).length,
		...contentsOf(items),
		...(items.length === 1 && first.keeps ? { keeps: first.keeps } : {})
	};
}

/** These pages as they are now, or null when none of them are there any more. */
const countedIn = (store: SyncStore, pages: readonly DeletedPage[]) =>
	groupedAs(itemsOf(store, pages));

function copiedIn(notice: NoticeRow): Item[] {
	const { copied } = detailOf(notice);
	return Array.isArray(copied)
		? (copied as Copied[]).map(({ path, dir, pages, files, folders = 0 }) => ({
				...itemAt(path),
				...(dir ? { kind: 'folder' as const } : {}),
				inside: { pages, files, folders }
			}))
		: [];
}

/** A file by its path in the folder. */
const itemAt = (path: string): Item => ({
	name: nameAt(path),
	place: dirName(path) || null,
	kind: /\.md$/i.test(path) ? 'page' : 'file',
	inside: { pages: 0, files: 0 }
});

/** What was in the folder before the first sync, with what is in a folder counted there. */
function fromBefore(store: SyncStore): Item[] {
	const paths = (part: 'd' | 'f') => store.entries(`${FROM_BEFORE}${part}`).map(([, path]) => path);
	const tops = new Map<string, Item & { inside: Required<Counted> }>();
	const topOf = (path: string) => {
		let top: Item | undefined;
		for (let at = dirName(path); at; at = dirName(at)) top = tops.get(at) ?? top;
		return top as (Item & { inside: Required<Counted> }) | undefined;
	};
	for (const path of paths('d').sort()) {
		const top = topOf(path);
		if (top) top.inside.folders++;
		else {
			const inside = { pages: 0, files: 0, folders: 0 };
			tops.set(path, { ...itemAt(path), kind: 'folder', inside });
		}
	}
	const loose: Item[] = [];
	for (const path of paths('f')) {
		const item = itemAt(path);
		const top = topOf(path);
		if (top) top.inside[item.kind === 'file' ? 'files' : 'pages']++;
		else loose.push(item);
	}
	return [...tops.values(), ...loose];
}

/** These pages as they are now, as a group to name in a line, or null when none are there any more. */
export function groupNow(store: SyncStore, pages: readonly DeletedPage[]): Group | null {
	const counted = countedIn(store, pages);
	return (
		counted && { ...counted, pages: counted.items + counted.inside.pages + counted.inside.files }
	);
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

const contents = ({ folders = 0, pages, files }: Counted): string =>
	listOf([
		...(folders > 0 ? [plural(folders, 'folder', 'folders')] : []),
		...(pages > 0 ? [plural(pages, 'page', 'pages')] : []),
		...(files > 0 ? [plural(files, 'file', 'files')] : [])
	]);

const inBrackets = (words: string) => (words ? ` (${words})` : '');

export function namedGroup(group: Group): string {
	const named = `“${group.title === '' ? 'Untitled' : (group.title ?? 'A page')}”`;
	const { kind, inside, loose, plainFolders = group.folders } = group;
	if (!inside || !loose) return groupNamed(group, named);
	const within = contents(inside);
	if (group.items <= 1) {
		const words = kind === 'page' && within ? `with ${within} in it` : within;
		return `${kind ? `the ${kind} ` : ''}${named}${inBrackets(words)}`;
	}
	// Without these words, what is inside could be read as what the folders are.
	const isUnclear = loose.pages + loose.files + (inside.folders ?? 0) > 0;
	const them = plainFolders === 1 && !group.isInPages ? 'it' : 'them';
	const counts = listOf([
		...(loose.pages > 0 ? [plural(loose.pages, 'page', 'pages')] : []),
		...(loose.files > 0 ? [plural(loose.files, 'file', 'files')] : []),
		...(plainFolders > 0 ? [plural(plainFolders, 'folder', 'folders')] : [])
	]);
	return `${counts}${inBrackets(within && isUnclear ? `with ${within} in ${them}` : within)}`;
}

export function forms(group: Group) {
	const one = group.items <= 1;
	return {
		it: one ? 'it' : 'them',
		was: one ? 'was' : 'were',
		isNow: one ? "It's" : "They're",
		stays: one ? 'stays' : 'stay',
		where: one ? 'where it was' : 'where they were'
	};
}

/** "A", "A and B", or "A, B and C". */
const listOf = (items: readonly string[]): string =>
	[items.slice(0, -1).join(', '), items.at(-1)].filter(Boolean).join(' and ');

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export interface FolderWords {
	yours: string;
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
	if (loses > 0) parts.push(`${who(loses)} ${loses === 1 ? 'loses' : 'lose'} access`);
	if (changes > 0) {
		parts.push(`${who(changes)} ${changes === 1 ? 'gets' : 'get'} a different level of access`);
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

/**
 * A question and the text under it. They are kept apart because a page's name can have a question
 * mark in it.
 */
export interface Question {
	title: string;
	text: string;
}

export const inOneLine = ({ title, text }: Question): string => `${title} ${text}`;

/**
 * `place` is the folder the pages go to. `device` is where they were moved, or null when they were
 * picked in the plugin's list of pages, where nothing has moved yet.
 */
export function moveQuestion(
	group: Group,
	place: string,
	from: string | null,
	ask: AccessChange,
	device: string | null
): Question {
	const { it, was } = forms(group);
	const named = namedGroup(group);
	const who = whoChanges(ask, place);
	const way = `${from ? ` from “${from}”` : ''}${place ? ` to “${place}”` : ''}`;
	return {
		title: device
			? `${capital(named)} ${was} moved${way} on this ${device}. Move ${it} in Compound too?`
			: `Move ${named}${way}?`,
		text: `This changes who can open ${it}${who ? `: ${who}` : ''}.${device ? ` ${backUnlessMoved(group)}` : ''}`
	};
}

/** Where what was moved is while the question about it is open. */
export function backUnlessMoved(group: Group): string {
	const { isNow, where, stays } = forms(group);
	return `${isNow} back ${where} and ${stays} there unless you choose Move.`;
}

export function copyQuestion(
	group: Group,
	place: string,
	from: readonly string[],
	device: string
): Question {
	const listed = from.length > 0 ? ` from ${listOf(from.map((name) => `“${name}”`))}` : '';
	const { it, was, isNow } = forms(group);
	const isOneNote = group.items <= 1 && group.folders === 0;
	const has = group.items <= 1 ? 'It has' : 'They include';
	const oneIs = listed ? `It's${listed}` : "It's a copy of another page";
	const what = isOneNote ? oneIs : `${has} copies of pages${listed}`;
	const opens = `everyone who can open “${place}” will be able to open ${isOneNote ? 'it' : 'them'}`;
	return {
		title: `${capital(namedGroup(group))} ${was} added to “${place}” on this ${device}. Add ${it} to Compound too?`,
		text: `${what}. If you add ${it}, ${opens}. ${isNow} only on this ${device} for now.`
	};
}

/** `from` is the folder all of it was in, when it was all in one. */
export function deleteQuestion(group: Group, from: string | null, device: string): Question {
	const { it, was, isNow, stays } = forms(group);
	const { keeps, hasTextOnly } = group;
	const gone = `${from ? `“${from}” on ` : ''}this ${device}`;
	const named = `${keeps?.isText ? 'only the text of ' : ''}${namedGroup(group)}`;
	// Trash has whole pages, so text deleted on its own isn't there.
	const after = hasTextOnly
		? ''
		: `If you delete ${it}, you can restore ${it} from Trash on the Compound website for 30 days.`;
	return {
		title: `${capital(named)} ${was} removed from ${gone}. Delete ${it} in Compound too, for everyone?`,
		text: [
			`${isNow} back on this ${device} and ${stays} there unless you choose Delete.`,
			keeps?.words ?? after
		]
			.filter(Boolean)
			.join(' ')
	};
}

/** Shown from the yes to a delete until all of it is deleted. */
export function deletingLine(group: Group | null): string {
	return `Compound still has to delete ${group ? namedGroup(group) : 'some pages'}.`;
}

/** Why pages the person said yes to deleting weren't deleted. */
export function keptLine(group: Group, why: NotDeleted, device: string): string {
	const one = group.items <= 1;
	const named = namedGroup(group);
	const not = one ? "it wasn't" : "they weren't";
	switch (why) {
		case 'stuck':
			return `${capital(named)} couldn't be removed from this ${device}, so ${not} deleted in Compound.`;
		case 'not-allowed':
			return `You don't have permission to delete ${named}, so ${not} deleted.`;
		case 'failed':
			return `Compound couldn't delete ${named}.`;
		default:
			return `${capital(named)} ${one ? 'has' : 'have'} changed, so ${not} deleted.`;
	}
}

/** Why this line says pages weren't deleted, or null when it is about something else. */
function notDeletedOf(notice: NoticeRow): NotDeleted | null {
	const { why, reason } = detailOf(notice);
	if (notice.kind === 'not-deleted') return why as NotDeleted;
	const isDelete = reason === 'changed' || reason === 'not-allowed' || reason === 'failed';
	return notice.kind === 'put-back' && isDelete ? reason : null;
}

/** The line for pages that weren't deleted, or null when this is about something else. */
export function keptLineOf(store: SyncStore, notice: NoticeRow, device: string): string | null {
	const why = notDeletedOf(notice);
	return why && keptLine(groupOf(store, notice), why, device);
}

/** How many pages and files are named on one line. The rest are counted, unless only one is left. */
const NAMED_IN_ONE = 5;

/** How many lines a list has at most. Each place that shows one can scroll. */
const LINES = 500;

/** The folder that all of these are in, or null when they are in several. */
const oneFolder = (items: readonly { place: string | null }[]): string | null =>
	new Set(items.map((item) => item.place)).size === 1 ? items[0]!.place : null;

/** The word before each place in a list, or null when they are all in one. */
type Placed = 'in' | 'from' | null;

const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/**
 * A line for each folder, with what is in it, then a line for each place that has other pages and
 * files. Each says what it is, when they aren't all the same kind. Past `most` lines, the last one
 * counts the rest.
 */
function listLines(items: readonly Item[], most: number, placed: Placed): string[] {
	const sorted = [...items].sort(
		(a, b) => byName(a.place ?? '', b.place ?? '') || byName(a.name, b.name)
	);
	const where = (place: string | null) => (place && placed ? ` ${placed} “${place}”` : '');
	const isMixed = items.some(({ kind, keeps }) => keeps || kind !== items[0]!.kind);
	const lines: { text: string; items: Item[] }[] = [];
	const loose = new Map<string, Item[]>();
	for (const item of sorted) {
		const { name, place, kind, inside, keeps } = item;
		if (hasInside(item) || keeps) {
			const named = `${isMixed ? `the ${kind} ` : ''}“${name}”`;
			const within = contents(inside);
			const words = kind === 'folder' ? within || 'empty' : within && `with ${within} in it`;
			const what = keeps?.isText ? `only the text of ${named}` : `${named}${inBrackets(words)}`;
			lines.push({
				text: `${capital(what)}${where(place)}${keeps ? `. ${keeps.words}` : ''}`,
				items: [item]
			});
			continue;
		}
		const key = `${kind} ${place ?? ''}`;
		const beside = loose.get(key);
		if (beside) beside.push(item);
		else loose.set(key, [item]);
	}
	for (const within of loose.values()) {
		const { kind, place } = within[0]!;
		const names = within.map(({ name }) => `“${name}”`);
		const left = names.length - NAMED_IN_ONE;
		const named =
			left > 1 ? [...names.slice(0, NAMED_IN_ONE), `${left.toLocaleString('en-US')} more`] : names;
		const kinds = isMixed ? `The ${kind}${within.length > 1 ? 's' : ''} ` : '';
		lines.push({ text: `${kinds}${listOf(named)}${where(place)}`, items: within });
	}
	const shown = lines.length <= most ? lines : lines.slice(0, most - 1);
	return [
		...shown.map(({ text }) => text),
		...notListed(lines.slice(shown.length).flatMap((line) => line.items))
	];
}

/** The same things, each on its own, for a list that shows them with icons. */
function listItems(items: readonly Item[], most: number, placed: Placed): ListedItem[] {
	const sorted = [...items].sort(
		(a, b) =>
			Number(hasInside(b)) - Number(hasInside(a)) ||
			byName(a.place ?? '', b.place ?? '') ||
			byName(a.name, b.name)
	);
	const shown = sorted.length <= most ? sorted : sorted.slice(0, most - 1);
	return [
		...shown.map(({ name, place, kind, inside, keeps }) => {
			const within = contents(inside);
			const has = kind === 'folder' ? within || 'Empty' : within && `${within} in it`;
			return {
				kind,
				name,
				...(has ? { has } : {}),
				...(place && placed ? { place: `${capital(placed)} ${place}` } : {}),
				...(keeps
					? {
							kept: `Only ${keeps.isText ? 'its text' : 'the folder'} was removed. ${keeps.words}`
						}
					: {})
			};
		}),
		...notListed(sorted.slice(shown.length)).map((name) => ({ name }))
	];
}

/** How a list counts what it leaves out. */
function notListed(items: readonly Item[]): string[] {
	const rest = groupedAs(items);
	return rest ? [`${capital(namedGroup({ ...rest, pages: 0 }))} are not in this list.`] : [];
}

/** What a question is about, where the question itself doesn't name it. */
function listedIn(store: SyncStore, notice: NoticeRow): { items: Item[]; placed: Placed } | null {
	const detail = detailOf(notice);
	switch (notice.kind) {
		case 'delete-ask':
		case 'move-ask':
		case 'copy-ask': {
			const items =
				notice.kind === 'copy-ask' ? copiedIn(notice) : itemsOf(store, askedAbout(notice));
			if (items.length <= 1) return null;
			const word = notice.kind === 'move-ask' ? 'from' : 'in';
			return { items, placed: oneFolder(items) === null ? word : null };
		}
		case 'put-back':
		case 'not-deleted': {
			if (!notDeletedOf(notice)) return null;
			// What is kept of a page matters only before a delete.
			const items = itemsOf(store, askedAbout(notice)).map((item) => ({
				...item,
				keeps: undefined
			}));
			return items.length > 1 ? { items, placed: 'in' } : null;
		}
		case 'add-local':
			return { items: fromBefore(store), placed: 'in' };
		case 'changed-ask': {
			const paths = Array.isArray(detail.paths) ? (detail.paths as string[]) : [];
			return { items: paths.map(itemAt), placed: 'in' };
		}
		default:
			return null;
	}
}

/** The names and folders of what a question is about, in lines of words. */
export function questionList(store: SyncStore, notice: NoticeRow, most = LINES): string[] {
	const listed = listedIn(store, notice);
	return listed ? listLines(listed.items, most, listed.placed) : [];
}

/** The same, an item each. */
export function questionItems(store: SyncStore, notice: NoticeRow, most = LINES): ListedItem[] {
	const listed = listedIn(store, notice);
	return listed ? listItems(listed.items, most, listed.placed) : [];
}

/** The folder that all of these pages are in, or null when they are in several. */
export const folderOfAll = (store: SyncStore, ids: readonly string[]): string | null =>
	oneFolder(
		itemsOf(
			store,
			ids.map((id) => ({ id }))
		)
	);

const askedAbout = (notice: NoticeRow): DeletedPage[] => {
	const { pages } = detailOf(notice);
	return Array.isArray(pages) ? (pages as DeletedPage[]) : pagesOf(notice).map((id) => ({ id }));
};

/** The folder that everything in a question is in, or null when it is in several folders. */
export const fromFolder = (store: SyncStore, notice: NoticeRow): string | null =>
	oneFolder(itemsOf(store, askedAbout(notice)));

/** The folder that a move or a copy goes to, or an empty string when it isn't known. */
export function placeOf(store: SyncStore, notice: NoticeRow): string {
	const { to, place } = detailOf(notice);
	return (
		folderOf(store, notice.parent) ??
		(typeof to === 'string' ? dirName(to) : null) ??
		(typeof place === 'string' ? place : '')
	);
}

/** The question about a move, a copy or a delete, or null for any other kind. */
export function questionOf(store: SyncStore, notice: NoticeRow, device: string): Question | null {
	const { kind } = notice;
	if (kind !== 'move-ask' && kind !== 'copy-ask' && kind !== 'delete-ask') return null;
	const detail = detailOf(notice);
	const group = groupOf(store, notice);
	if (kind === 'delete-ask') return deleteQuestion(group, fromFolder(store, notice), device);
	const place = placeOf(store, notice);
	return kind === 'move-ask'
		? moveQuestion(group, place, fromFolder(store, notice), detail as AccessChange, device)
		: copyQuestion(group, place, detail.from as string[], device);
}

/** What a yes does to what a question is about. */
const DOES: Partial<Record<string, NonNullable<PluginNotice['does']>>> = {
	'delete-ask': 'delete',
	'move-ask': 'move',
	'copy-ask': 'add',
	'add-local': 'add'
};

/** A line in the panel, with what it is about. */
export function panelWords(
	store: SyncStore,
	notice: NoticeRow,
	question: Question | null,
	line: () => string
): Pick<PluginNotice, 'text' | 'does' | 'under' | 'list'> {
	const list = questionItems(store, notice);
	const does = DOES[notice.kind];
	return {
		text: question ? inOneLine(question) : line(),
		...(does ? { does } : {}),
		...(question ? { under: question.text } : {}),
		...(list.length > 0 ? { list } : {})
	};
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

/** The latest things to know. What is still to be deleted is always one of them, and goes last. */
export function toldNow(notices: readonly NoticeRow[]): NoticeRow[] {
	const told = notices.filter((notice) => !ASK_KINDS.includes(notice.kind));
	const isDeleting = ({ kind }: NoticeRow) => kind === 'deleting';
	return [...told.filter((notice) => !isDeleting(notice)).slice(-30), ...told.filter(isDeleting)];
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
