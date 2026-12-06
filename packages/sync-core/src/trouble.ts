import { syncLimits } from '@compound/client-contract';

export class Trouble extends Error {
	readonly retryAfterMs: number;
	readonly asked: boolean;
	constructor(route: string, retryAfterMs?: number) {
		super(`${route} could not be answered just now.`);
		this.name = 'Trouble';
		this.retryAfterMs = retryAfterMs ?? syncLimits.troubleFirstWaitMs;
		this.asked = retryAfterMs !== undefined;
	}
}
