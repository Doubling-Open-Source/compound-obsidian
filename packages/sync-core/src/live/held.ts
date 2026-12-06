import { ChangeSet, Text } from '@codemirror/state';
import { pluginLimits } from '@compound/client-contract';
import { findLinks, type DiskLink } from '@compound/text/disk-links';
import { applyEdits, textEdits, type TextEdit } from '@compound/text/small-edits';
import { hashText } from '../hash.ts';

export interface Forms {
	toDisk(cloud: string): { text: string; links: DiskLink[] };
	toCloud(disk: string, written: ReadonlyMap<string, string>): string;
}

export const textSum = (text: string): string => hashText(text);

export const plainLines = (text: string): string => text.replace(/\r\n?/g, '\n');

const textOf = (text: string): Text => Text.of(text.split('\n'));

export function changesBetween(from: string, to: string): ChangeSet {
	return ChangeSet.of(
		textEdits(from, to).map((edit) => ({
			from: edit.at,
			to: edit.at + edit.remove,
			insert: edit.insert
		})),
		from.length
	);
}

export function editsOf(changes: ChangeSet): TextEdit[] {
	const edits: TextEdit[] = [];
	changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
		edits.push({ at: fromA, remove: toA - fromA, insert: inserted.toString() });
	});
	return edits;
}

function inOrder(edits: readonly TextEdit[]): boolean {
	for (let at = 0; at < edits.length; at++) {
		const edit = edits[at]!;
		if (edit.remove < 0) return false;
		const before = edits[at - 1];
		if (before && edit.at < before.at + before.remove) return false;
	}
	return true;
}

function fits(text: string, edits: readonly TextEdit[]): boolean {
	return inOrder(edits) && edits.every((edit) => edit.at + edit.remove <= text.length);
}

export function placeMover(from: string, to: string): (place: number) => number {
	const a = findLinks(from);
	const b = findLinks(to);
	if (a.length !== b.length) return (place) => Math.min(place, to.length);
	return (place) => {
		let shift = 0;
		for (let at = 0; at < a.length; at++) {
			const span = a[at]!;
			if (place <= span.destStart) return place + shift;
			if (place < span.destEnd) return b[at]!.destStart;
			shift = b[at]!.destEnd - span.destEnd;
		}
		return place + shift;
	};
}

function smaller(text: string, edits: readonly TextEdit[]): TextEdit[] {
	return edits.flatMap((edit) => {
		if (edit.remove < 8 || edit.insert === '') return [edit];
		return textEdits(text.slice(edit.at, edit.at + edit.remove), edit.insert).map((inner) => ({
			...inner,
			at: inner.at + edit.at
		}));
	});
}

interface Logged {
	rev: number;
	changes: ChangeSet;
}

export interface ChangeResult {
	rev: number;
	hash: string;
	cloudEdits: TextEdit[];
	exact: boolean;
}

export class Held {
	readonly #forms: Forms;
	disk: string;
	rev = 0;
	cloud: string;
	lastOpId: string | null = null;
	written = new Map<string, string>();
	readonly recent: string[] = [];
	readonly #log: Logged[] = [];
	readonly #byRev = new Map<number, string>();

	constructor(forms: Forms, cloud: string) {
		this.#forms = forms;
		this.cloud = cloud;
		this.disk = this.#render(cloud);
		this.#byRev.set(0, this.disk);
		this.#remember();
	}

	#render(cloud: string): string {
		const out = this.#forms.toDisk(cloud);
		this.written = new Map(out.links.map((link) => [link.href, link.id]));
		return plainLines(out.text);
	}

	#remember(): void {
		this.recent.push(this.disk);
		if (this.recent.length > 300) this.recent.shift();
	}

	#logged(changes: ChangeSet): void {
		this.rev++;
		this.#log.push({ rev: this.rev, changes });
		this.#byRev.set(this.rev, this.disk);
		if (this.#log.length > pluginLimits.logMost) this.#log.shift();
		this.#byRev.delete(this.rev - pluginLimits.logMost - 1);
	}

	madeOn(baseRev: number, made: ChangeSet): string | null {
		const form = this.#byRev.get(baseRev);
		if (form === undefined || made.length !== form.length) return null;
		return made.apply(textOf(form)).toString();
	}

	fits(baseRev: number, made: ChangeSet): boolean {
		const form = this.#byRev.get(baseRev);
		return form !== undefined && made.length === form.length;
	}

	knows(baseRev: number): boolean {
		if (baseRev === this.rev) return true;
		const oldest = this.#log[0];
		return baseRev <= this.rev && oldest !== undefined && oldest.rev <= baseRev + 1;
	}

	change(baseRev: number, made: ChangeSet, typed: boolean): ChangeResult {
		let changes = made;
		for (const entry of this.#log) {
			if (entry.rev > baseRev) changes = changes.map(entry.changes, true);
		}
		const before = this.disk;
		this.disk = changes.apply(textOf(before)).toString();
		this.#logged(changes);
		this.#remember();
		const want = this.#forms.toCloud(this.disk, this.written);
		const now = this.cloud;
		let cloudEdits: TextEdit[] = [];
		let exact = false;
		if (want !== now) {
			if (typed) {
				const move = placeMover(before, now);
				const guess = editsOf(changes).map((edit) => {
					const at = move(edit.at);
					return {
						at,
						remove: move(edit.at + edit.remove) - at,
						insert: this.#forms.toCloud(edit.insert, this.written)
					};
				});
				if (fits(now, guess) && applyEdits(now, guess) === want) {
					cloudEdits = smaller(now, guess);
					exact = true;
				}
			}
			if (!exact) cloudEdits = textEdits(now, want);
			this.cloud = want;
		}
		return { rev: this.rev, hash: textSum(this.disk), cloudEdits, exact };
	}

	remote(cloud: string, delta: readonly TextEdit[] | null): ChangeSet | null {
		const before = this.cloud;
		this.cloud = cloud;
		const want = this.#render(cloud);
		if (want === this.disk) return null;
		if (delta) {
			const move = placeMover(before, this.disk);
			const guess = delta.map((edit) => {
				const at = move(edit.at);
				return {
					at,
					remove: move(edit.at + edit.remove) - at,
					insert: plainLines(this.#forms.toDisk(edit.insert).text)
				};
			});
			if (fits(this.disk, guess) && applyEdits(this.disk, guess) === want) {
				return this.#moveTo(
					want,
					ChangeSet.of(
						guess.map((edit) => ({
							from: edit.at,
							to: edit.at + edit.remove,
							insert: edit.insert
						})),
						this.disk.length
					)
				);
			}
		}
		return this.#moveTo(want, null);
	}

	normalise(): ChangeSet | null {
		const want = this.#render(this.cloud);
		return want === this.disk ? null : this.#moveTo(want, null);
	}

	#moveTo(want: string, given: ChangeSet | null): ChangeSet {
		const changes = given ?? changesBetween(this.disk, want);
		this.disk = want;
		this.#logged(changes);
		this.#remember();
		return changes;
	}

	nearestTo(text: string, among: readonly string[] = this.recent.slice(-40)): string {
		return nearestOf(text, among, this.disk);
	}

	mergeSave(base: string, saved: string): { changes: ChangeSet | null } | null {
		const mine = changesBetween(base, saved);
		const theirs = changesBetween(base, this.disk);
		if (!theirs.empty && linesOverlap(base, mine, theirs)) return null;
		const merged = theirs.empty ? saved : mine.map(theirs).apply(textOf(this.disk)).toString();
		if (merged === this.disk) return { changes: null };
		return { changes: this.#moveTo(merged, null) };
	}

	cloudCatchUp(): TextEdit[] {
		const want = this.#forms.toCloud(this.disk, this.written);
		if (want === this.cloud) return [];
		const edits = textEdits(this.cloud, want);
		this.cloud = want;
		return edits;
	}
}

export function nearestOf(text: string, among: readonly string[], otherwise: string): string {
	let best = otherwise;
	let cost = Infinity;
	for (const candidate of [...among].reverse()) {
		const edits = textEdits(candidate, text);
		const size = edits.reduce((sum, edit) => sum + edit.remove + edit.insert.length, 0);
		if (size < cost) {
			cost = size;
			best = candidate;
		}
	}
	return best;
}

function linesOverlap(base: string, a: ChangeSet, b: ChangeSet): boolean {
	const lines = (changes: ChangeSet) => {
		const found: [number, number][] = [];
		changes.iterChangedRanges((from, to) => found.push([lineAt(base, from), lineAt(base, to)]));
		return found;
	};
	const left = lines(a);
	const right = lines(b);
	return left.some(([x, y]) => right.some(([u, v]) => x <= v && u <= y));
}

function lineAt(text: string, place: number): number {
	let line = 0;
	for (let at = 0; at < place && at < text.length; at++) if (text.charCodeAt(at) === 10) line++;
	return line;
}
