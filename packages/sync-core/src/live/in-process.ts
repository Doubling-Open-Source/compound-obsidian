import type { ClientMessage, PluginMessage } from '@compound/client-contract';
import { takeMessage, type Conn, type LinkHandler, type PluginLink } from './link.ts';

export interface PluginEnd {
	deliver(message: ClientMessage): void;
	down(): void;
}

export interface OpenEnd {
	take(message: PluginMessage): void;
	close(): void;
}

// A plain timer, as this package also runs in Node.
const later = (work: () => void): void => {
	setTimeout(work, 0);
};

export class InProcessLink implements PluginLink {
	readonly conns = new Set<Conn>();
	readonly #handler: LinkHandler;
	readonly #log: (event: string, fields?: Record<string, unknown>) => void;
	readonly #ends = new Map<Conn, PluginEnd>();
	#started = false;

	constructor(
		handler: LinkHandler,
		log: (event: string, fields?: Record<string, unknown>) => void
	) {
		this.#handler = handler;
		this.#log = log;
	}

	async start(): Promise<void> {
		this.#started = true;
	}

	async stop(): Promise<void> {
		this.#started = false;
		for (const conn of [...this.conns]) this.#close(conn, true);
	}

	send(conn: Conn, message: ClientMessage): void {
		const end = this.#ends.get(conn);
		if (!end || conn.socket.destroyed) return;
		const copy = structuredClone(message);
		later(() => {
			if (!conn.socket.destroyed) end.deliver(copy);
		});
	}

	open(end: PluginEnd): OpenEnd | null {
		if (!this.#started) return null;
		const state = { destroyed: false };
		const conn: Conn = { socket: state, pid: 0, ids: new Map(), welcomed: false };
		this.conns.add(conn);
		this.#ends.set(conn, end);
		return {
			take: (message) => {
				if (state.destroyed) return;
				const copy = structuredClone(message);
				later(() => {
					if (state.destroyed) return;
					try {
						takeMessage(conn, copy, this.#handler, (to, sent) => this.send(to, sent), this.#log);
					} catch (error) {
						this.#log('plugin_message_failed', { error: String(error), kind: copy.t });
					}
				});
			},
			close: () => this.#close(conn, false)
		};
	}

	#close(conn: Conn, tellPlugin: boolean): void {
		if (conn.socket.destroyed) return;
		(conn.socket as { destroyed: boolean }).destroyed = true;
		this.conns.delete(conn);
		const end = this.#ends.get(conn);
		this.#ends.delete(conn);
		this.#handler.onClose(conn);
		if (tellPlugin && end) later(() => end.down());
	}
}
