import type { StoreFiles } from '@compound/sync-core/memory-store';
import type { PhoneFiles } from './folder.ts';
import type { PhoneSecrets } from './sign-in.ts';

export interface ObsidianFiles extends PhoneFiles {
	exists(path: string): Promise<boolean>;
	append(path: string, data: string): Promise<void>;
}

export interface ObsidianSecretStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** Sync records in the plugin's folder. A new copy is written whole, then replaces the old one. */
export function recordFiles(files: ObsidianFiles, dir: string): StoreFiles {
	const journal = `${dir}/records-journal`;
	const copy = `${dir}/records`;
	const fresh = `${dir}/records-new`;
	let whole = false;
	let beside = false;
	const read = async (path: string) => ((await files.exists(path)) ? files.read(path) : null);
	return {
		readJournal: () => read(journal),
		appendJournal: async (text) => {
			if (await files.exists(journal)) await files.append(journal, text);
			else await files.write(journal, text);
		},
		readCopy: async () => {
			const held = await read(copy);
			beside = held === null;
			return held ?? read(fresh);
		},
		writeCopy: async (text) => {
			const inPlace = await files.exists(copy);
			if (!inPlace && whole && (await files.exists(fresh))) await files.rename(fresh, copy);
			whole = false;
			await files.write(fresh, text);
			whole = true;
			if (await files.exists(copy)) await files.remove(copy);
			await files.rename(fresh, copy);
			await files.write(journal, '');
		},
		clear: async () => {
			for (const path of [journal, copy, fresh]) {
				if (await files.exists(path)) await files.remove(path);
			}
		},
		removeCopies: async () => {
			whole = false;
			for (const path of [fresh, copy]) {
				if (await files.exists(path)) await files.remove(path);
			}
		},
		copyInPlace: () => files.exists(copy),
		copyChecked: () => {
			whole = beside;
		}
	};
}

export function obsidianSecrets(store: ObsidianSecretStore): PhoneSecrets {
	return {
		get: (name) => store.getSecret(name) || null,
		set: (name, value) => store.setSecret(name, value),
		clear: (name) => store.setSecret(name, '')
	};
}
