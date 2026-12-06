export const maxNameBytes = 200;
export const maxPathBytes = 1000;
export const maxComponentBytes = 255;

const INVISIBLE = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
// eslint-disable-next-line no-control-regex -- control characters are what this pattern finds.
const CONTROL = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex -- control characters are what this pattern finds.
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Written without lookbehind, which iOS before 16.4 can't run.
const WHOLE_OR_HALF = /[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g;
const SEPARATOR = /[/\\:]/g;
const ANDROID_REFUSED = /["*<>?|]/g;
const BAD_START = /^[\s.\p{M}]+/u;
const BAD_END = /[ .]+$/;
const SUFFIX = /^(.+) \(([1-9][0-9]{0,8})\)$/s;
const EXTENSION = /\.[A-Za-z0-9]{1,10}$/;
const MOST_TRIES = 10_000;

const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function diskName(title: string): string {
	const clean = withoutLoneHalves(title)
		.replace(INVISIBLE, '')
		.replace(CONTROL, '')
		.normalize('NFC')
		.replace(SEPARATOR, '-')
		.replace(/\s+/g, ' ')
		.replace(BAD_START, '')
		.replace(BAD_END, '');
	const name = cutToBytes(clean, maxNameBytes).replace(BAD_END, '');
	return name === '' || name === '.' || name === '..' ? 'Untitled' : name;
}

export function withoutLoneHalves(text: string): string {
	return text.replace(WHOLE_OR_HALF, (found) => (found.length === 2 ? found : ''));
}

export function androidDiskName(title: string): string {
	return diskName(title.replace(ANDROID_REFUSED, '-'));
}

export function nameKey(name: string): string {
	return name.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

export function sameName(a: string, b: string): boolean {
	return nameKey(a) === nameKey(b);
}

export function suffixed(name: string, n: number): string {
	return n < 2 ? name : `${name} (${n})`;
}

export function parseSuffix(name: string): { base: string; n: number } {
	const match = SUFFIX.exec(name);
	const n = match ? Number(match[2]) : 1;
	return match && n >= 2 ? { base: match[1]!, n } : { base: name, n: 1 };
}

export function uniqueName(
	base: string,
	ext: string,
	taken: (key: string) => boolean
): { name: string; n: number } {
	for (let n = 1; n <= MOST_TRIES; n++) {
		const name = suffixed(base, n);
		if (!taken(nameKey(name + ext)) && !taken(nameKey(name))) return { name, n };
	}
	throw new Error(`No free name after ${MOST_TRIES} tries.`);
}

export function titleFromName(name: string, addedSuffix: number): string {
	if (addedSuffix < 2) return name;
	const ending = ` (${addedSuffix})`;
	return name.endsWith(ending) && name.length > ending.length
		? name.slice(0, -ending.length)
		: name;
}

export function splitExtension(fileName: string): { name: string; ext: string } {
	const match = EXTENSION.exec(fileName);
	if (!match || match.index === 0) return { name: fileName, ext: '' };
	return { name: fileName.slice(0, match.index), ext: match[0] };
}

/** `Icon\r` is the file macOS uses for a folder's custom icon. */
export function isHiddenName(name: string): boolean {
	return name.startsWith('.') || name === 'Icon\r';
}

export function joinPath(...parts: string[]): string {
	return parts.flatMap(segments).join('/');
}

export function dirName(path: string): string {
	return segments(path).slice(0, -1).join('/');
}

export function baseName(path: string): string {
	return segments(path).at(-1) ?? '';
}

export function relativePath(fromDir: string, to: string): string {
	const from = segments(fromDir);
	const target = segments(to);
	let same = 0;
	while (same < from.length && same < target.length && from[same] === target[same]) same++;
	if (same > 0 && same === from.length && same === target.length) same--;
	const way = [...from.slice(same).map(() => '..'), ...target.slice(same)];
	return way.length === 0 ? '.' : way.join('/');
}

export function resolveRelative(fromDir: string, relative: string): string | null {
	if (relative.startsWith('/')) return null;
	const parts = segments(fromDir);
	for (const part of relative.split('/')) {
		if (part === '' || part === '.') continue;
		if (part !== '..') parts.push(part);
		else if (parts.pop() === undefined) return null;
	}
	return parts.length === 0 ? null : parts.join('/');
}

export function isSafeRelative(path: string): boolean {
	if (path === '' || path.startsWith('/') || ANY_CONTROL.test(path)) return false;
	return path.split('/').every((part) => part !== '' && !part.startsWith('.'));
}

export function fitsPath(relative: string, rootBytes: number): boolean {
	const partsFit = relative.split('/').every((part) => utf8Bytes(part) <= maxComponentBytes);
	return partsFit && rootBytes + 1 + utf8Bytes(relative) <= maxPathBytes;
}

function segments(path: string): string[] {
	return path.split('/').filter((part) => part !== '');
}

function utf8Bytes(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}
	return bytes;
}

function cutToBytes(text: string, limit: number): string {
	if (utf8Bytes(text) <= limit) return text;
	let kept = '';
	let used = 0;
	for (const { segment } of characters.segment(text)) {
		const size = utf8Bytes(segment);
		if (used + size > limit) break;
		kept += segment;
		used += size;
	}
	if (kept !== '') return kept;
	for (const char of text) {
		const size = utf8Bytes(char);
		if (used + size > limit) break;
		kept += char;
		used += size;
	}
	return kept;
}
