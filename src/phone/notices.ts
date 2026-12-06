import { stoppedBecause, type NoticeChoice, type PhoneKind } from '@compound/client-contract';
import type { AnswerWords } from '@compound/sync-core/answers';
import {
	deleteQuestion,
	fromOf,
	groupOf,
	movedBackLine,
	movedBackOf,
	putBackLine,
	removedLine,
	waitingMoveLine,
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
	the: 'the vault',
	trash: "Obsidian's trash"
};

function named(store: SyncStore, notice: NoticeRow): string {
	const title = notice.name ?? (notice.page ? store.node(notice.page)?.title : null);
	return title ? `“${title}”` : 'A page';
}

export function phoneNoticeActions(notice: NoticeRow): NoticeChoice[] {
	if (notice.kind === 'use-mine') return ['use-mine'];
	if (
		notice.kind === 'delete-ask' ||
		notice.kind === 'add-local' ||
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
		case 'delete-ask':
			return { yes: 'Delete', no: 'Keep in Compound' };
		case 'add-local':
			return { yes: 'Add to Compound', no: 'Keep in this vault' };
		case 'stopped':
			return { yes: 'Sync again' };
		case 'use-mine':
			return { 'use-mine': 'Use mine' };
		default:
			return {};
	}
}

export function phoneNoticeLine(store: SyncStore, notice: NoticeRow, kind: PhoneKind): string {
	const page = named(store, notice);
	const device = deviceWords[kind];
	const detail = notice.detail ? (JSON.parse(notice.detail) as Record<string, unknown>) : {};
	switch (notice.kind) {
		case 'use-mine':
			return `${page} changed here and in Compound at once. Compound's text was kept, and yours is saved as a version.`;
		case 'move-ask':
			return `Moving ${page} there changes who can open it. Make this move on the Compound website.`;
		case 'add-local': {
			const count = Number(detail.count);
			const one = count === 1;
			return `${count} ${one ? 'file' : 'files'} in this vault ${one ? "isn't" : "aren't"} in Compound. Add ${one ? 'it as a new page' : 'them as new pages'}?`;
		}
		case 'delete-ask':
			return deleteQuestion(groupOf(store, notice), phoneFolder);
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
			const why = movedBackOf(notice);
			const group = groupOf(store, notice);
			if (why) return movedBackLine(group, fromOf(notice), why);
			return putBackLine(group, typeof detail.kept === 'string' ? detail.kept : undefined);
		}
		case 'move-waiting':
			return waitingMoveLine(
				groupOf(store, notice),
				typeof detail.place === 'string' ? detail.place : ''
			);
		case 'not-uploaded':
			return `${page} stays on this ${device} and isn't uploaded.`;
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
		nothingWaiting: () => 'This is no longer waiting for an answer.',
		keptHere: `They stay on this ${deviceWords[kind]} only.`,
		leftAsItIs: 'Left as it is.',
		couldNotReach: "Can't reach Compound right now. Try again in a moment.",
		moveRefused: "Compound didn't accept the move.",
		accessChanged: 'Who can open it changed since. Make this move on the Compound website.',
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
