// Calls Compound's own server: its API, its files function and its Firebase project.
import {
	apiBuild,
	BUILD_HEADER,
	clientLimits,
	deviceCallBudgets,
	deviceCallRoutes,
	deviceRequest,
	READS_HEADER,
	type Answer,
	type DeviceCallInput,
	type DeviceCallName,
	type DeviceCallOutput
} from '@compound/client-contract';
import { firestoreDatabase } from '@compound/client-contract/database';
import { CallBudget, type BudgetStorage } from '@compound/text/call-budget';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
	connectAuthEmulator,
	inMemoryPersistence,
	initializeAuth,
	signInWithCustomToken,
	signOut,
	type Auth
} from 'firebase/auth';
import {
	connectDatabaseEmulator,
	forceWebSockets,
	getDatabase,
	goOffline,
	goOnline,
	type Database
} from 'firebase/database';
import {
	connectFirestoreEmulator,
	disableNetwork,
	doc,
	enableNetwork,
	initializeFirestore,
	onSnapshot,
	terminate,
	type Firestore
} from 'firebase/firestore';
import {
	connectFirestoreEmulator as connectLiteEmulator,
	getFirestore as getLite,
	terminate as terminateLite,
	type Firestore as LiteFirestore
} from 'firebase/firestore/lite';
import type { SyncConfig } from './config.ts';

export type DeviceBudget = CallBudget<DeviceCallName>;

export function deviceBudget(
	store: BudgetStorage | null,
	now: () => number,
	tab: string,
	documentsPerDay?: number
): DeviceBudget {
	return new CallBudget(deviceCallBudgets, store, now, tab, documentsPerDay);
}

const publicRoutes = new Set<DeviceCallName>(['exchangeDevice', 'deviceSession']);

export interface FileCall {
	method: 'GET' | 'POST' | 'PUT';
	path: RegExp;
	repeat: boolean;
}

export const fileCalls = {
	upload: { method: 'POST', path: /^\/upload$/, repeat: true },
	download: { method: 'GET', path: /^\/[^/]+$/, repeat: true },
	replace: { method: 'PUT', path: /^\/[^/]+$/, repeat: false },
	ticket: { method: 'POST', path: /^\/[^/]+\/ticket$/, repeat: true },
	useTicket: { method: 'GET', path: /^\/ticket\/[^/]+$/, repeat: false }
} as const satisfies Record<string, FileCall>;

export function fileCallOf(method: string, path: string): FileCall | null {
	return (
		Object.values(fileCalls).find((call) => call.method === method && call.path.test(path)) ?? null
	);
}

const isTimeout = (error: unknown) => (error as { name?: unknown } | null)?.name === 'TimeoutError';

export class Api {
	readonly #config: SyncConfig;
	readonly #budget: DeviceBudget;
	readonly #token: () => Promise<string | null>;
	// Node's fetch on a Mac, Obsidian's requestUrl on a phone.
	readonly #fetch: typeof fetch;
	readonly #fileFetch: typeof fetch;
	readonly #fileTries: number;
	readonly calls = new Map<string, number>();
	reads = 0;

	constructor(
		config: SyncConfig,
		budget: DeviceBudget,
		token: () => Promise<string | null>,
		fetchImpl: typeof fetch,
		fileFetch: typeof fetch = fetchImpl,
		options: { fileTries?: number } = {}
	) {
		this.#config = config;
		this.#budget = budget;
		this.#token = token;
		this.#fetch = fetchImpl;
		this.#fileFetch = fileFetch;
		this.#fileTries = Math.max(1, options.fileTries ?? 1);
	}

	async call<K extends DeviceCallName>(
		name: K,
		input: DeviceCallInput<K>
	): Promise<Answer<DeviceCallOutput<K>>> {
		if (!this.#budget.take(name)) return this.#budget.refusal(name);
		this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
		const { method, url, body } = deviceRequest(name, input);
		const headers: Record<string, string> = { [BUILD_HEADER]: String(apiBuild) };
		if (!publicRoutes.has(name)) {
			const token = await this.#token();
			if (!token) return { access: 'unavailable', reason: 'offline' };
			headers.authorization = `Bearer ${token}`;
		}
		if (body) headers['content-type'] = 'application/json';
		let response: Response;
		try {
			response = await this.#fetch(new URL(url, this.#config.api), {
				method,
				headers,
				...(body ? { body } : {}),
				signal: AbortSignal.timeout(clientLimits.tryTimeoutMs)
			});
		} catch (error) {
			// One that ran out of time may have reached Compound.
			if (!isTimeout(error)) this.#budget.giveBack(name);
			return { access: 'unavailable', reason: 'network' };
		}
		const said = response.headers.get(READS_HEADER);
		const reads = said === null ? NaN : Number(said);
		if (Number.isFinite(reads)) {
			this.reads += reads;
			this.#budget.settle(name, reads);
		}
		let answer: Answer<DeviceCallOutput<K>>;
		try {
			answer = (await response.json()) as Answer<DeviceCallOutput<K>>;
		} catch {
			return { access: 'unavailable', reason: 'server' };
		}
		if (!answer || typeof answer !== 'object' || !('access' in answer)) {
			return { access: 'unavailable', reason: 'server' };
		}
		if (answer.access === 'refused') this.#budget.noteRefused();
		return answer;
	}

	static canRetry(name: DeviceCallName): boolean {
		return deviceCallRoutes[name].retry;
	}

	async file(
		method: 'GET' | 'POST' | 'PUT',
		path: string,
		query: Record<string, string>,
		body?: Uint8Array
	): Promise<{ status: number; bytes?: Uint8Array; answer?: Answer<Record<string, unknown>> }> {
		const tries = fileCallOf(method, path)?.repeat ? this.#fileTries : 1;
		for (let tried = 1; ; tried++) {
			const sent = await this.#fileOnce(method, path, query, body);
			if (sent !== 'network' || tried >= tries) {
				return sent === 'network'
					? { status: 0, answer: { access: 'unavailable', reason: 'network' } }
					: sent;
			}
		}
	}

	async #fileOnce(
		method: 'GET' | 'POST' | 'PUT',
		path: string,
		query: Record<string, string>,
		body?: Uint8Array
	): Promise<
		{ status: number; bytes?: Uint8Array; answer?: Answer<Record<string, unknown>> } | 'network'
	> {
		if (!this.#budget.takeFile()) {
			return { status: 0, answer: { access: 'unavailable', reason: 'budget-stopped' } };
		}
		const token = await this.#token();
		if (!token) return { status: 0, answer: { access: 'unavailable', reason: 'offline' } };
		const url = new URL(`${this.#config.files}${path}`);
		for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
		this.calls.set(`files:${method}`, (this.calls.get(`files:${method}`) ?? 0) + 1);
		try {
			const response = await this.#fileFetch(url, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					[BUILD_HEADER]: String(apiBuild),
					...(body ? { 'content-type': 'application/octet-stream' } : {})
				},
				...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}),
				signal: AbortSignal.timeout(120_000)
			});
			const type = response.headers.get('content-type') ?? '';
			if (response.ok && !type.includes('application/json')) {
				return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
			}
			return {
				status: response.status,
				answer: (await response.json()) as Answer<Record<string, unknown>>
			};
		} catch {
			return 'network';
		}
	}
}

export class Cloud {
	readonly #app: FirebaseApp;
	readonly #auth: Auth;
	readonly #db: Firestore;
	readonly #config: SyncConfig;
	#lite: LiteFirestore | null = null;
	#database: Database | null = null;
	// Set on phones: the Realtime Database's fallback is slower and adds script tags to the page.
	readonly #webSocketsOnly: boolean;

	// Phones set `longPolling`, as streamed Firestore changes reached an iPhone up to 90 seconds late.
	constructor(
		config: SyncConfig,
		name: string,
		options: { webSocketsOnly?: boolean; longPolling?: boolean } = {}
	) {
		this.#config = config;
		this.#webSocketsOnly = options.webSocketsOnly ?? false;
		this.#app = initializeApp(
			{
				apiKey: config.apiKey,
				projectId: config.projectId,
				authDomain: `${config.projectId}.firebaseapp.com`,
				...(config.databaseURL ? { databaseURL: config.databaseURL } : {})
			},
			name
		);
		this.#auth = initializeAuth(this.#app, { persistence: inMemoryPersistence });
		if (config.authEmulator) {
			connectAuthEmulator(this.#auth, config.authEmulator, { disableWarnings: true });
		}
		this.#db = initializeFirestore(
			this.#app,
			options.longPolling ? { experimentalForceLongPolling: true } : {},
			firestoreDatabase
		);
		if (config.firestoreEmulator) {
			connectFirestoreEmulator(
				this.#db,
				config.firestoreEmulator.host,
				config.firestoreEmulator.port
			);
		}
	}

	get uid(): string | null {
		return this.#auth.currentUser?.uid ?? null;
	}

	live(): { full: Firestore; lite: LiteFirestore; database: Database } | null {
		const config = this.#config;
		if (!config.databaseURL) return null;
		if (!this.#lite) {
			this.#lite = getLite(this.#app, firestoreDatabase);
			if (config.firestoreEmulator) {
				connectLiteEmulator(
					this.#lite,
					config.firestoreEmulator.host,
					config.firestoreEmulator.port
				);
			}
		}
		if (!this.#database) {
			if (this.#webSocketsOnly) forceWebSockets();
			this.#database = getDatabase(this.#app, config.databaseURL);
			if (config.databaseEmulator) {
				connectDatabaseEmulator(this.#database, '127.0.0.1', config.databaseEmulator);
			}
		}
		return { full: this.#db, lite: this.#lite, database: this.#database };
	}

	async signIn(customToken: string): Promise<string> {
		const signed = await signInWithCustomToken(this.#auth, customToken);
		return signed.user.uid;
	}

	async idToken(): Promise<string | null> {
		const user = this.#auth.currentUser;
		if (!user) return null;
		try {
			return await user.getIdToken();
		} catch {
			return null;
		}
	}

	listen(
		key: string,
		onChange: (data: Record<string, unknown>) => void,
		onError: (error: Error) => void
	): () => void {
		let first = true;
		return onSnapshot(
			doc(this.#db, 'signals', key),
			(snapshot) => {
				if (first) {
					first = false;
					return;
				}
				onChange(snapshot.data() ?? {});
			},
			(error) => onError(error)
		);
	}

	// Phones call this when Obsidian returns after iOS paused it, or changes can be 15 seconds late.
	async reconnect(): Promise<void> {
		if (this.#database) {
			goOffline(this.#database);
			goOnline(this.#database);
		}
		await disableNetwork(this.#db);
		await enableNetwork(this.#db);
	}

	async close(): Promise<void> {
		if (this.#database) goOffline(this.#database);
		if (this.#lite) await terminateLite(this.#lite).catch(() => undefined);
		await signOut(this.#auth).catch(() => undefined);
		await terminate(this.#db).catch(() => undefined);
		await deleteApp(this.#app).catch(() => undefined);
	}
}
