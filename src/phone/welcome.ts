import { ItemView, type WorkspaceLeaf } from 'obsidian';
import type { PhoneKind } from '@compound/client-contract';
import { welcomeWords, type WelcomeAction, type WelcomeState } from './screens.ts';

export const WELCOME_VIEW = 'compound-welcome';

export interface WelcomeHost {
	kind: PhoneKind;
	welcomeState(): WelcomeState;
	act(action: WelcomeAction): Promise<void>;
}

export class WelcomeView extends ItemView {
	readonly #host: WelcomeHost;

	constructor(leaf: WorkspaceLeaf, host: WelcomeHost) {
		super(leaf);
		this.#host = host;
	}

	getViewType(): string {
		return WELCOME_VIEW;
	}

	getDisplayText(): string {
		return 'Compound';
	}

	override getIcon(): string {
		return 'cloud';
	}

	override async onOpen(): Promise<void> {
		this.render();
	}

	render(): void {
		const root = this.contentEl;
		root.replaceChildren();
		root.classList.add('compound-welcome');
		const words = welcomeWords(this.#host.welcomeState(), this.#host.kind);
		root.createEl('h2', { cls: 'compound-welcome-title', text: words.title });
		for (const line of words.lines)
			root.createEl('p', { cls: 'compound-welcome-line', text: line });
		if (!words.actions.length) return;
		const buttons = root.createDiv({ cls: 'compound-welcome-buttons' });
		words.actions.forEach(({ action, label }, index) => {
			const button = buttons.createEl('button', { cls: index === 0 ? 'mod-cta' : [], text: label });
			button.addEventListener('click', () => {
				for (const other of buttons.querySelectorAll('button')) other.disabled = true;
				void this.#host.act(action).finally(() => this.render());
			});
		});
	}
}
