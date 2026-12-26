// On a Mac, the plugin reaches the Compound app over a local socket. On a phone, both run in Obsidian.
import {
	oldestPluginProtocol,
	pluginProtocol,
	sharedProtocol,
	type ClientMessage,
	type PluginMessage,
	type PluginShows
} from '@compound/client-contract';

export interface Conn {
	readonly socket: { readonly destroyed: boolean };
	pid: number;
	shows?: ReadonlySet<PluginShows>;
	readonly ids: Map<number, string>;
	welcomed: boolean;
}

export interface LinkHandler {
	onHello(conn: Conn): { leaseMs: number; site: string };
	onMessage(conn: Conn, message: PluginMessage): void;
	onClose(conn: Conn): void;
}

export interface PluginLink {
	readonly conns: Set<Conn>;
	start(): Promise<void>;
	stop(): Promise<void>;
	send(conn: Conn, message: ClientMessage): void;
}

const REOPEN = 'Quit and reopen Obsidian to finish the update.';

export function refusal(proto: unknown, newest: unknown = proto): string {
	if (typeof newest === 'number' && newest < oldestPluginProtocol) return REOPEN;
	return `Plugin and Mac app don't match (${String(proto)}, ${pluginProtocol}). Install the latest Compound for Mac.`;
}

function releasedBeforeFix(plugin: unknown): boolean {
	const found = typeof plugin === 'string' ? /^(\d+)\.(\d+)\./.exec(plugin) : null;
	return found !== null && Number(found[1]) === 1 && Number(found[2]) < 7;
}

function helloRange(message: Extract<PluginMessage, { t: 'hello' }>) {
	const oldest = Number(message.proto);
	const newest = typeof message.newest === 'number' ? message.newest : oldest;
	return { oldest, newest };
}

export function takeMessage(
	conn: Conn,
	message: PluginMessage,
	handler: LinkHandler,
	send: (conn: Conn, message: ClientMessage) => void,
	log: (event: string, fields?: Record<string, unknown>) => void
): void {
	if (message.t === 'hello') {
		conn.pid = Number(message.pid) || 0;
		conn.shows = new Set(Array.isArray(message.shows) ? message.shows : []);
		const proto = sharedProtocol(helloRange(message), {
			oldest: oldestPluginProtocol,
			newest: pluginProtocol
		});
		if (proto === null) {
			log('plugin_version_mismatch', { plugin: message.proto, newest: message.newest });
			send(conn, { t: 'refuse', why: refusal(message.proto, helloRange(message).newest) });
			return;
		}
		if (releasedBeforeFix(message.plugin)) {
			log('plugin_version_mismatch', { plugin: message.proto, release: message.plugin });
			send(conn, { t: 'refuse', why: REOPEN });
			return;
		}
		const { leaseMs, site } = handler.onHello(conn);
		conn.welcomed = true;
		send(conn, {
			t: 'welcome',
			proto,
			leaseMs,
			site,
			features: ['sharing', 'pages']
		});
		log('plugin_connected', { pid: conn.pid });
		return;
	}
	if (!conn.welcomed) return;
	handler.onMessage(conn, message);
}
