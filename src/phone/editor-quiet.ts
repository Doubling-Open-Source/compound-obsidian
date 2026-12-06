// A change from Compound to an open note waits until Obsidian saves what was typed.
import { pluginLimits } from '@compound/client-contract/limits';
import * as timers from '../timers.ts';

function movedTo(path: string, from: string, to: string): string | null {
	if (path === from) return to;
	return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : null;
}

export class EditorQuiet {
	readonly #edited = new Map<string, number>();
	readonly #saved = new Map<string, number>();
	readonly #timers = new Map<string, unknown>();
	readonly #now: () => number;
	readonly #quiet: (path: string) => void;

	constructor(now: () => number, quiet: (path: string) => void) {
		this.#now = now;
		this.#quiet = quiet;
	}

	edited(path: string): void {
		this.#edited.set(path, this.#now());
		this.#later(path);
	}

	saved(path: string): void {
		if (!this.#edited.has(path)) return;
		this.#saved.set(path, this.#now());
		this.#later(path);
	}

	closed(path: string): void {
		const was = this.#edited.has(path);
		this.#forget(path);
		if (was) this.#quiet(path);
	}

	renamed(from: string, to: string): void {
		for (const path of [...this.#edited.keys()]) {
			const now = movedTo(path, from, to);
			if (now === null) continue;
			const edited = this.#edited.get(path)!;
			const saved = this.#saved.get(path);
			this.#forget(path);
			this.#edited.set(now, edited);
			if (saved !== undefined) this.#saved.set(now, saved);
			this.#later(now);
		}
	}

	busy(path: string): boolean {
		const at = this.#quietAt(path);
		return at !== null && this.#now() < at;
	}

	#quietAt(path: string): number | null {
		const edited = this.#edited.get(path);
		if (edited === undefined) return null;
		const saved = this.#saved.get(path);
		if (saved === undefined || saved < edited) return edited + pluginLimits.editorSaveWaitMs;
		return saved + pluginLimits.editorQuietMs;
	}

	#later(path: string): void {
		timers.clearTimeout(this.#timers.get(path));
		const at = this.#quietAt(path);
		if (at === null) return;
		this.#timers.set(
			path,
			timers.setTimeout(
				() => {
					this.#timers.delete(path);
					if (this.busy(path)) {
						this.#later(path);
						return;
					}
					this.#forget(path);
					this.#quiet(path);
				},
				Math.max(0, at - this.#now())
			)
		);
	}

	#forget(path: string): void {
		timers.clearTimeout(this.#timers.get(path));
		this.#timers.delete(path);
		this.#edited.delete(path);
		this.#saved.delete(path);
	}

	close(): void {
		for (const timer of this.#timers.values()) timers.clearTimeout(timer);
		this.#timers.clear();
		this.#edited.clear();
		this.#saved.clear();
	}
}
