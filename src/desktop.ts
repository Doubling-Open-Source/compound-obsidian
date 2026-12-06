// Node's modules load only once Obsidian says it runs on a desktop, so a phone never asks for them.
import { Platform } from 'obsidian';
import { useSha256 } from '@compound/sync-core/hash';
import { Link, type LinkOwner } from './link.ts';
import { useTimers } from './timers.ts';

export interface Desktop {
	useNodeHash(): void;
	/** Node's timers, which don't slow down while Obsidian's window is hidden. */
	useNodeTimers(): void;
	/** Reads a vault file synchronously, the moment Obsidian has saved it. */
	diskTextAt(base: string, path: string): string | null;
	/** The local socket to the Compound Mac app. */
	link(owner: LinkOwner, path: string | null): Link;
}

export async function loadDesktop(): Promise<Desktop> {
	if (!Platform.isDesktopApp) throw new Error('Node is only in Obsidian on a desktop.');
	const [crypto, fs, net, path, node] = await Promise.all([
		import('crypto'),
		import('fs'),
		import('net'),
		import('path'),
		import('timers')
	]);
	return {
		useNodeHash: () =>
			useSha256((bytes) => new Uint8Array(crypto.createHash('sha256').update(bytes).digest())),
		useNodeTimers: () =>
			useTimers({
				setTimeout: (work, ms) => node.setTimeout(work, ms),
				clearTimeout: (timer) => node.clearTimeout(timer as NodeJS.Timeout | undefined),
				setInterval: (work, ms) => node.setInterval(work, ms),
				clearInterval: (timer) => node.clearInterval(timer as NodeJS.Timeout | undefined)
			}),
		diskTextAt: (base, file) => {
			try {
				return fs.readFileSync(path.join(base, file), 'utf8').replace(/\r\n?/g, '\n');
			} catch {
				return null;
			}
		},
		link: (owner, socket) =>
			new Link(owner, socket, {
				statSync: (at) => fs.statSync(at),
				createConnection: (at) => net.createConnection(at)
			})
	};
}
