// Plain timers, not window's, because the Mac's sync client runs this code in Node.
import { syncLimits } from '@compound/client-contract';
import { GrowingWait } from '@compound/text/waits';
import type { Cloud } from './cloud.ts';
import type { SyncStore } from './store.ts';

export interface ListenerDeps {
	store: Pick<SyncStore, 'workspaces'>;
	cloud: Pick<Cloud, 'listen'>;
	followsClosely(workspaceId: string): boolean;
	shortWait?(): boolean;
}

export class SignalListeners {
	readonly #deps: ListenerDeps;
	readonly #onSignal: (workspaceId: string) => void;
	readonly #log: (event: string, fields?: Record<string, unknown>) => void;
	readonly #held = new Map<string, () => void>();
	readonly #waits = new Map<string, GrowingWait>();
	readonly #jitters = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #retries = new Set<ReturnType<typeof setTimeout>>();
	#closed = false;
	#starts: number[] = [];

	constructor(
		deps: ListenerDeps,
		onSignal: (workspaceId: string) => void,
		log: (event: string, fields?: Record<string, unknown>) => void
	) {
		this.#deps = deps;
		this.#onSignal = onSignal;
		this.#log = log;
	}

	get listening(): boolean {
		return this.#held.size > 0;
	}

	async update(): Promise<void> {
		const keys = new Map(
			this.#deps.store
				.workspaces()
				.filter((workspace) => workspace.state === 'live' && workspace.feedKey)
				.map((workspace) => [workspace.feedKey!, workspace.id])
		);
		for (const [key, stop] of this.#held) {
			if (!keys.has(key)) {
				stop();
				this.#held.delete(key);
			}
		}
		for (const [key, workspaceId] of keys) if (!this.#held.has(key)) this.#start(key, workspaceId);
		this.#log('listening', { signals: this.#held.size });
	}

	#start(key: string, workspaceId: string): void {
		const now = Date.now();
		this.#starts = this.#starts.filter((at) => at > now - 3_600_000);
		if (this.#starts.length >= syncLimits.listenerStartsPerHour) {
			this.#log('listener_budget_used', {});
			return;
		}
		this.#starts.push(now);
		const wait = this.#waits.get(key) ?? new GrowingWait(2_000, 120_000, 8);
		this.#waits.set(key, wait);
		const stop = this.#deps.cloud.listen(
			key,
			() => {
				wait.reset();
				this.#log('signal', {});
				const most =
					this.#deps.followsClosely(workspaceId) || this.#deps.shortWait?.()
						? syncLimits.activeJitterMs
						: syncLimits.signalJitterMs;
				clearTimeout(this.#jitters.get(workspaceId));
				const timer = setTimeout(() => {
					this.#jitters.delete(workspaceId);
					this.#onSignal(workspaceId);
				}, Math.random() * most);
				this.#jitters.set(workspaceId, timer);
			},
			(error) => {
				this.#held.delete(key);
				const next = wait.next();
				this.#log('listener_failed', { error: String(error), next });
				if (next === null || this.#closed) return;
				const timer = setTimeout(() => {
					this.#retries.delete(timer);
					if (!this.#closed) this.#start(key, workspaceId);
				}, next);
				this.#retries.add(timer);
			}
		);
		this.#held.set(key, stop);
	}

	close(): void {
		this.#closed = true;
		for (const timer of this.#retries) clearTimeout(timer);
		for (const timer of this.#jitters.values()) clearTimeout(timer);
		for (const stop of this.#held.values()) stop();
		this.#held.clear();
	}
}
