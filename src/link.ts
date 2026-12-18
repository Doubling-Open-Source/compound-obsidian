import { pluginLimits } from '@compound/client-contract/limits';
import {
	oldestPluginProtocol,
	pluginProtocol,
	type ClientMessage,
	type PluginMessage
} from '@compound/client-contract/plugin';
import type { Stats } from 'fs';
import type { Socket } from 'net';
import { desktopWords } from './phone/screens.ts';
import * as timers from './timers.ts';
import { apiVersion } from 'obsidian';

export interface LinkOwner {
	manifest: { version: string };
	onWelcome(m: Extract<ClientMessage, { t: 'welcome' }>): void;
	onMessage(m: ClientMessage): void;
	onDown(): void;
	onRefused(why: string): void;
}

export interface LinkNode {
	statSync(path: string): Stats;
	createConnection(path: string): Socket;
}

export class Link {
	readonly #owner: LinkOwner;
	readonly #path: string | null;
	readonly #node: LinkNode;
	#socket: Socket | null = null;
	#buffer = '';
	#tries = 0;
	#timer: unknown = null;
	#closed = false;
	ready = false;
	problem: string | null = null;
	/**
	 * The vault's plugin settings name no socket: the Compound Mac app hasn't set this vault up, or
	 * has since moved to another folder.
	 */
	readonly noMacApp: boolean;

	constructor(owner: LinkOwner, path: string | null, node: LinkNode) {
		this.#owner = owner;
		this.#path = path;
		this.#node = node;
		this.noMacApp = !path;
	}

	connect(): void {
		if (this.#closed || this.#socket) return;
		const path = this.#path;
		if (!path) {
			this.problem = desktopWords('mac');
			return;
		}
		// Node can't tell who is at the other end of a socket, so the socket's folder must be private to this person.
		const folder = path.replace(/\/[^/]*$/, '');
		try {
			const found = this.#node.statSync(folder);
			if (found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) {
				this.problem = 'The Compound sync folder isn’t private, so the plugin won’t use it.';
				return;
			}
		} catch {
			this.problem = 'Compound sync isn’t running. Open Compound.';
			this.#again();
			return;
		}
		const socket = this.#node.createConnection(path);
		this.#socket = socket;
		socket.setEncoding('utf8');
		socket.on('connect', () => {
			this.#write({
				t: 'hello',
				proto: oldestPluginProtocol,
				newest: pluginProtocol,
				plugin: this.#owner.manifest.version,
				obsidian: apiVersion,
				pid: process.pid,
				shows: ['paused', 'removed']
			});
		});
		socket.on('data', (chunk: string) => this.#take(chunk));
		socket.on('close', () => {
			if (this.#socket !== socket) return;
			this.#socket = null;
			this.#buffer = '';
			const was = this.ready;
			this.ready = false;
			if (was) this.#owner.onDown();
			if (!this.problem) this.problem = 'Compound sync isn’t running. Open Compound.';
			this.#again();
		});
		socket.on('error', () => undefined);
	}

	#again(): void {
		if (this.#closed || this.#timer) return;
		if (this.#tries >= pluginLimits.reconnectTries) return;
		const wait = Math.min(
			pluginLimits.reconnectFirstWaitMs * 2 ** Math.min(this.#tries, 16),
			pluginLimits.reconnectLongestWaitMs
		);
		this.#tries++;
		this.#timer = timers.setTimeout(() => {
			this.#timer = null;
			this.connect();
		}, wait);
	}

	retry(): void {
		this.#closed = false;
		this.#tries = 0;
		if (this.#timer) timers.clearTimeout(this.#timer);
		this.#timer = null;
		this.problem = null;
		this.connect();
	}

	#take(chunk: string): void {
		this.#buffer += chunk;
		for (let end = this.#buffer.indexOf('\n'); end >= 0; end = this.#buffer.indexOf('\n')) {
			const line = this.#buffer.slice(0, end);
			this.#buffer = this.#buffer.slice(end + 1);
			let m: ClientMessage;
			try {
				m = JSON.parse(line) as ClientMessage;
			} catch {
				continue;
			}
			try {
				this.#handle(m);
			} catch (error) {
				console.error(error);
			}
		}
	}

	#handle(m: ClientMessage): void {
		if (m.t === 'welcome') {
			if (m.proto < oldestPluginProtocol || m.proto > pluginProtocol) {
				this.#refuse(
					`The Compound plugin and the Mac app don't match: plugin ${pluginProtocol}, Mac app ${m.proto}. Update both.`
				);
				return;
			}
			this.ready = true;
			this.problem = null;
			this.#tries = 0;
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
		this.#socket?.destroy();
		this.#owner.onRefused(why);
	}

	#write(m: PluginMessage): void {
		const socket = this.#socket;
		if (!socket || socket.destroyed) return;
		socket.write(`${JSON.stringify(m)}\n`);
	}

	send(m: PluginMessage): void {
		if (m.t === 'hello' || this.ready) this.#write(m);
	}

	close(): void {
		this.#closed = true;
		if (this.#timer) timers.clearTimeout(this.#timer);
		this.#socket?.destroy();
		this.#socket = null;
		this.ready = false;
	}
}
