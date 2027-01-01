import { setIcon } from 'obsidian';
import type { ListedItem } from '@compound/client-contract/plugin';

/** Which button of a question this is: an answer, or the one for the rest of the list. */
export const BUTTON = 'data-button';

/** How many are shown before the button for the rest. */
const SHOWN = 6;

const KINDS = {
	folder: { icon: 'folder', label: 'Folder' },
	page: { icon: 'file-text', label: 'Page' },
	file: { icon: 'file', label: 'File' }
} as const;

const PICTURE = /\.(?:avif|bmp|gif|heic|jpe?g|png|svg|webp)$/i;

/** A small square with an icon, as the website has beside a name. */
export function tileIn(parent: HTMLElement, icon: string, label?: string): HTMLElement {
	const tile = parent.createSpan({
		cls: 'compound-tile',
		attr: label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' }
	});
	setIcon(tile, icon);
	return tile;
}

function itemIn(list: HTMLElement, { kind, name, has, place, kept }: ListedItem): void {
	const row = list.createEl('li', { cls: kind ? 'compound-row' : 'compound-row is-rest' });
	if (kind) {
		const { icon, label } = KINDS[kind];
		tileIn(row, kind === 'file' && PICTURE.test(name) ? 'image' : icon, label);
	}
	const words = row.createDiv({ cls: 'compound-row-words' });
	const first = words.createDiv({ cls: 'compound-row-first' });
	first.createDiv({ cls: 'compound-row-name', text: name });
	if (has) first.createDiv({ cls: 'compound-row-about', text: has });
	if (place) {
		const where = words.createDiv({ cls: 'compound-row-about' });
		// A long path goes on to the next line after a slash.
		for (const [at, folder] of place.split('/').entries()) {
			if (at > 0) {
				where.append('/');
				where.createEl('wbr');
			}
			where.append(folder);
		}
	}
	if (kept) words.createDiv({ cls: 'compound-row-about', text: kept });
}

/**
 * What a question is about, a row each, with a button for the rest of a long list. `onOpen` is told
 * when the person opens or closes it.
 */
export function listIn(
	parent: HTMLElement,
	items: readonly ListedItem[],
	isOpen = false,
	onOpen?: (isOpen: boolean) => void
): void {
	if (items.length === 0) return;
	const list = parent.createEl('ul', { cls: 'compound-list' });
	const rest = items.filter(({ kind }) => kind).length - SHOWN;
	// A button for only one more would take as much room as the row.
	if (rest <= 1) {
		for (const item of items) itemIn(list, item);
		return;
	}
	const more = parent.createEl('button', {
		cls: 'compound-list-more',
		attr: { [BUTTON]: 'rest' }
	});
	let open = isOpen;
	const show = () => {
		list.replaceChildren();
		for (const item of open ? items : items.slice(0, SHOWN)) itemIn(list, item);
		more.textContent = open ? 'Show fewer' : `Show ${rest.toLocaleString('en-US')} more`;
		more.setAttribute('aria-expanded', String(open));
	};
	more.addEventListener('click', () => {
		open = !open;
		show();
		onOpen?.(open);
	});
	show();
}
