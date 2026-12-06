import { RangeSetBuilder, StateEffect, StateField, type ChangeSet } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { PluginCursor } from '@compound/client-contract/plugin';

export const setCursors = StateEffect.define<PluginCursor[]>();

const slot = (colour: number): number => ((Math.abs(colour) + 3) % 4) + 1;

class Caret extends WidgetType {
	readonly name: string;
	readonly colour: number;
	readonly typing: boolean;

	constructor(name: string, colour: number, typing: boolean) {
		super();
		this.name = name;
		this.colour = colour;
		this.typing = typing;
	}

	override eq(other: Caret): boolean {
		return other.name === this.name && other.colour === this.colour && other.typing === this.typing;
	}

	toDOM(): HTMLElement {
		const caret = createSpan({
			cls: [
				`compound-caret`,
				`compound-person-${slot(this.colour)}`,
				...(this.typing ? ['is-typing'] : [])
			],
			attr: { 'aria-hidden': 'true' }
		});
		caret.createSpan({ cls: 'compound-caret-name', text: this.name });
		return caret;
	}

	override ignoreEvent(): boolean {
		return true;
	}
}

function build(cursors: readonly PluginCursor[], length: number): DecorationSet {
	const marks: { from: number; to: number; deco: Decoration }[] = [];
	for (const cursor of cursors) {
		const anchor = Math.min(Math.max(cursor.anchor, 0), length);
		const head = Math.min(Math.max(cursor.head, 0), length);
		const from = Math.min(anchor, head);
		const to = Math.max(anchor, head);
		if (to > from) {
			marks.push({
				from,
				to,
				deco: Decoration.mark({
					class: `compound-selection compound-person-${slot(cursor.colour)}`
				})
			});
		}
		marks.push({
			from: head,
			to: head,
			deco: Decoration.widget({
				widget: new Caret(cursor.name, cursor.colour, cursor.typing),
				side: 1
			})
		});
	}
	marks.sort((a, b) => a.from - b.from || a.to - b.to);
	const builder = new RangeSetBuilder<Decoration>();
	for (const mark of marks) builder.add(mark.from, mark.to, mark.deco);
	return builder.finish();
}

export const cursorField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		let next = value.map(tr.changes);
		for (const effect of tr.effects) {
			if (effect.is(setCursors)) next = build(effect.value, tr.newDoc.length);
		}
		return next;
	},
	provide: (field) => EditorView.decorations.from(field)
});

export function placeOnEditor(
	cursors: readonly PluginCursor[],
	over: readonly (ChangeSet | null)[]
): PluginCursor[] {
	return cursors.map((cursor) => {
		let { anchor, head } = cursor;
		for (const changes of over) {
			if (!changes) continue;
			anchor = changes.mapPos(anchor, 1);
			head = changes.mapPos(head, 1);
		}
		return { ...cursor, anchor, head };
	});
}
