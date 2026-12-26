// What Compound says about copies of its pages before they are sent: whether somebody could read one
// in its new place who can't open the page itself. Answers are kept for a while, as the folder is looked
// at every few seconds, and nothing else waits for one that hasn't come yet.
import {
	sharedLimits,
	syncLimits,
	type Answer,
	type CopyPlace,
	type SyncCopies
} from '@compound/client-contract';
import { rootOf } from './copies.ts';
import type { SyncStore } from './store.ts';

/** How long an answer is used. */
const KEPT_MS = 10 * 60_000;
/** Calls made for one look at the folder. The rest are asked about in the next looks. */
const CALLS_AT_ONCE = 20;
const LONGEST_WAIT_MS = 60_000;

/**
 * Where a copy is from, when more people could read it than the page: the page above that keeps its
 * own people, or its teamspace. Null when nobody more could, and undefined until Compound has said.
 */
export type ShownFrom = string | null | undefined;

export class ShownCopies {
	readonly #db: SyncStore;
	readonly #call: (input: { copies: CopyPlace[] }) => Promise<Answer<SyncCopies>>;
	readonly #now: () => number;
	readonly #kept = new Map<string, { from: string | null; until: number }>();
	#askAgainAt = 0;
	#waitMs: number = syncLimits.troubleFirstWaitMs;

	constructor(
		db: SyncStore,
		call: (input: { copies: CopyPlace[] }) => Promise<Answer<SyncCopies>>,
		now: () => number
	) {
		this.#db = db;
		this.#call = call;
		this.#now = now;
	}

	/** Asks about the copies there is no answer for yet, and gives what is known of each. */
	async ask(copies: readonly CopyPlace[]): Promise<(copy: CopyPlace) => ShownFrom> {
		for (const [key, { until }] of this.#kept) if (until <= this.#now()) this.#kept.delete(key);
		const open = new Map<string, CopyPlace>();
		for (const copy of copies) {
			const key = this.#keyOf(copy);
			if (!this.#kept.has(key)) open.set(key, copy);
		}
		const asked = [...open];
		const each = sharedLimits.syncCopiesPerCall;
		for (let at = 0; at < asked.length && at < CALLS_AT_ONCE * each; at += each) {
			if (this.#now() < this.#askAgainAt) break;
			if (!(await this.#askAbout(asked.slice(at, at + each)))) break;
		}
		return (copy) => this.#kept.get(this.#keyOf(copy))?.from;
	}

	/** False when Compound can't say now. */
	async #askAbout(group: [string, CopyPlace][]): Promise<boolean> {
		const answer = await this.#call({ copies: group.map(([, copy]) => copy) });
		if (answer.access === 'unavailable') {
			this.#askAgainAt = this.#now() + (answer.retryAfterMs ?? this.#waitMs);
			this.#waitMs = Math.min(this.#waitMs * 2, LONGEST_WAIT_MS);
			return false;
		}
		this.#waitMs = syncLimits.troubleFirstWaitMs;
		const until = this.#now() + KEPT_MS;
		// A Compound from before this question refuses it, and copies then go up as they did.
		const shown = answer.access === 'allowed' ? answer.value.shown : [];
		const found = new Map(
			shown.map(({ pageId, placeId, from }) => [
				`${pageId}>${placeId}`,
				from ?? this.#rootOf(pageId)
			])
		);
		for (const [key, { pageId, placeId }] of group) {
			this.#kept.set(key, { from: found.get(`${pageId}>${placeId}`) ?? null, until });
		}
		return true;
	}

	/** Both with the pages above them, as an answer says nothing about a page that has moved since. */
	#keyOf({ pageId, placeId, over }: CopyPlace): string {
		return `${this.#above(pageId).join()}>${this.#above(placeId).join()}${over ? '!' : ''}`;
	}

	#above(id: string): string[] {
		const found: string[] = [];
		for (let at: string | null = id; at !== null && !found.includes(at);) {
			found.push(at);
			at = this.#db.node(at)?.parent ?? null;
		}
		return found;
	}

	#rootOf(id: string): string {
		const node = this.#db.node(id);
		return node ? rootOf(this.#db, node).id : id;
	}
}
