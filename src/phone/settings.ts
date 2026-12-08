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
	accountWords,
	phoneStateWords,
	settingsWords,
	signOutWords,
	type PhoneState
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
	signIn(): void;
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
					setting.setDesc(accountWords(host.signedIn(), host.account()));
					if (host.signedIn()) return;
					setting.addButton((button) =>
						button
							.setButtonText(settingsWords.signIn)
							.setCta()
							.onClick(() => host.signIn())
					);
				}
			},
			{
				name: settingsWords.status,
				shown: signedIn,
				fill: (setting) => {
					const last = host.lastSyncAt();
					const state = phoneStateWords(host.phoneState(), host.kind);
					setting
						.setDesc(
							last
								? `${/[.?]$/.test(state) ? state : `${state}.`} Last synced ${ago(last, Date.now())}.`
								: state
						)
						.addButton((button) =>
							started()
								? button
										.setButtonText(settingsWords.syncNow)
										.setDisabled(host.paused())
										.onClick(() => {
											host.syncNow();
											this.#redraw();
										})
								: button.setButtonText(settingsWords.open).onClick(() => host.signIn())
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
