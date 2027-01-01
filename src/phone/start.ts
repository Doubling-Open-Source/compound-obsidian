import { apiVersion, Notice, Platform, type App, type MobileAdapter, type Plugin } from 'obsidian';
import { clientLimits, type PhoneKind } from '@compound/client-contract';
import { Api, deviceBudget } from '@compound/sync-core/cloud';
import type { SyncConfig } from '@compound/sync-core/config';
import type { LinkOwner } from '../link.ts';
import { PhoneLink } from './link.ts';
import { MovePopups } from './move-popup.ts';
import { phoneAnswerWords } from './notices.ts';
import { PhoneApp, type PhoneData } from './phone-app.ts';
import { requestFetch } from './request.ts';
import { deviceWords, tryAgain, welcomeWords, type WelcomeAction } from './screens.ts';
import { PhoneSettingTab } from './settings.ts';
import { WELCOME_VIEW, WelcomeView } from './welcome.ts';

/** Compound's server addresses, built into the plugin at build time. */
declare const PHONE_CONFIG: Omit<SyncConfig, 'deviceName'> | undefined;
declare const PHONE_MODE_FOR_TESTS: boolean | undefined;
declare const PRODUCTION_PROJECT_FOR_TESTS: string | undefined;

export function phoneConfig(): SyncConfig | null {
	if (typeof PHONE_CONFIG === 'undefined') return null;
	if (typeof PHONE_MODE_FOR_TESTS !== 'undefined' && PHONE_MODE_FOR_TESTS) {
		if (typeof PRODUCTION_PROJECT_FOR_TESTS === 'undefined') return null;
		if (PHONE_CONFIG.projectId === PRODUCTION_PROJECT_FOR_TESTS) return null;
	}
	return { ...PHONE_CONFIG, deviceName: deviceWords[phoneKind()] };
}

export function phoneKind(): PhoneKind {
	if (Platform.isIosApp) return Platform.isTablet ? 'ipad' : 'iphone';
	return 'android';
}

export interface PhoneHost extends LinkOwner {
	app: App;
	manifest: { id: string; version: string };
	plugin: Plugin;
	changed(): void;
	/**
	 * Answers a question, saying the outcome unless `quiet`. Gives what was said, or null when
	 * Compound's sync didn't answer in time.
	 */
	answer(notice: number, choice: 'yes' | 'no', quiet?: boolean): Promise<string | null>;
}

export interface PhoneParts {
	app: PhoneApp;
	link: PhoneLink;
	popups: MovePopups;
	showWelcome(): Promise<void>;
}

export async function startPhone(host: PhoneHost, config: SyncConfig): Promise<PhoneParts> {
	const { app, plugin } = host;
	const files = app.vault.adapter as MobileAdapter;
	const request = requestFetch(config);
	let phone: PhoneApp | null = null;
	let settings: PhoneSettingTab | null = null;
	const link = new PhoneLink(host, () => phone?.sync?.link ?? null, apiVersion);
	const welcomeViews = () =>
		app.workspace
			.getLeavesOfType(WELCOME_VIEW)
			.map((leaf) => leaf.view)
			.filter((view): view is WelcomeView => view instanceof WelcomeView);
	const closeWelcome = () => {
		if (phone && !phone.needsWelcome()) app.workspace.detachLeavesOfType(WELCOME_VIEW);
	};
	const showWelcome = async () => {
		closeWelcome();
		if (!phone?.needsWelcome()) return;
		const open = welcomeViews();
		if (open.length) {
			for (const view of open) view.render();
			return;
		}
		await app.workspace.getLeaf(true).setViewState({ type: WELCOME_VIEW, active: true });
	};
	const signInApi = () =>
		new Api(
			config,
			deviceBudget(null, Date.now, 'sign-in', clientLimits.documentsPerDay),
			async () => null,
			request
		);
	phone = new PhoneApp({
		kind: phoneKind(),
		version: host.manifest.version,
		obsidian: apiVersion,
		config,
		files,
		pluginDir: `${app.vault.configDir}/plugins/${host.manifest.id}`,
		secretStore: app.secretStorage,
		facts: () => {
			// Obsidian Sync is on in every vault, but syncs only once it has a remote vault id.
			const sync = (
				app as unknown as {
					internalPlugins?: { getEnabledPluginById?(id: string): { vaultId?: unknown } | null };
				}
			).internalPlugins?.getEnabledPluginById?.('sync');
			return {
				basePath: files.basePath ?? null,
				configDir: app.vault.configDir,
				obsidianSync: typeof sync?.vaultId === 'string' && sync.vaultId.length > 0
			};
		},
		loadData: async () => (((await plugin.loadData()) ?? {}) as { phone?: PhoneData }).phone ?? {},
		saveData: async (data) => {
			const all = ((await plugin.loadData()) ?? {}) as Record<string, unknown>;
			await plugin.saveData({ ...all, phone: data });
		},
		openUrl: (url) => window.open(url),
		exchange: (input) => signInApi().call('exchangeDevice', input),
		turnOff: (device) =>
			signInApi().call('deviceSession', {
				...device,
				version: host.manifest.version,
				signOut: true
			}),
		request,
		fetch: request,
		now: Date.now,
		log: (event, fields) => console.debug(`compound: ${event}`, fields ?? ''),
		changed: () => {
			if (!link.ready) link.connect();
			closeWelcome();
			for (const view of welcomeViews()) view.render();
			settings?.changed();
			host.changed();
		}
	});
	const welcome = () => welcomeWords(phone.welcomeState(), phone.kind);
	/** Shows a message when a button's action fails, or Check again finds the vault still can't be used. */
	const act = async (action: WelcomeAction) => {
		try {
			await phone.act(action);
		} catch (error) {
			console.error('compound: phone_button_failed', { action, error: String(error) });
			new Notice(tryAgain);
			return;
		}
		const { title, actions } = welcome();
		if (action === 'check' && actions.some((next) => next.action === 'check')) new Notice(title);
	};
	plugin.registerView(
		WELCOME_VIEW,
		(leaf) =>
			new WelcomeView(leaf, { kind: phone.kind, welcomeState: () => phone.welcomeState(), act })
	);
	settings = new PhoneSettingTab(app, plugin, {
		kind: phone.kind,
		signedIn: () => phone.signedIn(),
		account: () => phone.account(),
		phoneState: () => phone.phoneState(),
		lastSyncAt: () => phone.lastSyncAt(),
		paused: () => phone.paused(),
		setPaused: (paused) => phone.setPaused(paused),
		syncNow: () => phone.syncNow(),
		diagnostics: () => phone.diagnostics(),
		unsent: () => phone.unsent(),
		welcomeState: () => phone.welcomeState(),
		act: (action) => act(action).then(showWelcome),
		signOut: () => phone.signOut()
	});
	plugin.addSettingTab(settings);
	const popups = new MovePopups(
		app,
		() => phone?.sync?.movePopups() ?? [],
		// Don’t move says nothing, as Cancel on the website. A Move that couldn't reach Compound is asked again.
		async (id, yes) => {
			const said = await host.answer(id, yes ? 'yes' : 'no', !yes);
			return said === null || said === phoneAnswerWords(phoneKind()).couldNotReach;
		}
	);
	await phone.start();
	return { app: phone, link, popups, showWelcome };
}
