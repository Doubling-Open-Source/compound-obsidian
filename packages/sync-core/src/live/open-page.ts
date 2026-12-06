import type { Level } from '@compound/client-contract';
import { firebaseTransport } from '@compound/text/firebase';
import {
	createLiveDoc,
	type LiveEnvironment,
	type LiveProvider,
	type LiveTimings,
	type LocalStore,
	type PassAnswer
} from '@compound/text';
import type { Api, Cloud, DeviceBudget } from '../cloud.ts';
import { unsentKey, type SyncStore } from '../store.ts';
import { fromBase64, toBase64 } from '../bytes.ts';

// A Mac has no window, so a page there is never hidden or offline. A phone gives its own.
const environment: LiveEnvironment = {
	isHidden: () => false,
	online: () => true,
	onVisibility: () => () => undefined,
	onLeaving: () => () => undefined,
	onOnline: () => () => undefined
};

export { unsentKey };

class DbLocal implements LocalStore {
	readonly origin = Symbol('saved on this Mac');
	readonly #db: SyncStore;
	readonly #key: string;

	constructor(db: SyncStore, pageId: string) {
		this.#db = db;
		this.#key = unsentKey(pageId);
	}

	async load(): Promise<void> {
		// Nothing to load: the file on disk holds the text, and only unsent edits are kept here.
	}

	async readUnsent(): Promise<{ bytes: Uint8Array; edits: number } | null> {
		const held = this.#db.get(this.#key);
		if (!held) return null;
		try {
			const { bytes, edits } = JSON.parse(held) as { bytes: string; edits: number };
			return { bytes: fromBase64(bytes), edits };
		} catch {
			return null;
		}
	}

	saveUnsent(unsent: { bytes: Uint8Array; edits: number } | null): void {
		this.#db.set(
			this.#key,
			unsent
				? JSON.stringify({
						bytes: toBase64(unsent.bytes),
						edits: unsent.edits
					})
				: null
		);
	}

	markOpened(): void {}

	async clearAllButUnsent(): Promise<void> {}

	destroy(): void {}
}

async function askPass(api: Api, pageId: string): Promise<PassAnswer> {
	const answer = await api.call('passes', { pageIds: [pageId] });
	if (answer.access !== 'allowed') return answer;
	const renewal = answer.value.passes.find((item) => item.pageId === pageId);
	if (!renewal || renewal.access === 'unavailable') {
		return { access: 'unavailable', reason: 'server', retryAfterMs: renewal?.retryAfterMs };
	}
	if (renewal.access === 'refused') return { access: 'refused', reason: 'no-access' };
	return { access: 'allowed', pass: renewal.pass, level: renewal.level };
}

export function openLivePage(
	parts: {
		api: Api;
		cloud: Cloud;
		budget: DeviceBudget;
		db: SyncStore;
		screen?: { environment: LiveEnvironment; timings: Partial<LiveTimings> };
	},
	pageId: string,
	level: Level,
	onLocked: () => void
): LiveProvider | null {
	const live = parts.cloud.live();
	const uid = parts.cloud.uid;
	if (!live || !uid) return null;
	return createLiveDoc({
		pageId,
		uid,
		pass: null,
		level,
		transport: firebaseTransport({ pageId, uid, ...live }),
		askPass: () => askPass(parts.api, pageId),
		budget: parts.budget,
		localFor: () => new DbLocal(parts.db, pageId),
		environment: parts.screen?.environment ?? environment,
		...(parts.screen ? { timings: parts.screen.timings } : {}),
		onLocked
	});
}
