import { syncLimits, type Unavailable } from '@compound/client-contract';

/** An error that stops syncing as a whole, unlike one file that can't be read, moved or written. */
export class StopsSync extends Error {}

export class Trouble extends StopsSync {
	readonly retryAfterMs: number;
	readonly asked: boolean;
	/** Compound can be reached, but is at a limit. */
	readonly busy: boolean;
	readonly reason: Unavailable['reason'] | null;
	constructor(route: string, retryAfterMs?: number, reason: Unavailable['reason'] | null = null) {
		super(`${route} could not be answered just now.`);
		this.name = 'Trouble';
		this.retryAfterMs = retryAfterMs ?? syncLimits.troubleFirstWaitMs;
		this.asked = retryAfterMs !== undefined;
		this.busy = reason === 'busy';
		this.reason = reason;
	}

	static of(route: string, { reason, retryAfterMs }: Unavailable): Trouble {
		return new Trouble(route, retryAfterMs, reason);
	}
}
