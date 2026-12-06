export type SafeLink = { href: string; kind: 'page' | 'web' | 'mail' };

const PAGE_LINK = /^\/p\/[A-Za-z0-9_-]+(#[A-Za-z0-9_-]*)?$/;
const ALLOWED_SCHEME = /^(https?|mailto):/i;
// eslint-disable-next-line no-control-regex -- control characters are what this pattern finds.
const NOT_ALLOWED_IN_ADDRESS = /[\s\u0000-\u001f\u007f\\]/;

export function safeLink(raw: string): SafeLink | null {
	const text = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw;
	if (PAGE_LINK.test(text)) return { href: text, kind: 'page' };
	if (NOT_ALLOWED_IN_ADDRESS.test(text) || !ALLOWED_SCHEME.test(text)) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol === 'mailto:') return { href: url.href, kind: 'mail' };
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	if (!url.hostname || url.username || url.password) return null;
	return { href: url.href, kind: 'web' };
}

const PAGE_ID = /^[A-Za-z0-9_]+$/;
const NOT_A_WORKSPACE = new Set(['_app', 'api', 'emails', 'p', 'sign-in']);

export function pageIdFromAddress(address: string, origin: string): string | null {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	if (url.origin !== origin) return null;
	const parts = url.pathname.split('/').filter(Boolean);
	if (parts.length !== 2) return null;
	const [first, second] = parts as [string, string];
	if (first === 'p') return PAGE_ID.test(second) ? second : null;
	if (NOT_A_WORKSPACE.has(first) || second === 'settings') return null;
	const id = second.slice(second.lastIndexOf('-') + 1);
	return PAGE_ID.test(id) ? id : null;
}

const ADDRESS = /(\]\(|<)?(https?:\/\/[^\s()<>\]]+)(>)?/g;

function convertLine(line: string, origin: string): string {
	return line.replace(ADDRESS, (whole, before: string | undefined, address: string, after) => {
		const id = pageIdFromAddress(address, origin);
		if (!id) return whole;
		if (before === '](') return `](/p/${id}${after ?? ''}`;
		return `[${address}](/p/${id})`;
	});
}

function outsideInlineCode(line: string, change: (text: string) => string): string {
	const parts = line.split(/(`+[^`]*`+)/);
	return parts.map((part, index) => (index % 2 === 0 ? change(part) : part)).join('');
}

export function idLinksInPaste(text: string, origin: string): string {
	let fence: string | null = null;
	return text
		.split('\n')
		.map((line) => {
			const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
			if (fence) {
				if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
				return line;
			}
			if (mark) {
				fence = mark;
				return line;
			}
			return outsideInlineCode(line, (part) => convertLine(part, origin));
		})
		.join('\n');
}
