import { Annotation, ChangeSet, Text, Transaction, type TransactionSpec } from '@codemirror/state';
import { pluginLimits } from '@compound/client-contract/limits';
import type { ChangesJson, ClientMessage, PluginMessage } from '@compound/client-contract/plugin';
import { diffTokens, lineTokens, wordTokens } from '@compound/text/small-edits';

export const fromClient = Annotation.define<boolean>();

const textOf = (text: string): Text => Text.of(text.split('\n'));

export const SYNCED_MOST = 50;

function onlyAdds(changes: ChangeSet): boolean {
	let adds = true;
	changes.iterChanges((fromA, toA) => {
		if (toA > fromA) adds = false;
	});
	return adds;
}

interface Start {
	base: Text;
	mine: ChangeSet | null;
	fill: ChangeSet | null;
}

type Stretches = [number, number][];

const WORDS_COMPARED_MOST = 20_000;

interface Hunk {
	from: number;
	to: number;
	tokens: string[];
}

function hunks(base: readonly string[], side: readonly string[]): Hunk[] {
	const found: Hunk[] = [];
	const ops = diffTokens(base, side);
	for (let index = 0; index < ops.length; index++) {
		const op = ops[index]!;
		if (op.kind === 'same') continue;
		const added =
			op.kind === 'add' ? op : ops[index + 1]?.kind === 'add' ? ops[++index] : undefined;
		found.push({
			from: op.aStart,
			to: op.kind === 'remove' ? op.aEnd : op.aStart,
			tokens: added ? side.slice(added.bStart, added.bEnd) : []
		});
	}
	return found;
}

function overlaps(hunk: Hunk, from: number, to: number): boolean {
	const puts = hunk.to === hunk.from;
	if (!puts && to > from) return hunk.from < to && hunk.to > from;
	if (puts && to === from) return hunk.from === from;
	if (puts) return from < hunk.from && hunk.from < to;
	return hunk.from < from && from < hunk.to;
}

interface Piece {
	text: string;
	mine: boolean;
	theirs: boolean;
	out: boolean;
}

function mergeTokens(
	base: readonly string[],
	mine: readonly string[],
	theirs: readonly string[],
	words: { left: number } | null,
	trusted = false
): Piece[] | null {
	const pieces: Piece[] = [];
	let tail = '';
	let next = false;
	const add = (text: string, isMine: boolean, isTheirs: boolean, out: boolean) => {
		if (!text) return;
		if (out && next) {
			next = false;
			if (!words && tail && !tail.endsWith('\n')) {
				pieces.push({ text: '\n', mine: false, theirs: false, out: true });
			}
		}
		pieces.push({ text, mine: isMine, theirs: isTheirs, out });
		if (out) tail = text;
	};
	const joined = (tokens: readonly string[]) => tokens.join('');
	const applied = (from: number, to: number, changes: Hunk[]) => {
		let text = '';
		let at = from;
		for (const change of changes) {
			text += joined(base.slice(at, change.from)) + joined(change.tokens);
			at = change.to;
		}
		return text + joined(base.slice(at, to));
	};
	const bothWhole = (mineText: string, theirsText: string) => {
		if (mineText && !mineText.endsWith('\n')) {
			add(theirsText, false, true, true);
			if (theirsText && !theirsText.endsWith('\n')) add('\n', false, false, true);
			add(mineText, true, false, true);
		} else {
			add(mineText, true, false, true);
			add(theirsText, false, true, true);
		}
	};
	const inWords = (from: number, to: number, mineText: string, theirsText: string) => {
		if (words) return null;
		const baseText = joined(base.slice(from, to));
		const size = baseText.length + mineText.length + theirsText.length;
		if (size > budget.left) return null;
		budget.left -= size;
		return mergeTokens(
			wordTokens(baseText),
			wordTokens(mineText),
			wordTokens(theirsText),
			budget,
			trusted
		);
	};
	const budget = words ?? { left: WORDS_COMPARED_MOST };
	const theirsAll = hunks(base, theirs);
	if (
		words &&
		!trusted &&
		theirsAll.some((hunk) => hunk.to > hunk.from) &&
		theirsAll.some((hunk) => hunk.tokens.length)
	) {
		return null;
	}
	const queue = [
		...hunks(base, mine).map((hunk) => ({ hunk, mine: true })),
		...theirsAll.map((hunk) => ({ hunk, mine: false }))
	].sort(
		(x, y) =>
			x.hunk.from - y.hunk.from || Number(x.hunk.to > x.hunk.from) - Number(y.hunk.to > y.hunk.from)
	);
	let at = 0;
	while (queue.length) {
		const first = queue.shift()!;
		let from = first.hunk.from;
		let to = first.hunk.to;
		const mineHunks = first.mine ? [first.hunk] : [];
		const theirsHunks = first.mine ? [] : [first.hunk];
		for (;;) {
			const next = queue.findIndex((item) => overlaps(item.hunk, from, to));
			if (next < 0) break;
			const [item] = queue.splice(next, 1);
			(item!.mine ? mineHunks : theirsHunks).push(item!.hunk);
			from = Math.min(from, item!.hunk.from);
			to = Math.max(to, item!.hunk.to);
		}
		mineHunks.sort((x, y) => x.from - y.from);
		theirsHunks.sort((x, y) => x.from - y.from);
		next = true;
		add(joined(base.slice(at, from)), true, true, true);
		next = true;
		at = to;
		const baseText = joined(base.slice(from, to));
		const mineText = applied(from, to, mineHunks);
		const theirsText = applied(from, to, theirsHunks);
		const fine = (found: Piece[]) => {
			for (const piece of found) add(piece.text, piece.mine, piece.theirs, piece.out);
		};
		const oneLine = (text: string) => text.indexOf('\n') >= text.length - 1;
		const oneChange = (side: string) => {
			if (!oneLine(baseText) || !oneLine(side)) return false;
			const size = baseText.length + side.length;
			if (size > budget.left) return false;
			budget.left -= size;
			return hunks(wordTokens(baseText), wordTokens(side)).length <= 1;
		};
		if (!theirsHunks.length) {
			const inside = !words && oneChange(mineText) ? inWords(from, to, mineText, baseText) : null;
			if (inside) fine(inside);
			else {
				add(baseText, false, true, false);
				add(mineText, true, false, true);
			}
			continue;
		}
		if (!mineHunks.length && trusted) {
			add(baseText, true, false, false);
			add(theirsText, false, true, true);
			continue;
		}
		if (!mineHunks.length && theirsHunks.every((hunk) => hunk.to === hunk.from)) {
			add(theirsText, false, true, true);
			continue;
		}
		if (!mineHunks.length && theirsHunks.every((hunk) => !hunk.tokens.length)) {
			add(baseText, true, false, true);
			continue;
		}
		if (words) return null;
		const fits = !mineHunks.length || (oneChange(mineText) && oneChange(theirsText));
		const found = fits ? inWords(from, to, mineText, theirsText) : null;
		if (found) fine(found);
		else if (!mineText && !theirsText) add(baseText, false, false, false);
		else bothWhole(mineText, theirsText);
	}
	next = true;
	add(joined(base.slice(at)), true, true, true);
	return pieces;
}

interface Merged {
	text: string;
	fromMine: ChangeSet;
	fromTheirs: ChangeSet;
}

function merged(base: string, mine: string, theirs: string, trusted = false): Merged {
	const pieces = mergeTokens(
		lineTokens(base),
		lineTokens(mine),
		lineTokens(theirs),
		null,
		trusted
	)!;
	const changes = (has: (piece: Piece) => boolean, length: number) => {
		const specs: { from: number; to?: number; insert?: string }[] = [];
		let at = 0;
		for (const piece of pieces) {
			if (has(piece)) {
				if (!piece.out) specs.push({ from: at, to: at + piece.text.length });
				at += piece.text.length;
			} else if (piece.out) specs.push({ from: at, insert: piece.text });
		}
		return ChangeSet.of(specs, length);
	};
	return {
		text: pieces.map((piece) => (piece.out ? piece.text : '')).join(''),
		fromMine: changes((piece) => piece.mine, mine.length),
		fromTheirs: changes((piece) => piece.theirs, theirs.length)
	};
}

function takesOut(changes: ChangeSet, kept: Stretches): boolean {
	let out = false;
	changes.iterChanges((fromA, toA) => {
		if (toA > fromA && kept.some(([from, to]) => fromA < to && from < toA)) out = true;
	});
	return out;
}

export interface Pane {
	readonly doc: Text;
	readonly composing: boolean;
	dispatch(spec: TransactionSpec): void;
	save?(): void;
	bornDoc: Text;
	pre: ChangeSet | null;
	saves?: string[];
	binding: Binding | null;
}

export interface PaneChange {
	changes: ChangeSet;
	startDoc: Text;
	newDoc: Text;
	isSet: boolean;
	labelled: boolean;
	fromClient: boolean;
}

const PERSON_LABELS = ['input', 'delete', 'move', 'undo', 'redo'] as const;

export function paneChange(tr: Transaction): PaneChange {
	return {
		changes: tr.changes,
		startDoc: tr.startState.doc,
		newDoc: tr.newDoc,
		isSet: tr.isUserEvent('set'),
		labelled: PERSON_LABELS.some((label) => tr.isUserEvent(label)),
		fromClient: tr.annotation(fromClient) === true
	};
}

export interface Host {
	send(message: PluginMessage): void;
	count(key: string): void;
	personActive(): boolean;
	labelsTyping?: boolean;
	lastComposition(): number;
	diff(from: Text, to: string): ChangeSet;
	hash(text: string): string;
	notice(text: string): void;
	setTimeout(work: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
	now(): number;
	session: string;
	connected(): boolean;
	scheduleSync(): void;
	released(binding: Binding): void;
	diskText?(path: string): string | null;
}

type State = 'binding' | 'bound' | 'lost' | 'unmanaged' | 'released';

interface Sent {
	opId: string;
	changes: ChangeSet;
}

export class Binding {
	readonly host: Host;
	readonly id: number;
	path: string;
	readonly panes = new Set<Pane>();
	primary: Pane;
	state: State = 'binding';
	readOnly = false;
	rev = -1;
	doc: Text;
	shadow: Text;
	inflight: Sent | null = null;
	pending: ChangeSet | null;
	pendingTyped = false;
	firstAt = 0;
	lastAt = 0;
	lastRemoteAt = 0;
	lastEditorDoc: Text | null = null;
	queued: ClientMessage[] = [];
	#beforeReloads: { shadow: Text; inflight: Sent | null } | null = null;
	readonly #synced: string[] = [];
	#bindSeq = 0;
	#nextOp = 1;
	#timer: unknown = null;
	#rebindTimer: unknown = null;
	#catchUpTimer: unknown = null;
	#rebindTries = 0;
	#lostAgain = 0;
	readonly #localFirst = true;

	constructor(host: Host, id: number, path: string, pane: Pane) {
		this.host = host;
		this.id = id;
		this.path = path;
		this.panes.add(pane);
		this.primary = pane;
		this.doc = pane.doc;
		this.shadow = pane.bornDoc;
		this.pending = pane.pre;
		pane.pre = null;
		if (!this.#fits()) {
			host.count('startedFromEditor');
			this.shadow = this.doc;
			this.pending = null;
		}
		this.firstAt = this.pending ? host.now() : 0;
		this.lastAt = this.firstAt;
		pane.binding = this;
		this.#synced.push(this.shadow.toString());
		for (const text of pane.saves ?? []) this.#sync(text);
		if (pane.saves) pane.saves.length = 0;
		this.sendBind();
	}

	#fits(): boolean {
		if (this.inflight && this.inflight.changes.length !== this.shadow.length) return false;
		const ahead = this.inflight ? this.inflight.changes.apply(this.shadow) : this.shadow;
		if (!this.pending) return ahead.eq(this.doc);
		return (
			this.pending.length === ahead.length &&
			this.pending.newLength === this.doc.length &&
			this.pending.apply(ahead).eq(this.doc)
		);
	}

	sendBind(): void {
		if (this.state === 'released') return;
		this.state = 'binding';
		this.#bindSeq++;
		this.host.send({
			t: 'bind',
			id: this.id,
			seq: this.#bindSeq,
			path: this.path,
			hash: this.host.hash(this.shadow.toString()),
			rev: this.rev
		});
	}

	#sync(text: string): void {
		if (this.#synced[this.#synced.length - 1] === text) return;
		this.#synced.push(text);
		if (this.#synced.length > SYNCED_MOST) this.#synced.shift();
	}

	fileSaved(text: string): void {
		if (this.doc.length === text.length && this.doc.toString() === text) this.#sync(text);
	}

	#startFresh(text: string, took: string | undefined): { remote: ChangeSet; filled: boolean } {
		if (this.inflight) {
			this.pending = this.pending
				? this.inflight.changes.compose(this.pending)
				: this.inflight.changes;
			this.inflight = null;
		}
		const opened: Start = { base: this.shadow, mine: this.pending, fill: null };
		let start: Start;
		let remote: ChangeSet;
		if (took === this.shadow.toString() && !this.#savedOther(took)) {
			start = opened;
			remote = this.host.diff(this.shadow, text);
		} else if (took === undefined) {
			remote = this.host.diff(this.shadow, text);
			if (onlyAdds(remote)) start = opened;
			else {
				start = this.#merge(this.shadow.toString(), this.doc.toString(), null, text);
				remote = ChangeSet.empty(text.length);
			}
		} else {
			const typed: Stretches = [];
			this.pending?.iterChanges((_fromA, _toA, fromB, toB) => {
				if (toB > fromB) typed.push([fromB, toB]);
			});
			const first = this.#merge(this.#bothHad(took), this.doc.toString(), null, took);
			const now = (first.fill ? first.fill.apply(this.doc) : this.doc).toString();
			let then = merged(took, now, text, true);
			if (typed.length && takesOut(then.fromMine, this.#moved(first, typed))) {
				this.host.count('boundKeepingAll');
				then = merged(took, now, text);
			}
			const into = first.fill ? first.fill.compose(then.fromMine) : then.fromMine;
			start = {
				base: textOf(text),
				mine: then.fromTheirs.empty ? null : then.fromTheirs,
				fill: into.empty ? null : into
			};
			remote = ChangeSet.empty(text.length);
		}
		this.#begin(start);
		return { remote, filled: start.fill !== null };
	}

	#merge(base: string, mine: string, fill: ChangeSet | null, theirs: string): Start {
		const result = merged(base, mine, theirs);
		const into = fill ? fill.compose(result.fromMine) : result.fromMine;
		return {
			base: textOf(theirs),
			mine: result.fromTheirs.empty ? null : result.fromTheirs,
			fill: into.empty ? null : into
		};
	}

	#moved(start: Start, stretches: Stretches): Stretches {
		const fill = start.fill;
		if (!fill) return stretches;
		return stretches.map(([from, to]) => [fill.mapPos(from, 1), fill.mapPos(to, -1)]);
	}

	#begin(start: Start): void {
		if (start.fill) {
			const before = this.doc;
			this.doc = start.fill.apply(before);
			this.#toLead(start.fill, before);
		}
		if (start.base !== this.shadow) {
			this.shadow = start.base;
			this.host.count('boundFromFile');
		}
		this.pending = start.mine;
		if (!this.pending) this.pendingTyped = false;
		else if (!this.firstAt) this.firstAt = this.host.now();
	}

	#savedOther(took: string): boolean {
		return this.#synced.some((text) => text !== took);
	}

	#bothHad(took: string): string {
		if (this.doc.length === took.length && this.doc.toString() === took) return took;
		return this.#synced[this.#synced.length - 1] ?? this.shadow.toString();
	}

	onBound(m: Extract<ClientMessage, { t: 'bound' }>): void {
		if (m.seq !== this.#bindSeq) {
			this.host.count('oldBoundIgnored');
			return;
		}
		if ('error' in m) {
			if (m.error === 'wait') {
				this.state = 'lost';
				this.#rebindLater();
				return;
			}
			this.state = 'unmanaged';
			this.host.count('unmanaged');
			return;
		}
		this.#rebindTries = 0;
		this.readOnly = m.readOnly === true;
		const before = this.#beforeReloads;
		this.#beforeReloads = null;
		let fromStart: { remote: ChangeSet; filled: boolean } | null = null;
		if (m.reset) {
			const mine = this.doc.toString();
			if (mine !== m.text) {
				this.host.send({ t: 'version', path: this.path, text: mine });
				this.host.notice(`Compound kept your text from ${this.path} as a version.`);
			}
			this.inflight = null;
			this.pending = null;
			this.shadow = this.doc;
			this.host.count('resetBound');
		} else if (this.rev < 0) {
			fromStart = this.#startFresh(m.text, m.took);
		} else if (m.kept && before) {
			this.shadow = before.shadow;
			this.inflight = before.inflight;
			const ahead = this.inflight ? this.inflight.changes.apply(this.shadow) : this.shadow;
			const mine = this.host.diff(ahead, this.doc.toString());
			if (!this.pending) this.pendingTyped = false;
			this.pending = mine.empty ? null : mine;
			if (this.pending && !this.firstAt) this.firstAt = this.host.now();
			this.host.count('reloadsKept');
		}
		if (!m.reset && !fromStart && !this.#fits()) {
			this.host.count('outOfStep');
			this.inflight = null;
			const start = this.#merge(this.shadow.toString(), this.doc.toString(), null, m.text);
			this.#begin(start);
			fromStart = { remote: ChangeSet.empty(m.text.length), filled: start.fill !== null };
		}
		if (this.inflight) {
			if (m.lastOpId === this.inflight.opId) {
				this.shadow = this.inflight.changes.apply(this.shadow);
				this.#lostAgain = 0;
			} else {
				this.pending = this.pending
					? this.inflight.changes.compose(this.pending)
					: this.inflight.changes;
			}
			this.inflight = null;
		}
		const remote = fromStart?.remote ?? this.host.diff(this.shadow, m.text);
		this.shadow = textOf(m.text);
		this.rev = m.rev;
		this.queued = [];
		this.state = 'bound';
		this.applyRemote(remote);
		this.host.count(remote.empty ? 'boundSame' : 'boundDiff');
		// Saved now, so a reload Obsidian has queued finds nothing to merge.
		if (!remote.empty || fromStart?.filled) this.saveNow();
		if (this.pending) this.#schedule(0);
		else this.#lostAgain = 0;
	}

	applyRemote(remote: ChangeSet): void {
		if (remote.empty) return;
		let changes = remote;
		const local = this.#localFirst;
		if (this.inflight) {
			const moved = this.inflight.changes.map(changes, local);
			changes = changes.map(this.inflight.changes, !local);
			this.inflight = { ...this.inflight, changes: moved };
		}
		if (this.pending) {
			const moved = this.pending.map(changes, local);
			changes = changes.map(this.pending, !local);
			this.pending = moved;
		}
		const before = this.doc;
		this.doc = changes.apply(before);
		this.lastRemoteAt = this.host.now();
		this.#toLead(changes, before);
	}

	#toLead(changes: ChangeSet, before: Text): void {
		const pane = this.lead();
		if (!pane) return;
		const at = pane.doc;
		if (at === before || at.eq(before)) {
			pane.dispatch({
				changes,
				annotations: [
					fromClient.of(true),
					Transaction.addToHistory.of(false),
					Transaction.remote.of(true)
				]
			});
		} else {
			this.catchUp(pane);
		}
	}

	composing(): boolean {
		if (![...this.panes].some((pane) => pane.composing)) return false;
		if (this.host.now() - this.host.lastComposition() < pluginLimits.compositionCapMs) return true;
		this.host.count('stuckComposition');
		return false;
	}

	lead(): Pane | null {
		if (this.panes.has(this.primary)) return this.primary;
		const first = [...this.panes][0];
		if (first) this.primary = first;
		return first ?? null;
	}

	setPrimary(pane: Pane): void {
		if (this.primary === pane) return;
		this.primary = pane;
		this.host.count('primaryMoved');
		if (!pane.doc.eq(this.doc)) {
			this.host.setTimeout(() => {
				if (pane.binding === this) this.catchUp(pane);
			}, 0);
		}
	}

	onRemote(m: Extract<ClientMessage, { t: 'remote' }>): void {
		if (this.state !== 'bound') return;
		if (m.rev !== this.rev + 1) {
			this.host.count('revGap');
			this.sendBind();
			return;
		}
		// A remote change on a line being composed breaks the input method, so it waits until that ends.
		if (this.queued.length || this.composing()) {
			this.queued.push(m);
			this.host.count('heldForInputMethod');
			return;
		}
		const changes = ChangeSet.fromJSON(m.changes);
		if (changes.length !== this.shadow.length) {
			this.host.count('drift');
			this.sendBind();
			return;
		}
		this.shadow = changes.apply(this.shadow);
		this.rev = m.rev;
		this.applyRemote(changes);
	}

	drainQueued(): void {
		if (this.composing()) return;
		const held = this.queued;
		this.queued = [];
		try {
			for (const m of held) {
				if (m.t === 'ack') this.onAck(m);
				else if (m.t === 'remote') this.onRemote(m);
			}
		} catch (error) {
			console.error(error);
			this.host.count('messageFailed');
			this.rebindSoon();
			return;
		}
		if (this.pending) this.#schedule(0);
	}

	onAck(m: Extract<ClientMessage, { t: 'ack' }>): void {
		if (this.queued.length) {
			this.queued.push(m);
			return;
		}
		if (!this.inflight || this.inflight.opId !== m.opId) return;
		if (this.inflight.changes.length !== this.shadow.length) {
			this.host.count('drift');
			this.sendBind();
			return;
		}
		this.shadow = this.inflight.changes.apply(this.shadow);
		this.inflight = null;
		this.rev = m.rev;
		if (this.host.hash(this.shadow.toString()) !== m.hash) {
			this.host.count('drift');
			this.sendBind();
			return;
		}
		this.host.count('ack');
		this.#lostAgain = 0;
		if (this.pending) this.#schedule(Math.max(0, this.#dueAt() - this.host.now()));
	}

	#dueAt(): number {
		return Math.min(
			this.lastAt + pluginLimits.sendQuietMs,
			this.firstAt + pluginLimits.sendLongestMs
		);
	}

	addLocal(changes: ChangeSet, newDoc: Text, typed: boolean): void {
		const now = this.host.now();
		if (!this.pending) {
			this.firstAt = now;
			this.pendingTyped = false;
		}
		this.pendingTyped = this.pendingTyped || typed;
		this.lastAt = now;
		this.pending = this.pending ? this.pending.compose(changes) : changes;
		this.doc = newDoc;
		this.#schedule(this.#dueAt() - now);
	}

	#schedule(ms: number): void {
		this.host.clearTimeout(this.#timer);
		this.#timer = this.host.setTimeout(() => this.flush(), Math.max(0, ms));
	}

	flush(): void {
		if (this.state !== 'bound' || this.inflight || !this.pending || !this.host.connected()) return;
		if (this.composing()) {
			this.#schedule(100);
			return;
		}
		const opId = `${this.host.session}.${this.id}.${this.#nextOp++}`;
		this.inflight = { opId, changes: this.pending };
		this.pending = null;
		this.host.send({
			t: 'change',
			id: this.id,
			opId,
			baseRev: this.rev,
			typed: this.pendingTyped,
			changes: this.inflight.changes.toJSON() as ChangesJson
		});
		this.host.count('sent');
	}

	rebindSoon(): void {
		if (this.state === 'bound') this.state = 'lost';
		if (this.#rebindTimer) return;
		const wait = Math.min(700 * 2 ** this.#lostAgain, 5_000);
		this.#lostAgain++;
		this.#rebindTimer = this.host.setTimeout(() => {
			this.#rebindTimer = null;
			if (this.state !== 'released' && this.host.connected()) this.sendBind();
		}, wait);
	}

	#rebindLater(): void {
		if (this.#rebindTimer || this.#rebindTries >= pluginLimits.rebindTries) return;
		const wait = Math.min(
			pluginLimits.rebindFirstWaitMs * 2 ** this.#rebindTries,
			pluginLimits.rebindLongestWaitMs
		);
		this.#rebindTries++;
		this.#rebindTimer = this.host.setTimeout(() => {
			this.#rebindTimer = null;
			if (this.state !== 'released' && this.host.connected()) this.sendBind();
		}, wait);
	}

	onChange(pane: Pane, change: PaneChange): void {
		if (change.fromClient) return;
		if (change.isSet) {
			this.#onSet(pane, change);
			return;
		}
		this.setPrimary(pane);
		this.#takeLocal(pane, change);
	}

	#takeLocal(pane: Pane, change: PaneChange): void {
		const typed = this.host.personActive() || (this.host.labelsTyping === true && change.labelled);
		if (change.startDoc === this.doc || change.startDoc.eq(this.doc)) {
			let big = false;
			change.changes.iterChanges((fromA, toA, fromB, toB) => {
				if (toA - fromA >= 200 && toB - fromB >= 1) big = true;
			});
			this.addLocal(
				big || !typed ? this.host.diff(this.doc, change.newDoc.toString()) : change.changes,
				change.newDoc,
				typed
			);
			return;
		}
		this.host.count('typedWhileBehind');
		const missing = this.host.diff(change.startDoc, this.doc.toString());
		const local = change.changes.map(missing);
		this.addLocal(local, local.apply(this.doc), typed);
		this.host.clearTimeout(this.#catchUpTimer);
		this.#catchUpTimer = this.host.setTimeout(() => {
			if (pane.binding === this) this.catchUp(pane);
		}, 0);
	}

	#onSet(pane: Pane, change: PaneChange): void {
		if (change.newDoc.eq(this.doc)) return;
		this.host.count('set');
		if (this.state !== 'bound') {
			if (pane === this.lead()) {
				const disk = this.host.diskText?.(this.path);
				if (disk) this.#sync(disk);
				this.#takeSetAsNotOurs(change);
			}
			return;
		}
		if (pane !== this.lead()) return;
		if (this.panes.size === 1) {
			this.#takeLocal(pane, change);
			return;
		}
		// Obsidian's copying between panes can double text, so only a reload matching the file on disk is taken.
		if (this.host.diskText?.(this.path) === change.newDoc.toString()) {
			this.host.count('outsideWriteTaken');
			this.#takeLocal(pane, change);
			return;
		}
		this.host.count('paneCopyIgnored');
		this.host.setTimeout(() => {
			if (pane.binding === this) this.catchUp(pane);
		}, 0);
	}

	#takeSetAsNotOurs(change: PaneChange): void {
		this.#beforeReloads ??= { shadow: this.shadow, inflight: this.inflight };
		let onBase = change.startDoc.eq(this.doc)
			? change.changes
			: this.host.diff(this.doc, change.newDoc.toString());
		let ahead = this.inflight ? this.inflight.changes.apply(this.shadow) : this.shadow;
		if (this.pending) onBase = onBase.map(this.pending.invert(ahead));
		if (this.inflight) {
			onBase = onBase.map(this.inflight.changes.invert(this.shadow));
			this.shadow = onBase.apply(this.shadow);
			this.inflight = { ...this.inflight, changes: this.inflight.changes.map(onBase) };
			ahead = this.inflight.changes.apply(this.shadow);
		} else {
			this.shadow = onBase.apply(this.shadow);
			ahead = this.shadow;
		}
		const rest = this.host.diff(ahead, change.newDoc.toString());
		this.pending = rest.empty ? null : rest;
		this.doc = change.newDoc;
		if (this.pending && !this.firstAt) this.firstAt = this.host.now();
	}

	catchUp(pane: Pane): void {
		const at = pane.doc;
		if (at.eq(this.doc)) return;
		this.host.count('catchUp');
		pane.dispatch({
			changes: this.host.diff(at, this.doc.toString()),
			annotations: [
				fromClient.of(true),
				Transaction.addToHistory.of(false),
				Transaction.remote.of(true)
			]
		});
	}

	saveNow(): void {
		for (const pane of this.panes) {
			if (pane.save) {
				pane.save();
				return;
			}
		}
	}

	settled(): boolean {
		return this.state === 'bound' && !this.inflight && !this.pending;
	}

	release(): void {
		if (this.state === 'released') return;
		if (this.state === 'unmanaged') {
			this.state = 'released';
			this.host.released(this);
			return;
		}
		const finish = (tries: number) => {
			if (this.state === 'bound' && !this.inflight && !this.pending) {
				this.host.send({
					t: 'release',
					id: this.id,
					path: this.path,
					rev: this.rev,
					hash: this.host.hash((this.lastEditorDoc ?? this.doc).toString())
				});
				this.host.count('released');
				this.#stop();
				return;
			}
			if (tries > 500 || !this.host.connected() || this.state === 'unmanaged') {
				if (this.rev < 0 && this.state !== 'unmanaged' && this.host.connected()) {
					this.host.send({
						t: 'release',
						id: this.id,
						path: this.path,
						rev: this.rev,
						hash: this.host.hash(this.shadow.toString())
					});
				}
				this.#stop();
				return;
			}
			if (this.state === 'bound' && !this.inflight) this.flush();
			this.host.setTimeout(() => finish(tries + 1), 20);
		};
		finish(0);
	}

	#stop(): void {
		this.state = 'released';
		this.host.clearTimeout(this.#timer);
		this.host.clearTimeout(this.#rebindTimer);
		this.host.clearTimeout(this.#catchUpTimer);
		this.host.released(this);
	}
}
