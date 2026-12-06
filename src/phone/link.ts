import {
	oldestPluginProtocol,
	pluginProtocol,
	type ClientMessage,
	type PluginMessage
} from '@compound/client-contract/plugin';
import type { InProcessLink, OpenEnd } from '@compound/sync-core/live/in-process';
import type { LinkOwner } from '../link.ts';

export class PhoneLink {
	readonly #owner: LinkOwner;
	readonly #core: () => InProcessLink | null;
	readonly #obsidian: string;
	#end: OpenEnd | null = null;
	#closed = false;
	ready = false;
	problem: string | null = null;

	constructor(owner: LinkOwner, core: () => InProcessLink | null, obsidian: string) {
		this.#owner = owner;
		this.#core = core;
		this.#obsidian = obsidian;
	}

	connect(): void {
		if (this.#closed || this.#end) return;
		const end = this.#core()?.open({
			deliver: (message) => this.#handle(message),
			down: () => this.#down()
		});
		if (!end) {
			this.problem = 'Compound isn’t running yet.';
			return;
		}
		this.#end = end;
		end.take({
			t: 'hello',
			proto: oldestPluginProtocol,
			newest: pluginProtocol,
			plugin: this.#owner.manifest.version,
			obsidian: this.#obsidian,
			// The sync runs inside Obsidian, so it has no process of its own.
			pid: 0,
			shows: ['paused', 'removed']
		});
	}

	#down(): void {
		this.#end = null;
		const was = this.ready;
		this.ready = false;
		if (was) this.#owner.onDown();
		if (!this.problem) this.problem = 'Compound isn’t running.';
	}

	#handle(m: ClientMessage): void {
		if (m.t === 'welcome') {
			if (m.proto < oldestPluginProtocol || m.proto > pluginProtocol) {
				this.#refuse(`The Compound plugin doesn't match itself: ${pluginProtocol} and ${m.proto}.`);
				return;
			}
			this.ready = true;
			this.problem = null;
			this.#owner.onWelcome(m);
			return;
		}
		if (m.t === 'refuse') {
			this.#refuse(m.why);
			return;
		}
		if (this.ready) this.#owner.onMessage(m);
	}

	#refuse(why: string): void {
		this.problem = why;
		this.#closed = true;
		this.ready = false;
		this.#end?.close();
		this.#end = null;
		this.#owner.onRefused(why);
	}

	send(m: PluginMessage): void {
		if (m.t === 'hello' || this.ready) this.#end?.take(m);
	}

	retry(): void {
		this.#closed = false;
		this.problem = null;
		this.connect();
	}

	close(): void {
		this.#closed = true;
		this.#end?.close();
		this.#end = null;
		this.ready = false;
	}
}
