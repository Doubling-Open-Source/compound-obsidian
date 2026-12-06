import * as Y from 'yjs';

export type DiffOp = {
	kind: 'same' | 'remove' | 'add';
	aStart: number;
	aEnd: number;
	bStart: number;
	bEnd: number;
};

export interface TextEdit {
	at: number;
	remove: number;
	insert: string;
}

export type Merge = { clean: true; text: string } | { clean: false };

const MOST_CHANGES = 2_000;
const MOST_STEPS = 20_000_000;

const SAME = 0;
const REMOVE = 1;
const ADD = 2;

export function diffTokens<T>(
	a: readonly T[],
	b: readonly T[],
	equal?: (x: T, y: T) => boolean
): DiffOp[] {
	const match = equal ?? ((x: T, y: T) => x === y);
	let head = 0;
	while (head < a.length && head < b.length && match(a[head] as T, b[head] as T)) head++;
	let endA = a.length;
	let endB = b.length;
	while (endA > head && endB > head && match(a[endA - 1] as T, b[endB - 1] as T)) {
		endA--;
		endB--;
	}
	const n = endA - head;
	const m = endB - head;
	const steps = new Steps();
	steps.same(head);
	const runs = n > 0 && m > 0 ? shortestPath(n, m, matcher(a, b, head, endA, endB, equal)) : null;
	if (runs) {
		for (let at = runs.length - 2; at >= 0; at -= 2) {
			const kind = runs[at];
			const count = runs[at + 1]!;
			if (kind === SAME) steps.same(count);
			else if (kind === REMOVE) steps.remove(count);
			else steps.add(count);
		}
	} else {
		steps.remove(n);
		steps.add(m);
	}
	steps.same(a.length - endA);
	return steps.done();
}

export function lineTokens(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf('\n', start);
		if (end === -1) {
			lines.push(text.slice(start));
			break;
		}
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	return lines;
}

const WORD_TOKEN = /[\p{L}\p{M}\p{N}_]+|\s+|[^]/gu;

export function wordTokens(text: string): string[] {
	return text.match(WORD_TOKEN) ?? [];
}

export function textEdits(from: string, to: string): TextEdit[] {
	const edits: TextEdit[] = [];
	if (from === to) return edits;
	eachChange(lineTokens(from), lineTokens(to), 0, (at, before, after) => {
		if (before === '' || after === '') {
			edits.push({ at, remove: before.length, insert: after });
			return;
		}
		eachChange(wordTokens(before), wordTokens(after), at, (wordAt, oldWords, newWords) => {
			edits.push({ at: wordAt, remove: oldWords.length, insert: newWords });
		});
	});
	return edits;
}

export function applyEdits(from: string, edits: readonly TextEdit[]): string {
	const parts: string[] = [];
	let done = 0;
	for (const edit of edits) {
		if (edit.at < done || edit.remove < 0 || edit.at + edit.remove > from.length) {
			throw new Error('These edits overlap, are out of order or go past the end of the text.');
		}
		parts.push(from.slice(done, edit.at), edit.insert);
		done = edit.at + edit.remove;
	}
	parts.push(from.slice(done));
	return parts.join('');
}

export function applySmallEdits(ytext: Y.Text, to: string, origin?: unknown): number {
	const edits = textEdits(ytext.toString(), to);
	if (edits.length === 0) return 0;
	const apply = () => {
		for (let at = edits.length - 1; at >= 0; at--) {
			const edit = edits[at]!;
			if (edit.remove > 0) ytext.delete(edit.at, edit.remove);
			if (edit.insert !== '') ytext.insert(edit.at, edit.insert);
		}
	};
	if (ytext.doc) ytext.doc.transact(apply, origin);
	else apply();
	return edits.length;
}

export function merge3(base: string, mine: string, theirs: string): Merge {
	if (mine === theirs || theirs === base) return { clean: true, text: mine };
	if (mine === base) return { clean: true, text: theirs };
	const baseLines = mergeLines(base);
	const mineHunks = hunks(baseLines, mergeLines(mine));
	const theirHunks = hunks(baseLines, mergeLines(theirs));
	const merged: Hunk[] = [];
	let i = 0;
	let j = 0;
	while (i < mineHunks.length || j < theirHunks.length) {
		const x = mineHunks[i];
		const y = theirHunks[j];
		if (!y || (x && !clash(x, y) && comesFirst(x, y))) {
			merged.push(x!);
			i++;
		} else if (!x || !clash(x, y)) {
			merged.push(y);
			j++;
		} else if (sameHunk(x, y)) {
			merged.push(x);
			i++;
			j++;
		} else {
			return { clean: false };
		}
	}
	const parts: string[] = [];
	let at = 0;
	for (const hunk of merged) {
		parts.push(baseLines.slice(at, hunk.start).join(''), hunk.lines.join(''));
		at = hunk.end;
	}
	parts.push(baseLines.slice(at).join(''));
	let text = parts.join('');
	if (!endsWithBreak(base, mine, theirs) && text.endsWith('\n')) text = text.slice(0, -1);
	return { clean: true, text };
}

class Steps {
	#ops: DiffOp[] = [];
	#a = 0;
	#b = 0;
	#removed = 0;
	#added = 0;

	same(count: number): void {
		if (count === 0) return;
		this.#flush();
		const last = this.#ops.at(-1);
		if (last?.kind === 'same') {
			last.aEnd += count;
			last.bEnd += count;
		} else {
			this.#ops.push({
				kind: 'same',
				aStart: this.#a,
				aEnd: this.#a + count,
				bStart: this.#b,
				bEnd: this.#b + count
			});
		}
		this.#a += count;
		this.#b += count;
	}

	remove(count: number): void {
		this.#removed += count;
	}

	add(count: number): void {
		this.#added += count;
	}

	done(): DiffOp[] {
		this.#flush();
		return this.#ops;
	}

	#flush(): void {
		const a = this.#a;
		const b = this.#b;
		if (this.#removed > 0) {
			this.#ops.push({ kind: 'remove', aStart: a, aEnd: a + this.#removed, bStart: b, bEnd: b });
		}
		this.#a += this.#removed;
		if (this.#added > 0) {
			const at = this.#a;
			this.#ops.push({ kind: 'add', aStart: at, aEnd: at, bStart: b, bEnd: b + this.#added });
		}
		this.#b += this.#added;
		this.#removed = 0;
		this.#added = 0;
	}
}

function matcher<T>(
	a: readonly T[],
	b: readonly T[],
	head: number,
	endA: number,
	endB: number,
	equal?: (x: T, y: T) => boolean
): (x: number, y: number) => boolean {
	if (equal) return (x, y) => equal(a[head + x] as T, b[head + y] as T);
	const numbers = new Map<T, number>();
	const numbered = (list: readonly T[], end: number) => {
		const out = new Int32Array(end - head);
		for (let at = head; at < end; at++) {
			const item = list[at] as T;
			let number = numbers.get(item);
			if (number === undefined) {
				number = numbers.size;
				numbers.set(item, number);
			}
			out[at - head] = number;
		}
		return out;
	};
	const left = numbered(a, endA);
	const right = numbered(b, endB);
	return (x, y) => left[x] === right[y];
}

/** Myers' diff algorithm. */
function shortestPath(
	n: number,
	m: number,
	same: (x: number, y: number) => boolean
): number[] | null {
	const rows: Int32Array[] = [];
	const most = Math.min(n + m, MOST_CHANGES);
	let steps = 0;
	for (let d = 0; d <= most; d++) {
		const last = rows[d - 1];
		const row = new Int32Array(d + 1);
		for (let i = 0; i <= d; i++) {
			const k = 2 * i - d;
			let x = last ? startOn(last, i, k, n, m) : 0;
			if (x < 0) {
				row[i] = -1;
				continue;
			}
			const from = x;
			let y = x - k;
			while (x < n && y < m && same(x, y)) {
				x++;
				y++;
			}
			row[i] = x;
			if (x === n && y === m) return walkBack(rows, n, m, d);
			steps += x - from + 1;
			if (steps > MOST_STEPS) return null;
		}
		rows.push(row);
	}
	return null;
}

function downTo(last: Int32Array, i: number, k: number, m: number): number {
	if (i >= last.length) return -1;
	const x = last[i]!;
	return x >= 0 && x - k <= m ? x : -1;
}

function rightTo(last: Int32Array, i: number, n: number): number {
	if (i === 0) return -1;
	const x = last[i - 1]!;
	return x >= 0 && x < n ? x + 1 : -1;
}

function startOn(last: Int32Array, i: number, k: number, n: number, m: number): number {
	const down = downTo(last, i, k, m);
	const right = rightTo(last, i, n);
	return down >= right ? down : right;
}

function walkBack(rows: Int32Array[], n: number, m: number, changes: number): number[] {
	const runs: number[] = [];
	let x = n;
	let y = m;
	for (let d = changes; d > 0; d--) {
		const k = x - y;
		const i = (k + d) >> 1;
		const last = rows[d - 1]!;
		const down = downTo(last, i, k, m);
		const right = rightTo(last, i, n);
		if (down >= right) {
			runs.push(SAME, x - down, ADD, 1);
			x = down;
			y = down - k - 1;
		} else {
			runs.push(SAME, x - right, REMOVE, 1);
			x = right - 1;
			y = right - k;
		}
	}
	runs.push(SAME, x);
	return runs;
}

function eachChange(
	a: string[],
	b: string[],
	offset: number,
	change: (at: number, before: string, after: string) => void
): void {
	const ops = diffTokens(a, b);
	let at = offset;
	for (let index = 0; index < ops.length; index++) {
		const op = ops[index]!;
		if (op.kind === 'same') {
			for (let token = op.aStart; token < op.aEnd; token++) at += a[token]!.length;
			continue;
		}
		let added: DiffOp | undefined = op.kind === 'add' ? op : undefined;
		if (op.kind === 'remove' && ops[index + 1]?.kind === 'add') added = ops[++index];
		const before = op.kind === 'remove' ? a.slice(op.aStart, op.aEnd).join('') : '';
		const after = added ? b.slice(added.bStart, added.bEnd).join('') : '';
		change(at, before, after);
		at += before.length;
	}
}

type Hunk = { start: number; end: number; lines: string[] };

function mergeLines(text: string): string[] {
	return lineTokens(text === '' || text.endsWith('\n') ? text : text + '\n');
}

function hunks(base: string[], other: string[]): Hunk[] {
	const out: Hunk[] = [];
	let open: Hunk | undefined;
	for (const op of diffTokens(base, other)) {
		if (op.kind === 'same') {
			open = undefined;
			continue;
		}
		if (!open) {
			open = { start: op.aStart, end: op.aStart, lines: [] };
			out.push(open);
		}
		open.end = op.aEnd;
		for (let line = op.bStart; line < op.bEnd; line++) open.lines.push(other[line]!);
	}
	return out;
}

function clash(x: Hunk, y: Hunk): boolean {
	const xAdds = x.start === x.end;
	const yAdds = y.start === y.end;
	if (xAdds && yAdds) return x.start === y.start;
	if (xAdds) return y.start < x.start && x.start < y.end;
	if (yAdds) return x.start < y.start && y.start < x.end;
	return x.start < y.end && y.start < x.end;
}

function comesFirst(x: Hunk, y: Hunk): boolean {
	return x.start < y.start || (x.start === y.start && x.start === x.end);
}

function sameHunk(x: Hunk, y: Hunk): boolean {
	return (
		x.start === y.start &&
		x.end === y.end &&
		x.lines.length === y.lines.length &&
		x.lines.every((line, at) => line === y.lines[at])
	);
}

function endsWithBreak(base: string, mine: string, theirs: string): boolean {
	const ends = (text: string) => (text === '' ? null : text.endsWith('\n'));
	const fromBase = ends(base);
	const fromMine = ends(mine);
	const fromTheirs = ends(theirs);
	if (fromMine !== null && fromMine !== fromBase) return fromMine;
	return fromTheirs ?? fromMine ?? true;
}
