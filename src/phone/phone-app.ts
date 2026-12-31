import type { Answer, DeviceExchange, PhoneKind } from '@compound/client-contract';
import type { SyncConfig } from '@compound/sync-core/config';
import { PhoneSignedOut, PhoneSync, RecordsUnsaved, StoppedForPhone } from './host.ts';
import {
	obsidianSecrets,
	recordFiles,
	type ObsidianFiles,
	type ObsidianSecretStore
} from './obsidian-files.ts';
import { beginStart, setPaused, settleStart, type StartData } from './safe-start.ts';
import {
	phoneStateShort,
	type PhoneState,
	type WelcomeAction,
	type WelcomeState
} from './screens.ts';
import { newAttempt, PhoneSignIn, type HeldDevice, type NewAttempt } from './sign-in.ts';
import {
	checkVault,
	dropOldFilter,
	keepSettings,
	newVaultId,
	readMarker,
	setUpVault,
	type VaultCheck,
	type VaultFacts
} from './vault-setup.ts';
import { diagnostics } from './diagnostics.ts';
import * as timers from '../timers.ts';

export interface PhoneData extends StartData {
	install?: string;
	accountSeen?: string;
	endedByCompound?: boolean;
}

export interface PhoneAppDeps {
	kind: PhoneKind;
	version: string;
	obsidian: string;
	/** Built into the plugin, so nothing in a vault can change where secrets or tokens go. */
	config: SyncConfig;
	files: ObsidianFiles;
	pluginDir: string;
	secretStore: ObsidianSecretStore;
	facts: () => VaultFacts;
	loadData: () => Promise<PhoneData>;
	saveData: (data: PhoneData) => Promise<void>;
	openUrl: (url: string) => void;
	exchange(input: {
		code: string;
		verifier: string;
		version?: string;
	}): Promise<Answer<DeviceExchange>>;
	turnOff(device: Pick<HeldDevice, 'deviceId' | 'secret'>): Promise<unknown>;
	request: typeof fetch;
	fetch: typeof fetch;
	now: () => number;
	log: (event: string, fields?: Record<string, unknown>) => void;
	changed: () => void;
}

interface ReadySignIn {
	vault: string;
	setUp: boolean;
	attempt: NewAttempt;
}

export class PhoneApp {
	readonly deps: PhoneAppDeps;
	#data: PhoneData = {};
	#welcome: WelcomeState = { kind: 'start' };
	#vault: string | null = null;
	#sync: PhoneSync | null = null;
	#signIn: PhoneSignIn | null = null;
	#account: { name: string; email: string } | null = null;
	#running: AbortController | null = null;
	#state: PhoneState = 'synced';
	#signOuts = 0;
	#leaving: Promise<void> | null = null;
	#signedOut: Promise<void> = Promise.resolve();
	#signingIn: Promise<void> | null = null;
	#looking: Promise<void> | null = null;
	#ready: ReadySignIn | null = null;
	#settingUp: Promise<unknown> | null = null;
	#ending = 0;
	#codeTimer: unknown = null;
	#linking = 0;
	#opening: Promise<void> | null = null;
	#closed = false;

	constructor(deps: PhoneAppDeps) {
		this.deps = deps;
	}

	get kind(): PhoneKind {
		return this.deps.kind;
	}

	get sync(): PhoneSync | null {
		return this.#sync;
	}

	needsWelcome(): boolean {
		if (this.#sync === null) return true;
		if (this.#running !== null) return false;
		return !(this.paused() && this.#confirmed() && this.#state !== 'stopped');
	}

	#confirmed(): boolean {
		const person = this.#sync?.store.get('person') ?? null;
		return person !== null && this.#data.accountSeen === person;
	}

	problem(): PhoneState | null {
		const state = this.phoneState();
		if (state !== 'synced' && state !== 'syncing') return state;
		return this.needsWelcome() ? 'not-started' : null;
	}

	welcomeState(): WelcomeState {
		return this.#welcome;
	}

	async start(): Promise<void> {
		const loaded = await this.deps.loadData();
		this.#data = beginStart(
			{ ...loaded, install: loaded.install ?? crypto.randomUUID() },
			this.deps.version
		);
		await this.#saveData();
		await this.#look();
	}

	/** Checks whether Compound can use this vault, and goes on from there. */
	#look(): Promise<void> {
		this.#looking ??= this.#lookOnce().finally(() => {
			this.#looking = null;
		});
		return this.#looking;
	}

	async #lookOnce(): Promise<void> {
		const check = await checkVault(this.deps.files, this.deps.facts());
		if (
			check.kind === 'has-notes' ||
			check.kind === 'icloud' ||
			check.kind === 'obsidian-sync' ||
			check.kind === 'mac'
		) {
			this.#show({ kind: check.kind });
			return;
		}
		this.#welcome = { kind: 'start' };
		const vault = check.kind === 'ours' ? check.marker.vault : null;
		if (vault !== this.#vault) this.#signIn = null;
		this.#vault = vault;
		await this.#getReady(check);
		if (this.#vault) {
			await keepSettings(this.deps.files, this.deps.facts().configDir).catch((error: unknown) =>
				this.deps.log('phone_settings_unsaved', { error: String(error) })
			);
			if (this.#device()) {
				await this.#open(false);
				return;
			}
		}
		this.#show(this.#data.endedByCompound ? { kind: 'signed-out' } : { kind: 'start' });
	}

	async #saveData(): Promise<void> {
		try {
			await this.deps.saveData(this.#data);
		} catch (error) {
			this.deps.log('phone_settings_unsaved', { error: String(error) });
		}
	}

	#device(): HeldDevice | null {
		return this.#vault ? this.#signInFlow().device() : null;
	}

	async #turnOff({ deviceId, secret }: Pick<HeldDevice, 'deviceId' | 'secret'>): Promise<void> {
		try {
			await this.deps.turnOff({ deviceId, secret });
		} catch (error) {
			this.deps.log('phone_sign_out_not_sent', { error: String(error) });
		}
	}

	#signInFlow(): PhoneSignIn {
		if (this.#signIn) return this.#signIn;
		const { deps } = this;
		const flow = new PhoneSignIn({
			secrets: obsidianSecrets(deps.secretStore),
			vault: this.#vault!,
			site: deps.config.site,
			kind: deps.kind,
			name: deps.config.deviceName,
			version: deps.version,
			now: deps.now,
			exchange: (input) => deps.exchange(input)
		});
		this.#signIn = flow;
		return flow;
	}

	#open(againToday: boolean): Promise<void> {
		this.#opening ??= this.#openOnce(againToday).finally(() => {
			this.#opening = null;
		});
		return this.#opening;
	}

	async #openOnce(againToday: boolean): Promise<void> {
		const { deps } = this;
		const before = this.#signOuts;
		const opened = await PhoneSync.open(
			{
				config: deps.config,
				files: deps.files,
				storeFiles: recordFiles(deps.files, deps.pluginDir),
				secrets: obsidianSecrets(deps.secretStore),
				owner: { vault: this.#vault!, install: this.#data.install! },
				kind: deps.kind,
				version: deps.version,
				request: deps.request,
				fetch: deps.fetch,
				now: deps.now,
				log: deps.log,
				onSettled: () => {
					if (this.#signOuts !== before) return;
					void this.#settled();
					if (!this.#account) void this.#nameAccount();
				},
				changed: () => {
					if (this.#signOuts === before && this.#sync && !this.#closed) deps.changed();
				},
				oldCopiesGone: () => dropOldFilter(deps.files, deps.facts().configDir)
			},
			{ againToday }
		).catch((error: unknown) => {
			if (error instanceof RecordsUnsaved) return 'restart' as const;
			throw error;
		});
		if (this.#signOuts !== before || this.#closed) {
			if (typeof opened !== 'string') await opened.sync.close();
			return;
		}
		if (opened === 'restart') {
			this.#state = 'stopped';
			this.#show({ kind: 'restart' });
			return;
		}
		if (opened === 'signed-out') {
			this.#show({ kind: 'start' });
			return;
		}
		if (opened === 'ask-again') {
			this.#show({ kind: 'again' });
			return;
		}
		this.#sync = opened.sync;
		this.#state = 'synced';
		if (!this.#confirmed()) {
			await this.#showAccount();
			return;
		}
		if (!this.#data.paused) this.#run();
		else {
			this.#state = 'paused';
			deps.changed();
			void opened.sync.countUnsent();
		}
	}

	async #showAccount(): Promise<void> {
		const sync = this.#sync;
		if (!sync) return;
		let account;
		try {
			account = await sync.account();
		} catch (error) {
			if (this.#sync !== sync) return;
			if (!(await this.#stopped(sync, error))) this.#show({ kind: 'account-trouble' });
			return;
		}
		if (this.#sync !== sync) return;
		this.#account = account;
		this.#show({ kind: 'account', name: account.name, email: account.email });
	}

	async #nameAccount(): Promise<void> {
		const sync = this.#sync;
		const account = await sync?.account().catch(() => null);
		if (!account || this.#sync !== sync) return;
		this.#account = account;
		this.deps.changed();
	}

	async act(action: WelcomeAction): Promise<void> {
		switch (action) {
			case 'sign-in':
				await this.signIn();
				return;
			case 'create':
				await this.signIn(true);
				return;
			case 'check':
				if (!this.#sync && !this.#opening && this.#linking === 0) await this.#look();
				return;
			case 'open-again': {
				const address = this.#signInFlow().pendingAddress();
				if (address) this.deps.openUrl(address);
				else await this.signIn();
				return;
			}
			case 'cancel':
				this.#signInFlow().cancel();
				this.#show({ kind: 'start' });
				return;
			case 'account':
				await this.#showAccount();
				return;
			case 'start': {
				const accountSeen = this.#sync?.store.get('person') ?? undefined;
				// Kept at once, so a phone closed before it has read much goes on by itself next time.
				await this.#sync?.save().catch(() => undefined);
				this.#data = { ...setPaused(this.#data, false), accountSeen };
				await this.#saveData();
				this.#run();
				return;
			}
			case 'sign-out':
				await this.signOut();
				return;
			case 'again':
				await this.#open(true);
				return;
		}
	}

	/** On iPhone the browser opens only before any await, so a sign-in is made ready early. */
	signIn(create = false): Promise<void> {
		this.#signingIn ??= this.#startSignIn(create)
			.catch(async (error: unknown) => {
				await this.#getReady();
				throw error;
			})
			.finally(() => {
				this.#signingIn = null;
			});
		return this.#signingIn;
	}

	async #startSignIn(create: boolean): Promise<void> {
		const ready = this.#takeReady();
		if (ready && (await this.#startReady(ready, create))) return;
		await this.#signedOut;
		if (this.#sync) {
			if (!this.#confirmed()) await this.#showAccount();
			return;
		}
		if (!this.#vault) {
			const check = await checkVault(this.deps.files, this.deps.facts());
			if (check.kind === 'ours') this.#vault = check.marker.vault;
			else if (check.kind === 'empty') {
				const configDir = this.deps.facts().configDir;
				this.#vault = (await setUpVault(this.deps.files, this.deps.now(), configDir)).vault;
			} else {
				this.#show({ kind: check.kind });
				return;
			}
		}
		if (this.#device()) {
			await this.#open(false);
			return;
		}
		const { address, shortCode } = await this.#signInFlow().start(create);
		this.#show({ kind: 'waiting', shortCode });
		this.deps.openUrl(address);
		await this.#getReady();
	}

	#fits(ready: ReadySignIn): boolean {
		return this.#vault === null ? ready.setUp : !ready.setUp && ready.vault === this.#vault;
	}

	async #getReady(known?: VaultCheck): Promise<void> {
		try {
			if (this.#ready && this.#fits(this.#ready)) return;
			let vault = this.#vault;
			if (vault === null) {
				const check = known ?? (await checkVault(this.deps.files, this.deps.facts()));
				if (check.kind !== 'empty') return;
				vault = newVaultId();
			}
			const ready = { vault, setUp: this.#vault === null, attempt: await newAttempt() };
			if (this.#fits(ready) && !(this.#ready && this.#fits(this.#ready))) this.#ready = ready;
		} catch (error) {
			this.deps.log('phone_sign_in_not_ready', { error: String(error) });
		}
	}

	#takeReady(): ReadySignIn | null {
		const ready = this.#ready;
		if (!ready || !this.#fits(ready) || this.#ending > 0) return null;
		if (this.#sync || this.#opening || this.#device()) return null;
		this.#ready = null;
		return ready;
	}

	async #startReady(ready: ReadySignIn, create: boolean): Promise<boolean> {
		if (this.#vault === null) {
			this.#vault = ready.vault;
			this.#signIn = null;
		}
		const flow = this.#signInFlow();
		let begun: { address: string; shortCode: string };
		try {
			begun = flow.begin(ready.attempt, create);
		} catch (error) {
			// The vault isn't set up yet, so the next press starts from the beginning.
			if (ready.setUp) {
				this.#vault = null;
				this.#signIn = null;
			}
			throw error;
		}
		const { address, shortCode } = begun;
		this.deps.openUrl(address);
		this.#show({ kind: 'waiting', shortCode });
		if (ready.setUp) {
			let setUp = false;
			const settingUp = this.#setUpEmpty(ready.vault);
			this.#settingUp = settingUp;
			try {
				setUp = await settingUp;
			} finally {
				if (this.#settingUp === settingUp) this.#settingUp = null;
				if (!setUp) {
					flow.cancel();
					this.#vault = null;
					this.#signIn = null;
					this.#show({ kind: 'start' });
				}
			}
			if (!setUp) return false;
		}
		await this.#getReady();
		return true;
	}

	async #setUpEmpty(vault: string): Promise<boolean> {
		const { files, facts, now } = this.deps;
		if ((await checkVault(files, facts())).kind !== 'empty') return false;
		await setUpVault(files, now(), facts().configDir, vault);
		return true;
	}

	/** The link back from the website: `obsidian://compound?code=…&state=…`. */
	async linked(params: Record<string, string>): Promise<void> {
		this.#linking++;
		try {
			await this.#linkedOnce(params);
		} finally {
			this.#linking--;
			this.#checkCode();
		}
	}

	async #linkedOnce(params: Record<string, string>): Promise<void> {
		await this.#signedOut;
		await this.#settingUp?.catch(() => undefined);
		if (!this.#vault) this.#vault = (await readMarker(this.deps.files))?.vault ?? null;
		if (!this.#vault) return;
		const outcome = await this.#signInFlow().link(params, true, () =>
			this.#show({ kind: 'signing-in' })
		);
		switch (outcome.kind) {
			case 'ignored':
				return;
			case 'expired':
			case 'refused':
				this.#show({ kind: outcome.kind });
				return;
			case 'cancelled':
				await this.#turnOff(outcome);
				return;
			case 'trouble': {
				const shortCode = this.#signInFlow().pendingCode();
				this.#show(
					shortCode ? { kind: 'waiting', shortCode, problem: 'trouble' } : { kind: 'start' }
				);
				return;
			}
			case 'signed-in':
				this.#data = { ...this.#data, endedByCompound: false };
				await this.#saveData();
				try {
					await this.#open(false);
				} catch (error) {
					// The sign-in is kept, so Sign in opens the vault again without the browser.
					this.#show({ kind: 'start' });
					throw error;
				}
				return;
		}
	}

	#run(): void {
		const sync = this.#sync;
		if (!sync || this.#running || this.#closed) return;
		const running = new AbortController();
		this.#running = running;
		this.#state = 'synced';
		this.deps.changed();
		let stopped = false;
		void sync
			.run(running.signal)
			.catch(async (error: unknown) => {
				if (this.#sync !== sync) return;
				stopped = true;
				if (!(await this.#stopped(sync, error))) {
					this.deps.log('phone_run_failed', { error: String(error) });
				}
			})
			.finally(() => {
				if (this.#running !== running) return;
				this.#running = null;
				const again = running.signal.aborted && !stopped && !this.#closed;
				if (again && !this.#data.paused && this.#confirmed()) this.#run();
				else this.deps.changed();
			});
	}

	async #stopped(sync: PhoneSync, error: unknown): Promise<boolean> {
		if (error instanceof PhoneSignedOut) {
			const before = this.#signOuts;
			this.#sync = null;
			const ended = sync.close().then(async () => {
				if (this.#sync || this.#signOuts !== before) return;
				this.#data = { ...this.#data, endedByCompound: true };
				await this.#saveData();
				this.#state = 'signed-out';
				this.#show({ kind: 'signed-out' });
			});
			this.#signInWaitsFor(ended);
			await ended;
			return true;
		}
		if (error instanceof RecordsUnsaved) {
			this.#state = 'stopped';
			this.#show({ kind: 'restart' });
			return true;
		}
		if (error instanceof StoppedForPhone) {
			this.#state = error.why;
			this.#show({ kind: error.why });
			return true;
		}
		return false;
	}

	#signInWaitsFor(ended: Promise<void>): void {
		this.#ending++;
		const done = () => {
			this.#ending--;
		};
		ended.then(done, done);
		this.#signedOut = Promise.allSettled([this.#signedOut, ended]).then(() => undefined);
	}

	async #settled(): Promise<void> {
		this.#data = settleStart(this.#data);
		await this.#saveData();
	}

	/** Timers stop while Obsidian is in the background, so the sign-in code is checked here. */
	shown(): void {
		this.#sync?.shown();
		this.#checkCode();
	}

	hidden(): void {
		this.#sync?.hidden();
		void this.#settled();
	}

	signedIn(): boolean {
		if (this.#leaving) return false;
		return this.#sync !== null || this.#device() !== null;
	}

	account(): { name: string; email: string } | null {
		return this.#sync ? this.#account : null;
	}

	phoneState(): PhoneState {
		if (this.#state !== 'synced') return this.#state;
		if (!this.signedIn()) return 'signed-out';
		if (!this.#sync || !this.#confirmed()) return 'not-started';
		return this.#data.paused ? 'paused' : this.#sync.shownState();
	}

	shortState(): string {
		return phoneStateShort(this.phoneState());
	}

	lastSyncAt(): number | null {
		return Number(this.#sync?.store.get('lastSyncAt') ?? 0) || null;
	}

	paused(): boolean {
		return this.#data.paused === true;
	}

	async setPaused(paused: boolean): Promise<void> {
		this.#data = setPaused(this.#data, paused);
		if (paused) {
			this.#running?.abort();
			if (this.#state !== 'stopped') this.#state = 'synced';
		}
		await this.#saveData();
		if (!this.#data.paused && this.#confirmed()) this.#run();
		this.deps.changed();
	}

	syncNow(): void {
		this.#sync?.syncNow();
	}

	unsent(): number | null {
		return this.#sync?.unsent() ?? null;
	}

	diagnostics(): string {
		const sync = this.#sync;
		return diagnostics({
			version: this.deps.version,
			kind: this.deps.kind,
			obsidian: this.deps.obsidian,
			deviceId: sync ? (this.#signInFlow().device()?.deviceId ?? null) : null,
			person: sync?.store.get('person') ?? null,
			vault: this.#vault ?? 'none',
			install: this.#data.install ?? 'none',
			state: this.phoneState(),
			lastSyncAt: this.lastSyncAt(),
			pages: sync?.store.countNodes() ?? 0,
			waiting: sync?.panelStatus().questions ?? 0,
			calls: sync?.api.calls ?? new Map(),
			recordsSaved: this.#state !== 'stopped'
		});
	}

	signOut(): Promise<void> {
		this.#leaving ??= this.#startLeaving().finally(() => {
			this.#leaving = null;
			this.deps.changed();
		});
		return this.#leaving;
	}

	#startLeaving(): Promise<void> {
		this.#signOuts++;
		this.#running?.abort();
		this.#running = null;
		const sync = this.#sync;
		this.#sync = null;
		this.#account = null;
		const done = this.#leave(sync);
		this.#signInWaitsFor(done);
		return done;
	}

	async #leave(sync: PhoneSync | null): Promise<void> {
		try {
			if (sync) await sync.signOut();
			else if (this.#vault) {
				const device = this.#device();
				if (device) await this.#turnOff(device);
				this.#signInFlow().forgetDevice();
				await recordFiles(this.deps.files, this.deps.pluginDir).clear?.();
			}
		} catch (error) {
			this.deps.log('phone_sign_out_failed', { error: String(error) });
		}
		this.#data = {
			...setPaused(this.#data, false),
			accountSeen: undefined,
			endedByCompound: false
		};
		await this.#saveData();
		this.#state = 'synced';
		this.#show({ kind: 'start' });
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#watchCode();
		this.#running?.abort();
		const closing = this.#sync?.close();
		// Turned off or updated in the ordinary way, so nothing went wrong with this start.
		await Promise.all([closing, this.#data.unsettledStarts ? this.#settled() : null]);
	}

	#show(state: WelcomeState): void {
		this.#welcome = state;
		this.#watchCode();
		this.deps.changed();
	}

	#watchCode(): void {
		timers.clearTimeout(this.#codeTimer);
		this.#codeTimer = null;
		if (this.#welcome.kind !== 'waiting' || this.#closed) return;
		const end = this.#signInFlow().runsOutAt();
		if (end === null) return;
		this.#codeTimer = timers.setTimeout(
			() => this.#checkCode(),
			Math.max(0, end - this.deps.now()) + 1
		);
	}

	#checkCode(): void {
		if (this.#welcome.kind !== 'waiting' || this.#linking > 0) return;
		const end = this.#signInFlow().runsOutAt();
		if (end !== null && this.deps.now() > end) this.#show({ kind: 'expired' });
		else this.#watchCode();
	}
}
