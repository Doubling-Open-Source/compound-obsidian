import type { PluginNotice, PluginStatus } from '@compound/client-contract/plugin';
import { progressWords } from '@compound/sync-core/lines';
import type { PhoneState } from './phone/screens.ts';

export function questionsIn(status: PluginStatus | null): number {
	if (!status) return 0;
	return status.questions ?? status.asks.length;
}

export function questionWords(count: number): string {
	return `${count.toLocaleString('en-US')} ${count === 1 ? 'question' : 'questions'} for you`;
}

export const QUESTION_NOTICE =
	'Compound has a question for you. Open the Compound panel to answer.';

export type StateWords = Record<PluginStatus['state'], string>;

export function statusBarWords(
	linked: boolean,
	status: PluginStatus | null,
	stateWords: StateWords
): string {
	if (!linked) return 'Not connected';
	if (!status) return 'Connecting…';
	const unsent = status.pages.reduce((sum, page) => sum + page.unsent, 0);
	if (unsent > 0) return `${unsent} unsent edit${unsent === 1 ? '' : 's'}`;
	const questions = questionsIn(status);
	if (questions > 0) return questionWords(questions);
	return progressLine(status) ?? stateWords[status.state];
}

export function progressLine(status: PluginStatus | null): string | null {
	if (status?.state !== 'synced' || !status.progress) return null;
	return progressWords(status.progress);
}

export interface PhoneShown {
	problem(): PhoneState | null;
	shortState(): string;
}

export function sideIconWords(
	status: PluginStatus | null,
	phone: PhoneShown | null
): string | null {
	const questions = questionsIn(status);
	if (questions > 0) return questionWords(questions);
	if (!phone) return null;
	return (phone.problem() ? null : progressLine(status)) ?? phone.shortState();
}

export function badgeText(count: number): string | null {
	if (count <= 0) return null;
	return count > 99 ? '99+' : String(count);
}

export class NewQuestions {
	readonly #seen = new Set<number>();

	/** True when a question arrived that isn't in `shownElsewhere`, such as one with its own popup. */
	arrived(status: PluginStatus, shownElsewhere: ReadonlySet<number> = new Set()): boolean {
		let fresh = false;
		for (const notice of status.asks) {
			if (this.#seen.has(notice.id)) continue;
			this.#seen.add(notice.id);
			if (!shownElsewhere.has(notice.id)) fresh = true;
		}
		return fresh;
	}
}

export type PanelSection =
	| { title: 'Questions for you'; notices: PluginNotice[] }
	| { title: 'Open pages' }
	| { title: 'Things to know'; notices: PluginNotice[] };

export function panelSections(status: PluginStatus): PanelSection[] {
	const sections: PanelSection[] = [];
	if (status.asks.length) sections.push({ title: 'Questions for you', notices: status.asks });
	if (status.pages.length) sections.push({ title: 'Open pages' });
	if (status.told.length) {
		sections.push({ title: 'Things to know', notices: [...status.told].reverse() });
	}
	return sections;
}

export function showBadge(icon: HTMLElement, count: number): void {
	const text = badgeText(count);
	icon.classList.toggle('compound-has-questions', text !== null);
	let badge = icon.querySelector<HTMLElement>('.compound-badge');
	if (text === null) {
		badge?.remove();
		return;
	}
	badge ??= icon.createSpan({ cls: 'compound-badge' });
	badge.textContent = text;
}
