import { pluginLimits, sharedWithWords } from '@compound/client-contract';
import type { Api } from '../cloud.ts';
import type { NodeRow, SyncStore } from '../store.ts';

export interface SharingDeps {
	db: SyncStore;
	api: Pick<Api, 'call'>;
	now: () => number;
	changed: () => void;
	setTimeout?: (work: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface NoteHeader {
	label: string | null;
	public: boolean;
}

const NOTHING: NoteHeader = { label: null, public: false };

interface Kept extends NoteHeader {
	at: number;
	workspace: string;
	role: string;
}

const headerOf = (kept: Kept): NoteHeader => ({ label: kept.label, public: kept.public });

export class SharingAnswers {
	readonly #deps: SharingDeps;
	readonly #kept = new Map<string, Kept>();
	readonly #asking = new Map<string, Promise<NoteHeader>>();
	#timer: ReturnType<typeof setTimeout> | null = null;

	constructor(deps: SharingDeps) {
		this.#deps = deps;
	}

	async labelFor(node: NodeRow | null): Promise<string | null> {
		return (await this.headerFor(node)).label;
	}

	async headerFor(node: NodeRow | null): Promise<NoteHeader> {
		const { db, now } = this.#deps;
		if (!node || node.kind !== 'note' || node.state !== 'live') return NOTHING;
		const workspace = db.workspace(node.workspace);
		if (!workspace || workspace.state !== 'live' || workspace.role === 'guest') return NOTHING;
		if (this.#inShared(node)) return NOTHING;
		const kept = this.#kept.get(node.id);
		const usable = kept && kept.role === workspace.role ? kept : undefined;
		if (usable && now() - usable.at < pluginLimits.sharingKeepMs) return headerOf(usable);
		let asking = this.#asking.get(node.id);
		if (!asking) {
			asking = this.#ask(node, workspace.role, usable).finally(() => this.#asking.delete(node.id));
			this.#asking.set(node.id, asking);
		}
		return asking;
	}

	async #ask(node: NodeRow, role: string, before: Kept | undefined): Promise<NoteHeader> {
		const answer = await this.#deps.api.call('syncSharing', { pageId: node.id });
		if (answer.access === 'allowed') {
			const header: NoteHeader = {
				label: answer.value.sharing ? sharedWithWords(answer.value.sharing) : null,
				public: answer.value.public === true
			};
			this.#kept.set(node.id, {
				...header,
				at: this.#deps.now(),
				workspace: node.workspace,
				role
			});
			return header;
		}
		if (answer.access === 'refused') {
			this.#kept.delete(node.id);
			return NOTHING;
		}
		return before ? headerOf(before) : NOTHING;
	}

	#inShared(node: NodeRow): boolean {
		let at: NodeRow | null = node;
		for (let steps = 0; at && steps <= 100; steps++) {
			if (at.shared) return true;
			if (at.parent === null) return at.kind !== 'teamspace' && at.kind !== 'private';
			at = this.#deps.db.node(at.parent);
		}
		return true;
	}

	feedNamed(workspace: string, entries: { id: string; tree?: boolean }[]): void {
		const named = new Set(
			entries.filter((entry) => entry.tree || entry.id === workspace).map((entry) => entry.id)
		);
		if (named.size === 0) return;
		if (named.has(workspace)) {
			this.dropWorkspace(workspace);
			return;
		}
		let dropped = false;
		for (const [id, kept] of this.#kept) {
			if (kept.workspace !== workspace || !this.#chainHas(id, named)) continue;
			kept.at = -Infinity;
			dropped = true;
		}
		if (dropped) this.#soon();
	}

	dropWorkspace(workspace: string): void {
		let dropped = false;
		for (const kept of this.#kept.values()) {
			if (kept.workspace !== workspace) continue;
			kept.at = -Infinity;
			dropped = true;
		}
		if (dropped) this.#soon();
	}

	#chainHas(id: string, named: Set<string>): boolean {
		let at: NodeRow | null = this.#deps.db.node(id);
		if (!at) return true;
		for (let steps = 0; at && steps <= 100; steps++) {
			if (named.has(at.id)) return true;
			at = at.parent === null ? null : this.#deps.db.node(at.parent);
		}
		return false;
	}

	#soon(): void {
		const set = this.#deps.setTimeout ?? setTimeout;
		const clear = this.#deps.clearTimeout ?? clearTimeout;
		if (this.#timer) clear(this.#timer);
		this.#timer = set(() => {
			this.#timer = null;
			this.#deps.changed();
		}, pluginLimits.sharingQuietMs);
	}

	stop(): void {
		if (this.#timer) (this.#deps.clearTimeout ?? clearTimeout)(this.#timer);
		this.#timer = null;
	}

	get size(): number {
		return [...this.#kept.values()].filter((kept) => kept.at > -Infinity).length;
	}
}
