import * as timers from './timers.ts';

export type CaretTry = 'sent' | 'not-yet' | 'later' | 'gone';

export class CaretPace<Key extends object> {
	readonly #everyMs: number;
	readonly #now: () => number;
	readonly #timers = new Map<Key, unknown>();
	readonly #next = new WeakMap<Key, number>();

	constructor(everyMs: number, now: () => number = Date.now) {
		this.#everyMs = everyMs;
		this.#now = now;
	}

	soon(key: Key, send: () => CaretTry): void {
		if (this.#timers.has(key)) return;
		const wait = Math.max(0, (this.#next.get(key) ?? 0) - this.#now());
		this.#timers.set(
			key,
			timers.setTimeout(() => {
				this.#timers.delete(key);
				const tried = send();
				if (tried === 'gone') return;
				if (tried === 'sent') {
					this.#next.set(key, this.#now() + this.#everyMs);
					return;
				}
				this.#next.set(key, this.#now() + (tried === 'later' ? this.#everyMs : this.#everyMs / 4));
				this.soon(key, send);
			}, wait)
		);
	}

	close(): void {
		for (const timer of this.#timers.values()) timers.clearTimeout(timer);
		this.#timers.clear();
	}
}
