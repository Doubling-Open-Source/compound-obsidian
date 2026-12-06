import { pageIdFromAddress } from './links.ts';
import { dirName, relativePath, resolveRelative } from './safe-paths.ts';

export interface LinkSpan {
	start: number;
	end: number;
	destStart: number;
	destEnd: number;
	dest: string;
	image: boolean;
}

export interface DiskLink {
	href: string;
	id: string;
}

const PAGE_DEST = /^\/p\/([A-Za-z0-9_-]+)(#.*)?$/s;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
const MOST_BRACKETS = 32;

// eslint-disable-next-line no-control-regex -- an address ends at a control character or a space.
const AUTOLINK = /<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\u0000- ]*>/y;
const WIKI = /\[\[[^[\]\r\n]+\]\]/y;
const LINE_START = /^(?:[ \t]*>)*[ \t]*/;
const FENCE = /^(`{3,}|~{3,})(.*)$/s;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const LIST_ITEM = /^(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$)/;

const PLAIN_ASCII = /^[A-Za-z0-9_.~!$&'*+,;=@-]$/;
const SPACE_OR_UNSEEN = /^[\p{Z}\p{C}]$/u;

export function findLinks(text: string): LinkSpan[] {
	const found: LinkSpan[] = [];
	for (const [from, to] of proseBlocks(text)) scanBlock(text, from, to, found);
	return found.sort((a, b) => a.destStart - b.destStart);
}

export interface WikiSpan {
	start: number;
	end: number;
	embed: boolean;
	inner: string;
}

export function findWikiLinks(text: string): WikiSpan[] {
	const wikis: WikiSpan[] = [];
	for (const [from, to] of proseBlocks(text)) scanBlock(text, from, to, [], wikis);
	return wikis;
}

export function encodePathForLink(path: string): string {
	return path.split('/').map(encodePart).join('/');
}

export function decodeLinkPath(dest: string): string | null {
	try {
		return decodeURIComponent(dest);
	} catch {
		return null;
	}
}

export function toDisk(
	cloudText: string,
	at: { from: string; pathOf: (id: string) => string | null; webLink: (id: string) => string }
): { text: string; links: DiskLink[] } {
	const links: DiskLink[] = [];
	const folder = dirName(at.from);
	const text = rewrite(cloudText, (dest) => {
		const match = PAGE_DEST.exec(dest);
		if (!match) return null;
		const id = match[1]!;
		const path = at.pathOf(id);
		const place = path === null ? at.webLink(id) : encodePathForLink(relativePath(folder, path));
		const href = place + (match[2] ?? '');
		links.push({ href, id });
		return href;
	});
	return { text, links };
}

export function toCloud(
	diskText: string,
	at: {
		from: string;
		idOf: (path: string) => string | null;
		written: ReadonlyMap<string, string>;
		origin: string;
	}
): { text: string; changed: string[] } {
	const changed: string[] = [];
	const folder = dirName(at.from);
	const text = rewrite(diskText, (dest) => {
		const written = at.written.get(dest);
		if (written !== undefined) return `/p/${written}${anchorOf(dest)}`;
		if (SCHEME.test(dest)) {
			const id = pageIdFromAddress(dest, at.origin);
			if (id === null) return null;
			changed.push(dest);
			return `/p/${id}${anchorOf(dest)}`;
		}
		if (dest === '' || dest.startsWith('/') || dest.startsWith('#')) return null;
		const hash = dest.indexOf('#');
		const path = decodeLinkPath(withoutEscapes(hash < 0 ? dest : dest.slice(0, hash)));
		const target = path === null ? null : resolveRelative(folder, path);
		if (target === null) return null;
		changed.push(dest);
		const id = at.idOf(target);
		return id === null ? null : `/p/${id}${anchorOf(dest)}`;
	});
	return { text, changed };
}

function rewrite(text: string, change: (dest: string) => string | null): string {
	let out = '';
	let done = 0;
	for (const link of findLinks(text)) {
		const next = change(link.dest);
		if (next === null || next === link.dest) continue;
		const angle = text[link.destStart] === '<';
		out += text.slice(done, angle ? link.destStart + 1 : link.destStart) + next;
		done = angle ? link.destEnd - 1 : link.destEnd;
	}
	return out + text.slice(done);
}

function anchorOf(href: string): string {
	const hash = href.indexOf('#');
	return hash < 0 ? '' : href.slice(hash);
}

function withoutEscapes(text: string): string {
	return text.replace(/\\(.)/gs, (whole, char: string) =>
		PUNCTUATION.includes(char) ? char : whole
	);
}

function encodePart(part: string): string {
	let out = '';
	for (const char of part) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x80) {
			out += PLAIN_ASCII.test(char) ? char : `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
		} else {
			out += SPACE_OR_UNSEEN.test(char) ? encodeURIComponent(char.toWellFormed()) : char;
		}
	}
	return out;
}

export function proseBlocks(text: string): Array<[number, number]> {
	const blocks: Array<[number, number]> = [];
	let start = -1;
	let end = -1;
	let fence: { mark: string; depth: number } | null = null;
	const finish = () => {
		if (start >= 0) blocks.push([start, end]);
		start = -1;
	};
	const lineBreak = /\r\n|\n|\r/g;
	for (let at = 0; at <= text.length;) {
		lineBreak.lastIndex = at;
		const found = lineBreak.exec(text);
		const stop = found ? found.index : text.length;
		const line = text.slice(at, stop);
		const lineStart = LINE_START.exec(line)![0];
		const depth = lineStart.split('>').length - 1;
		const rest = line.slice(lineStart.length);
		const mark = FENCE.exec(rest);
		if (fence && depth < fence.depth) fence = null;
		if (fence) {
			if (mark && closesFence(mark, fence.mark)) fence = null;
		} else if (mark && (mark[1]![0] === '~' || !mark[2]!.includes('`'))) {
			finish();
			fence = { mark: mark[1]!, depth };
		} else if (rest === '') {
			finish();
		} else {
			const heading = HEADING.test(rest);
			if (heading || LIST_ITEM.test(rest)) finish();
			if (start < 0) start = at;
			end = stop;
			if (heading) finish();
		}
		at = found ? lineBreak.lastIndex : text.length + 1;
	}
	finish();
	return blocks;
}

function closesFence(mark: RegExpExecArray, open: string): boolean {
	const run = mark[1]!;
	return run[0] === open[0] && run.length >= open.length && /^[ \t]*$/.test(mark[2]!);
}

type Opener = { at: number; image: boolean; active: boolean };

function scanBlock(
	text: string,
	from: number,
	to: number,
	found: LinkSpan[],
	wikis?: WikiSpan[]
): void {
	const openers: Opener[] = [];
	let i = from;
	while (i < to) {
		const char = text[i];
		if (char === '\\') {
			i += 2;
		} else if (char === '`') {
			i = afterCode(text, i, to);
		} else if (char === '<') {
			i = afterMatch(AUTOLINK, text, i, to) ?? i + 1;
		} else if (char === '[' || (char === '!' && i + 1 < to && text[i + 1] === '[')) {
			const image = char === '!';
			const open = image ? i + 1 : i;
			const wiki = afterMatch(WIKI, text, open, to);
			if (wiki !== null) {
				wikis?.push({ start: i, end: wiki, embed: image, inner: text.slice(open + 2, wiki - 2) });
				i = wiki;
				continue;
			}
			openers.push({ at: i, image, active: true });
			i += image ? 2 : 1;
		} else if (char === ']') {
			i = closeBracket(text, i, to, openers, found);
		} else {
			i++;
		}
	}
}

function closeBracket(
	text: string,
	at: number,
	to: number,
	openers: Opener[],
	found: LinkSpan[]
): number {
	const opener = openers.pop();
	if (!opener?.active) return at + 1;
	const tail = linkTail(text, at + 1, to);
	if (!tail) return at + 1;
	found.push({ start: opener.at, image: opener.image, ...tail });
	if (!opener.image) {
		for (const earlier of openers) if (!earlier.image) earlier.active = false;
	}
	return tail.end;
}

function linkTail(text: string, at: number, to: number): Omit<LinkSpan, 'start' | 'image'> | null {
	if (at >= to || text[at] !== '(') return null;
	const destStart = skipSpace(text, at + 1, to);
	const angle = destStart < to && text[destStart] === '<';
	const destEnd = angle ? angleEnd(text, destStart, to) : bareEnd(text, destStart, to);
	if (destEnd === null) return null;
	let i = skipSpace(text, destEnd, to);
	if (i > destEnd) {
		const title = titleEnd(text, i, to);
		if (title !== null) i = skipSpace(text, title, to);
	}
	if (i >= to || text[i] !== ')') return null;
	const dest = angle ? text.slice(destStart + 1, destEnd - 1) : text.slice(destStart, destEnd);
	return { end: i + 1, destStart, destEnd, dest };
}

function skipSpace(text: string, at: number, to: number): number {
	let i = at;
	while (i < to && (text[i] === ' ' || text[i] === '\t')) i++;
	if (i + 1 < to && text[i] === '\r' && text[i + 1] === '\n') i += 2;
	else if (i < to && (text[i] === '\n' || text[i] === '\r')) i++;
	while (i < to && (text[i] === ' ' || text[i] === '\t')) i++;
	return i;
}

function angleEnd(text: string, start: number, to: number): number | null {
	for (let i = start + 1; i < to; i++) {
		const char = text[i];
		if (char === '>') return i + 1;
		if (char === '<' || char === '\n' || char === '\r') return null;
		if (char === '\\' && i + 1 < to && text[i + 1] !== '\n' && text[i + 1] !== '\r') i++;
	}
	return null;
}

function bareEnd(text: string, start: number, to: number): number | null {
	let depth = 0;
	let i = start;
	while (i < to) {
		const code = text.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) break;
		if (code === 0x5c && i + 1 < to && PUNCTUATION.includes(text[i + 1]!)) {
			i += 2;
			continue;
		}
		if (code === 0x28) {
			depth++;
			if (depth > MOST_BRACKETS) return null;
		} else if (code === 0x29) {
			if (depth === 0) break;
			depth--;
		}
		i++;
	}
	if (depth !== 0) return null;
	if (i === start && (i >= to || text[i] !== ')')) return null;
	return i;
}

function titleEnd(text: string, start: number, to: number): number | null {
	const open = text[start];
	if (open !== '"' && open !== "'" && open !== '(') return null;
	const close = open === '(' ? ')' : open;
	for (let i = start + 1; i < to; i++) {
		const char = text[i];
		if (char === '\\') i++;
		else if (char === close) return i + 1;
		else if (open === '(' && char === '(') return null;
	}
	return null;
}

export function afterCode(text: string, start: number, to: number): number {
	let open = start;
	while (open < to && text[open] === '`') open++;
	const size = open - start;
	let look = open;
	while (look < to) {
		const next = text.indexOf('`', look);
		if (next < 0 || next >= to) break;
		let close = next;
		while (close < to && text[close] === '`') close++;
		if (close - next === size) return close;
		look = close;
	}
	return open;
}

function afterMatch(pattern: RegExp, text: string, at: number, to: number): number | null {
	pattern.lastIndex = at;
	return pattern.exec(text) && pattern.lastIndex <= to ? pattern.lastIndex : null;
}
