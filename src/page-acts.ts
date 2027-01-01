// What the person can do to pages in Compound's list: add, rename, move and delete them.
import type { MoveYes, PluginDeleted, PluginMoved } from '@compound/client-contract/plugin';
import { nameKey } from '@compound/text/safe-paths';
import {
	FuzzySuggestModal,
	Modal,
	normalizePath,
	Setting,
	TFile,
	TFolder,
	type App,
	type TAbstractFile,
	type Vault
} from 'obsidian';
import type { PageTree } from './page-tree.ts';

export interface ActsHost {
	readonly app: App;
	readonly pageTree: PageTree;
	notice(text: string): void;
	deviceName(): string;
	/** What is wrong, in words, when Compound can't be asked. */
	pagesProblem(): string | null;
	/** Null when Compound couldn't be asked. */
	movePages(pages: string[], parent: string, yes?: MoveYes): Promise<PluginMoved | null>;
	deletePages(pages: string[], inside: string[]): Promise<PluginDeleted | null>;
}

export const NO_ANSWER = "Compound didn't answer in time. Try again in a moment.";

const MOVE_REFUSED = "Compound didn't accept the move.";

export const notHereYet = (title: string, device: string) =>
	`“${title || 'Untitled'}” isn't on this ${device} yet. Try again in a moment.`;

export const NOT_A_PAGE_YET = "This file isn't a page in Compound yet.";

/** The file or folder at a path, also when its name has other capitals than Compound's. */
export function itemAt(vault: Vault, path: string): TAbstractFile | null {
	const exact = vault.getAbstractFileByPath(path);
	if (exact) return exact;
	let at: TAbstractFile | undefined = vault.getRoot();
	for (const name of path.split('/')) {
		if (!(at instanceof TFolder)) return null;
		at = at.children.find((child) => nameKey(child.name) === nameKey(name));
	}
	return at ?? null;
}

/** Why a page can't have this name, as it is also the name of a file. */
export function nameProblem(name: string): string | null {
	if (/[\\/:]/.test(name)) return 'A name can’t contain \\, / or :';
	if (name.startsWith('.')) return 'A name can’t start with a full stop.';
	return null;
}

const pagesCount = (count: number) => (count === 1 ? '1 page' : `${count} pages`);

export function deleteWords(
	titles: readonly string[],
	inside: number
): { title: string; body: string } {
	const one = titles.length === 1;
	const them = one && !inside ? 'it' : 'them';
	const also = inside
		? `The ${inside === 1 ? 'page' : pagesCount(inside)} inside ${one ? 'it' : 'them'} ${inside === 1 ? 'is' : 'are'} deleted too. `
		: '';
	return {
		title: one ? `Delete “${titles[0]}”?` : `Delete ${pagesCount(titles.length)}?`,
		body: `${also}You can restore ${them} from Trash on the Compound website for 30 days.`
	};
}

interface QuestionWords {
	title: string;
	body: string;
	no: string;
	yes: string;
	isWarning: boolean;
}

class Question extends Modal {
	readonly #words: QuestionWords;
	readonly #answer: (yes: boolean) => void;
	#isYes = false;

	constructor(app: App, words: QuestionWords, answer: (yes: boolean) => void) {
		super(app);
		this.#words = words;
		this.#answer = answer;
	}

	override onOpen(): void {
		const { title, body, no, yes, isWarning } = this.#words;
		this.setTitle(title);
		this.contentEl.createEl('p', { text: body });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText(no).onClick(() => this.close()))
			.addButton((button) => {
				button.setButtonText(yes).onClick(() => {
					this.#isYes = true;
					this.close();
				});
				if (isWarning) button.setWarning();
				else button.setCta();
			});
	}

	/** Closing it in any other way is a no. */
	override onClose(): void {
		this.contentEl.replaceChildren();
		this.#answer(this.#isYes);
	}
}

type Place = { id: string; path: string };

class PlacePicker extends FuzzySuggestModal<Place> {
	readonly #places: Place[];
	readonly #choose: (id: string) => void;

	constructor(app: App, places: Place[], choose: (id: string) => void) {
		super(app);
		this.#places = places;
		this.#choose = choose;
		this.setPlaceholder('Move to…');
	}

	getItems(): Place[] {
		return this.#places;
	}

	getItemText(place: Place): string {
		return place.path;
	}

	onChooseItem(place: Place): void {
		this.#choose(place.id);
	}
}

export class PageActs {
	readonly #host: ActsHost;
	/** One at a time, so pressing again while a page is being made doesn't make two. */
	#isAdding = false;
	/** Moves and deletes, each after the one before. */
	#last: Promise<void> = Promise.resolve();

	constructor(host: ActsHost) {
		this.#host = host;
	}

	async #try(act: () => Promise<void>): Promise<void> {
		try {
			await act();
		} catch (error) {
			console.error(error);
			this.#host.notice("Couldn't do that. Try again.");
		}
	}

	#next(act: () => Promise<void>): Promise<void> {
		this.#last = this.#last.then(() => this.#try(act));
		return this.#last;
	}

	#sayWhy(text: string | undefined): void {
		this.#host.notice(text ?? this.#host.pagesProblem() ?? NO_ANSWER);
	}

	#ask(words: QuestionWords): Promise<boolean> {
		return new Promise((resolve) => new Question(this.#host.app, words, resolve).open());
	}

	/** An empty note under a page, opened with its name ready to type over. */
	async addPage(parent: string): Promise<void> {
		if (this.#isAdding) return;
		this.#isAdding = true;
		await this.#try(async () => {
			const { vault, workspace } = this.#host.app;
			const row = this.#host.pageTree.row(parent);
			const folder = row?.folder ?? row?.file?.replace(/\.md$/, '');
			if (!folder || !this.#host.pageTree.canHold(parent)) return;
			let name = 'Untitled';
			for (let at = 2; this.#isTaken(`${folder}/${name}`); at++) name = `Untitled ${at}`;
			const make = async () => {
				// This fails when the folder is there already.
				await vault.createFolder(folder).catch(() => undefined);
				return vault.create(`${folder}/${name}.md`, '');
			};
			// Compound's sync takes empty folders away, which can happen between the two steps.
			const file = await make().catch(make);
			await workspace.getLeaf(false).openFile(file, { active: true, eState: { rename: 'all' } });
		});
		this.#isAdding = false;
	}

	/** Whether a note or a folder has this path, as a page's two share its name. */
	#isTaken(path: string): boolean {
		const { vault } = this.#host.app;
		return Boolean(vault.getAbstractFileByPath(`${path}.md`) ?? vault.getAbstractFileByPath(path));
	}

	/** Renames through Obsidian, which changes the links to it. Says whether it has the new name. */
	async rename(id: string, typed: string): Promise<boolean> {
		const { app, pageTree } = this.#host;
		const row = pageTree.row(id);
		let name = typed.trim() && normalizePath(typed.trim());
		if (!row || !name || !pageTree.canChange(id)) return false;
		// The name of an attached file has its ending, and without it the file opens in nothing.
		const ending = row.kind === 'file' ? (/.(\.[^./]+)$/.exec(row.title)?.[1] ?? '') : '';
		if (!name.toLowerCase().endsWith(ending.toLowerCase())) name += ending;
		if (name === row.title) return false;
		const isSameName = nameKey(name) === nameKey(row.title);
		const problem = isSameName
			? 'To change only the capitals in a name, rename the page on the Compound website.'
			: nameProblem(name);
		if (problem) {
			this.#host.notice(problem);
			return false;
		}
		const path = row.file ?? row.folder;
		const file = path === null ? null : itemAt(app.vault, path);
		if (!file) {
			this.#host.notice(notHereYet(row.title, this.#host.deviceName()));
			return false;
		}
		const parent = file.path.slice(0, file.path.length - file.name.length);
		const isNote = file instanceof TFile && row.kind !== 'file';
		const to = `${parent}${name}${isNote ? `.${file.extension}` : ''}`;
		const other = app.vault.getAbstractFileByPath(to);
		if (other && other !== file) {
			this.#host.notice(`There is already a “${name}” here.`);
			return false;
		}
		try {
			if (to !== file.path) await app.fileManager.renameFile(file, to);
			return true;
		} catch (error) {
			console.error(error);
			this.#host.notice(`“${row.title}” couldn't be renamed.`);
			return false;
		}
	}

	/** Moves pages under another one. When that changes who can open them, nothing moves before a yes. */
	move(ids: readonly string[], parent: string): Promise<void> {
		return this.#next(async () => {
			const { pageTree } = this.#host;
			if (!ids.length || !ids.every((id) => pageTree.canChange(id))) return;
			// The place can go away, or stop taking pages, between choosing it and now.
			if (!pageTree.canHold(parent, ids)) return this.#sayWhy(MOVE_REFUSED);
			let done = await this.#host.movePages([...ids], parent);
			// Compound asks again when other people are affected than the ones in the last question.
			while (done?.ask) {
				const isYes = await this.#ask({
					title: done.title ?? 'Move to another place?',
					body: done.text,
					no: "Don't move",
					yes: 'Move',
					isWarning: false
				});
				if (!isYes) return;
				done = await this.#host.movePages([...ids], parent, done.ask);
			}
			if (!done?.isMoved) this.#sayWhy(done?.text);
		});
	}

	chooseMove(ids: readonly string[]): void {
		const places = this.#host.pageTree.placesFor(ids);
		if (!places.length) {
			this.#host.notice(
				ids.length === 1
					? 'There is no other place this can move to.'
					: 'There is no other place these can move to.'
			);
			return;
		}
		new PlacePicker(this.#host.app, places, (parent) => void this.move(ids, parent)).open();
	}

	delete(ids: readonly string[]): Promise<void> {
		return this.#next(async () => {
			const { pageTree } = this.#host;
			const rows = ids.flatMap((id) => pageTree.row(id) ?? []);
			if (!rows.length || !rows.every((row) => pageTree.canChange(row.id))) return;
			const inside = pageTree.inside(ids);
			const words = deleteWords(
				rows.map((row) => row.title || 'Untitled'),
				inside.length
			);
			const isYes = await this.#ask({ ...words, no: 'Cancel', yes: 'Delete', isWarning: true });
			if (!isYes) return;
			const picked = rows.map((row) => row.id);
			const done = await this.#host.deletePages(picked, inside);
			if (!done?.isDeleted) this.#sayWhy(done?.text);
		});
	}
}
