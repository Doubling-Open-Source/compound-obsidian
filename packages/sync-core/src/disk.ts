import { nameKey } from '@compound/text/safe-paths';

export const OWN_FOLDER = '.compound';
export const SET_ASIDE = `${OWN_FOLDER}/set-aside`;

export const KEPT_FOLDER = 'Kept by Compound';

export const inKept = (path: string): boolean => {
	const key = nameKey(path);
	const kept = nameKey(KEPT_FOLDER);
	return key === kept || key.startsWith(`${kept}/`);
};

export type Scan = Map<string, FileFacts & { dir: boolean }> & { truncated?: boolean };

export const isFinderFile = (name: string): boolean =>
	name === '.DS_Store' || name === 'Icon\r' || name.startsWith('._');

export interface FileFacts {
	ino: number;
	size: number;
	mtimeMs: number;
}

export const REWRITE = 'rewrite';

export { hashText } from './hash.ts';

export class UnsafePathError extends Error {
	constructor(path: string) {
		super(`Not a safe place to write: ${path}`);
		this.name = 'UnsafePathError';
	}
}

export const sameFacts = (a: FileFacts | null, b: FileFacts | null): boolean =>
	a === null || b === null
		? a === b
		: a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

export interface SyncFolder {
	ensureDir(rel: string): Promise<void>;
	stat(rel: string): Promise<(FileFacts & { dir: boolean }) | null>;
	write(
		rel: string,
		data: string | Uint8Array,
		options?: {
			downloaded?: boolean;
			fromCompound?: boolean;
			over?: FileFacts | null;
			onlyCopy?: string;
		}
	): Promise<FileFacts | null>;
	read(rel: string): Promise<Uint8Array>;
	readText(rel: string): Promise<string>;
	move(from: string, to: string): Promise<boolean>;
	remove(rel: string, isSure?: boolean): Promise<boolean>;
	setAside(rel: string, now: number): Promise<string | null>;
	keepCopy(name: string, text: string, now: number): Promise<string>;
	trash(rels: string[]): Promise<string[]>;
	scan(most?: number): Promise<Scan>;
	keepsNumbers?(): boolean;
	/** The number belongs to the path, so another file put there has it too. */
	readonly numbersArePaths?: boolean;
}
