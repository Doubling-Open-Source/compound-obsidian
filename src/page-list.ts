// Compound's list of pages, on the left beside Obsidian's own list.
import {
	ItemView,
	Keymap,
	Menu,
	Platform,
	Scope,
	setIcon,
	setTooltip,
	TFile,
	TFolder,
	type WorkspaceLeaf
} from 'obsidian';
import type { TAbstractFile } from 'obsidian';
import { itemAt, NOT_A_PAGE_YET, notHereYet, type PageActs } from './page-acts.ts';
import * as timers from './timers.ts';
import {
	firstChoices,
	LOCAL,
	type ListChoices,
	type PageSort,
	type PageTree,
	type ShownRow,
	type VaultItem
} from './page-tree.ts';

export const PAGES_VIEW = 'compound-pages';
const CHOICES = 'compound-pages';
const TIP_READ = 'compound-pages-tip-read';
/** Rows drawn above and below the ones on screen, so a quick scroll doesn't show a gap. */
const SPARE_ROWS = 12;
/** Obsidian's own name for the part of a menu where the main actions go, near the top. */
export const PAGE_ACTIONS = 'action-primary';
/** What a drag from the list carries: the paths of the pages' notes. */
export const DRAGGED = 'application/x-compound-pages';
/** How long a drag waits over a closed row before the row opens. */
const OPENS_AFTER_MS = 700;
/** How long a pressed page's file has to turn up, as its row can show a moment before Obsidian sees it. */
const FILE_WAIT_MS = 10_000;
/** How long a finger rests on a row before its menu opens, and how far it may slide meanwhile. */
const HOLD_MS = 500;
const HOLD_SLIDES = 10;
/** How soon after the finger lifts its press can still arrive. */
const LIFTED_MS = 400;
/** How long after one letter the next still belongs to the same name, as on the website. */
const TYPE_WAIT_MS = 600;
/**
 * How long a file has to turn into a page's before it counts as a new note. A page renamed on the
 * website gets its new file a moment before its row changes.
 */
const NEW_FILE_MS = 2_000;
/** How long after a file goes Obsidian can still put the keyboard in another note. */
const KEYBOARD_STAYS_MS = 1_000;
let lists = 0;
/**
 * The pages being dragged, when they may move to another place in the list. Every list has the same
 * ones, as a drag can end in another list than the one it began in.
 */
let dragged: string[] = [];

export interface PagesHost {
	readonly pageTree: PageTree;
	readonly acts: PageActs;
	notice(text: string): void;
	/** Why the list can't be brought up to date, in the words of Compound's panel. */
	pagesLine(): string | null;
	/** The list has opened or closed, so changes are sent only while it is open. */
	pagesShown(): void;
	/** "Mac", "iPhone" and so on. */
	deviceName(): string;
	openCompound(): void;
}

const SORTS: { sort: PageSort; label: string }[] = [
	{ sort: 'manual', label: 'Manual' },
	{ sort: 'name-asc', label: 'Name A to Z' },
	{ sort: 'name-desc', label: 'Name Z to A' }
];

function itemOf(file: TAbstractFile, isListed: (file: TAbstractFile) => boolean): VaultItem {
	const { path, name } = file;
	if (!(file instanceof TFolder)) return { path, name };
	const children = file.children.filter(isListed).map((child) => itemOf(child, isListed));
	return { path, name, children };
}

/** Deep rows step in by less, so their names keep some room, as on the website. */
const stepsIn = (depth: number): number =>
	depth <= 4 ? depth : Math.min(4 + (depth - 4) / 4, 5.75);

/** The next row whose name starts with what was typed, from the top again after the last one. */
export function findTyped(rows: readonly ShownRow[], at: number, typed: string): string | null {
	// The first letter goes on from the row the keyboard is on, so typing it again finds the next one.
	const start = Math.max(0, at) + (typed.length === 1 && at >= 0 ? 1 : 0);
	// Space does nothing in the list, so it doesn't count in a name either.
	const plain = (text: string) => text.toLowerCase().replace(/\s/g, '');
	const wanted = plain(typed);
	for (let step = 0; step < rows.length; step++) {
		const row = rows[(start + step) % rows.length]!;
		if (row.kind !== 'section' && plain(row.title).startsWith(wanted)) return row.key;
	}
	return null;
}

export class CompoundPages extends ItemView {
	readonly #host: PagesHost;
	#choices: ListChoices;
	#rows: ShownRow[] = [];
	/** Whether the pages, the vault or the person's choices changed since the rows were made. */
	#isStale = true;
	readonly #drawn = new Map<string, HTMLElement>();
	#active: string | null = null;
	#frame: number | null = null;
	#isVaultRead = false;
	#items: VaultItem[] = [];
	/** Files and folders that turned up just now. The list leaves them out, except the note on screen. */
	readonly #fresh = new Map<string, number>();
	#freshTimer: unknown = null;
	/** The pages picked with ⌥ or ⇧, to move or delete together. */
	#picked = new Set<string>();
	#renaming: string | null = null;
	#endRename: ((isKept: boolean) => void) | null = null;
	#typed = '';
	#typedAt = 0;
	/** Whether a row's menu closed with this very key, which then has nothing more to do here. */
	#hasMenuClosed = false;
	#isOnScreen = false;
	#dropOn: string | null = null;
	#openTimer: unknown = null;
	/** The page to open once it has a file that Obsidian sees. */
	#wanted: {
		key: string;
		leaf: ReturnType<typeof Keymap.isModEvent>;
		/** Whether the keyboard stays in the list. */
		isKept: boolean;
		isLate: boolean;
		timer: unknown;
	} | null = null;
	/** The row that a drag began on. It stays drawn, as a row that is taken away can't say the drag is over. */
	#dragFrom: string | null = null;
	/** Where the keyboard was when a file went, and until when it stays there. */
	#keyboard: { el: HTMLElement; until: number } | null = null;
	/** Whether the note on screen still has to be shown here, as its page isn't known yet. */
	#isOpenPageDue = false;
	#hold: { timer: unknown; x: number; y: number } | null = null;
	/** Whether the finger on the screen has opened a menu, so lifting it doesn't open the page too. */
	#hasHeld = false;
	/** Makes this list's ids its own, as Obsidian can show several. */
	readonly #number = ++lists;
	#newEl!: HTMLElement;
	#nameEl!: HTMLElement;
	#tileEl!: HTMLElement;
	#lineEl!: HTMLElement;
	#treeEl!: HTMLElement;
	#roomEl!: HTMLElement;

	constructor(leaf: WorkspaceLeaf, host: PagesHost) {
		super(leaf);
		this.#host = host;
		const kept = this.app.loadLocalStorage(CHOICES) as Partial<ListChoices> | null;
		this.#choices = { ...firstChoices(), ...kept };
	}

	getViewType(): string {
		return PAGES_VIEW;
	}

	getDisplayText(): string {
		return 'Compound pages';
	}

	override getIcon(): string {
		return 'list-tree';
	}

	override async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.replaceChildren();
		root.classList.add('compound-pages');
		const head = root.createDiv({ cls: 'compound-pages-head' });
		const name = head.createEl('button', {
			cls: 'compound-pages-workspace clickable-icon',
			attr: { 'aria-haspopup': 'menu' }
		});
		this.#tileEl = name.createSpan({
			cls: 'compound-pages-tile',
			attr: { 'aria-hidden': 'true' }
		});
		this.#nameEl = name.createSpan({ cls: 'compound-pages-workspace-name' });
		setIcon(name.createSpan({ cls: 'compound-pages-chevron' }), 'chevrons-up-down');
		name.addEventListener('click', () => this.#workspaceMenu(name));
		const tools = root.createDiv({ cls: 'compound-pages-tools' });
		this.#newEl = this.#button(tools, 'square-pen', 'New page', () => this.#newPage());
		this.#button(tools, 'arrow-up-down', 'Sort', (button) => this.#sortMenu(button));
		this.#button(tools, 'list-collapse', 'Collapse all', () => this.#choose({ open: [] }));
		if (!this.app.loadLocalStorage(TIP_READ)) this.#tip(root);
		this.#lineEl = root.createDiv({ cls: 'compound-pages-line', attr: { role: 'status' } });
		// Obsidian shows an `aria-label` as a tooltip, also over every row inside.
		const label = root.createSpan({ text: this.getDisplayText(), attr: { hidden: true } });
		label.id = `compound-pages-label-${this.#number}`;
		this.#treeEl = root.createDiv({
			cls: 'compound-pages-tree',
			attr: {
				role: 'tree',
				tabindex: '0',
				'aria-labelledby': label.id,
				'aria-multiselectable': 'true'
			}
		});
		this.#roomEl = this.#treeEl.createDiv({
			cls: 'compound-pages-room',
			attr: { role: 'presentation' }
		});
		this.#treeEl.addEventListener('scroll', () => this.refresh(), { passive: true });
		this.#treeEl.addEventListener('click', (event) => this.#pressed(event));
		this.#treeEl.addEventListener('auxclick', (event) => {
			if (event.button === 1) this.#pressed(event);
		});
		this.#treeEl.addEventListener('keydown', (event) => this.#key(event));
		// Obsidian's own F2 renames the note that is open, which may not be the page picked here.
		const keys = new Scope(this.app.scope);
		keys.register([], 'F2', () => {
			if (this.#active !== null) this.#rename(this.#active);
			return false;
		});
		// Its shortcut for a new property puts the keyboard in the note on screen.
		keys.register(['Mod'], ';', () => false);
		this.#treeEl.addEventListener('focusin', () => {
			this.app.keymap.pushScope(keys);
			// While a note is the active tab, Obsidian's shortcuts change its text.
			this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
		});
		const letGo = () => this.app.keymap.popScope(keys);
		this.#treeEl.addEventListener('focusout', () => {
			letGo();
			if (!this.#isKeyboardTaken()) this.#keyboard = null;
		});
		this.register(letGo);
		this.#treeEl.addEventListener('contextmenu', (event) => this.#rowMenu(event));
		this.#treeEl.addEventListener('pointerover', (event) => this.#nameInFull(event));
		const passive = true;
		this.#treeEl.addEventListener('touchstart', (event) => this.#touched(event), { passive });
		this.#treeEl.addEventListener('touchmove', (event) => this.#slid(event), { passive });
		this.#treeEl.addEventListener('scroll', () => this.#letGo(), { passive });
		for (const end of ['touchend', 'touchcancel'] as const) {
			this.#treeEl.addEventListener(end, (event) => {
				this.#letGo();
				if (!this.#hasHeld) return;
				// The lift would otherwise count as a press beside the menu, which closes it.
				event.preventDefault();
				timers.setTimeout(() => (this.#hasHeld = false), LIFTED_MS);
			});
		}
		this.#treeEl.addEventListener('dragstart', (event) => this.#dragStart(event));
		this.#treeEl.addEventListener('dragover', (event) => this.#dragOver(event));
		this.#treeEl.addEventListener('dragleave', (event) => {
			if (!this.#treeEl.contains(event.relatedTarget as Node | null)) this.#dropAt(null);
		});
		this.#treeEl.addEventListener('drop', (event) => this.#drop(event));
		this.#treeEl.addEventListener('dragend', () => this.#dragEnd());
		const { vault, workspace } = this.app;
		const vaultChanged = () => {
			this.#isVaultRead = false;
			this.pagesChanged();
		};
		this.registerEvent(
			vault.on('create', ({ path }) => {
				this.#fresh.set(path, Date.now());
				this.#countDown();
				vaultChanged();
			})
		);
		this.registerEvent(
			vault.on('delete', () => {
				this.#holdKeyboard();
				vaultChanged();
			})
		);
		this.registerEvent(vault.on('rename', vaultChanged));
		this.registerEvent(
			workspace.on('file-open', () => {
				if (this.#fresh.size) vaultChanged();
				this.showOpenPage();
			})
		);
		this.registerEvent(
			workspace.on('active-leaf-change', (leaf) => {
				if (leaf === this.leaf || !this.#isKeyboardTaken()) return;
				const { el } = this.#keyboard!;
				(el.isConnected ? el : this.#treeEl).focus();
			})
		);
		this.#host.pagesShown();
		this.showOpenPage();
	}

	override async onClose(): Promise<void> {
		if (this.#frame !== null) this.#window?.cancelAnimationFrame(this.#frame);
		this.#dragEnd();
		this.#letGo();
		this.#want(null);
		if (this.#freshTimer !== null) timers.clearTimeout(this.#freshTimer);
		this.#host.pagesShown();
	}

	/** Looks again at the files that turned up just now, once their time is over. */
	#countDown(): void {
		this.#freshTimer ??= timers.setTimeout(() => {
			this.#freshTimer = null;
			for (const [path, since] of this.#fresh) {
				if (Date.now() - since >= NEW_FILE_MS) this.#fresh.delete(path);
			}
			if (this.#fresh.size) this.#countDown();
			this.#isVaultRead = false;
			this.pagesChanged();
		}, NEW_FILE_MS);
	}

	/** Obsidian calls this too when the list goes out of sight and when it comes back. */
	override onResize(): void {
		const wasOnScreen = this.#isOnScreen;
		this.#isOnScreen = this.#treeEl.clientHeight > 0;
		if (!this.#isOnScreen) return;
		this.refresh();
		if (wasOnScreen) return;
		this.#draw();
		const key = this.#openPlace()?.key;
		if (key !== undefined) this.#scrollTo(key);
	}

	/** Makes the rows again. Everything else only draws the ones there are. */
	pagesChanged(): void {
		this.#isStale = true;
		this.refresh();
	}

	/** The window the list is in. A note's separate window draws no frames while it is out of sight. */
	get #window(): Window | null {
		return this.contentEl.ownerDocument.defaultView;
	}

	/** Draws what changed, once before the next frame however often it is called. */
	refresh(): void {
		const draw = () => {
			this.#frame = null;
			const place = this.#isOpenPageDue && this.#renaming === null ? this.#openPlace() : null;
			if (place && !this.#isNew(place.key)) this.showOpenPage();
			this.#draw();
		};
		this.#frame ??= this.#window?.requestAnimationFrame(draw) ?? null;
	}

	/** Where the note on screen is in the list. */
	#openPlace(): ReturnType<PageTree['place']> {
		const path = this.app.workspace.getActiveFile()?.path;
		return path === undefined ? null : this.#host.pageTree.place(path);
	}

	#isNew(key: string): boolean {
		return this.#host.pageTree.row(key) === null;
	}

	/** Opens the rows above the note on screen, in its own workspace, and brings its row into view. */
	showOpenPage(): void {
		const place = this.#openPlace();
		// The pages can arrive after the note is open, and a new note's page after the note.
		this.#isOpenPageDue = place === null || this.#isNew(place.key);
		if (!place) return this.refresh();
		const { key, workspace } = place;
		this.#read();
		// With the keyboard in the list, the person may be further on by the time a page opens.
		if (this.#hasKeyboard() && this.#rows.some((row) => row.key === key)) return this.refresh();
		const above = place.above.filter((up) => !this.#choices.open.includes(up));
		if (above.length || workspace !== this.#choices.workspace) {
			this.#choose({ workspace, open: [...this.#choices.open, ...above] });
		}
		this.#moveTo(key);
	}

	#choose(choices: Partial<ListChoices>): void {
		this.#choices = { ...this.#choices, ...choices };
		this.app.saveLocalStorage(CHOICES, this.#choices);
		this.pagesChanged();
	}

	#toggle(row: ShownRow, isOpen = !row.isOpen): void {
		if (row.isOpen === null) return;
		const open = this.#choices.open.filter((key) => key !== row.key);
		this.#choose({ open: isOpen ? [...open, row.key] : open });
	}

	#read(): void {
		if (!this.#isStale) return;
		this.#isStale = false;
		if (!this.#isVaultRead) {
			const open = this.app.workspace.getActiveFile()?.path;
			const isListed = ({ path }: TAbstractFile): boolean =>
				!this.#fresh.has(path) || path === open || Boolean(open?.startsWith(`${path}/`));
			this.#items = this.app.vault
				.getRoot()
				.children.filter(isListed)
				.map((file) => itemOf(file, isListed));
			this.#isVaultRead = true;
		}
		const local = { title: `On this ${this.#host.deviceName()}`, items: this.#items };
		const active = this.#active;
		const was = this.#rows.findIndex(({ key }) => key === active);
		this.#rows = this.#host.pageTree.shown(this.#choices, local);
		if (active === null || this.#rows.some(({ key }) => key === active)) return;
		if (!active.startsWith(LOCAL)) {
			// The page is gone, so the keyboard goes on from the row that took its place.
			if (was >= 0 && !this.#host.pageTree.row(active)) {
				this.#active = (this.#rows[was] ?? this.#rows.at(-1))?.key ?? null;
			}
			return;
		}
		// A new note's page has come.
		this.#active = this.#host.pageTree.idAt(active.slice(LOCAL.length)) ?? active;
	}

	/** What the line above the pages says. */
	#line(): string {
		const { pageTree } = this.#host;
		return this.#host.pagesLine() ?? (pageTree.isWhole ? '' : 'Getting your pages…');
	}

	#draw(): void {
		const tree = this.#host.pageTree;
		this.#read();
		this.#openWanted();
		const top = tree.top(this.#choices);
		// New pages go in Private, which a guest doesn't have.
		this.#newEl.hidden = tree.isWhole && !top?.privateId;
		const workspace = top?.name ?? 'Compound';
		this.#nameEl.textContent = workspace;
		this.#tileEl.textContent = [...workspace.trim()][0]?.toUpperCase() ?? '';
		const line = this.#line();
		if (this.#lineEl.textContent !== line) this.#lineEl.textContent = line;
		const count = String(this.#rows.length);
		this.#roomEl.setCssProps({ '--compound-rows': count });
		const height = this.#roomEl.offsetHeight / Math.max(1, this.#rows.length) || 1;
		const first = Math.max(0, Math.floor(this.#treeEl.scrollTop / height) - SPARE_ROWS);
		const last = first + Math.ceil(this.#treeEl.clientHeight / height) + 2 * SPARE_ROWS;
		const kept = new Set<string>();
		const draw = (at: number) => {
			const row = this.#rows[at];
			if (!row || kept.has(row.key)) return;
			kept.add(row.key);
			this.#drawRow(row, at);
		};
		for (let at = first; at <= last; at++) draw(at);
		for (const key of [this.#active, this.#renaming, this.#dragFrom]) {
			if (key !== null && !kept.has(key)) draw(this.#rows.findIndex((row) => row.key === key));
		}
		// A name that is half typed isn't saved when its row goes.
		if (this.#renaming !== null && !kept.has(this.#renaming)) this.#endRename?.(false);
		for (const [key, el] of this.#drawn) {
			if (kept.has(key)) continue;
			el.remove();
			this.#drawn.delete(key);
		}
		const active = this.#active === null ? undefined : this.#drawn.get(this.#active);
		if (active) this.#treeEl.setAttribute('aria-activedescendant', active.id);
		else this.#treeEl.removeAttribute('aria-activedescendant');
	}

	#drawRow(row: ShownRow, at: number): void {
		let el = this.#drawn.get(row.key);
		if (!el) {
			el = this.#roomEl.createDiv({ cls: 'compound-pages-row', attr: { role: 'treeitem' } });
			el.id = `compound-page-${this.#number}-${row.key.replace(/\s/g, '_')}`;
			el.dataset.key = row.key;
			setIcon(el.createSpan({ cls: 'compound-pages-toggle' }), 'chevron-down');
			el.createSpan({ cls: 'compound-pages-name', attr: { dir: 'auto' } });
			if (row.kind === 'section') {
				if (row.key === this.#host.pageTree.top(this.#choices)?.privateId) this.#addButton(el);
			} else {
				el.createSpan({ cls: 'compound-pages-count', attr: { 'aria-hidden': 'true' } });
			}
			this.#drawn.set(row.key, el);
		}
		const isSection = row.kind === 'section';
		const isCurrent = row.path !== null && row.path === this.app.workspace.getActiveFile()?.path;
		const isRenaming = row.key === this.#renaming;
		el.className = `compound-pages-row is-${row.kind}`;
		el.classList.toggle('is-renaming', isRenaming);
		const canDrag = !isRenaming && this.#canDrag(row);
		if (el.draggable !== canDrag) el.draggable = canDrag;
		el.classList.toggle('is-current', isCurrent);
		el.classList.toggle('is-active', row.key === this.#active);
		const isPicked = this.#picked.has(row.key);
		el.classList.toggle('is-picked', isPicked);
		el.classList.toggle('is-drop', row.key === this.#dropOn);
		el.setCssProps({ '--compound-at': String(at), '--compound-depth': String(stepsIn(row.depth)) });
		const name = el.querySelector('.compound-pages-name')!;
		if (name.textContent !== row.title) {
			name.textContent = row.title;
			el.removeAttribute('aria-label');
		}
		const count = el.querySelector('.compound-pages-count');
		if (count) count.textContent = row.count ? String(row.count) : '';
		el.setAttribute('aria-level', String(isSection ? 1 : row.depth + 2));
		el.setAttribute('aria-posinset', String(row.at));
		el.setAttribute('aria-setsize', String(row.of));
		el.setAttribute('aria-selected', String(isPicked || (isCurrent && !this.#picked.size)));
		if (row.isOpen === null) el.removeAttribute('aria-expanded');
		else el.setAttribute('aria-expanded', String(row.isOpen));
	}

	/** The whole name of a row where it is cut off, and what a new note is waiting for. */
	#nameInFull(event: PointerEvent): void {
		const row = this.#rowAt(event);
		const el = row && this.#drawn.get(row.key);
		const name = el?.querySelector('.compound-pages-name');
		if (!row || !el || !name) return;
		const isCut = name.scrollWidth > name.clientWidth;
		const isWaiting = row.isNew && row.kind === 'file';
		if (!isCut && !isWaiting) return el.removeAttribute('aria-label');
		const words = isWaiting ? `${row.title}\n${NOT_A_PAGE_YET}` : row.title;
		setTooltip(el, words, { placement: 'right' });
	}

	#rowAt(event: Event): ShownRow | undefined {
		const key = (event.target as Element).closest<HTMLElement>('.compound-pages-row')?.dataset.key;
		return this.#rows.find((shown) => shown.key === key);
	}

	#pressed(event: MouseEvent): void {
		const target = event.target as Element;
		const row = this.#rowAt(event);
		if (!row || row.key === this.#renaming || this.#hasHeld) return;
		if (event.button === 0 && (event.altKey || event.shiftKey) && this.#pick(row, event)) return;
		this.#keyboard = null;
		this.#picked.clear();
		this.#active = row.key;
		if (target.closest('.compound-pages-toggle') && row.isOpen !== null) this.#toggle(row);
		else this.#open(row, event);
	}

	#open(row: ShownRow, event: MouseEvent | KeyboardEvent): void {
		this.#want(null);
		const isPage = row.kind === 'page' || row.kind === 'file';
		const isKept = event.type === 'keydown';
		// A page with no text of its own is only a folder.
		const isFolder = row.path === null && Boolean(this.#host.pageTree.row(row.key)?.folder);
		if (!isPage || isFolder) return this.#toggle(row);
		this.#want(row, Keymap.isModEvent(event), isKept);
		this.#openWanted();
		if (!this.#wanted) return;
		// The person may type by the time a late one opens, and that must not go into it.
		this.#wanted.isLate = true;
		if (!Platform.isMobile) this.#wanted.isKept = true;
	}

	#want(
		row: ShownRow | null,
		leaf: ReturnType<typeof Keymap.isModEvent> = false,
		isKept = false
	): void {
		if (this.#wanted) timers.clearTimeout(this.#wanted.timer);
		this.#wanted = null;
		if (!row) return;
		const timer = timers.setTimeout(() => {
			this.#wanted = null;
			this.#host.notice(notHereYet(row.title, this.#host.deviceName()));
		}, FILE_WAIT_MS);
		this.#wanted = { key: row.key, leaf, isKept, isLate: false, timer };
	}

	#openWanted(): void {
		if (!this.#wanted) return;
		const { key, leaf, isKept, isLate } = this.#wanted;
		if (isLate && !this.#isUsed()) return this.#want(null);
		const path = this.#rows.find((row) => row.key === key)?.path;
		const file = path ? itemAt(this.app.vault, path) : null;
		if (!(file instanceof TFile)) return;
		this.#want(null);
		const { workspace } = this.app;
		const tab = workspace.getLeaf(leaf);
		if (!isKept) return void tab.openFile(file);
		// `getLeaf` makes that tab the active one, which then gets Obsidian's shortcuts.
		workspace.setActiveLeaf(this.leaf, { focus: false });
		void tab.openFile(file, { active: false });
	}

	/** Whether the person is still at the list, and hasn't gone on to something else. */
	#isUsed(): boolean {
		return Platform.isMobile ? this.#treeEl.clientHeight > 0 : this.#hasKeyboard();
	}

	#hasKeyboard(): boolean {
		return this.#treeEl.contains(this.#treeEl.ownerDocument.activeElement);
	}

	/**
	 * When the note on screen is deleted, Obsidian shows another one and puts the keyboard in it. What
	 * the person types next is for the list or for a question on screen, and mustn't go into that note.
	 */
	#holdKeyboard(): void {
		const el = this.#treeEl.ownerDocument.activeElement as HTMLElement | null;
		if (!el || !(this.#hasKeyboard() || el.closest('.modal'))) return;
		this.#keyboard = { el, until: Date.now() + KEYBOARD_STAYS_MS };
	}

	/** Whether Obsidian moves the keyboard, and not the person with a press of the mouse. */
	#isKeyboardTaken(): boolean {
		if (!this.#keyboard || Date.now() > this.#keyboard.until) return false;
		return this.#treeEl.ownerDocument.querySelector(':active') === null;
	}

	/** With ⌥ one more or one less, with ⇧ all from the last one pressed to this one. */
	#pick(row: ShownRow, event: MouseEvent): boolean {
		const { pageTree } = this.#host;
		if (!pageTree.canChange(row.key)) return false;
		const from = this.#rows.findIndex((shown) => shown.key === this.#active);
		const to = this.#rows.indexOf(row);
		if (event.shiftKey && from >= 0) {
			const range = this.#rows.slice(Math.min(from, to), Math.max(from, to) + 1);
			this.#picked = new Set(range.map(({ key }) => key).filter((key) => pageTree.canChange(key)));
		} else {
			if (!this.#picked.delete(row.key)) this.#picked.add(row.key);
			this.#active = row.key;
		}
		this.refresh();
		return true;
	}

	/** The picked pages when this is one of them, or else this one alone. */
	#withPicked(row: ShownRow): string[] {
		if (!this.#picked.has(row.key)) return row.id === null ? [] : [row.id];
		return this.#rows.flatMap(({ key }) => (this.#picked.has(key) ? [key] : []));
	}

	#newPage(): void {
		const top = this.#host.pageTree.top(this.#choices);
		if (top?.privateId) void this.#addPage(top.privateId);
		else this.#host.notice(this.#line());
	}

	async #addPage(parent: string): Promise<void> {
		this.#keyboard = null;
		if (!this.#choices.open.includes(parent)) {
			this.#choose({ open: [...this.#choices.open, parent] });
		}
		await this.#host.acts.addPage(parent);
	}

	/**
	 * Into a note, a page with a file becomes a link. In the list, a page the person can change moves.
	 * With a finger, a press that rests is for the menu, which has "Move to…".
	 */
	#canDrag(row: ShownRow): boolean {
		if (Platform.isMobile || row.kind === 'section') return false;
		return (row.kind !== 'folder' && row.path !== null) || this.#host.pageTree.canChange(row.key);
	}

	/** An iPhone tells a page nothing about a finger that rests on a row, so the list times it. */
	#touched(event: TouchEvent): void {
		this.#letGo();
		this.#hasHeld = false;
		const [touch, second] = event.touches;
		const row = this.#rowAt(event);
		if (!touch || second || !row || row.kind === 'section' || row.key === this.#renaming) return;
		const { clientX: x, clientY: y } = touch;
		const timer = timers.setTimeout(() => {
			this.#hold = null;
			this.#hasHeld = true;
			this.#showMenu(row).showAtPosition({ x, y });
		}, HOLD_MS);
		this.#hold = { timer, x, y };
	}

	#slid(event: TouchEvent): void {
		const [touch] = event.touches;
		if (!this.#hold || !touch) return;
		const { x, y } = this.#hold;
		if (Math.hypot(touch.clientX - x, touch.clientY - y) > HOLD_SLIDES) this.#letGo();
	}

	#letGo(): void {
		if (this.#hold) timers.clearTimeout(this.#hold.timer);
		this.#hold = null;
	}

	#rowMenu(event: MouseEvent): void {
		const row = this.#rowAt(event);
		if (!row || row.kind === 'section' || row.key === this.#renaming) return;
		event.preventDefault();
		// Android says so itself as well, before or after the time here is up.
		if (this.#hasHeld) return;
		if (this.#hold) this.#hasHeld = true;
		this.#letGo();
		this.#showMenu(row).showAtMouseEvent(event);
	}

	#showMenu(row: ShownRow): Menu {
		if (!this.#picked.has(row.key)) this.#picked.clear();
		this.#active = row.key;
		this.refresh();
		const menu = this.#menuFor(row);
		menu.onHide(() => {
			// The key that closes a menu comes to the list next, where Escape would let the picked pages go.
			this.#hasMenuClosed = true;
			timers.setTimeout(() => (this.#hasMenuClosed = false), 0);
		});
		return menu;
	}

	/** The menu key, or ⇧F10, opens the menu of the row the keyboard is on. */
	#menuByKey(row: ShownRow | undefined): void {
		const el = row && row.kind !== 'section' ? this.#drawn.get(row.key) : undefined;
		if (!row || !el) return;
		const { left, bottom } = el.getBoundingClientRect();
		this.#showMenu(row).showAtPosition({ x: left + 24, y: bottom }, el.ownerDocument);
	}

	#menuFor(row: ShownRow): Menu {
		const menu = new Menu();
		const { acts, pageTree } = this.#host;
		const { vault, workspace } = this.app;
		const ids = this.#withPicked(row);
		// The names are of Obsidian's own sections, which put these above and below what others add.
		const add = (title: string, icon: string, run: () => unknown, section = PAGE_ACTIONS) =>
			menu.addItem((item) => item.setTitle(title).setIcon(icon).setSection(section).onClick(run));
		const canChange = ids.length > 0 && ids.every((id) => pageTree.canChange(id));
		if (ids.length > 1) {
			if (canChange) {
				add('Move to…', 'folder-tree', () => acts.chooseMove(ids));
				add(`Delete ${ids.length} pages`, 'trash-2', () => void acts.delete(ids), 'danger');
			}
			return menu;
		}
		const page = row.kind === 'page' && row.id !== null ? pageTree.row(row.id) : null;
		// A page that loses its text becomes only a folder, a moment before the list hears of it.
		const paths = [row.path, page?.folder, row.path?.replace(/\.md$/, '')];
		const file = paths.map((at) => (at ? itemAt(vault, at) : null)).find(Boolean);
		if (file instanceof TFile) {
			add(
				'Open in new tab',
				'file-plus',
				() => void workspace.getLeaf('tab').openFile(file),
				'open'
			);
		}
		if (row.id !== null && pageTree.canHold(row.id)) {
			const words = row.kind === 'teamspace' ? 'Add page' : 'Add subpage';
			add(words, 'plus', () => void this.#addPage(row.id!));
		}
		if (canChange) {
			add('Rename', 'pencil', () => this.#rename(row.key));
			add('Move to…', 'folder-tree', () => acts.chooseMove(ids));
		}
		if (file) {
			// Compound's own items for a note, and those other plugins add.
			workspace.trigger('file-menu', menu, file, PAGES_VIEW);
		}
		if (canChange) {
			add('Delete page', 'trash-2', () => void acts.delete(ids), 'danger');
		}
		return menu;
	}

	/** Puts a field in the row's place, with its name ready to type over. */
	#rename(key: string): void {
		if (this.#renaming !== null || !this.#host.pageTree.canChange(key)) return;
		this.#moveTo(key);
		const el = this.#drawn.get(key);
		const row = this.#rows.find((shown) => shown.key === key);
		if (!el || !row) return;
		this.#renaming = key;
		this.#drawRow(row, this.#rows.indexOf(row));
		const field = el.createEl('input', {
			cls: 'compound-pages-rename',
			attr: { type: 'text', dir: 'auto', 'aria-label': 'Name', spellcheck: false }
		});
		field.value = row.title;
		const end = (isKept: boolean) => {
			if (this.#renaming !== key) return;
			this.#renaming = null;
			const typed = field.value;
			const hasKeyboard = this.#hasKeyboard();
			field.remove();
			if (hasKeyboard) this.#treeEl.focus();
			if (isKept) void this.#host.acts.rename(key, typed);
			this.refresh();
		};
		field.addEventListener('keydown', (event) => {
			event.stopPropagation();
			if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
			event.preventDefault();
			end(event.key === 'Enter');
		});
		field.addEventListener('blur', () => {
			if (!this.#isKeyboardTaken()) end(true);
		});
		this.#endRename = end;
		field.focus();
		field.select();
	}

	#dragStart(event: DragEvent): void {
		const { fileManager, vault } = this.app;
		const row = this.#rowAt(event);
		const isPicked = row !== undefined && this.#picked.has(row.key);
		const rows = this.#rows.filter((shown) =>
			isPicked ? this.#picked.has(shown.key) : shown === row
		);
		const files = rows
			.map(({ path }) => (path === null ? null : itemAt(vault, path)))
			.filter((file) => file instanceof TFile);
		const canMove = rows.length > 0 && rows.every(({ key }) => this.#host.pageTree.canChange(key));
		if (!event.dataTransfer || (!files.length && !canMove)) {
			event.preventDefault();
			return;
		}
		event.dataTransfer.setData(DRAGGED, JSON.stringify(files.map(({ path }) => path)));
		// An editor takes a drop only when there is text in it. In a note, the plugin puts links there
		// that are right for the note's own folder.
		const links = files.map((file) => fileManager.generateMarkdownLink(file, ''));
		if (links.length) event.dataTransfer.setData('text/plain', links.join('\n'));
		event.dataTransfer.effectAllowed = canMove ? 'copyMove' : 'copy';
		dragged = canMove ? rows.map(({ key }) => key) : [];
		this.#dragFrom = row!.key;
	}

	#dragEnd(): void {
		if (this.#dragFrom !== null) dragged = [];
		this.#dragFrom = null;
		this.#dropAt(null);
	}

	/** The row a drag would drop into. Private is a section, and takes pages too. */
	#dragOver(event: DragEvent): void {
		if (!event.dataTransfer?.types.includes(DRAGGED)) return;
		const row = this.#rowAt(event);
		const canDrop =
			row !== undefined && dragged.length > 0 && this.#host.pageTree.canHold(row.key, dragged);
		this.#dropAt(canDrop ? row.key : null);
		if (!canDrop) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = 'move';
	}

	#dropAt(key: string | null): void {
		if (key === this.#dropOn) return;
		this.#dropOn = key;
		if (this.#openTimer !== null) timers.clearTimeout(this.#openTimer);
		this.#openTimer = null;
		const row = this.#rows.find((shown) => shown.key === key);
		if (row?.isOpen === false) {
			this.#openTimer = timers.setTimeout(() => this.#toggle(row, true), OPENS_AFTER_MS);
		}
		this.refresh();
	}

	#drop(event: DragEvent): void {
		const parent = this.#rowAt(event)?.key;
		const ids = dragged;
		this.#dropAt(null);
		dragged = [];
		if (parent === undefined || !event.dataTransfer?.types.includes(DRAGGED)) return;
		event.preventDefault();
		this.#picked.clear();
		void this.#host.acts.move(ids, parent);
	}

	#key(event: KeyboardEvent): void {
		if (this.#hasMenuClosed) return event.preventDefault();
		const at = this.#rows.findIndex((row) => row.key === this.#active);
		const row = this.#rows[at];
		const moves: Record<string, () => unknown> = {
			ArrowDown: () => this.#moveTo(this.#rows[at + 1]?.key),
			ArrowUp: () => this.#moveTo(this.#rows[Math.max(0, at - 1)]?.key),
			Home: () => this.#moveTo(this.#rows[0]?.key),
			End: () => this.#moveTo(this.#rows.at(-1)?.key),
			ArrowRight: () => {
				if (row?.isOpen === false) this.#toggle(row, true);
				else if (row?.isOpen) this.#moveTo(this.#rows[at + 1]?.key);
			},
			ArrowLeft: () => {
				if (row?.isOpen) this.#toggle(row, false);
				else if (row) this.#moveTo(this.#rowAbove(at)?.key);
			},
			Delete: () => row && void this.#host.acts.delete(this.#withPicked(row)),
			Escape: () => {
				this.#picked.clear();
				this.refresh();
			},
			Enter: () => row && this.#open(row, event),
			ContextMenu: () => this.#menuByKey(row),
			' ': () => undefined
		};
		// ⌘⌫ deletes, as in Finder.
		const isDelete = event.key === 'Backspace' && event.metaKey;
		const isMenu = event.key === 'F10' && event.shiftKey;
		const name = isDelete ? 'Delete' : isMenu ? 'ContextMenu' : event.key;
		const move = moves[name];
		if (event.altKey || (event.key.startsWith('Arrow') && event.metaKey)) return;
		if (!move) return this.#type(event, at);
		event.preventDefault();
		if (name !== ' ') this.#typed = '';
		// Holding one of these down does it once.
		if (event.repeat && ['Enter', 'Delete', 'ContextMenu'].includes(name)) return;
		move();
	}

	/** Typing goes to the next page whose name starts with it, as on the website. */
	#type(event: KeyboardEvent, at: number): void {
		if ([...event.key].length !== 1 || event.metaKey || event.ctrlKey) return;
		event.preventDefault();
		if (event.timeStamp - this.#typedAt > TYPE_WAIT_MS) this.#typed = '';
		this.#typed += event.key;
		this.#typedAt = event.timeStamp;
		const key = findTyped(this.#rows, at, this.#typed);
		if (key !== null) this.#moveTo(key);
	}

	#rowAbove(at: number): ShownRow | undefined {
		const { depth, kind } = this.#rows[at]!;
		if (kind === 'section') return undefined;
		return this.#rows.slice(0, at).findLast((row) => row.kind === 'section' || row.depth < depth);
	}

	#moveTo(key: string | undefined): void {
		if (key === undefined) return;
		this.#active = key;
		this.#draw();
		this.#scrollTo(key);
	}

	#scrollTo(key: string): void {
		const at = this.#rows.findIndex((row) => row.key === key);
		if (at < 0) return;
		this.#drawRow(this.#rows[at]!, at);
		this.#drawn.get(key)!.scrollIntoView({ block: 'nearest' });
		this.refresh();
	}

	#button(
		parent: HTMLElement,
		icon: string,
		label: string,
		press: (button: HTMLElement) => void
	): HTMLElement {
		const button = parent.createEl('button', {
			cls: 'compound-pages-tool clickable-icon',
			attr: { 'aria-label': label }
		});
		setIcon(button, icon);
		button.addEventListener('click', () => press(button));
		return button;
	}

	/** For a mouse or a finger. With the keyboard, New page above the list does the same. */
	#addButton(row: HTMLElement): void {
		const add = row.createSpan({
			cls: 'compound-pages-add clickable-icon',
			attr: { 'aria-label': 'New page', 'aria-hidden': 'true' }
		});
		setIcon(add, 'plus');
		add.addEventListener('click', (event) => {
			event.stopPropagation();
			this.#newPage();
		});
	}

	#tip(root: HTMLElement): void {
		const tip = root.createDiv({ cls: 'compound-pages-tip' });
		tip.createSpan({ text: 'Obsidian’s own list is still in this sidebar, under “Files”.' });
		const hide = tip.createEl('button', { cls: 'compound-pages-tip-hide', text: 'Hide this' });
		hide.addEventListener('click', () => {
			this.app.saveLocalStorage(TIP_READ, true);
			tip.remove();
		});
	}

	#showUnder(menu: Menu, button: HTMLElement): void {
		const { left, bottom } = button.getBoundingClientRect();
		menu.showAtPosition({ x: left, y: bottom + 4 }, button.ownerDocument);
	}

	#workspaceMenu(button: HTMLElement): void {
		const menu = new Menu();
		const { tops } = this.#host.pageTree;
		const shown = this.#host.pageTree.top(this.#choices);
		for (const top of tops) {
			menu.addItem((item) =>
				item
					.setTitle(top.name)
					.setChecked(top === shown)
					.onClick(() => this.#choose({ workspace: top.id }))
			);
		}
		if (tops.length) menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle('Open Compound in browser')
				.setIcon('globe')
				.onClick(() => this.#host.openCompound())
		);
		this.#showUnder(menu, button);
	}

	#sortMenu(button: HTMLElement): void {
		const menu = new Menu();
		for (const { sort, label } of SORTS) {
			menu.addItem((item) =>
				item
					.setTitle(label)
					.setChecked(sort === this.#choices.sort)
					.onClick(() => this.#choose({ sort }))
			);
		}
		this.#showUnder(menu, button);
	}
}
