import { syncLimits, type SyncProgress } from '@compound/client-contract';

export class Progress {
	readonly #now: () => number;
	#workspace: string | null = null;
	#downFrom = 0;
	readonly #coming = new Set<string>();
	readonly #came = new Set<string>();
	#lastPart = false;
	#known = false;
	#upFrom: number | null = null;
	#up = 0;
	#sent = 0;
	#sending = 0;

	constructor(now: () => number) {
		this.#now = now;
	}

	lookingDown(workspace: string): void {
		if (this.#workspace === workspace) return;
		this.#workspace = workspace;
		this.#downFrom = this.#now();
		this.#coming.clear();
		this.#came.clear();
		this.#lastPart = false;
		this.#known = false;
	}

	coming(ids: Iterable<string>): void {
		if (this.#workspace === null || this.#known) return;
		for (const id of ids) this.#coming.add(id);
		if (this.#lastPart) this.#known = true;
	}

	came(ids: Iterable<string>): void {
		for (const id of ids) if (this.#coming.has(id)) this.#came.add(id);
	}

	lastPart(): void {
		if (this.#workspace !== null) this.#lastPart = true;
	}

	goingUp(count: number): void {
		this.#upFrom = this.#now();
		this.#up = count;
		this.#sent = 0;
		this.#sending = 0;
	}

	sendingNow(count: number): void {
		this.#sent += this.#sending;
		this.#sending = count;
	}

	end(): void {
		this.#workspace = null;
		this.#coming.clear();
		this.#came.clear();
		this.#lastPart = false;
		this.#known = false;
		this.#upFrom = null;
		this.#up = 0;
		this.#sent = 0;
		this.#sending = 0;
	}

	shown(): SyncProgress | null {
		const now = this.#now();
		const left = this.#up - this.#sent;
		if (this.#upFrom !== null && left > 0 && now - this.#upFrom >= syncLimits.progressUpAfterMs) {
			return { way: 'up', left };
		}
		if (this.#workspace === null || now - this.#downFrom < syncLimits.progressDownAfterMs) {
			return null;
		}
		const done = this.#came.size;
		if (!this.#known) return done > 0 ? { way: 'down', done } : null;
		const total = this.#coming.size;
		return done < total ? { way: 'down', done, total } : null;
	}
}
