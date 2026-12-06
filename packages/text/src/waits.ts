export class GrowingWait {
	readonly #first: number;
	readonly #longest: number;
	readonly #tries: number;
	#used = 0;

	constructor(first: number, longest: number, tries = Infinity) {
		this.#first = first;
		this.#longest = longest;
		this.#tries = tries;
	}

	next(atLeast = 0): number | null {
		if (this.#used >= this.#tries) return null;
		const wait = Math.min(this.#first * 2 ** this.#used, this.#longest);
		this.#used += 1;
		return Math.max(wait, atLeast);
	}

	reset(): void {
		this.#used = 0;
	}

	get used(): number {
		return this.#used;
	}
}
