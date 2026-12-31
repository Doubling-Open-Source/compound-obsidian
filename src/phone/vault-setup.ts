// Compound sets itself up only in an empty vault or its own, never in a vault with other notes. The
// welcome note Obsidian puts in a new vault doesn't count.
import type { PhoneFiles } from './folder.ts';

/** Compound's own hidden folder in the vault, which Obsidian leaves out. */
export const MARKER_FOLDER = '.compound';
export const MARKER = `${MARKER_FOLDER}/phone.json`;

export interface VaultMarker {
	vault: string;
	madeAt: number;
}

export type VaultCheck =
	| { kind: 'ours'; marker: VaultMarker }
	| { kind: 'empty' }
	| { kind: 'has-notes' }
	| { kind: 'mac' }
	| { kind: 'icloud' }
	| { kind: 'obsidian-sync' };

export interface VaultFacts {
	basePath: string | null;
	obsidianSync: boolean;
	configDir: string;
}

/** The settings Compound needs in Obsidian's app.json, put back at every start. */
export const neededSettings = {
	useMarkdownLinks: true,
	newLinkFormat: 'relative',
	alwaysUpdateLinks: true,
	newFileLocation: 'current',
	attachmentFolderPath: './',
	trashOption: 'local'
} as const;

const OLD_FILTER = '/No longer shared\\//';

/** A link in Obsidian's welcome note. The rest of the note, and its name, are in the app's language. */
const WELCOME_LINK = '](obsidian://show-plugin?id=obsidian-importer)';
/** The longest welcome note, in Tamil, is 578 bytes. */
const WELCOME_NOTE_BYTES = 700;

const inICloud = (path: string): boolean =>
	/\/Mobile Documents\//.test(path) || /iCloud~md~obsidian/.test(path);

export async function checkVault(files: PhoneFiles, facts: VaultFacts): Promise<VaultCheck> {
	if (facts.basePath && inICloud(facts.basePath)) return { kind: 'icloud' };
	if (facts.obsidianSync) return { kind: 'obsidian-sync' };
	const marker = await readMarker(files);
	if (marker) return { kind: 'ours', marker };
	// A vault the Mac app set up has this folder, or a socket in the plugin's settings.
	if (await files.stat(MARKER_FOLDER)) return { kind: 'mac' };
	const plugin = await files
		.read(`${facts.configDir}/plugins/compound/data.json`)
		.catch(() => null);
	if (plugin?.includes('"socket"')) return { kind: 'mac' };
	const top = await files.list('');
	const visible = (path: string) => !path.split('/').at(-1)!.startsWith('.');
	const found = top.files.filter(visible);
	if (top.folders.some(visible) || found.length > 1) return { kind: 'has-notes' };
	if (found[0] && !(await isWelcomeNote(files, found[0]))) return { kind: 'has-notes' };
	return { kind: 'empty' };
}

/** Obsidian 1.16 and later start each new vault on a phone with this note. */
async function isWelcomeNote(files: PhoneFiles, path: string): Promise<boolean> {
	if (!path.endsWith('.md')) return false;
	const found = await files.stat(path);
	if (!found || found.size > WELCOME_NOTE_BYTES) return false;
	const text = await files.read(path).catch(() => '');
	return text.includes(WELCOME_LINK);
}

export async function readMarker(files: PhoneFiles): Promise<VaultMarker | null> {
	try {
		const marker = JSON.parse(await files.read(MARKER)) as VaultMarker;
		return typeof marker.vault === 'string' && /^[a-z0-9]{16,40}$/.test(marker.vault)
			? marker
			: null;
	} catch {
		return null;
	}
}

export function newVaultId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function setUpVault(
	files: PhoneFiles,
	now: number,
	configDir: string,
	vault = newVaultId()
): Promise<VaultMarker> {
	const marker: VaultMarker = { vault, madeAt: now };
	const isNew = !(await files.stat(MARKER_FOLDER));
	if (isNew) await files.mkdir(MARKER_FOLDER);
	try {
		await files.write(MARKER, `${JSON.stringify(marker, null, '\t')}\n`);
	} catch (error) {
		// The folder without its marker would make this a Mac's vault at the next check.
		if (isNew) await files.rmdir(MARKER_FOLDER, true).catch(() => undefined);
		throw error;
	}
	await keepSettings(files, configDir);
	return marker;
}

export async function keepSettings(files: PhoneFiles, configDir: string): Promise<boolean> {
	let held: Record<string, unknown> = {};
	try {
		held = JSON.parse(await files.read(`${configDir}/app.json`)) as Record<string, unknown>;
	} catch {
		// No settings file yet, or one that can't be read.
	}
	const merged: Record<string, unknown> = { ...held, ...neededSettings };
	if (JSON.stringify(merged) === JSON.stringify(held)) return false;
	if (!(await files.stat(configDir))) await files.mkdir(configDir);
	await files.write(`${configDir}/app.json`, `${JSON.stringify(merged, null, '\t')}\n`);
	return true;
}

/** Removes Compound's old "No longer shared" filter, leaving the person's own filters. */
export async function dropOldFilter(files: PhoneFiles, configDir: string): Promise<void> {
	let held: Record<string, unknown>;
	try {
		held = JSON.parse(await files.read(`${configDir}/app.json`)) as Record<string, unknown>;
	} catch {
		return;
	}
	if (!Array.isArray(held.userIgnoreFilters) || !held.userIgnoreFilters.includes(OLD_FILTER))
		return;
	const filters = (held.userIgnoreFilters as unknown[]).filter((filter) => filter !== OLD_FILTER);
	await files.write(
		`${configDir}/app.json`,
		`${JSON.stringify({ ...held, userIgnoreFilters: filters }, null, '\t')}\n`
	);
}
