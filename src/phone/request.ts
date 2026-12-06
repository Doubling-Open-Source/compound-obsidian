import { requestUrl } from 'obsidian';
import type { SyncConfig } from '@compound/sync-core/config';
import * as timers from '../timers.ts';

export const longestWaitMs = 120_000;

/** Statuses that a `Response` refuses a body for. */
const noBody = new Set([101, 204, 205, 304]);

function bodyOf(body: RequestInit['body']): string | ArrayBuffer | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === 'string') return body;
	if (body instanceof ArrayBuffer) return body;
	if (ArrayBuffer.isView(body)) {
		const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		return bytes.slice().buffer;
	}
	throw new TypeError('Only text and bytes can be sent.');
}

/** `requestUrl` can't be cancelled, so this only stops waiting for it. */
function within<T>(work: Promise<T>, ms: number, signal: AbortSignal | null): Promise<T> {
	let end: () => void = () => undefined;
	const limit = new Promise<never>((_, fail) => {
		const stop = () => fail(new DOMException('The call took too long.', 'TimeoutError'));
		if (signal?.aborted) {
			stop();
			return;
		}
		const timer = timers.setTimeout(stop, ms);
		signal?.addEventListener('abort', stop, { once: true });
		end = () => {
			timers.clearTimeout(timer);
			signal?.removeEventListener('abort', stop);
		};
	});
	return Promise.race([work, limit]).finally(() => end());
}

/** Obsidian's `requestUrl`, shaped as `fetch` for the sync code. */
export function requestFetch(
	config: Pick<SyncConfig, 'authEmulator'>,
	limitMs = longestWaitMs
): typeof fetch {
	const local = config.authEmulator !== undefined;
	return (async (input: URL | string, init: RequestInit = {}) => {
		const url = new URL(String(input));
		if (url.protocol !== 'https:' && !local) throw new TypeError('Only https addresses.');
		const body = bodyOf(init.body);
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((value, key) => (headers[key] = value));
		const call = requestUrl({
			url: url.toString(),
			method: init.method ?? 'GET',
			headers,
			...(body === undefined ? {} : { body }),
			throw: false
		});
		const answer = await within(call, limitMs, init.signal ?? null);
		return new Response(noBody.has(answer.status) ? null : answer.arrayBuffer, {
			status: answer.status,
			headers: answer.headers
		});
	}) as typeof fetch;
}
