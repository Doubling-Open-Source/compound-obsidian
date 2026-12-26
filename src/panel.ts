import { ItemView, setIcon, type WorkspaceLeaf } from 'obsidian';
import type {
	NoticeChoice,
	PluginNotice,
	PluginPage,
	PluginStatus
} from '@compound/client-contract/plugin';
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

export class CompoundPanel extends ItemView {
	readonly #host: PanelHost;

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

	render(): void {
		const root = this.contentEl;
		root.replaceChildren();
		root.classList.add('compound-panel');
		const head = el(root, 'div', 'compound-panel-head');
		const status = this.#host.status();
		const problem = this.#host.problem();
		const icon = el(head, 'span', 'compound-panel-icon');
		setIcon(icon, problem || (status && status.state !== 'synced') ? 'cloud-off' : 'cloud');
		const words = el(head, 'div', 'compound-panel-state');
		if (problem) {
			words.textContent = problem;
			const label = this.#host.retryLabel ? this.#host.retryLabel() : 'Try again';
			if (!label) return;
			const again = el(root, 'button', 'compound-panel-retry');
			again.textContent = label;
			again.addEventListener('click', () => this.#host.retry());
			return;
		}
		if (!status) {
			words.textContent = CONNECTING;
			return;
		}
		words.textContent = progressLine(status) ?? stateLine(this.#host, status);
		if (status.lastSyncAt) {
			const when = el(root, 'div', 'compound-panel-when');
			when.textContent = `Last synced ${ago(status.lastSyncAt, Date.now())}`;
		}
		const sections = panelSections(status);
		for (const shown of sections) {
			section(root, shown.title);
			if ('notices' in shown) {
				for (const notice of shown.notices) this.#notice(root, notice);
				continue;
			}
			const list = el(root, 'div', 'compound-panel-list');
			for (const page of status.pages) {
				const row = el(list, 'div', 'compound-panel-page');
				const name = el(row, 'div', 'compound-panel-name');
				name.textContent = pageName(page.path);
				const detail = el(row, 'div', 'compound-panel-detail');
				detail.textContent = pageWords(page);
			}
		}
		if (sections.length === 0) {
			const empty = el(root, 'div', 'compound-panel-empty');
			empty.textContent = 'No questions for you.';
		}
	}

	#notice(root: HTMLElement, notice: PluginNotice): void {
		const row = el(root, 'div', 'compound-panel-notice');
		const text = el(row, 'div', 'compound-panel-text');
		text.textContent = notice.text;
		if (!notice.actions.length) return;
		const buttons = el(row, 'div', 'compound-panel-buttons');
		for (const choice of notice.actions) {
			const button = el(buttons, 'button', choice === 'no' ? '' : 'mod-cta');
			button.textContent = notice.buttons?.[choice] ?? CHOICE_WORDS[choice];
			button.addEventListener('click', () => {
				for (const other of buttons.querySelectorAll('button')) other.disabled = true;
				void this.#host.answer(notice.id, choice);
			});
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

function section(parent: HTMLElement, title: string): void {
	const label = el(parent, 'div', 'compound-panel-section');
	label.textContent = title;
}
