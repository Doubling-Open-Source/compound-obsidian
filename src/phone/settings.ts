import {
	Modal,
	PluginSettingTab,
	requireApiVersion,
	Setting,
	type App,
	type Plugin,
	type SettingDefinition
} from 'obsidian';
import type { PhoneKind } from '@compound/client-contract';
import { ago } from '../panel.ts';
import {
	accountRow,
	accountWords,
	notStartedRow,
	phoneStateWords,
	settingsWords,
	signOutWords,
	type PhoneState,
	type SettingsRow,
	type WelcomeAction,
	type WelcomeState
} from './screens.ts';

export interface SettingsHost {
	kind: PhoneKind;
	signedIn(): boolean;
	account(): { name: string; email: string } | null;
	phoneState(): PhoneState;
	lastSyncAt(): number | null;
	paused(): boolean;
	setPaused(paused: boolean): Promise<void>;
	syncNow(): void;
	diagnostics(): string;
	unsent(): number | null;
	welcomeState(): WelcomeState;
	act(action: WelcomeAction): Promise<void>;
	signOut(): Promise<void>;
}

class SignOutModal extends Modal {
	readonly #unsent: number | null;
	readonly #yes: () => void;

	constructor(app: App, unsent: number | null, yes: () => void) {
		super(app);
		this.#unsent = unsent;
		this.#yes = yes;
	}

	override onOpen(): void {
		const words = signOutWords(this.#unsent);
		this.setTitle(words.title);
		this.contentEl.createEl('p', { text: words.body });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(words.button)
					.setWarning()
					.onClick(() => {
						this.close();
						this.#yes();
					})
			);
	}

	override onClose(): void {
		this.contentEl.replaceChildren();
	}
}

interface Row {
	name: string;
	desc?: string;
	shown(): boolean;
	fill(setting: Setting): void;
}

export class PhoneSettingTab extends PluginSettingTab {
	readonly #host: SettingsHost;
	/** The account row as last drawn, and what the page said then. */
	#drawn: { row: HTMLElement; says: string } | null = null;

	constructor(app: App, plugin: Plugin, host: SettingsHost) {
		super(app, plugin);
		this.#host = host;
	}

	override getSettingDefinitions(): SettingDefinition[] {
		return this.#rows().map((row) => ({
			name: row.name,
			...(row.desc ? { desc: row.desc } : {}),
			visible: () => row.shown(),
			render: (setting) => row.fill(setting)
		}));
	}

	/** The page as Obsidian before 1.13.0 draws it, from the same rows. */
	display(): void {
		const root = this.containerEl;
		root.replaceChildren();
		for (const row of this.#rows()) {
			if (!row.shown()) continue;
			const setting = new Setting(root).setName(row.name);
			if (row.desc) setting.setDesc(row.desc);
			row.fill(setting);
		}
	}

	/**
	 * Draws the page again when what it says has changed while it is on screen. Signing in ends in
	 * the browser, so the person comes back to this page with nothing pressed on it.
	 */
	changed(): void {
		if (this.#drawn?.row.isConnected && this.#drawn.says !== this.#says()) this.#redraw();
	}

	#says(): string {
		const host = this.#host;
		return JSON.stringify([
			host.signedIn(),
			host.account(),
			host.welcomeState(),
			host.phoneState(),
			host.lastSyncAt(),
			host.paused()
		]);
	}

	#offer(setting: Setting, { desc, actions }: SettingsRow): void {
		setting.setDesc(desc);
		actions.forEach(({ action, label }, index) =>
			setting.addButton((button) => {
				button.setButtonText(label).onClick(() => {
					button.setDisabled(true);
					// The browser opens only if nothing is waited for before this.
					void this.#host.act(action).finally(() => this.#redraw());
				});
				if (index === 0) button.setCta();
			})
		);
	}

	#redraw(): void {
		if (requireApiVersion('1.13.0')) this.update();
		else this.display();
	}

	#rows(): Row[] {
		const host = this.#host;
		const signedIn = () => host.signedIn();
		const started = () => host.phoneState() !== 'not-started';
		return [
			{
				name: settingsWords.account,
				shown: () => true,
				fill: (setting) => {
					this.#drawn = { row: setting.settingEl, says: this.#says() };
					if (host.signedIn()) setting.setDesc(accountWords(true, host.account()));
					else this.#offer(setting, accountRow(host.welcomeState(), host.kind));
				}
			},
			{
				name: settingsWords.status,
				shown: signedIn,
				fill: (setting) => {
					if (!started()) {
						this.#offer(setting, notStartedRow(host.welcomeState(), host.kind));
						return;
					}
					const last = host.lastSyncAt();
					const state = phoneStateWords(host.phoneState(), host.kind);
					setting
						.setDesc(
							last
								? `${/[.?…]$/.test(state) ? state : `${state}.`} Last synced ${ago(last, Date.now())}.`
								: state
						)
						.addButton((button) =>
							host.paused()
								? button.setButtonText(settingsWords.turnOn).onClick(async () => {
										await host.setPaused(false);
										this.#redraw();
									})
								: button
										.setButtonText(settingsWords.syncNow)
										.setDisabled(['syncing', 'busy'].includes(host.phoneState()))
										.onClick(() => {
											host.syncNow();
											this.#redraw();
										})
						);
				}
			},
			{
				name: settingsWords.pause,
				shown: () => signedIn() && started(),
				fill: (setting) =>
					setting.addToggle((toggle) =>
						toggle.setValue(host.paused()).onChange(async (paused) => {
							await host.setPaused(paused);
							this.#redraw();
						})
					)
			},
			{
				name: settingsWords.diagnostics,
				desc: settingsWords.diagnosticsDetail,
				shown: signedIn,
				fill: (setting) =>
					setting.addButton((button) =>
						button.setButtonText('Copy').onClick(async () => {
							await navigator.clipboard.writeText(host.diagnostics());
							button.setButtonText(settingsWords.copied);
						})
					)
			},
			{
				name: settingsWords.anotherAccount,
				desc: settingsWords.anotherAccountDetail,
				shown: signedIn,
				fill: () => undefined
			},
			{
				name: settingsWords.signOutRow,
				shown: signedIn,
				fill: (setting) =>
					setting.addButton((button) =>
						button
							.setButtonText(settingsWords.signOut)
							.setWarning()
							.onClick(() =>
								new SignOutModal(this.app, host.unsent(), () => {
									void host.signOut().then(() => this.#redraw());
								}).open()
							)
					)
			}
		];
	}
}
