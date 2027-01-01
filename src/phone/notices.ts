import { stoppedBecause, type NoticeChoice, type PhoneKind } from '@compound/client-contract';
import type { ListedItem } from '@compound/client-contract/plugin';
import type { AnswerWords } from '@compound/sync-core/answers';
import { deletingNow } from '@compound/sync-core/deletes';
import {
	backUnlessMoved,
	forms,
	fromFolder,
	fromOf,
	deletingLine,
	groupOf,
	besideOf,
	inOneLine,
	keptLineOf,
	movedBackLine,
	movedBackOf,
	namedGroup,
	placeOf,
	putBackLine,
	questionItems,
	questionOf,
	removedLine,
	waitingMoveLine,
	whoChanges,
	type FolderWords
} from '@compound/sync-core/lines';
import { stopReasonOf, type NoticeRow, type SyncStore } from '@compound/sync-core/store';
import { KEPT_FOLDER } from './folder.ts';

const deviceWords: Record<PhoneKind, string> = {
	iphone: 'iPhone',
	ipad: 'iPad',
	android: 'Android phone'
};

const phoneFolder: FolderWords = {
	yours: 'this vault',
	trash: "Obsidian's trash"
};

/**
 * A popup about a move made in Obsidian, laid out as the website's: either the question for a move
 * that changes who can open a page, or why a move was put back.
 */
export type MovePopup =
	| {
			kind: 'ask';
			id: number;
			/** When it was asked. Asked again, it is a new popup. */
			at: number;
			title: string;
			/** "it" or "them", for "Moving it from Notes to Private changes who can open it." */
			it: string;
			/** The folder all of it is in, or null when it is in several. */
			from: string | null;
			place: string;
			lines: string[];
			/** What moves, by name, when it is more than one thing. */
			list: ListedItem[];
	  }
	| { kind: 'told'; id: number; at: number; title: string; text: string };

export function movePopup(store: SyncStore, notice: NoticeRow): MovePopup | null {
	if (notice.kind !== 'move-ask' && notice.kind !== 'put-back') return null;
	const group = groupOf(store, notice);
	if (notice.kind === 'move-ask') {
		const detail = notice.detail ? (JSON.parse(notice.detail) as Record<string, unknown>) : {};
		const place = placeOf(store, notice);
		const who = whoChanges(detail, place);
		const lines = [
			who ? `${who.charAt(0).toUpperCase()}${who.slice(1)}.` : 'Nobody gains or loses access.',
			backUnlessMoved(group)
		];
		return {
			kind: 'ask',
			id: notice.id,
			at: notice.at,
			title: `Move ${namedGroup(group)}?`,
			it: forms(group).it,
			from: fromFolder(store, notice),
			place,
			lines,
			list: questionItems(store, notice)
		};
	}
	const why = movedBackOf(notice);
	if (why?.reason !== 'changes-access' && why?.reason !== 'needs-full') return null;
	return {
		kind: 'told',
		id: notice.id,
		at: notice.at,
		title: `Couldn’t move ${namedGroup(group)}`,
		text: movedBackLine(group, fromOf(notice), why, phoneFolder)
	};
}

function named(store: SyncStore, notice: NoticeRow): string {
	const title = notice.name ?? (notice.page ? store.node(notice.page)?.title : null);
	return title ? `“${title}”` : 'A page';
}

export function phoneNoticeActions(notice: NoticeRow): NoticeChoice[] {
	if (notice.kind === 'use-mine') return ['use-mine'];
	if (
		notice.kind === 'move-ask' ||
		notice.kind === 'delete-ask' ||
		notice.kind === 'add-local' ||
		notice.kind === 'copy-ask' ||
		notice.kind === 'changed-ask' ||
		notice.kind === 'same-note-ask'
	) {
		return ['yes', 'no'];
	}
	if (notice.kind === 'stopped') return ['yes'];
	return [];
}

export function phoneNoticeButtons(notice: NoticeRow): Partial<Record<NoticeChoice, string>> {
	switch (notice.kind) {
		case 'move-ask':
			return { yes: 'Move', no: 'Don’t move' };
		case 'delete-ask':
			return { yes: 'Delete', no: 'Don’t delete' };
		case 'add-local':
		case 'copy-ask':
			return { yes: 'Add to Compound', no: 'Keep in this vault' };
		case 'stopped':
			return { yes: 'Sync again' };
		case 'use-mine':
			return { 'use-mine': 'Use mine' };
		default:
			return {};
	}
}

export const phoneQuestion = (store: SyncStore, notice: NoticeRow, kind: PhoneKind) =>
	questionOf(store, notice, deviceWords[kind]);

export function phoneNoticeLine(store: SyncStore, notice: NoticeRow, kind: PhoneKind): string {
	const page = named(store, notice);
	const device = deviceWords[kind];
	const detail = notice.detail ? (JSON.parse(notice.detail) as Record<string, unknown>) : {};
	switch (notice.kind) {
		case 'use-mine':
			return `${page} changed here and in Compound at once. Compound's text was kept, and yours is saved as a version.`;
		case 'move-ask':
		case 'copy-ask':
		case 'delete-ask':
			return inOneLine(phoneQuestion(store, notice, kind)!);
		case 'add-local': {
			const count = Number(detail.count);
			const one = count === 1;
			return `${count} ${one ? 'file' : 'files'} in this vault ${one ? "isn't" : "aren't"} in Compound. Add ${one ? 'it as a new page' : 'them as new pages'}?`;
		}
		case 'deleting':
			return deletingNow(store) ?? deletingLine(null);
		case 'not-deleted':
			return keptLineOf(store, notice, device) ?? '';
		case 'same-note-ask': {
			const to = String(detail.to);
			const folder = to.includes('/') ? to.slice(0, to.lastIndexOf('/')) : 'the top of the vault';
			const name = (to.split('/').at(-1) ?? to).replace(/\.md$/, '');
			return `“${name}” is missing from where it was, and a note with the same name and other text is in “${folder}”. Is it the same note?`;
		}
		case 'changed-ask': {
			const one = Number(detail.count) === 1;
			return `${String(detail.count)} ${one ? 'file' : 'files'} in this vault changed while Obsidian was closed. Send ${one ? 'this change' : 'these changes'} to Compound?`;
		}
		case 'put-back': {
			const kept = keptLineOf(store, notice, device);
			if (kept) return kept;
			const why = movedBackOf(notice);
			const group = groupOf(store, notice);
			if (why) return movedBackLine(group, fromOf(notice), why, phoneFolder);
			return putBackLine(group, typeof detail.kept === 'string' ? detail.kept : undefined);
		}
		case 'move-waiting':
			return waitingMoveLine(
				groupOf(store, notice),
				typeof detail.place === 'string' ? detail.place : ''
			);
		case 'not-uploaded': {
			const beside = besideOf(store, notice);
			return `${page}${beside ? ` in “${beside}”` : ''} stays on this ${device} and isn't uploaded.`;
		}
		case 'kept-on-mac':
			return `${page}: your changes stay on this ${device} only.`;
		case 'stopped':
			return `${page} stopped syncing because ${stoppedBecause(stopReasonOf(notice))}. Sync it again?`;
		case 'set-aside':
			return `${page} changed here and in Compound at once. Your copy is in “${String(detail.path)}”.`;
		case 'too-many':
			return 'This vault has too many files and folders. Some may not sync until there are fewer.';
		case 'not-synced':
			return `${page} isn't synced, because its path is too long.`;
		case 'not-saved':
			return `${page} couldn't be saved on this ${device}. Compound will try again.`;
		case 'removed':
			return removedLine(notice, phoneFolder);
		case 'same-name': {
			const paths = Array.isArray(detail.paths) ? (detail.paths as string[]) : [];
			const names = paths.map((path) => `“${path.split('/').at(-1)}”`);
			return `${names.join(' and ')} have names that differ only in capital letters, so neither is synced. Rename one of them.`;
		}
		default:
			return `${page} needs a look.`;
	}
}

export function phoneAnswerWords(kind: PhoneKind): AnswerWords {
	return {
		device: deviceWords[kind],
		nothingWaiting: () => 'This is no longer waiting for an answer.',
		keptHere: `They stay on this ${deviceWords[kind]} only.`,
		leftAsItIs: 'Left as it is.',
		couldNotReach: "Can't reach Compound right now. Try again in a moment.",
		moveRefused: "Compound didn't accept the move.",
		accessChanged: 'Who can open it changed since you were asked. Answer the new question.',
		moved: 'Moved.',
		adding: 'Adding them.',
		deleted: 'Deleted.',
		syncingAgain: 'Syncing it again.',
		nothingToAnswer: 'There is nothing to answer here.',
		notAccepted: "Compound didn't take your text. You may no longer be able to edit this page.",
		textIn: 'Your text is in.'
	};
}

export function phoneChangedAnswer(yes: boolean): string {
	return yes
		? 'Sending them to Compound.'
		: `Your copies are in the “${KEPT_FOLDER}” folder, and Compound's copies are back in their place.`;
}

export function phoneSameNoteAnswer(yes: boolean, to: string): string {
	return yes ? `It stays one note, now at “${to}”.` : `“${to}” goes to Compound as a new page.`;
}

export function phoneStoppedLine(store: SyncStore, notice: NoticeRow, kind: PhoneKind): string {
	return `${named(store, notice)} stopped syncing because ${stoppedBecause(stopReasonOf(notice))}. Your text is on this ${deviceWords[kind]}. Sync it again from the Compound panel.`;
}
