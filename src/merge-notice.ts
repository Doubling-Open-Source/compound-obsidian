// Obsidian's notice that it merged outside changes is hidden for notes Compound syncs live; the merge itself still happens.

export const NOTICE_WITHIN_MS = 300;

const OWN = 'data-compound-notice';

export function markOwn(message: Element | undefined): void {
	message?.setAttribute(OWN, '');
}

export interface ShownNotice {
	readonly textContent: string | null;
	matches(selectors: string): boolean;
	querySelector(selectors: string): unknown;
	remove(): void;
}

export class MergeNotices {
	readonly #now: () => number;
	readonly #changed = new Map<string, number>();

	constructor(now: () => number) {
		this.#now = now;
	}

	changed(path: string): void {
		this.#changed.set(path, this.#now());
	}

	shown(notice: ShownNotice): boolean {
		const now = this.#now();
		for (const [path, at] of this.#changed) {
			if (now - at > NOTICE_WITHIN_MS) this.#changed.delete(path);
		}
		const own = `[${OWN}]`;
		if (this.#changed.size === 0 || notice.matches(own) || notice.querySelector(own)) return false;
		// Matched by file path, not by the notice's words, which Obsidian translates.
		const text = notice.textContent ?? '';
		if (![...this.#changed.keys()].some((path) => text.includes(path))) return false;
		notice.remove();
		return true;
	}
}

// Obsidian adds one notice container per window, which may already hold a notice when it is found.
export function watchNotices(doc: Document, notices: MergeNotices, hidden: () => void): () => void {
	const Observer = doc.defaultView?.MutationObserver;
	if (!Observer || !doc.body) return () => undefined;
	const seen = new WeakSet<Element>();
	const look = (notice: Element) => {
		if (seen.has(notice)) return;
		seen.add(notice);
		if (notices.shown(notice)) hidden();
	};
	const watch = (container: Element) => {
		observer.observe(container, { childList: true });
		for (const notice of Array.from(container.children)) {
			if (notice.classList.contains('notice')) look(notice);
		}
	};
	const observer = new Observer((records) => {
		try {
			for (const record of records) {
				for (const node of Array.from(record.addedNodes)) {
					if (node.nodeType !== 1) continue;
					const element = node as Element;
					if (element.classList.contains('notice-container')) watch(element);
					else if (element.classList.contains('notice')) look(element);
				}
			}
		} catch {
			// If Obsidian changes how notices are shown, nothing is removed.
		}
	});
	observer.observe(doc.body, { childList: true });
	for (const container of Array.from(doc.body.children)) {
		if (container.classList.contains('notice-container')) watch(container);
	}
	return () => observer.disconnect();
}
