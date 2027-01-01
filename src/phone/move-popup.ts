import { Modal, Setting, type App } from 'obsidian';
import { listIn } from '../question-list.ts';
import type { MovePopup } from './notices.ts';

/**
 * Asks about a move made in Obsidian: Don’t move or Move. Closing it another way is Don’t move. A
 * move Compound put back says why, with OK.
 */
export class MovePopupModal extends Modal {
	readonly #popup: MovePopup;
	readonly #answer: (yes: boolean) => void;
	readonly #closed: () => void;
	#answered = false;

	constructor(app: App, popup: MovePopup, answer: (yes: boolean) => void, closed: () => void) {
		super(app);
		this.#popup = popup;
		this.#answer = answer;
		this.#closed = closed;
	}

	/** Answers once, however often a button is pressed while the popup closes. */
	#say(yes: boolean): boolean {
		if (this.#answered) return false;
		this.#answered = true;
		this.#answer(yes);
		return true;
	}

	override onOpen(): void {
		const popup = this.#popup;
		this.titleEl.classList.add('compound-popup-title');
		this.setTitle(popup.title);
		if (popup.kind === 'told') {
			this.#answered = true;
			this.contentEl.createEl('p', { cls: 'compound-popup-text', text: popup.text });
			new Setting(this.contentEl).addButton((button) =>
				button
					.setButtonText('OK')
					.setCta()
					.onClick(() => this.close())
			);
			return;
		}
		const lead = this.contentEl.createEl('p', { cls: 'compound-popup-text' });
		lead.append(`Moving ${popup.it}`);
		if (popup.from) {
			lead.append(' from ');
			lead.createEl('b', { text: popup.from });
		}
		if (popup.place) {
			lead.append(' to ');
			lead.createEl('b', { text: popup.place });
		} else lead.append(' there');
		lead.append(` changes who can open ${popup.it}.`);
		for (const line of popup.lines)
			this.contentEl.createEl('p', { cls: 'compound-popup-text', text: line });
		listIn(this.contentEl, popup.list);
		new Setting(this.contentEl)
			.addButton((button) =>
				button.setButtonText('Don’t move').onClick(() => {
					if (this.#say(false)) this.close();
				})
			)
			.addButton((button) =>
				button
					.setButtonText('Move')
					.setCta()
					.onClick(() => {
						if (this.#say(true)) this.close();
					})
			);
	}

	override onClose(): void {
		this.contentEl.replaceChildren();
		this.#say(false);
		this.#closed();
	}
}

/** A question asked again, or after signing in again, is a new popup. */
const keyOf = (popup: MovePopup) => `${popup.id}|${popup.at}`;

/**
 * Shows each move question, and each move put back, once, one popup at a time, oldest first. A
 * question answered somewhere else before its turn is skipped. One whose answer couldn't reach
 * Compound shows again.
 */
export class MovePopups {
	readonly #app: App;
	readonly #due: () => MovePopup[];
	readonly #answer: (id: number, yes: boolean) => Promise<boolean>;
	readonly #shown = new Set<string>();
	readonly #waiting: MovePopup[] = [];
	#open: MovePopupModal | null = null;
	#stopped = false;

	constructor(
		app: App,
		due: () => MovePopup[],
		/** Gives true when the answer didn't go through, so the question is asked again. */
		answer: (id: number, yes: boolean) => Promise<boolean>
	) {
		this.#app = app;
		this.#due = due;
		this.#answer = answer;
	}

	/** Queues what is new and shows the next. Gives every notice id that has a popup. */
	check(): ReadonlySet<number> {
		if (this.#stopped) return new Set();
		const due = this.#due();
		const keys = new Set(due.map(keyOf));
		for (const key of this.#shown) if (!keys.has(key)) this.#shown.delete(key);
		for (const popup of due) {
			if (this.#shown.has(keyOf(popup))) continue;
			this.#shown.add(keyOf(popup));
			this.#waiting.push(popup);
		}
		this.#next();
		return new Set(due.filter((popup) => this.#shown.has(keyOf(popup))).map(({ id }) => id));
	}

	stop(): void {
		this.#stopped = true;
		this.#waiting.length = 0;
		this.#open?.close();
	}

	#next(): void {
		if (this.#open || this.#stopped) return;
		const still = new Set(this.#due().map(keyOf));
		let popup = this.#waiting.shift();
		while (popup && !still.has(keyOf(popup))) popup = this.#waiting.shift();
		if (!popup) return;
		const shown = popup;
		this.#open = new MovePopupModal(
			this.#app,
			shown,
			(yes) => void this.#reply(shown, yes),
			() => {
				this.#open = null;
				this.#next();
			}
		);
		this.#open.open();
	}

	async #reply(popup: MovePopup, yes: boolean): Promise<void> {
		if (this.#stopped) return;
		const again = await this.#answer(popup.id, yes);
		// The popup shows again at the next look, if the question is still waiting.
		if (again) this.#shown.delete(keyOf(popup));
	}
}
