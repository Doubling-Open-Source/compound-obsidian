export interface SharingView {
	file: { path: string; extension: string } | null;
	addAction(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement;
}

export interface SharingHost {
	canAsk(): boolean;
	ask(path: string): Promise<{ label: string | null; public?: boolean } | undefined>;
	share(path: string): void;
}

export const SHARED_ICON = 'share-2';
export const PUBLIC_ICON = 'globe';
export const PUBLIC_TITLE = 'Public: anyone with the link can read this page';

interface Shown {
	path: string;
	label: string;
	element: HTMLElement;
}

export class SharingActions {
	readonly #host: SharingHost;
	readonly #shown = new Map<SharingView, Shown>();
	readonly #public = new Map<SharingView, Shown>();
	readonly #asking = new Map<SharingView, number>();
	#asked = 0;

	constructor(host: SharingHost) {
		this.#host = host;
	}

	get shown(): SharingView[] {
		return [...new Set([...this.#shown.keys(), ...this.#public.keys()])];
	}

	async refresh(views: SharingView[]): Promise<void> {
		await Promise.all(views.map((view) => this.#refreshOne(view)));
	}

	keepOnly(views: SharingView[]): void {
		const open = new Set(views);
		for (const shown of [this.#shown, this.#public]) {
			for (const view of [...shown.keys()]) if (!open.has(view)) shown.delete(view);
		}
	}

	async #refreshOne(view: SharingView): Promise<void> {
		const file = view.file;
		if (!file || file.extension !== 'md' || !this.#host.canAsk()) {
			this.#remove(view);
			return;
		}
		const path = file.path;
		for (const shown of [this.#shown, this.#public]) {
			const before = shown.get(view);
			if (before && before.path !== path) this.#removeFrom(shown, view);
		}
		const mine = ++this.#asked;
		this.#asking.set(view, mine);
		const answer = await this.#host.ask(path);
		if (this.#asking.get(view) !== mine) return;
		this.#asking.delete(view);
		if (view.file?.path !== path) return;
		if (answer === undefined) return;
		this.#show(this.#shown, view, path, answer.label ? SHARED_ICON : null, answer.label ?? '');
		this.#show(this.#public, view, path, answer.public ? PUBLIC_ICON : null, PUBLIC_TITLE);
	}

	#show(
		shown: Map<SharingView, Shown>,
		view: SharingView,
		path: string,
		icon: string | null,
		label: string
	): void {
		const now = shown.get(view);
		if (icon && now && now.path === path && now.label === label) return;
		this.#removeFrom(shown, view);
		if (!icon) return;
		const element = view.addAction(icon, label, () => {
			const at = view.file?.path;
			if (at) this.#host.share(at);
		});
		shown.set(view, { path, label, element });
	}

	#remove(view: SharingView): void {
		this.#removeFrom(this.#shown, view);
		this.#removeFrom(this.#public, view);
	}

	#removeFrom(shown: Map<SharingView, Shown>, view: SharingView): void {
		const now = shown.get(view);
		if (!now) return;
		now.element.remove();
		shown.delete(view);
	}

	clear(): void {
		for (const view of this.shown) this.#remove(view);
		this.#asking.clear();
	}
}
