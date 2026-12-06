// Ids and counts only, never a note's name or text.
import type { PhoneKind } from '@compound/client-contract';

export interface DiagnosticsParts {
	version: string;
	kind: PhoneKind;
	obsidian: string;
	deviceId: string | null;
	person: string | null;
	vault: string;
	install: string;
	state: string;
	lastSyncAt: number | null;
	pages: number;
	waiting: number;
	calls: ReadonlyMap<string, number>;
	recordsSaved: boolean;
}

export function diagnostics(parts: DiagnosticsParts): string {
	const calls = [...parts.calls]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, count]) => `${name} ${count}`)
		.join(', ');
	return [
		`Compound plugin ${parts.version}, Obsidian ${parts.obsidian}, ${parts.kind}`,
		`Device: ${parts.deviceId ?? 'none'}`,
		`Person: ${parts.person ?? 'none'}`,
		`Vault: ${parts.vault}`,
		`Install: ${parts.install}`,
		`State: ${parts.state}`,
		`Last synced: ${parts.lastSyncAt ? new Date(parts.lastSyncAt).toISOString() : 'never'}`,
		`Pages: ${parts.pages}`,
		`Waiting for an answer: ${parts.waiting}`,
		`Calls since start: ${calls || 'none'}`,
		`Records saved: ${parts.recordsSaved ? 'yes' : 'no'}`,
		`Secure page: ${typeof isSecureContext !== 'undefined' && isSecureContext ? 'yes' : 'no'}`
	].join('\n');
}
