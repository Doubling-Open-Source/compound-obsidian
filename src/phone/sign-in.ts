// Signs a phone in through the Compound website, which sends a one-time code back to Obsidian.
import { sharedLimits } from '@compound/client-contract/limits';
import { shortCodeOf } from '@compound/client-contract/sign-in';
import type { Answer, DeviceExchange, PhoneKind } from '@compound/client-contract';
import { toBase64 } from '@compound/sync-core/bytes';
import { newSigningSecret } from '@compound/sync-core/memory-store';

export interface PhoneSecrets {
	get(name: string): string | null;
	set(name: string, value: string): void;
	clear(name: string): void;
}

export interface NewAttempt {
	verifier: string;
	state: string;
	challenge: string;
}

export interface PendingSignIn extends NewAttempt {
	startedAt: number;
	/** The page opens at Create account. */
	create?: boolean;
}

export interface HeldDevice {
	deviceId: string;
	secret: string;
	signing: string;
	signIns: number;
	attempt: string | null;
	unanswered?: boolean;
}

interface KeptKey {
	person: string;
	signing: string;
}

export type LinkOutcome =
	| { kind: 'ignored' }
	| { kind: 'expired' }
	| { kind: 'refused' }
	| { kind: 'trouble' }
	| { kind: 'cancelled'; deviceId: string; secret: string }
	| { kind: 'signed-in'; deviceId: string; person: string };

const base64url = (bytes: Uint8Array): string =>
	toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** The PKCE S256 challenge for a verifier. */
export async function challengeOf(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	return base64url(new Uint8Array(digest));
}

const begun = new WeakSet<NewAttempt>();

export async function newAttempt(): Promise<NewAttempt> {
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const state = base64url(crypto.getRandomValues(new Uint8Array(24)));
	return { verifier, state, challenge: await challengeOf(verifier) };
}

export const spacedCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

const isPhoneCode = (value: unknown): value is string =>
	typeof value === 'string' && /^[A-Za-z0-9_-]{40}$/.test(value);

export interface SignInDeps {
	secrets: PhoneSecrets;
	vault: string;
	site: string;
	kind: PhoneKind;
	name: string;
	version: string;
	now: () => number;
	exchange(input: {
		code: string;
		verifier: string;
		version: string;
	}): Promise<Answer<DeviceExchange>>;
}

export class PhoneSignIn {
	readonly #deps: SignInDeps;
	#swapping: string | null = null;

	constructor(deps: SignInDeps) {
		this.#deps = deps;
	}

	/** Obsidian's secret store is shared by every vault, so each name includes the vault's id. */
	get #pendingName(): string {
		return `compound-${this.#deps.vault}-sign-in`;
	}

	get #deviceName(): string {
		return `compound-${this.#deps.vault}-device`;
	}

	get #keptKeyName(): string {
		return `compound-${this.#deps.vault}-records-key`;
	}

	device(): HeldDevice | null {
		const held = this.#deps.secrets.get(this.#deviceName);
		if (!held) return null;
		try {
			const device = JSON.parse(held) as HeldDevice;
			return typeof device.deviceId === 'string' && typeof device.secret === 'string'
				? device
				: null;
		} catch {
			return null;
		}
	}

	keepDevice(device: HeldDevice): void {
		this.#deps.secrets.set(this.#deviceName, JSON.stringify(device));
	}

	forgetDevice(): void {
		this.#deps.secrets.clear(this.#deviceName);
		this.#deps.secrets.clear(this.#keptKeyName);
	}

	deviceEnded(person: string | null): void {
		const device = this.device();
		if (device && person) {
			const kept: KeptKey = { person, signing: device.signing };
			this.#deps.secrets.set(this.#keptKeyName, JSON.stringify(kept));
		}
		this.#deps.secrets.clear(this.#deviceName);
	}

	#keptKey(): KeptKey | null {
		const held = this.#deps.secrets.get(this.#keptKeyName);
		if (!held) return null;
		try {
			const kept = JSON.parse(held) as KeptKey;
			return typeof kept.person === 'string' && typeof kept.signing === 'string' ? kept : null;
		} catch {
			return null;
		}
	}

	#pending(): PendingSignIn | null {
		const held = this.#deps.secrets.get(this.#pendingName);
		if (!held) return null;
		try {
			return JSON.parse(held) as PendingSignIn;
		} catch {
			return null;
		}
	}

	async start(create = false): Promise<{ address: string; shortCode: string }> {
		return this.begin(await newAttempt(), create);
	}

	/** `create` opens the page at Create account, and the person comes back here the same way. */
	begin(attempt: NewAttempt, create = false): { address: string; shortCode: string } {
		if (begun.has(attempt)) throw new Error('This sign-in attempt was used already.');
		begun.add(attempt);
		const { verifier, state, challenge } = attempt;
		const pending: PendingSignIn = {
			verifier,
			state,
			challenge,
			startedAt: this.#deps.now(),
			...(create ? { create } : {})
		};
		this.#deps.secrets.set(this.#pendingName, JSON.stringify(pending));
		return { address: this.#address(pending), shortCode: spacedCode(shortCodeOf(challenge)) };
	}

	#address(pending: PendingSignIn): string {
		const address = new URL('/sign-in/device', this.#deps.site);
		address.searchParams.set('kind', this.#deps.kind);
		address.searchParams.set('return', 'obsidian');
		address.searchParams.set('challenge', pending.challenge);
		address.searchParams.set('state', pending.state);
		address.searchParams.set('name', this.#deps.name);
		if (!pending.create) return address.toString();
		const create = new URL('/sign-in', this.#deps.site);
		create.searchParams.set('mode', 'create');
		create.searchParams.set('next', `${address.pathname}${address.search}`);
		return create.toString();
	}

	pendingAddress(): string | null {
		const pending = this.#pending();
		if (!pending || this.#deps.now() - pending.startedAt > sharedLimits.deviceSignInMs) return null;
		return this.#address(pending);
	}

	runsOutAt(): number | null {
		const pending = this.#pending();
		return pending ? pending.startedAt + sharedLimits.deviceSignInMs : null;
	}

	pendingCode(): string | null {
		const pending = this.#pending();
		return pending ? spacedCode(shortCodeOf(pending.challenge)) : null;
	}

	cancel(): void {
		this.#deps.secrets.clear(this.#pendingName);
	}

	/** `swapping` is told once the link is this vault's own and its code is being swapped. */
	async link(
		params: Record<string, string | undefined>,
		onPhone: boolean,
		swapping?: () => void
	): Promise<LinkOutcome> {
		if (!onPhone || params.code === undefined) return { kind: 'ignored' };
		if (this.device()) return { kind: 'ignored' };
		const pending = this.#pending();
		if (!pending) return { kind: 'ignored' };
		if (params.state !== pending.state || this.#swapping === pending.state) {
			return { kind: 'ignored' };
		}
		if (this.#deps.now() - pending.startedAt > sharedLimits.deviceSignInMs) {
			this.#deps.secrets.clear(this.#pendingName);
			return { kind: 'expired' };
		}
		if (!isPhoneCode(params.code)) {
			this.#deps.secrets.clear(this.#pendingName);
			return { kind: 'refused' };
		}
		this.#swapping = pending.state;
		swapping?.();
		const isCancelled = () => this.#pending()?.state !== pending.state;
		try {
			const answer = await this.#deps.exchange({
				code: params.code,
				verifier: pending.verifier,
				version: this.#deps.version
			});
			if (isCancelled()) {
				if (answer.access !== 'allowed') return { kind: 'ignored' };
				const { deviceId, secret } = answer.value;
				return { kind: 'cancelled', deviceId, secret };
			}
			if (answer.access === 'unavailable') return { kind: 'trouble' };
			this.#deps.secrets.clear(this.#pendingName);
			if (answer.access === 'refused') return { kind: 'refused' };
			const { deviceId, secret, person } = answer.value;
			const kept = this.#keptKey();
			const signing = kept?.person === person ? kept.signing : newSigningSecret();
			this.keepDevice({ deviceId, secret, signing, signIns: 0, attempt: null });
			this.#deps.secrets.clear(this.#keptKeyName);
			return { kind: 'signed-in', deviceId, person };
		} catch {
			return { kind: isCancelled() ? 'ignored' : 'trouble' };
		} finally {
			if (this.#swapping === pending.state) this.#swapping = null;
		}
	}
}
