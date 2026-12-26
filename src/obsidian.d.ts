// Obsidian's API as this plugin uses it. The `obsidian` types package would bring a second, older copy of CodeMirror.
declare module 'obsidian' {
	import type { Extension, StateField } from '@codemirror/state';

	export const apiVersion: string;

	export function requireApiVersion(version: string): boolean;

	export const Platform: {
		isDesktopApp: boolean;
		/** The layout for phones and tablets, also when a Mac tries it out. */
		isMobile: boolean;
		isMobileApp: boolean;
		isIosApp: boolean;
		isAndroidApp: boolean;
		isPhone: boolean;
		isTablet: boolean;
		isMacOS: boolean;
		isWin: boolean;
		isLinux: boolean;
	};

	export interface EventRef {
		readonly eventRef?: true;
	}

	export class Events {
		on(name: string, callback: (...data: unknown[]) => unknown): EventRef;
		offref(ref: EventRef): void;
		trigger(name: string, ...data: unknown[]): void;
	}

	export interface PluginManifest {
		id: string;
		name: string;
		version: string;
	}

	export type Modifier = 'Mod' | 'Ctrl' | 'Meta' | 'Shift' | 'Alt';

	export interface Hotkey {
		modifiers: Modifier[];
		key: string;
	}

	export interface Command {
		id: string;
		name: string;
		icon?: string;
		hotkeys?: Hotkey[];
		callback?: () => unknown;
		checkCallback?: (checking: boolean) => boolean | void;
	}

	export abstract class TAbstractFile {
		vault: Vault;
		path: string;
		name: string;
		parent: TFolder | null;
	}

	export interface FileStats {
		ctime: number;
		mtime: number;
		size: number;
	}

	export class TFile extends TAbstractFile {
		stat: FileStats;
		basename: string;
		extension: string;
	}

	export class TFolder extends TAbstractFile {
		children: TAbstractFile[];
	}

	export interface DataAdapter {
		getBasePath?(): string;
		exists?(path: string): Promise<boolean>;
		mkdir(path: string): Promise<void>;
	}

	export interface MobileAdapter extends DataAdapter {
		basePath?: string;
		exists(path: string): Promise<boolean>;
		stat(path: string): Promise<{ type: 'file' | 'folder'; mtime: number; size: number } | null>;
		list(path: string): Promise<{ files: string[]; folders: string[] }>;
		read(path: string): Promise<string>;
		readBinary(path: string): Promise<ArrayBuffer>;
		write(path: string, data: string): Promise<void>;
		writeBinary(path: string, data: ArrayBuffer): Promise<void>;
		append(path: string, data: string): Promise<void>;
		rename(from: string, to: string): Promise<void>;
		remove(path: string): Promise<void>;
		rmdir(path: string, recursive: boolean): Promise<void>;
		mkdir(path: string): Promise<void>;
		trashLocal(path: string): Promise<void>;
	}

	export interface RequestUrlParam {
		url: string;
		method?: string;
		contentType?: string;
		body?: string | ArrayBuffer;
		headers?: Record<string, string>;
		throw?: boolean;
	}

	export interface RequestUrlResponse {
		status: number;
		headers: Record<string, string>;
		arrayBuffer: ArrayBuffer;
		text: string;
	}

	export function requestUrl(request: RequestUrlParam): Promise<RequestUrlResponse>;

	export interface SecretStorage {
		getSecret(id: string): string | null;
		setSecret(id: string, secret: string): void;
	}

	export class Vault extends Events {
		adapter: DataAdapter;
		configDir: string;
		getAbstractFileByPath(path: string): TAbstractFile | null;
		getRoot(): TFolder;
		createFolder(path: string): Promise<TFolder>;
		create(path: string, data: string): Promise<TFile>;
		on(name: 'rename', callback: (file: TAbstractFile, oldPath: string) => unknown): EventRef;
		on(name: 'delete' | 'modify' | 'create', callback: (file: TAbstractFile) => unknown): EventRef;
	}

	export class FileManager {
		renameFile(file: TAbstractFile, newPath: string): Promise<void>;
		generateMarkdownLink(file: TFile, sourcePath: string): string;
	}

	export class Editor {
		getValue(): string;
		focus(): void;
		replaceSelection(replacement: string): void;
	}

	export interface MarkdownFileInfo {
		app: App;
		file: TFile | null;
		editor?: Editor;
	}

	export const editorInfoField: StateField<MarkdownFileInfo>;

	export class Component {
		load(): void;
		onload(): Promise<void> | void;
		unload(): void;
		onunload(): void;
		register(cb: () => unknown): void;
		registerEvent(ref: EventRef): void;
		registerDomEvent<K extends keyof DocumentEventMap>(
			el: Document,
			type: K,
			callback: (this: HTMLElement, ev: DocumentEventMap[K]) => unknown,
			options?: boolean | AddEventListenerOptions
		): void;
		registerDomEvent<K extends keyof HTMLElementEventMap>(
			el: HTMLElement,
			type: K,
			callback: (this: HTMLElement, ev: HTMLElementEventMap[K]) => unknown,
			options?: boolean | AddEventListenerOptions
		): void;
		registerInterval(id: number): number;
	}

	export abstract class View extends Component {
		app: App;
		leaf: WorkspaceLeaf;
		containerEl: HTMLElement;
		constructor(leaf: WorkspaceLeaf);
		abstract getViewType(): string;
		abstract getDisplayText(): string;
		getIcon(): string;
		onOpen(): Promise<void>;
		onClose(): Promise<void>;
		onResize(): void;
	}

	export abstract class ItemView extends View {
		contentEl: HTMLElement;
		addAction(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement;
	}

	export abstract class FileView extends ItemView {
		file: TFile | null;
	}

	export class MarkdownView extends FileView {
		editor: Editor;
		getViewType(): string;
		getDisplayText(): string;
		getMode(): 'source' | 'preview';
		save(): Promise<void>;
		requestSave(): void;
	}

	export interface OpenViewState {
		active?: boolean;
		eState?: Record<string, unknown>;
	}

	export class WorkspaceItem {
		getRoot(): WorkspaceItem;
	}

	/** The left or right side: a sidebar on a computer, a drawer on a phone. */
	export class WorkspaceSide extends WorkspaceItem {
		collapsed: boolean;
	}

	export class WorkspaceLeaf extends WorkspaceItem {
		view: View;
		setViewState(state: { type: string; active?: boolean }): Promise<void>;
		openFile(file: TFile, state?: OpenViewState): Promise<void>;
		detach(): void;
	}

	export class Modal {
		app: App;
		containerEl: HTMLElement;
		titleEl: HTMLElement;
		contentEl: HTMLElement;
		constructor(app: App);
		open(): void;
		close(): void;
		onOpen(): void;
		onClose(): void;
		setTitle(title: string): this;
	}

	export interface Instruction {
		command: string;
		purpose: string;
	}

	export abstract class FuzzySuggestModal<T> extends Modal {
		setPlaceholder(placeholder: string): void;
		setInstructions(instructions: Instruction[]): void;
		abstract getItems(): T[];
		abstract getItemText(item: T): string;
		abstract onChooseItem(item: T, evt: MouseEvent | KeyboardEvent): void;
	}

	export class ButtonComponent {
		buttonEl: HTMLButtonElement;
		setButtonText(name: string): this;
		setCta(): this;
		setWarning(): this;
		setDisabled(disabled: boolean): this;
		onClick(callback: (evt: MouseEvent) => unknown): this;
	}

	export class ToggleComponent {
		setValue(on: boolean): this;
		setDisabled(disabled: boolean): this;
		onChange(callback: (on: boolean) => unknown): this;
	}

	export class Setting {
		settingEl: HTMLElement;
		constructor(containerEl: HTMLElement);
		setName(name: string | DocumentFragment): this;
		setDesc(desc: string | DocumentFragment): this;
		setHeading(): this;
		addButton(cb: (button: ButtonComponent) => unknown): this;
		addToggle(cb: (toggle: ToggleComponent) => unknown): this;
	}

	export interface SettingDefinition {
		name: string;
		desc?: string | DocumentFragment;
		visible?: boolean | (() => boolean);
		render?: (setting: Setting) => void | (() => void);
	}

	export abstract class PluginSettingTab {
		app: App;
		containerEl: HTMLElement;
		constructor(app: App, plugin: Plugin);
		abstract display(): void;
		hide(): void;
		getSettingDefinitions?(): SettingDefinition[];
		update(): void;
	}

	export interface WorkspaceWindow {
		doc: Document;
		win: Window;
	}

	export class Workspace extends Events {
		layoutReady: boolean;
		containerEl: HTMLElement;
		leftSplit: WorkspaceSide;
		activeEditor: MarkdownFileInfo | null;
		getActiveFile(): TFile | null;
		getActiveViewOfType<T extends View>(type: abstract new (...args: never[]) => T): T | null;
		getLeavesOfType(type: string): WorkspaceLeaf[];
		iterateAllLeaves(callback: (leaf: WorkspaceLeaf) => unknown): void;
		getRightLeaf(split: boolean): WorkspaceLeaf | null;
		getLeftLeaf(split: boolean): WorkspaceLeaf | null;
		getLeaf(newLeaf?: PaneType | boolean): WorkspaceLeaf;
		revealLeaf(leaf: WorkspaceLeaf): Promise<void>;
		setActiveLeaf(leaf: WorkspaceLeaf, params?: { focus?: boolean }): void;
		detachLeavesOfType(type: string): void;
		onLayoutReady(callback: () => unknown): void;
		on(
			name: 'file-menu',
			callback: (menu: Menu, file: TAbstractFile, source: string) => unknown
		): EventRef;
		on(
			name: 'editor-menu',
			callback: (menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo) => unknown
		): EventRef;
		on(
			name: 'editor-drop',
			callback: (evt: DragEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo) => unknown
		): EventRef;
		on(name: 'window-open', callback: (win: WorkspaceWindow, window: Window) => unknown): EventRef;
		on(name: 'layout-change' | 'file-open', callback: () => unknown): EventRef;
		on(name: 'active-leaf-change', callback: (leaf: WorkspaceLeaf | null) => unknown): EventRef;
	}

	export type PaneType = 'tab' | 'split' | 'window';

	export class Keymap {
		static isModEvent(event?: UserEvent | null): PaneType | boolean;
		pushScope(scope: Scope): void;
		popScope(scope: Scope): void;
	}

	/** Keys that count before Obsidian's own shortcuts, while it is pushed. */
	export class Scope {
		constructor(parent?: Scope);
		/** Returning false also stops what the browser does with the key. */
		register(
			modifiers: ('Mod' | 'Ctrl' | 'Meta' | 'Shift' | 'Alt')[] | null,
			key: string | null,
			func: (evt: KeyboardEvent) => false | void
		): unknown;
	}

	export type UserEvent = MouseEvent | KeyboardEvent | TouchEvent | PointerEvent;

	export class App {
		keymap: Keymap;
		scope: Scope;
		loadLocalStorage(key: string): unknown;
		saveLocalStorage(key: string, data: unknown): void;
		workspace: Workspace;
		vault: Vault;
		fileManager: FileManager;
		secretStorage: SecretStorage;
	}

	export class MenuItem {
		setTitle(title: string): this;
		setIcon(icon: string | null): this;
		setSection(section: string): this;
		setChecked(checked: boolean | null): this;
		onClick(callback: (evt: MouseEvent | KeyboardEvent) => unknown): this;
	}

	export class Menu {
		addItem(callback: (item: MenuItem) => unknown): this;
		addSeparator(): this;
		showAtPosition(position: { x: number; y: number }, doc?: Document): this;
		showAtMouseEvent(evt: MouseEvent): this;
		onHide(callback: () => unknown): void;
	}

	export class Notice {
		constructor(message: string | DocumentFragment, duration?: number);
		noticeEl: HTMLElement;
		hide(): void;
	}

	/** Shows words beside an element while the pointer is over it. It sets the element's `aria-label`. */
	export function setTooltip(
		el: HTMLElement,
		tooltip: string,
		options?: { placement?: 'bottom' | 'right' | 'left' | 'top' }
	): void;

	/** Writes a path the way Obsidian writes them, such as with ordinary spaces. */
	export function normalizePath(path: string): string;

	export function setIcon(parent: HTMLElement, iconId: string): void;

	export interface MarkdownPostProcessorContext {
		sourcePath: string;
		frontmatter: Record<string, unknown> | null | undefined;
	}

	export abstract class Plugin extends Component {
		app: App;
		manifest: PluginManifest;
		loadData(): Promise<unknown>;
		addCommand(command: Command): Command;
		addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement;
		addStatusBarItem(): HTMLElement;
		addSettingTab(tab: PluginSettingTab): void;
		saveData(data: unknown): Promise<void>;
		onExternalSettingsChange?(): unknown;
		registerView(type: string, viewCreator: (leaf: WorkspaceLeaf) => View): void;
		registerEditorExtension(extension: Extension): void;
		registerObsidianProtocolHandler(
			action: string,
			handler: (params: Record<string, string>) => unknown
		): void;
		registerMarkdownPostProcessor(
			postProcessor: (element: HTMLElement, context: MarkdownPostProcessorContext) => void
		): unknown;
	}
}

declare const activeDocument: Document;

interface DomElementInfo {
	cls?: string | string[];
	text?: string;
	attr?: Record<string, string | number | boolean | null>;
}

declare function createEl<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	o?: DomElementInfo | string
): HTMLElementTagNameMap[K];
declare function createDiv(o?: DomElementInfo | string): HTMLDivElement;
declare function createSpan(o?: DomElementInfo | string): HTMLSpanElement;

interface HTMLElement {
	setCssProps(props: Record<string, string>): void;
}

interface Node {
	createEl<K extends keyof HTMLElementTagNameMap>(
		tag: K,
		o?: DomElementInfo | string
	): HTMLElementTagNameMap[K];
	createDiv(o?: DomElementInfo | string): HTMLDivElement;
	createSpan(o?: DomElementInfo | string): HTMLSpanElement;
}
