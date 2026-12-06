// Kept in Obsidian's secret store, so these values outlive the plugin's folder.
import { clientLimits, syncLimits } from '@compound/client-contract';
import { deviceBudget, type DeviceBudget } from '@compound/sync-core/cloud';
import type { BudgetStorage } from '@compound/text/call-budget';
import type { PhoneSecrets } from './sign-in.ts';

const DAY_MS = 86_400_000;

export function secretBudget(secrets: PhoneSecrets, vault: string): BudgetStorage {
	const name = `compound-${vault}-budget`;
	let held: Record<string, string> = {};
	try {
		const parsed = JSON.parse(secrets.get(name) ?? '{}') as unknown;
		if (parsed && typeof parsed === 'object') held = parsed as Record<string, string>;
	} catch {
		// A value that can't be read starts empty.
	}
	const save = () => secrets.set(name, JSON.stringify(held));
	return {
		getItem: (key) => held[key] ?? null,
		setItem: (key, value) => {
			held[key] = value;
			save();
		},
		removeItem: (key) => {
			if (!(key in held)) return;
			delete held[key];
			save();
		},
		key: (index) => Object.keys(held)[index] ?? null,
		get length() {
			return Object.keys(held).length;
		}
	};
}

export function phoneBudget(
	secrets: PhoneSecrets,
	vault: string,
	now: () => number,
	documentsPerDay: number = clientLimits.macDocumentsPerDay
): DeviceBudget {
	const start = `sync-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	return deviceBudget(secretBudget(secrets, vault), now, start, documentsPerDay);
}

interface Made {
	deviceId: string;
	first: number;
	again: number[];
}

function madeBefore(
	secrets: PhoneSecrets,
	vault: string,
	deviceId: string,
	now: number
): { held: Made; recent: number[] } | null {
	let held: Made | null;
	try {
		held = JSON.parse(secrets.get(`compound-${vault}-records`) ?? 'null') as Made | null;
	} catch {
		held = null;
	}
	if (!held || held.deviceId !== deviceId || !Array.isArray(held.again)) return null;
	return { held, recent: held.again.filter((at) => now - at < DAY_MS) };
}

export function recordsAsk(
	secrets: PhoneSecrets,
	vault: string,
	deviceId: string,
	now: number
): boolean {
	const before = madeBefore(secrets, vault, deviceId, now);
	return before !== null && before.recent.length >= syncLimits.phoneRecordsAgainPerDay;
}

export function recordsMade(
	secrets: PhoneSecrets,
	vault: string,
	deviceId: string,
	now: number,
	yes: boolean
): 'first' | 'again' | 'ask' {
	const name = `compound-${vault}-records`;
	const before = madeBefore(secrets, vault, deviceId, now);
	if (!before) {
		secrets.set(name, JSON.stringify({ deviceId, first: now, again: [] } satisfies Made));
		return 'first';
	}
	const { held, recent } = before;
	if (recent.length >= syncLimits.phoneRecordsAgainPerDay && !yes) return 'ask';
	secrets.set(name, JSON.stringify({ ...held, again: [...recent, now] } satisfies Made));
	return 'again';
}
