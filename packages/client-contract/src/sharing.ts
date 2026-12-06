import type { PageSharing, SharingName } from './api.ts';

function inSentence(name: SharingName): string {
	if (name.kind === 'person') return name.name === 'Someone' ? 'someone' : name.name;
	if (name.kind === 'everyone') return name.name.charAt(0).toLowerCase() + name.name.slice(1);
	if (name.hidden) {
		return name.name.endsWith(' owners')
			? 'the owners of a private teamspace'
			: 'a private teamspace';
	}
	return `the ${name.name}`;
}

function listOf(sharing: PageSharing): string {
	const parts = sharing.names.map(inSentence);
	if (sharing.others) parts.push('others');
	else if (sharing.more === 1) parts.push('1 other');
	else if (sharing.more > 1) parts.push(`${sharing.more} others`);
	if (parts.length <= 1) return parts[0] ?? '';
	return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

export function sharedWithWords(sharing: PageSharing): string {
	const outside = sharing.teamspace === null ? '' : ` outside ${sharing.teamspace}`;
	const list = listOf(sharing);
	if (sharing.from.kind !== 'above') return `Shared${outside} with ${list}`;
	const page = sharing.from.title === null ? 'A page above this one' : `“${sharing.from.title}”`;
	return `${page} is shared${outside} with ${list}`;
}
