import { ItemView, type WorkspaceLeaf } from 'obsidian';
import type {
	NoticeChoice,
	PluginNotice,
	PluginPage,
	PluginStatus
} from '@compound/client-contract/plugin';
import { BUTTON, listIn, tileIn } from './question-list.ts';
import { panelSections, progressLine } from './questions.ts';

export const PANEL_VIEW = 'compound-panel';

export interface PanelHost {
	status(): PluginStatus | null;
	problem(): string | null;
	answer(notice: number, choice: NoticeChoice): Promise<unknown>;
	retry(): void;
	stateWords?(state: PluginStatus['state']): string | null;
	retryLabel?(): string | null;
}

const STATE_WORDS: Record<PluginStatus['state'], string> = {
	synced: 'Synced',
	offline: 'Offline. Changes sync when you reconnect.',
	unavailable: "Can't reach Compound right now.",
	'signed-out': 'Signed out.',
	stopped: 'Compound stopped syncing. Open Compound from Applications, or contact support.'
};

const CONNECTING = 'Connecting to Compound sync…';

const CHOICE_WORDS = {
	yes: 'Yes',
	no: 'No',
	'use-mine': 'Use mine',
	download: 'Update'
} as const;

export function ago(at: number, now: number): string {
	const minutes = Math.round((now - at) / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return hours < 48 ? 'yesterday' : `${Math.round(hours / 24)}d ago`;
}

const stateLine = (host: Pick<PanelHost, 'stateWords'>, { state }: PluginStatus): string =>
	host.stateWords?.(state) ?? STATE_WORDS[state];

/** What is wrong with the connection to Compound, or null while everything syncs. */
export function connectionLine(
	host: Pick<PanelHost, 'problem' | 'status' | 'stateWords'>
): string | null {
	const status = host.status();
	const problem = host.problem();
	if (problem || !status) return problem ?? CONNECTING;
	return status.state === 'synced' ? null : stateLine(host, status);
}

function pageWords(page: PluginPage): string {
	const parts: string[] = [];
	switch (page.mode) {
		case 'live':
			parts.push(page.people.length ? `Live with ${page.people.join(', ')}` : 'Live');
			break;
		case 'alone':
			parts.push('Live');
			break;
		case 'paused':
			parts.push(
				page.until
					? `Live editing starts again at ${new Date(page.until).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
					: 'Live editing paused'
			);
			break;
		case 'read-only':
			parts.push('Can view');
			break;
		case 'waiting':
			parts.push('Opening…');
			break;
		case 'stopped':
			parts.push('Stopped syncing');
			break;
		default:
			parts.push('Syncs as a file');
	}
	if (page.unsent > 0) parts.push(`${page.unsent} unsent edit${page.unsent === 1 ? '' : 's'}`);
	return parts.join(' · ');
}

const pageName = (path: string): string => (path.split('/').pop() ?? path).replace(/\.md$/, '');

const ICONS: Record<NonNullable<PluginNotice['does']>, string> = {
	delete: 'trash-2',
	move: 'folder-input',
	add: 'file-plus'
};

/** How long presses are ignored after a question goes away and the ones under it move up. */
const MOVED_UP_MS = 500;

/** One thing in the panel. It is drawn again only when its key changes. */
interface Part {
	key: string;
	question?: number;
	draw: (root: HTMLElement) => HTMLElement;
}

export class CompoundPanel extends ItemView {
	readonly #host: PanelHost;
	/** Questions whose whole list is shown, and questions whose answer is on its way. */
	readonly #opened = new Set<number>();
	readonly #answering = new Set<number>();
	#drawn: (Part & { el: HTMLElement })[] = [];
	#movedUpAt = -Infinity;

	constructor(leaf: WorkspaceLeaf, host: PanelHost) {
		super(leaf);
		this.#host = host;
	}

	getViewType(): string {
		return PANEL_VIEW;
	}

	getDisplayText(): string {
		return 'Compound';
	}

	override getIcon(): string {
		return 'cloud';
	}

	override async onOpen(): Promise<void> {
		this.render();
	}

	/**
	 * Draws what has changed. The rest stays as it is, so the keyboard, a press and the scrolling keep
	 * their place while Compound syncs.
	 */
	render(): void {
		const root = this.contentEl;
		root.classList.add('compound-panel');
		const parts = this.#parts();
		const keys = new Set(parts.map(({ key }) => key));
		const before = this.#drawn;
		const top = root.scrollTop;
		const focused = focusIn(before);
		for (const { key, el } of before) if (!keys.has(key)) el.remove();
		let next = root.firstChild;
		this.#drawn = parts.map((part) => {
			const el = before.find(({ key }) => key === part.key)?.el ?? part.draw(root);
			if (el === next) next = el.nextSibling;
			else root.insertBefore(el, next);
			return { ...part, el };
		});
		root.scrollTop = top;
		const asked = new Set(parts.map(({ question }) => question));
		const were = before.filter(({ question }) => question !== undefined);
		const gone = were.findIndex(({ question }) => !asked.has(question));
		if (gone >= 0 && were.slice(gone).some(({ question }) => asked.has(question))) {
			this.#movedUpAt = performance.now();
		}
		if (!focused) return;
		const again = this.#drawn.find(({ question }) => question === focused.question);
		if (again && !before.some(({ el }) => el === again.el)) {
			buttonsIn(again.el).get(focused.button)?.focus({ preventScroll: true });
		}
	}

	#parts(): Part[] {
		const status = this.#host.status();
		const problem = this.#host.problem();
		if (problem) {
			const label = this.#host.retryLabel ? this.#host.retryLabel() : 'Try again';
			return [headPart('cloud-off', problem), ...(label ? [this.#retryPart(label)] : [])];
		}
		if (!status) return [headPart('cloud', CONNECTING)];
		const sections = panelSections(status);
		return [
			headPart(
				status.state === 'synced' ? 'cloud' : 'cloud-off',
				progressLine(status) ?? stateLine(this.#host, status),
				status.lastSyncAt ? `Last synced ${ago(status.lastSyncAt, Date.now())}` : ''
			),
			...sections.flatMap((shown) => [
				textPart('compound-panel-section', shown.title),
				...('notices' in shown
					? shown.notices.map((notice) => this.#noticePart(notice))
					: status.pages.map(pagePart))
			]),
			...(sections.length === 0 ? [textPart('compound-panel-empty', 'No questions for you.')] : [])
		];
	}

	#retryPart(label: string): Part {
		return {
			key: `retry|${label}`,
			draw: (root) => {
				const again = el(root, 'button', 'compound-panel-retry');
				again.textContent = label;
				again.addEventListener('click', () => this.#host.retry());
				return again;
			}
		};
	}

	#noticePart(notice: PluginNotice): Part {
		const isAnswering = this.#answering.has(notice.id);
		return {
			key: `notice|${isAnswering}|${JSON.stringify(notice)}`,
			...(notice.actions.length > 0 ? { question: notice.id } : {}),
			draw: (root) => this.#drawNotice(root, notice, isAnswering)
		};
	}

	#drawNotice(root: HTMLElement, notice: PluginNotice, isAnswering: boolean): HTMLElement {
		const { id, does, actions } = notice;
		const isQuestion = actions.length > 0;
		const row = el(root, 'div', `compound-panel-notice${isQuestion ? ' is-question' : ''}`);
		tileIn(row, does ? ICONS[does] : isQuestion ? 'circle-help' : 'info');
		const body = el(row, 'div', 'compound-row-words');
		const under = notice.under && notice.text.endsWith(notice.under) ? notice.under : '';
		const text = el(body, 'div', 'compound-panel-text');
		text.textContent = notice.text.slice(0, notice.text.length - under.length).trimEnd();
		if (under) el(body, 'div', 'compound-panel-under').textContent = under;
		listIn(body, notice.list ?? [], this.#opened.has(id), (isOpen) => {
			if (isOpen) this.#opened.add(id);
			else this.#opened.delete(id);
		});
		if (!isQuestion) return row;
		// A screen reader says which question each button answers.
		text.id = `compound-question-${id}`;
		row.setAttribute('role', 'group');
		row.setAttribute('aria-labelledby', text.id);
		const buttons = el(body, 'div', 'compound-panel-buttons');
		for (const choice of actions) {
			const main = does === 'delete' ? 'compound-danger' : 'mod-cta';
			const button = el(buttons, 'button', choice === 'no' ? '' : main);
			button.textContent = notice.buttons?.[choice] ?? CHOICE_WORDS[choice];
			button.disabled = isAnswering;
			button.setAttribute(BUTTON, choice);
			button.addEventListener('click', () => {
				// A second press on a question that has just gone isn't an answer to the one now in its place.
				if (performance.now() - this.#movedUpAt >= MOVED_UP_MS) void this.#answer(id, choice);
			});
		}
		return row;
	}

	async #answer(id: number, choice: NoticeChoice): Promise<void> {
		this.#answering.add(id);
		this.render();
		try {
			await this.#host.answer(id, choice);
		} finally {
			this.#answering.delete(id);
			this.render();
		}
	}
}

function el<K extends keyof HTMLElementTagNameMap>(
	parent: HTMLElement,
	tag: K,
	className: string
): HTMLElementTagNameMap[K] {
	return parent.createEl(tag, className ? { cls: className } : {});
}

function headPart(icon: string, words: string, when = ''): Part {
	return {
		key: `head|${icon}|${words}|${when}`,
		draw: (root) => {
			const head = el(root, 'div', 'compound-row compound-panel-head');
			tileIn(head, icon);
			const lines = el(head, 'div', 'compound-row-words');
			el(lines, 'div', 'compound-row-name compound-panel-state').textContent = words;
			if (when) el(lines, 'div', 'compound-row-about').textContent = when;
			return head;
		}
	};
}

function textPart(className: string, text: string): Part {
	return {
		key: `${className}|${text}`,
		draw: (root) => {
			const line = el(root, 'div', className);
			line.textContent = text;
			return line;
		}
	};
}

function pagePart(page: PluginPage): Part {
	const words = pageWords(page);
	return {
		key: `page|${page.path}|${words}`,
		draw: (root) => {
			const row = el(root, 'div', 'compound-row');
			tileIn(row, 'file-text');
			const about = el(row, 'div', 'compound-row-words');
			el(about, 'div', 'compound-row-name').textContent = pageName(page.path);
			el(about, 'div', 'compound-row-about').textContent = words;
			return row;
		}
	};
}

/** The question the keyboard is in, and which of its buttons it is on. */
function focusIn(drawn: readonly (Part & { el: HTMLElement })[]) {
	for (const { question, el } of drawn) {
		if (question === undefined) continue;
		for (const [button, each] of buttonsIn(el)) {
			if (each.matches(':focus')) return { question, button };
		}
	}
	return null;
}

const buttonsIn = (el: HTMLElement) =>
	new Map([...el.querySelectorAll('button')].map((each) => [each.getAttribute(BUTTON), each]));
