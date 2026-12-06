import { nameKey } from '@compound/text/safe-paths';
import { toBase64 } from './bytes.ts';
import type { SyncStore } from './store.ts';

export const CREATE_KEY = 'createKey:';

export interface WaitingCreate {
	key: string;
	ino: number;
	dir: boolean;
	path: string;
	workspace: string;
	parents: string[];
	titles: string[];
	sent: string[];
}

const SENT_KEPT = 8;

export function newCreateKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_');
}

export function waitingCreates(db: SyncStore): WaitingCreate[] {
	const found: WaitingCreate[] = [];
	for (const [key, value] of db.entries(CREATE_KEY)) {
		const waiting = read(value);
		if (waiting && key === `${CREATE_KEY}${waiting.key}`) found.push(waiting);
		else db.set(key, null);
	}
	return found;
}

function read(value: string): WaitingCreate | null {
	try {
		const held = JSON.parse(value) as Partial<WaitingCreate>;
		const whole =
			typeof held.key === 'string' &&
			typeof held.ino === 'number' &&
			typeof held.dir === 'boolean' &&
			typeof held.path === 'string' &&
			typeof held.workspace === 'string' &&
			Array.isArray(held.parents) &&
			Array.isArray(held.titles) &&
			Array.isArray(held.sent);
		return whole ? (held as WaitingCreate) : null;
	} catch {
		return null;
	}
}

export function keepCreate(db: SyncStore, waiting: WaitingCreate): void {
	db.set(
		`${CREATE_KEY}${waiting.key}`,
		JSON.stringify({ ...waiting, sent: waiting.sent.slice(-SENT_KEPT) })
	);
}

export function forgetCreate(db: SyncStore, waiting: WaitingCreate): void {
	db.set(`${CREATE_KEY}${waiting.key}`, null);
}

export function waitsHere(db: SyncStore, path: string, ino: number): boolean {
	return waitingCreates(db).some(
		(waiting) => waiting.ino === ino || nameKey(waiting.path) === nameKey(path)
	);
}
