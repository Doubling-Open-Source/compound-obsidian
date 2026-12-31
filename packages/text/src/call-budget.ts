import type { Unavailable } from '@compound/client-contract';
import { clientLimits, sharedLimits } from '@compound/client-contract/limits';

export interface CallCost {
	cost: number;
	perHour: number;
}

const STORE_PREFIX = 'compound.budget';
const HOUR = 3_600_000;
const DAY_HOURS = 24;

interface HourCounts {
	documents: number;
	refused: number;
	calls: Partial<Record<string, number>>;
	listeners?: number;
	rows?: number;
	liveListeners?: number;
	cursors?: number;
	liveDocuments?: number;
	files?: number;
	livePaused?: number;
}

type Stored = Record<string, HourCounts>;

type NoAnswer = Unavailable & { reason: 'budget-hour' | 'budget-stopped' };
const STOPPED: NoAnswer = { access: 'unavailable', reason: 'budget-stopped' };

interface TabCounts {
	at: number;
	hours: Stored;
}

export type BudgetStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

function newTabId(): string {
	return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function hoursIn(text: string | null): Stored | null {
	if (!text) return null;
	try {
		const parsed = JSON.parse(text) as Partial<TabCounts> | Stored;
		if (parsed && typeof parsed === 'object' && 'hours' in parsed && 'at' in parsed) {
			return (parsed.hours ?? {}) as Stored;
		}
		return parsed as Stored;
	} catch {
		return null;
	}
}

export class CallBudget<Name extends string> {
	#costs: Readonly<Record<Name, CallCost>>;
	#store: BudgetStorage | null;
	#now: () => number;
	#key: string;
	#own: Stored = {};
	#others: Stored[] = [];
	readonly #documentsPerDay: number;

	constructor(
		costs: Readonly<Record<Name, CallCost>>,
		store: BudgetStorage | null,
		now: () => number,
		tab: string = newTabId(),
		documentsPerDay: number = clientLimits.documentsPerDay
	) {
		this.#costs = costs;
		this.#store = store;
		this.#now = now;
		this.#key = `${STORE_PREFIX}.${tab}`;
		this.#documentsPerDay = documentsPerDay;
	}

	#oldest(): number {
		return Math.floor(this.#now() / HOUR) - DAY_HOURS;
	}

	#readOthers(): void {
		const store = this.#store;
		this.#others = [];
		if (!store) return;
		const oldest = this.#oldest();
		const stale: string[] = [];
		try {
			for (let at = 0; at < store.length; at++) {
				const key = store.key(at);
				if (!key || key === this.#key) continue;
				if (key !== STORE_PREFIX && !key.startsWith(`${STORE_PREFIX}.`)) continue;
				const hours = hoursIn(store.getItem(key));
				if (!hours) continue;
				const recent = Object.entries(hours).filter(([hour]) => Number(hour) > oldest);
				if (recent.length === 0) stale.push(key);
				else this.#others.push(Object.fromEntries(recent));
			}
			for (const key of stale) store.removeItem(key);
		} catch {
			// Storage is blocked, so only this tab's counts are known.
		}
	}

	#write(): void {
		try {
			const counts: TabCounts = { at: this.#now(), hours: this.#own };
			this.#store?.setItem(this.#key, JSON.stringify(counts));
		} catch {
			// Storage is full or blocked, so counts last until the next reload.
		}
	}

	#hour(): HourCounts {
		this.#readOthers();
		const oldest = this.#oldest();
		for (const hour of Object.keys(this.#own)) {
			if (Number(hour) <= oldest) delete this.#own[hour];
		}
		return (this.#own[this.#hourKey()] ??= { documents: 0, refused: 0, calls: {} });
	}

	#hourKey(): string {
		return String(Math.floor(this.#now() / HOUR));
	}

	#thisHour(count: (hour: HourCounts) => number | undefined): number {
		const key = this.#hourKey();
		return [this.#own, ...this.#others].reduce((sum, tab) => {
			const hour = tab[key];
			return sum + (hour ? (count(hour) ?? 0) : 0);
		}, 0);
	}

	#documentsToday(): number {
		return [this.#own, ...this.#others].reduce(
			(sum, tab) => sum + Object.values(tab).reduce((all, hour) => all + (hour.documents ?? 0), 0),
			0
		);
	}

	take(name: Name): boolean {
		const hour = this.#hour();
		const route = this.#costs[name];
		if (this.#documentsToday() + route.cost > this.#documentsPerDay) return false;
		if (this.#thisHour((h) => h.calls?.[name]) >= route.perHour) return false;
		if (this.#thisHour((h) => h.refused) >= clientLimits.refusedPerHour) return false;
		hour.calls[name] = (hour.calls[name] ?? 0) + 1;
		hour.documents += route.cost;
		this.#write();
		return true;
	}

	/** Takes back a call that never reached Compound, as when there is no connection. */
	giveBack(name: Name): void {
		const hour = this.#hour();
		if (!hour.calls[name]) return;
		hour.calls[name]!--;
		hour.documents = Math.max(0, hour.documents - this.#costs[name].cost);
		this.#write();
	}

	refusal(name: Name): NoAnswer {
		this.#hour();
		const now = this.#now();
		if (this.#documentsToday() + this.#costs[name].cost > this.#documentsPerDay) return STOPPED;
		if (this.#thisHour((h) => h.refused) >= clientLimits.refusedPerHour) return STOPPED;
		return { access: 'unavailable', reason: 'budget-hour', retryAfterMs: HOUR - (now % HOUR) };
	}

	takeFile(): boolean {
		const hour = this.#hour();
		if (this.#thisHour((h) => h.files) >= clientLimits.fileCallsPerHour) return false;
		if (this.#documentsToday() + 2 > this.#documentsPerDay) return false;
		hour.files = (hour.files ?? 0) + 1;
		hour.documents += 2;
		this.#write();
		return true;
	}

	takeListener(): boolean {
		const hour = this.#hour();
		if (this.#thisHour((h) => h.listeners) >= sharedLimits.signalListenerStartsPerHour) {
			return false;
		}
		hour.listeners = (hour.listeners ?? 0) + 1;
		hour.documents += 1;
		this.#write();
		return true;
	}

	settle(name: Name, reads: number | null): void {
		if (reads === null || !Number.isFinite(reads) || reads < 0) return;
		const hour = this.#hour();
		hour.documents += reads - this.#costs[name].cost;
		this.#write();
	}

	takeRow(): boolean {
		const hour = this.#hour();
		if (this.#thisHour((h) => h.rows) >= clientLimits.liveRowsPerHour) return false;
		if (this.#documentsToday() + 1 > this.#documentsPerDay) return false;
		hour.rows = (hour.rows ?? 0) + 1;
		hour.documents += 1;
		this.#write();
		return true;
	}

	takeLiveListener(documents = 1): boolean {
		const hour = this.#hour();
		if (this.#thisHour((h) => h.liveListeners) >= clientLimits.liveListenerStartsPerHour) {
			return false;
		}
		if (this.#documentsToday() + documents > this.#documentsPerDay) return false;
		hour.liveListeners = (hour.liveListeners ?? 0) + 1;
		hour.liveDocuments = (hour.liveDocuments ?? 0) + documents;
		hour.documents += documents;
		this.#write();
		return true;
	}

	noteDocuments(documents: number): boolean {
		const hour = this.#hour();
		hour.liveDocuments = (hour.liveDocuments ?? 0) + documents;
		hour.documents += documents;
		this.#write();
		return (
			this.#thisHour((h) => h.liveDocuments) <= clientLimits.liveDocumentsPerHour &&
			this.#documentsToday() <= this.#documentsPerDay
		);
	}

	takeCursorWrite(): boolean {
		const hour = this.#hour();
		if (this.#thisHour((h) => h.cursors) >= clientLimits.liveCursorWritesPerHour) return false;
		hour.cursors = (hour.cursors ?? 0) + 1;
		this.#write();
		return true;
	}

	noteRefused(): void {
		this.#hour().refused += 1;
		this.#write();
	}

	livePausedUntil(): number | null {
		const hour = this.#hour();
		if (this.#documentsToday() + 1 > this.#documentsPerDay) return null;
		hour.livePaused = 1;
		this.#write();
		const paused = new Set<string>();
		for (const tab of [this.#own, ...this.#others]) {
			for (const [key, counts] of Object.entries(tab)) if (counts.livePaused) paused.add(key);
		}
		if (paused.size > clientLimits.livePausedHoursMost) return null;
		return (Math.floor(this.#now() / HOUR) + 1) * HOUR;
	}
}
