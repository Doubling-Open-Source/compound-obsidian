// Question tags such as `{scale, id: k3x9}` look faint while editing and are hidden in Reading view; the note is not changed.
import { RangeSetBuilder } from '@codemirror/state';
import {
	Decoration,
	ViewPlugin,
	type DecorationSet,
	type EditorView,
	type ViewUpdate
} from '@codemirror/view';
import { isFormText, questionTags, withoutTag } from '@compound/text/form-tags';

const quiet = Decoration.mark({ class: 'compound-form-tag' });

const HEAD = 4_000;

function tagsOf(view: EditorView): DecorationSet {
	const doc = view.state.doc;
	if (!isFormText(doc.sliceString(0, Math.min(HEAD, doc.length)))) return Decoration.none;
	const builder = new RangeSetBuilder<Decoration>();
	for (const { from, to } of questionTags(doc.toString())) builder.add(from, to, quiet);
	return builder.finish();
}

export const formTags = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = tagsOf(view);
		}
		update(update: ViewUpdate) {
			if (update.docChanged) this.decorations = tagsOf(update.view);
		}
	},
	{ decorations: (plugin) => plugin.decorations }
);

export function hideTagsWhenReading(element: HTMLElement, frontmatter: unknown): void {
	const given = (frontmatter as { type?: unknown } | null | undefined)?.type;
	const type: unknown = Array.isArray(given) && given.length === 1 ? given[0] : given;
	if (typeof type !== 'string' || type.toLowerCase() !== 'form') return;
	for (const heading of element.querySelectorAll('h2')) {
		const walker = heading.ownerDocument.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
		let last: Text | null = null;
		for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node as Text;
		if (last?.data && !last.parentElement?.closest('code')) last.data = withoutTag(last.data);
	}
}
