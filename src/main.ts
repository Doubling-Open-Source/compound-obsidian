// On a Mac the plugin works through the Compound Mac app over a local socket; on a phone it syncs by itself.
import {
	EditorState,
	Transaction,
	type ChangeSet,
	type Text,
	type TransactionSpec
} from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { pluginLimits } from '@compound/client-contract/limits';
import type {
	ClientMessage,
	MoveYes,
	NoticeChoice,
	PluginDeleted,
	PluginMessage,
	PluginMoved,
	PluginStatus
} from '@compound/client-contract/plugin';
import { textEdits } from '@compound/text/small-edits';
import { ChangeSet as Changes } from '@codemirror/state';
import { hashText } from '@compound/sync-core/hash';
import * as timers from './timers.ts';
import {
	MarkdownView,
	Notice,
	Platform,
	Plugin,
	TFile,
	editorInfoField,
	type Editor,
	type Menu,
	type TAbstractFile,
	type WorkspaceLeaf
} from 'obsidian';
import { Binding, fromClient, paneChange, SYNCED_MOST, type Host, type Pane } from './binding.ts';
import { CaretPace } from './caret-pace.ts';
import { cursorField, placeOnEditor, setCursors } from './cursors.ts';
import { formTags, hideTagsWhenReading } from './form-tags.ts';
import type { Desktop } from './desktop.ts';
import type { LinkOwner } from './link.ts';
import { desktopWords, phoneStateWords, settingsWords } from './phone/screens.ts';
import type { PhoneParts } from './phone/start.ts';
import { itemAt, NO_ANSWER, NOT_A_PAGE_YET, PageActs, type ActsHost } from './page-acts.ts';
import { CompoundPages, DRAGGED, PAGE_ACTIONS, PAGES_VIEW, type PagesHost } from './page-list.ts';
import { PageTree, type Renamed } from './page-tree.ts';
import { markOwn, MergeNotices, watchNotices } from './merge-notice.ts';
import { CompoundPanel, connectionLine, PANEL_VIEW, type PanelHost } from './panel.ts';
import {
	NewQuestions,
	QUESTION_NOTICE,
	questionsIn,
	showBadge,
	sideIconWords,
	statusBarWords
} from './questions.ts';
import { SharingActions } from './sharing.ts';

const hash = (text: string): string => hashText(text);

// Undefined in the released plugin.
declare const PHONE_MODE_FOR_TESTS: boolean | undefined;

const phoneMode = (): boolean =>
	Platform.isMobileApp || (typeof PHONE_MODE_FOR_TESTS !== 'undefined' && PHONE_MODE_FOR_TESTS);

/** Where someone on a Mac without the Compound Mac app signs in or creates an account to get it. */
const macAppSite = 'https://compound.doubling.io';

export interface PluginLink {
	ready: boolean;
	problem: string | null;
	/** On a Mac, in a vault the Compound Mac app hasn't set up. */
	noMacApp?: boolean;
	connect(): void;
	send(m: PluginMessage): void;
	retry(): void;
	close(): void;
}

class NoLink implements PluginLink {
	readonly ready = false;
	readonly problem: string | null;
	constructor(why: string | null) {
		this.problem = why;
	}
	connect(): void {}
	send(): void {}
	retry(): void {}
	close(): void {}
}

function diff(from: Text, to: string): ChangeSet {
	const before = from.toString();
	return Changes.of(
		textEdits(before, to).map((edit) => ({
			from: edit.at,
			to: edit.at + edit.remove,
			insert: edit.insert
		})),
		before.length
	);
}

// Obsidian's whole-text loads stay out of undo history, so undo never removes another person's text.
const setNotInHistory = EditorState.transactionFilter.of((tr) =>
	tr.docChanged && tr.isUserEvent('set')
		? [tr, { annotations: Transaction.addToHistory.of(false) }]
		: tr
);

class EditorPane implements Pane {
	readonly view: EditorView;
	bornDoc: Text;
	pre: ChangeSet | null = null;
	saves: string[] = [];
	binding: Binding | null = null;
	// Obsidian points the view at the next file before it loads that file's text into the editor.
	#file: TFile | null;

	constructor(view: EditorView) {
		this.view = view;
		this.bornDoc = view.state.doc;
		this.#file = this.info()?.file ?? null;
	}

	shows(): TFile | null {
		const file = this.info()?.file ?? null;
		return file === this.#file ? file : null;
	}

	loadsOther(transactions: readonly Transaction[]): boolean {
		const file = this.info()?.file ?? null;
		if (!file || file === this.#file) return false;
		const loads = transactions.some(
			(tr) => tr.docChanged && tr.isUserEvent('set') && tr.annotation(fromClient) !== true
		);
		if (!loads) return false;
		this.#file = file;
		this.bornDoc = this.doc;
		this.pre = null;
		this.saves = [];
		return true;
	}

	get doc(): Text {
		return this.view.state.doc;
	}

	// While a table cell is being edited, its own editor is `activeCM`.
	#active(): { compositionStarted: boolean; hasFocus: boolean } {
		const editor = this.info()?.editor as { activeCM?: EditorView } | undefined;
		return editor?.activeCM ?? this.view;
	}

	get composing(): boolean {
		return this.view.compositionStarted || this.#active().compositionStarted;
	}

	get hasFocus(): boolean {
		return this.view.hasFocus || this.#active().hasFocus;
	}

	dispatch(spec: TransactionSpec): void {
		// While switching files, Obsidian may save this editor into the next file, so the last file's changes aren't put in.
		if (spec.changes && !this.shows()) return;
		if (!this.#intoOpenCell(spec)) {
			this.view.dispatch(spec);
			return;
		}
		const typing = this.#active().hasFocus;
		this.view.dispatch(spec, { userEvent: 'set' });
		// Obsidian doesn't save after a whole-text load, so ask it to.
		if (this.shows()) this.info()?.requestSave();
		if (typing) {
			this.view.focus();
			this.view.dispatch({
				selection: this.view.state.selection,
				annotations: [fromClient.of(true), Transaction.addToHistory.of(false)]
			});
		}
	}

	// Obsidian enters a change inside an open table cell twice unless it goes in as a whole-text load.
	#intoOpenCell(spec: TransactionSpec): boolean {
		if (!spec.changes) return false;
		const editor = this.info()?.editor as
			| {
					activeCM?: unknown;
					editorComponent?: {
						tableCell?: {
							cell?: { getAbsoluteOffsets?(): { textStart: number; textEnd: number } };
						} | null;
					};
			  }
			| undefined;
		const open = editor?.editorComponent?.tableCell;
		if (!open && (!editor?.activeCM || editor.activeCM === this.view)) return false;
		const place = open?.cell?.getAbsoluteOffsets?.();
		if (!place) return true;
		return (
			this.view.state.changes(spec.changes).touchesRange(place.textStart, place.textEnd) !== false
		);
	}

	info(): MarkdownView | null {
		const info = this.view.state.field(editorInfoField, false);
		return info instanceof MarkdownView ? info : null;
	}

	openFile(): TFile | null {
		return this.view.state.field(editorInfoField, false)?.file ?? null;
	}

	save(): void {
		if (this.shows()) void this.info()?.save();
	}

	// Obsidian also runs editors inside a note, such as one for a table cell, that report the same note.
	isNote(): boolean {
		// `editor.cm` isn't in Obsidian's documented API, hence the second check.
		const own = (this.info()?.editor as { cm?: unknown } | undefined)?.cm;
		if (own) return own === this.view;
		return !this.view.dom.parentElement?.closest('.cm-editor');
	}
}

const STATUS_WORDS: Record<PluginStatus['state'], string> = {
	synced: 'Synced',
	offline: 'Offline',
	unavailable: "Can't reach Compound",
	'signed-out': 'Signed out',
	stopped: 'Stopped'
};

/** Kept once the list has opened by itself in this vault. */
const PAGES_SEEN = 'compound-pages-seen';
const PAGES_RENAMED = 'compound-pages-renamed';

export default class CompoundPlugin
	extends Plugin
	implements PanelHost, LinkOwner, PagesHost, ActsHost
{
	readonly session = Date.now().toString(36);
	readonly panes = new Set<EditorPane>();
	readonly bindings = new Map<TFile, Binding>();
	readonly retired = new Map<number, Binding>();
	readonly stats: Record<string, number> = {};
	link: PluginLink = new NoLink(null);
	#desktop: Desktop | null = null;
	/** Set once Obsidian turns the plugin off, so nothing connects after. */
	#unloaded = false;
	#phone: PhoneParts | null = null;
	#phoneOpen = new Set<string>();
	#ribbonEl: HTMLElement | null = null;
	site = '';
	#status: PluginStatus | null = null;
	#nextId = 1;
	#lastPerson = 0;
	#lastComposition = 0;
	#lastTick = Date.now();
	#leaseMs: number = pluginLimits.leaseMs;
	#syncTimer: unknown = null;
	#timers: unknown[] = [];
	#statusEl: HTMLElement | null = null;
	readonly #newQuestions = new NewQuestions();
	#asks = new Map<string, (value: unknown) => void>();
	/** Ends the moves and deletes that Compound was asked for, when no answer can come any more. */
	readonly #unanswered = new Set<() => void>();
	#features = new Set<string>();
	readonly pageTree = new PageTree();
	readonly acts = new PageActs(this);
	#pagesAsked = false;
	/** The new names as last kept. Null until the ones from last time are read. */
	#renamedKept: string | null = null;
	#isDrawerWatched = false;
	readonly #sharing = new SharingActions({
		canAsk: () => this.link?.ready === true && this.#features.has('sharing'),
		ask: (path) => this.#askSharing(path),
		share: (path) => void this.share(path)
	});
	readonly #carets = new CaretPace<Binding>(pluginLimits.cursorEveryMs);
	readonly #mergeNotices = new MergeNotices(() => Date.now());
	#undoPatch: { owner: { saveHistory?: unknown }; was: unknown } | null = null;
	readonly host: Host = {
		send: (m) => this.link.send(m),
		count: (key) => this.count(key),
		personActive: () => Date.now() - this.#lastPerson < pluginLimits.personWindowMs,
		labelsTyping: phoneMode(),
		lastComposition: () => this.#lastComposition,
		diff,
		hash,
		notice: (text) => this.notice(text),
		setTimeout: (work, ms) => timers.setTimeout(work, ms),
		clearTimeout: (timer) => timers.clearTimeout(timer),
		now: () => Date.now(),
		session: this.session,
		connected: () => this.link.ready,
		scheduleSync: () => this.scheduleSync(),
		released: (binding) => {
			this.retired.delete(binding.id);
			this.scheduleSync();
		},
		diskText: (path) => {
			const base = this.app.vault.adapter.getBasePath?.();
			return base && this.#desktop ? this.#desktop.diskTextAt(base, path) : null;
		}
	};

	override async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as { socket?: string };
		// Only a Mac has the Compound app to connect to; Windows and Linux show a message instead.
		if (Platform.isDesktopApp && Platform.isMacOS && !phoneMode()) {
			const { loadDesktop } = await import('./desktop.ts');
			this.#desktop = await loadDesktop();
			this.#desktop.useNodeHash();
			this.#desktop.useNodeTimers();
		}
		// On a phone, Compound's sync runs inside Obsidian.
		if (phoneMode()) {
			const phone = await import('./phone/start.ts');
			const config = phone.phoneConfig();
			if (config) {
				this.#phone = await phone.startPhone(
					{
						app: this.app,
						manifest: this.manifest,
						plugin: this,
						changed: () => this.#drawStatus(),
						answer: (notice, choice, quiet) => this.answer(notice, choice, quiet),
						onWelcome: (m) => this.onWelcome(m),
						onMessage: (m) => this.onMessage(m),
						onDown: () => this.onDown(),
						onRefused: (why) => this.onRefused(why)
					},
					config
				);
			}
		}
		this.registerView(PANEL_VIEW, (leaf) => new CompoundPanel(leaf, this));
		this.registerView(PAGES_VIEW, (leaf) => new CompoundPages(leaf, this));
		this.registerEditorExtension([this.#viewPlugin(), setNotInHistory, cursorField, formTags]);
		this.registerMarkdownPostProcessor((element, context) =>
			hideTagsWhenReading(element, context.frontmatter)
		);
		const person = (event: Event) => {
			this.#lastPerson = Date.now();
			if (event.type.startsWith('composition')) this.#lastComposition = this.#lastPerson;
		};
		// When the person last pressed a key or tapped, to tell their edits from changes other programs make.
		const personEvents = [
			'keydown',
			'mousedown',
			'paste',
			'drop',
			'compositionstart',
			'compositionupdate',
			...(phoneMode() ? (['touchstart', 'pointerdown', 'beforeinput', 'cut'] as const) : [])
		] as const;
		const watchPerson = (doc: Document) => {
			for (const name of personEvents) {
				this.registerDomEvent(doc, name, person, { capture: true });
			}
		};
		const watchMerges = (doc: Document) => {
			try {
				this.register(watchNotices(doc, this.#mergeNotices, () => this.count('mergeNoticeHidden')));
			} catch {
				// Obsidian's notices stay as they are.
			}
		};
		for (const doc of new Set([document, activeDocument])) {
			watchPerson(doc);
			watchMerges(doc);
		}
		const { workspace, vault } = this.app;
		this.registerEvent(
			workspace.on('window-open', (win) => {
				watchPerson(win.doc);
				watchMerges(win.doc);
			})
		);
		this.registerEvent(
			vault.on('modify', (file) => {
				this.#phone?.app.sync?.editors.saved(file.path);
				this.#phone?.app.sync?.vaultChanged();
				const held = [...this.bindings.values()].some(
					(binding) =>
						binding.path === file.path &&
						binding.state !== 'unmanaged' &&
						binding.state !== 'released'
				);
				if (held) this.#mergeNotices.changed(file.path);
				this.fileModified(file.path);
			})
		);
		this.registerEvent(
			workspace.on('layout-change', () => {
				this.scheduleSync();
				this.#phoneNotesOpen();
			})
		);
		if (this.#phone) {
			this.registerEvent(vault.on('create', () => this.#phone?.app.sync?.vaultChanged()));
			// When the plugin is turned on in Obsidian's settings on a phone, the active document is the
			// settings window's, which is gone once that window closes.
			const own = workspace.containerEl.ownerDocument;
			this.registerDomEvent(own, 'visibilitychange', () => {
				if (own.visibilityState === 'hidden') this.#phone?.app.hidden();
				else this.#phone?.app.shown();
			});
		}
		this.registerEvent(
			workspace.on('file-open', () => {
				this.scheduleSync();
				this.#shareActiveNote();
			})
		);
		this.registerEvent(
			workspace.on('active-leaf-change', () => {
				this.scheduleSync();
				this.#patchUndo();
				this.#shareActiveNote();
			})
		);
		this.registerEvent(
			vault.on('rename', (file, oldPath) => {
				const isRenamed = this.pageTree.rename(oldPath, file.path, !(file instanceof TFile));
				if (isRenamed) this.#keepRenamed();
				for (const binding of this.bindings.values()) {
					if (binding.path === oldPath || binding.path.startsWith(`${oldPath}/`)) {
						binding.path = file.path + binding.path.slice(oldPath.length);
					}
				}
				this.link.send({
					t: 'rename',
					oldPath,
					newPath: file.path,
					folder: !(file instanceof TFile)
				});
				const sync = this.#phone?.app.sync;
				if (sync) {
					void sync.renamed(oldPath, file.path);
					sync.editors.renamed(oldPath, file.path);
					sync.vaultChanged();
				}
				void this.#sharing.refresh(this.#noteViews());
			})
		);
		this.registerEvent(
			workspace.on('editor-drop', (event, editor, info) =>
				this.#dropLinks(event, editor, info.file)
			)
		);
		this.registerEvent(
			vault.on('delete', (file) => {
				if (this.pageTree.gone(file.path)) this.#keepRenamed();
				this.link.send({ t: 'deleted', path: file.path });
				const sync = this.#phone?.app.sync;
				if (sync) {
					void sync.deleted(file.path);
					sync.editors.closed(file.path);
					sync.vaultChanged();
				}
			})
		);
		this.#addActions();
		this.#ribbonEl = this.addRibbonIcon('cloud', 'Compound', () => void this.showPanel());
		// obsidian://compound links come from the Compound Mac app and from the website's sign-in.
		this.registerObsidianProtocolHandler('compound', (params) => void this.handleLink(params));
		this.#statusEl = this.addStatusBarItem();
		this.#statusEl.classList.add('compound-status', 'mod-clickable');
		this.#statusEl.addEventListener('click', () => void this.showPanel());
		this.#timers.push(timers.setInterval(() => this.sync(), 500));
		this.#timers.push(
			timers.setInterval(() => {
				this.checkStall();
				this.#lastTick = Date.now();
				if (this.#phone && !this.link.ready) this.link.connect();
				this.link.send({ t: 'hb' });
			}, pluginLimits.heartbeatMs)
		);
		workspace.onLayoutReady(() => {
			this.#patchUndo();
			const kept = (this.app.loadLocalStorage(PAGES_RENAMED) as Renamed[] | null) ?? [];
			this.pageTree.keepRenamed(
				kept.filter(({ to }) => itemAt(vault, to.file ?? to.folder ?? '') !== null)
			);
			this.#renamedKept = JSON.stringify(kept);
			this.#keepRenamed();
			for (const view of this.#pageLists()) view.pagesChanged();
			void this.#phone?.showWelcome();
		});
		this.link = this.#phone
			? this.#phone.link
			: this.#desktop
				? this.#desktop.link(this, data.socket ?? null)
				: new NoLink(
						phoneMode()
							? 'This build of the Compound plugin can\u2019t sync on phones.'
							: desktopWords(Platform.isWin ? 'windows' : 'linux')
					);
		this.link.connect();
		this.#drawStatus();
		// The Mac app may have set this vault up while the plugin was starting.
		if (this.link.noMacApp) void this.#connectMacApp();
	}

	/**
	 * Obsidian calls this when the plugin's settings change on disk, as when the Compound Mac app sets
	 * this vault up while it is open. The plugin then connects to the Mac app.
	 */
	override onExternalSettingsChange(): void {
		void this.#connectMacApp();
	}

	async #connectMacApp(): Promise<void> {
		if (this.#unloaded || !this.link.noMacApp || !this.#desktop) return;
		const data = ((await this.loadData()) ?? {}) as { socket?: string };
		if (this.#unloaded || !data.socket || !this.link.noMacApp) return;
		this.link.close();
		this.link = this.#desktop.link(this, data.socket);
		this.link.connect();
		this.#drawStatus();
	}

	override onunload(): void {
		this.#unloaded = true;
		this.#phone?.popups.stop();
		void this.#phone?.app.close();
		for (const timer of this.#timers) timers.clearInterval(timer);
		timers.clearTimeout(this.#syncTimer);
		this.#carets.close();
		for (const binding of [...this.bindings.values()]) {
			binding.saveNow();
			binding.release();
		}
		this.#sharing.clear();
		this.link.close();
		if (this.#undoPatch) this.#undoPatch.owner.saveHistory = this.#undoPatch.was;
		// The panel's leaf isn't detached, as Obsidian's plugin guidelines ask.
	}

	count(key: string): void {
		this.stats[key] = (this.stats[key] ?? 0) + 1;
	}

	fileModified(path: string): void {
		const bindings = [...this.bindings.values()].filter((binding) => binding.path === path);
		const panes = [...this.panes].filter((pane) => !pane.binding && pane.shows()?.path === path);
		if (!bindings.length && !panes.length) return;
		const text = this.host.diskText?.(path);
		if (text === null || text === undefined) return;
		for (const binding of bindings) binding.fileSaved(text);
		for (const pane of panes) {
			if (pane.doc.length !== text.length || pane.doc.toString() !== text) continue;
			pane.saves.push(text);
			if (pane.saves.length > SYNCED_MOST) pane.saves.shift();
		}
	}

	notice(text: string): void {
		markOwn(new Notice(text).noticeEl);
	}

	// When a file reopens at the same length, Obsidian brings back its undo history, which can damage text another person changed.
	#patchUndo(): void {
		if (this.#undoPatch) return;
		const view = this.app.workspace.getActiveViewOfType<MarkdownView & { editMode?: object }>(
			MarkdownView
		);
		let owner = view?.editMode ? (Object.getPrototypeOf(view.editMode) as object | null) : null;
		while (owner && !Object.prototype.hasOwnProperty.call(owner, 'saveHistory')) {
			owner = Object.getPrototypeOf(owner) as object | null;
		}
		const found = owner as { saveHistory?: unknown } | null;
		if (!found || typeof found.saveHistory !== 'function') return;
		this.#undoPatch = { owner: found, was: found.saveHistory };
		found.saveHistory = function () {};
		this.count('undoMemoryOff');
	}

	checkStall(): void {
		const gap = Date.now() - this.#lastTick;
		if (gap < this.#leaseMs * 0.75) return;
		this.#lastTick = Date.now();
		this.count('stallSeen');
		for (const binding of this.bindings.values()) {
			if (binding.state === 'bound') binding.rebindSoon();
		}
	}

	#viewPlugin() {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- CodeMirror creates the view plugin class
		const plugin = this;
		return ViewPlugin.fromClass(
			class {
				readonly pane: EditorPane;
				constructor(view: EditorView) {
					this.pane = new EditorPane(view);
					plugin.panes.add(this.pane);
					plugin.scheduleSync();
				}
				update(update: ViewUpdate): void {
					const pane = this.pane;
					if (plugin.#phone && update.docChanged) plugin.#phoneEdited(pane, update);
					if (update.docChanged && pane.loadsOther(update.transactions)) {
						const was = pane.binding;
						if (was) {
							was.panes.delete(pane);
							pane.binding = null;
						}
						plugin.count('paneLoadedOther');
						plugin.scheduleSync();
						return;
					}
					const binding = pane.binding;
					if (binding) {
						// CodeMirror turns off a view plugin that throws.
						try {
							plugin.checkStall();
							if (update.focusChanged && update.view.hasFocus) binding.setPrimary(pane);
							if (update.docChanged) {
								for (const tr of update.transactions) {
									if (!tr.docChanged) continue;
									binding.onChange(pane, paneChange(tr));
								}
							}
							if (update.selectionSet || update.docChanged) plugin.cursorSoon(binding);
						} catch (error) {
							plugin.count('updateError');
							console.error(error);
							binding.rebindSoon();
						}
						if (binding.queued.length && !update.view.compositionStarted) {
							timers.setTimeout(() => pane.binding?.drainQueued(), 0);
						}
					} else if (update.docChanged) {
						plugin.count('editUnbound');
						pane.pre = pane.pre ? pane.pre.compose(update.changes) : update.changes;
					}
				}
				destroy(): void {
					const pane = this.pane;
					plugin.panes.delete(pane);
					const binding = pane.binding;
					if (binding) {
						binding.panes.delete(pane);
						if (!binding.panes.size) binding.lastEditorDoc = binding.doc;
						pane.binding = null;
					}
					plugin.scheduleSync();
				}
			}
		);
	}

	scheduleSync(): void {
		timers.clearTimeout(this.#syncTimer);
		this.#syncTimer = timers.setTimeout(() => this.sync(), 30);
	}

	sync(): void {
		if (!this.link.ready) return;
		const want = new Map<TFile, EditorPane[]>();
		for (const pane of this.panes) {
			const info = pane.info();
			const file = info?.file;
			if (!info || !file || file.extension !== 'md' || info.getMode() !== 'source') continue;
			if (!pane.isNote()) {
				this.count('innerEditorSkipped');
				continue;
			}
			if (pane.shows() !== file) {
				this.count('paneBetweenFiles');
				continue;
			}
			// Obsidian empties the editor for a moment before it loads the next file.
			if (pane.view.state.doc.length === 0 && file.stat.size > 0) {
				this.count('skippedEmptyMoment');
				this.scheduleSync();
				continue;
			}
			const list = want.get(file);
			if (list) list.push(pane);
			else want.set(file, [pane]);
		}
		for (const [file, binding] of [...this.bindings]) {
			const panes = want.get(file) ?? [];
			for (const pane of [...binding.panes]) {
				if (!panes.includes(pane as EditorPane)) {
					binding.panes.delete(pane);
					pane.binding = null;
				}
			}
			if (!panes.length) {
				this.bindings.delete(file);
				if (binding.state !== 'unmanaged') this.retired.set(binding.id, binding);
				binding.release();
			}
		}
		for (const [file, panes] of want) {
			let binding = this.bindings.get(file);
			if (!binding && [...this.retired.values()].some((item) => item.path === file.path)) {
				this.scheduleSync();
				continue;
			}
			if (!binding) {
				binding = new Binding(this.host, this.#nextId++, file.path, panes[0]!);
				this.bindings.set(file, binding);
				this.count('bindings');
			}
			for (const pane of panes) {
				if (!binding.panes.has(pane)) {
					binding.panes.add(pane);
					pane.binding = binding;
					if (!pane.doc.eq(binding.doc)) {
						const held = binding;
						timers.setTimeout(() => {
							if (pane.binding === held) held.catchUp(pane);
						}, 0);
					}
				}
			}
		}
		const quiet = Date.now() - pluginLimits.personWindowMs;
		for (const binding of this.bindings.values()) {
			if (binding.queued.length) binding.drainQueued();
			if (binding.state !== 'bound' || binding.lastAt > quiet || binding.lastRemoteAt > quiet) {
				continue;
			}
			// Obsidian may leave a pane on old text after a reload.
			for (const pane of binding.panes) if (!pane.doc.eq(binding.doc)) binding.catchUp(pane);
		}
		this.sendOpen();
	}

	#openSent = '';

	sendOpen(): void {
		if (!this.link.ready) return;
		const paths = new Set<string>();
		for (const pane of this.panes) {
			const file = pane.openFile();
			if (file) paths.add(file.path);
		}
		this.app.workspace.iterateAllLeaves((leaf) => {
			const file = (leaf.view as { file?: TFile | null } | null)?.file;
			if (file) paths.add(file.path);
		});
		const list = [...paths].sort();
		const key = JSON.stringify(list);
		if (key === this.#openSent) return;
		this.#openSent = key;
		this.link.send({ t: 'open', paths: list });
	}

	#byId(id: number): Binding | null {
		for (const binding of this.bindings.values()) if (binding.id === id) return binding;
		return this.retired.get(id) ?? null;
	}

	#take(id: number, take: (binding: Binding) => void): void {
		const binding = this.#byId(id);
		if (!binding) return;
		try {
			take(binding);
		} catch (error) {
			console.error(error);
			this.count('messageFailed');
			binding.rebindSoon();
		}
	}

	onWelcome(m: Extract<ClientMessage, { t: 'welcome' }>): void {
		this.#leaseMs = m.leaseMs;
		this.site = m.site;
		this.#features = new Set(m.features ?? []);
		this.#pagesAsked = false;
		this.pagesShown();
		void this.#showPagesFirstTime();
		void this.#sharing.refresh(this.#noteViews());
		for (const binding of [...this.bindings.values(), ...this.retired.values()]) binding.sendBind();
		this.#openSent = '';
		this.sync();
		this.#drawStatus();
	}

	onDown(): void {
		for (const binding of this.bindings.values()) {
			if (binding.state === 'bound') binding.state = 'lost';
		}
		this.#features.clear();
		this.#pagesAsked = false;
		for (const end of this.#unanswered) end();
		this.#sharing.clear();
		this.#drawStatus();
	}

	onRefused(why: string): void {
		this.notice(`Compound: ${why}`);
		for (const binding of [...this.bindings.values()]) binding.state = 'unmanaged';
		this.#drawStatus();
	}

	onMessage(m: ClientMessage): void {
		this.checkStall();
		switch (m.t) {
			case 'bound':
				this.#take(m.id, (binding) => binding.onBound(m));
				return;
			case 'remote':
				this.#take(m.id, (binding) => binding.onRemote(m));
				return;
			case 'ack':
				this.#take(m.id, (binding) => binding.onAck(m));
				return;
			case 'lease-lost': {
				const binding = this.#byId(m.id);
				if (binding) {
					this.count('leaseLost');
					binding.rebindSoon();
				}
				return;
			}
			case 'stopped':
				this.count('stopped');
				this.notice(m.why);
				return;
			case 'locked': {
				const binding = this.#byId(m.id);
				if (binding) binding.state = 'unmanaged';
				const name = m.path.split('/').pop() ?? m.path;
				this.notice(`You no longer have access to “${name.replace(/\.md$/, '')}” in Compound.`);
				return;
			}
			case 'removed':
				this.notice(m.text);
				return;
			case 'cursors':
				this.#showCursors(m);
				return;
			case 'do-rename':
				void this.#doRename(m);
				return;
			case 'status':
				this.#status = m.status;
				this.#drawStatus();
				// On a phone a move question gets its own popup, so it needs no notice.
				if (this.#newQuestions.arrived(m.status, this.#phone?.popups.check())) {
					this.notice(QUESTION_NOTICE);
				}
				return;
			case 'page':
			case 'answered':
			case 'sharing':
			case 'pages-moved':
			case 'pages-deleted':
				this.#asks.get(m.reqId)?.(m);
				this.#asks.delete(m.reqId);
				return;
			case 'pages': {
				this.pageTree.take(m);
				this.#keepRenamed();
				for (const view of this.#pageLists()) view.pagesChanged();
				return;
			}
			case 'sharing-changed': {
				const views = this.#noteViews();
				this.#sharing.keepOnly(views);
				const active = this.app.workspace.getActiveViewOfType(MarkdownView);
				void this.#sharing.refresh(
					views.filter((view) => view === active || this.#sharing.shown.includes(view))
				);
				return;
			}
			default:
				return;
		}
	}

	async #doRename(m: Extract<ClientMessage, { t: 'do-rename' }>): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(m.oldPath);
		let error: string | null = null;
		try {
			if (!file) throw new Error('No such file.');
			const folder = m.newPath.replace(/\/[^/]*$/, '');
			if (folder !== m.newPath) await this.#folderReady(folder);
			await this.app.fileManager.renameFile(file, m.newPath);
		} catch (caught) {
			error = String(caught);
		}
		this.link.send({ t: 'rename-done', reqId: m.reqId, error });
	}

	// A folder just made on disk may take Obsidian a moment to notice.
	async #folderReady(path: string): Promise<void> {
		const { vault } = this.app;
		for (let tries = 0; tries < 20 && !vault.getAbstractFileByPath(path); tries++) {
			if (!(await vault.adapter.exists?.(path))) break;
			await new Promise<void>((resolve) => timers.setTimeout(() => resolve(), 100));
		}
		if (!vault.getAbstractFileByPath(path)) await vault.createFolder(path);
	}

	cursorSoon(binding: Binding): void {
		this.#carets.soon(binding, () => {
			if (binding.state === 'released' || binding.state === 'unmanaged') return 'gone';
			if (binding.state !== 'bound') return 'later';
			if (!binding.settled()) return 'not-yet';
			const pane = binding.lead() as EditorPane | null;
			if (!pane) return 'gone';
			const main = pane.view.state.selection.main;
			this.link.send({
				t: 'cursor',
				id: binding.id,
				rev: binding.rev,
				selection: pane.hasFocus ? { anchor: main.anchor, head: main.head } : null
			});
			return 'sent';
		});
	}

	#showCursors(m: Extract<ClientMessage, { t: 'cursors' }>): void {
		const binding = this.#byId(m.id);
		if (!binding || binding.state !== 'bound' || binding.rev !== m.rev) return;
		const placed = placeOnEditor(m.cursors, [binding.inflight?.changes ?? null, binding.pending]);
		for (const pane of binding.panes) {
			pane.dispatch({
				effects: setCursors.of(placed),
				annotations: [fromClient.of(true), Transaction.addToHistory.of(false)]
			});
		}
	}

	#addActions(): void {
		// Command names leave out the plugin's name, which Obsidian adds in the command palette.
		const actions = [
			{
				id: 'share',
				name: 'Share…',
				command: 'Share…',
				icon: 'user-plus',
				run: (path: string) => this.share(path)
			},
			{
				id: 'copy-link',
				name: 'Copy Compound link',
				command: 'Copy link',
				icon: 'link',
				run: (path: string) => this.copyLink(path)
			},
			{
				id: 'copy-id',
				name: 'Copy Compound page ID',
				command: 'Copy page ID',
				icon: 'hash',
				run: (path: string) => this.copyId(path)
			},
			{
				id: 'open-in-browser',
				name: 'Open in browser',
				command: 'Open in browser',
				icon: 'globe',
				run: (path: string) => this.openInBrowser(path)
			},
			{
				id: 'version-history',
				name: 'Compound version history',
				command: 'Version history',
				icon: 'history',
				run: (path: string) => this.versionHistory(path)
			}
		];
		const isPage = (file: TAbstractFile | null): file is TFile =>
			file instanceof TFile && file.extension === 'md';
		const add = (menu: Menu, path: string, section?: string) => {
			for (const action of actions) {
				menu.addItem((item) => {
					item
						.setTitle(action.name)
						.setIcon(action.icon)
						.onClick(() => void action.run(path));
					if (section) item.setSection(section);
				});
			}
		};
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file, source) => {
				// Compound's list also has pages that are only a folder.
				if (source === PAGES_VIEW) add(menu, file.path, PAGE_ACTIONS);
				else if (isPage(file)) add(menu, file.path);
			})
		);
		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, _editor, info) => {
				if (isPage(info.file)) add(menu, info.file.path);
			})
		);
		for (const action of actions) {
			this.addCommand({
				id: action.id,
				name: action.command,
				icon: action.icon,
				checkCallback: (checking) => {
					const file = this.app.workspace.getActiveFile();
					if (!isPage(file)) return false;
					if (!checking) void action.run(file.path);
					return true;
				}
			});
		}
		this.addCommand({
			id: 'show-pages',
			name: 'Show pages',
			icon: 'list-tree',
			callback: () => void this.showPages()
		});
		this.addCommand({
			id: 'show-panel',
			name: 'Show panel',
			icon: 'cloud',
			callback: () => void this.showPanel()
		});
	}

	async pageOf(path: string): Promise<{ id: string; link: string; level: string } | null> {
		if (!this.link.ready) {
			this.notice("Compound sync isn't running. Open Compound.");
			return null;
		}
		const reqId = `${this.session}.${this.#nextId++}`;
		const answer = new Promise<unknown>((resolve) => {
			this.#asks.set(reqId, resolve);
			timers.setTimeout(() => {
				this.#asks.delete(reqId);
				resolve(null);
			}, 5_000);
		});
		this.link.send({ t: 'ask-page', reqId, path });
		const m = (await answer) as Extract<ClientMessage, { t: 'page' }> | null;
		if (!m?.page) this.notice(NOT_A_PAGE_YET);
		return m?.page ?? null;
	}

	#noteViews(): MarkdownView[] {
		return this.app.workspace
			.getLeavesOfType('markdown')
			.map((leaf) => leaf.view)
			.filter((view): view is MarkdownView => view instanceof MarkdownView);
	}

	#shareActiveNote(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view) void this.#sharing.refresh([view]);
	}

	#askSharing(path: string): Promise<{ label: string | null; public?: boolean } | undefined> {
		const reqId = `${this.session}.${this.#nextId++}`;
		return new Promise((resolve) => {
			const timer = timers.setTimeout(() => {
				this.#asks.delete(reqId);
				resolve(undefined);
			}, 5_000);
			this.#asks.set(reqId, (m) => {
				timers.clearTimeout(timer);
				const answer = m as Extract<ClientMessage, { t: 'sharing' }>;
				resolve({ label: answer.label, public: answer.public === true });
			});
			this.link.send({ t: 'ask-sharing', reqId, path });
		});
	}

	openUrl(url: string): void {
		window.open(url);
	}

	async copy(text: string): Promise<void> {
		await navigator.clipboard.writeText(text);
	}

	async share(path: string): Promise<void> {
		const page = await this.pageOf(path);
		if (page) this.openUrl(`${page.link}?panel=share`);
	}

	async copyLink(path: string): Promise<void> {
		const page = await this.pageOf(path);
		if (!page) return;
		await this.copy(page.link);
		this.notice('Copied the Compound link');
	}

	async copyId(path: string): Promise<void> {
		const page = await this.pageOf(path);
		if (!page) return;
		await this.copy(page.id);
		this.notice('Copied the Compound page ID');
	}

	async openInBrowser(path: string): Promise<void> {
		const page = await this.pageOf(path);
		if (page) this.openUrl(page.link);
	}

	async versionHistory(path: string): Promise<void> {
		const page = await this.pageOf(path);
		if (page) this.openUrl(`${page.link}?panel=history`);
	}

	#pageLists(): CompoundPages[] {
		return this.app.workspace
			.getLeavesOfType(PAGES_VIEW)
			.map((leaf) => leaf.view)
			.filter((view): view is CompoundPages => view instanceof CompoundPages);
	}

	/** Compound sends the list only while it is open somewhere. */
	pagesShown(): void {
		if (!this.link.ready || !this.#features.has('pages')) return;
		const isShown = this.#pageLists().length > 0;
		if (isShown === this.#pagesAsked) return;
		this.#pagesAsked = isShown;
		this.link.send({ t: 'show-pages', on: isShown });
	}

	pagesProblem(): string | null {
		const problem = this.problem();
		if (problem) return problem;
		if (!this.link.ready || this.#features.has('pages')) return null;
		return 'Update the Compound app on this Mac to see your pages here.';
	}

	pagesLine(): string | null {
		return connectionLine(this) ?? this.pagesProblem();
	}

	/** New names Compound doesn't have yet are kept, so they are there when Obsidian opens again. */
	#keepRenamed(): void {
		const { renamed } = this.pageTree;
		const kept = JSON.stringify(renamed);
		if (this.#renamedKept === null || kept === this.#renamedKept) return;
		this.#renamedKept = kept;
		this.app.saveLocalStorage(PAGES_RENAMED, renamed.length ? renamed : null);
	}

	/**
	 * Null when Compound's sync can't be asked, and `noAnswer` when it was asked but didn't answer in a
	 * minute, or went away first. It may have done it all the same.
	 */
	#request<T>(message: (reqId: string) => PluginMessage, noAnswer: T): Promise<T | null> {
		if (!this.link.ready || !this.#features.has('pages')) return Promise.resolve(null);
		const reqId = `${this.session}.${this.#nextId++}`;
		return new Promise((resolve) => {
			const end = (answer: T) => {
				timers.clearTimeout(timer);
				this.#unanswered.delete(giveUp);
				this.#asks.delete(reqId);
				resolve(answer);
			};
			const giveUp = () => end(noAnswer);
			const timer = timers.setTimeout(giveUp, 60_000);
			this.#unanswered.add(giveUp);
			this.#asks.set(reqId, (m) => end(m as T));
			this.link.send(message(reqId));
		});
	}

	movePages(pages: string[], parent: string, yes?: MoveYes): Promise<PluginMoved | null> {
		return this.#request(
			(reqId) => ({
				...{ t: 'move-pages', reqId, pages, parent },
				...(yes ? { yes } : {})
			}),
			{ isMoved: false, text: NO_ANSWER }
		);
	}

	deletePages(pages: string[], inside: string[]): Promise<PluginDeleted | null> {
		return this.#request((reqId) => ({ t: 'delete-pages', reqId, pages, inside }), {
			isDeleted: false,
			text: NO_ANSWER
		});
	}

	/** Pages dragged from the list into a note become links, where they are dropped. */
	#dropLinks(event: DragEvent, editor: Editor, into: TFile | null): void {
		const dragged = event.dataTransfer?.getData(DRAGGED);
		if (!dragged || event.defaultPrevented) return;
		event.preventDefault();
		const links = (JSON.parse(dragged) as string[]).flatMap((path) => {
			const file = itemAt(this.app.vault, path);
			if (!(file instanceof TFile)) return [];
			return this.app.fileManager.generateMarkdownLink(file, into?.path ?? '');
		});
		if (!links.length) return;
		const text = links.join('\n');
		const box = (event.target as Element | null)?.closest<HTMLElement>('.cm-editor');
		const view = box ? EditorView.findFromDOM(box) : null;
		const at = view?.posAtCoords({ x: event.clientX, y: event.clientY });
		if (!view || typeof at !== 'number') editor.replaceSelection(text);
		else {
			view.dispatch({
				changes: { from: at, insert: text },
				selection: { anchor: at + text.length },
				userEvent: 'input.drop'
			});
		}
		editor.focus();
	}

	deviceName(): string {
		if (!Platform.isMobileApp) return 'Mac';
		if (Platform.isIosApp) return Platform.isTablet ? 'iPad' : 'iPhone';
		return Platform.isTablet ? 'tablet' : 'phone';
	}

	openCompound(): void {
		if (this.site) this.openUrl(this.site);
	}

	/** The list opens by itself once. After that, what the person keeps open is theirs to choose. */
	async #showPagesFirstTime(): Promise<void> {
		if (!this.#features.has('pages') || this.app.loadLocalStorage(PAGES_SEEN)) return;
		if (Platform.isPhone) return this.#showPagesInDrawer();
		this.app.saveLocalStorage(PAGES_SEEN, true);
		// The person may be typing.
		await this.showPages({ isActive: false });
	}

	/** On a phone the list would cover the note, so it shows when the person first opens the drawer. */
	async #showPagesInDrawer(): Promise<void> {
		if (this.#isDrawerWatched) return;
		this.#isDrawerWatched = true;
		await this.showPages({ isActive: false, isRevealed: false });
		const { workspace } = this.app;
		const [leaf] = workspace.getLeavesOfType(PAGES_VIEW);
		if (!leaf || this.#unloaded) return;
		const first = this.#drawerLeaf();
		const drawer = new MutationObserver(() => {
			if (workspace.leftSplit.collapsed) return;
			drawer.disconnect();
			this.app.saveLocalStorage(PAGES_SEEN, true);
			// Another list was asked for when the drawer opens with one that wasn't there before.
			if (this.#drawerLeaf() === first) void workspace.revealLeaf(leaf);
		});
		drawer.observe(workspace.containerEl, { attributeFilter: ['class'] });
		this.register(() => drawer.disconnect());
	}

	/** The list that shows in the left drawer. On a phone Obsidian lists no others there. */
	#drawerLeaf(): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.getRoot() === this.app.workspace.leftSplit) found = leaf;
		});
		return found;
	}

	async showPages({ isActive = true, isRevealed = true } = {}): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(PAGES_VIEW)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getLeftLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: PAGES_VIEW, active: isActive });
		}
		if (isRevealed) await workspace.revealLeaf(leaf);
	}

	async showPanel(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(PANEL_VIEW)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false) ?? workspace.getRightLeaf(true);
			if (!leaf) return;
			await leaf.setViewState({ type: PANEL_VIEW, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	async handleLink(params: Record<string, string>): Promise<void> {
		if (params.code !== undefined) {
			await this.#phone?.app.linked(params);
			await this.#phone?.showWelcome();
			return;
		}
		if (params.show === 'panel') await this.showPanel();
	}

	status(): PluginStatus | null {
		return this.link?.ready ? this.#status : null;
	}

	problem(): string | null {
		const phone = this.#phone?.app;
		const state = phone?.problem();
		if (phone && state) return phoneStateWords(state, phone.kind);
		return this.link?.problem ?? null;
	}

	stateWords(state: PluginStatus['state']): string | null {
		const phone = this.#phone?.app;
		if (!phone) return null;
		const said = state === 'offline' ? 'unavailable' : state;
		const now = said === 'synced' || said === 'unavailable' ? phone.phoneState() : said;
		return phoneStateWords(now, phone.kind);
	}

	retryLabel(): string | null {
		const phone = this.#phone?.app;
		if (!phone) {
			if (this.link instanceof NoLink) return null;
			return this.link.noMacApp ? 'Open compound.doubling.io' : 'Try again';
		}
		if (phone.needsWelcome()) return 'Open Compound';
		switch (phone.phoneState()) {
			case 'paused':
				return settingsWords.turnOn;
			case 'unavailable':
				return 'Try again';
			default:
				return null;
		}
	}

	async answer(notice: number, choice: NoticeChoice, quiet = false): Promise<string | null> {
		const reqId = `${this.session}.${this.#nextId++}`;
		const done = new Promise<unknown>((resolve) => {
			this.#asks.set(reqId, resolve);
			timers.setTimeout(() => {
				this.#asks.delete(reqId);
				resolve(null);
			}, 60_000);
		});
		this.link.send({ t: 'answer', reqId, notice, choice });
		const m = (await done) as Extract<ClientMessage, { t: 'answered' }> | null;
		if (!(m?.quiet || quiet)) {
			this.notice(
				m?.text ?? "Compound didn't answer in time. Look at the panel again in a moment."
			);
		}
		return m?.text ?? null;
	}

	retry(): void {
		if (this.link.noMacApp) {
			this.openUrl(`${macAppSite}/sign-in`);
			return;
		}
		const phone = this.#phone;
		if (phone) {
			if (phone.app.needsWelcome()) void phone.showWelcome();
			else if (phone.app.paused()) void phone.app.setPaused(false);
			else phone.app.syncNow();
		}
		this.link.retry();
		this.#drawStatus();
	}

	#phoneEdited(pane: EditorPane, update: ViewUpdate): void {
		const path = pane.shows()?.path;
		if (!path) return;
		const typed = update.transactions.some(
			(tr) => tr.docChanged && tr.annotation(fromClient) !== true && !tr.isUserEvent('set')
		);
		if (typed) this.#phone?.app.sync?.editors.edited(path);
	}

	#phoneNotesOpen(): void {
		const sync = this.#phone?.app.sync;
		if (!sync) return;
		const open = new Set(
			[...this.panes].map((pane) => pane.shows()?.path).filter((path): path is string => !!path)
		);
		for (const path of this.#phoneOpen) if (!open.has(path)) sync.editors.closed(path);
		this.#phoneOpen = open;
	}

	#drawStatus(): void {
		const status = this.status();
		const words = statusBarWords(!this.link?.problem, status, STATUS_WORDS);
		if (this.#statusEl) {
			this.#statusEl.textContent = `Compound · ${words}`;
			this.#statusEl.setAttribute('aria-label', 'Show the Compound panel');
		}
		const questions = questionsIn(status);
		if (this.#ribbonEl) {
			const said = sideIconWords(status, this.#phone?.app ?? null);
			this.#ribbonEl.setAttribute('aria-label', said ? `Compound · ${said}` : 'Compound');
			showBadge(this.#ribbonEl, questions);
		}
		for (const leaf of this.app.workspace.getLeavesOfType(PANEL_VIEW)) {
			if (leaf.view instanceof CompoundPanel) leaf.view.render();
		}
		for (const view of this.#pageLists()) view.refresh();
	}

	send(m: PluginMessage): void {
		this.link.send(m);
	}
}
