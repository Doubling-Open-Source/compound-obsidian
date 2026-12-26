import { syncLimits } from '@compound/client-contract';

/** An error that stops syncing as a whole, unlike one file that can't be read, moved or written. */
export class StopsSync extends Error {}

export class Trouble extends StopsSync {
	readonly retryAfterMs: number;
	readonly asked: boolean;
	constructor(route: string, retryAfterMs?: number) {
		super(`${route} could not be answered just now.`);
		this.name = 'Trouble';
		this.retryAfterMs = retryAfterMs ?? syncLimits.troubleFirstWaitMs;
		this.asked = retryAfterMs !== undefined;
	}
}
