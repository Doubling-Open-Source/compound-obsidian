export type QuestionKind = 'short' | 'long' | 'choice' | 'checkboxes' | 'scale' | 'yesno';

export const kindAliases: Record<string, QuestionKind> = {
	'short answer': 'short',
	short: 'short',
	text: 'short',
	'long answer': 'long',
	long: 'long',
	paragraph: 'long',
	'multiple choice': 'choice',
	choice: 'choice',
	'one choice': 'choice',
	checkboxes: 'checkboxes',
	checkbox: 'checkboxes',
	scale: 'scale',
	'scale 1-5': 'scale',
	'scale 1 to 5': 'scale',
	'yes or no': 'yesno',
	'yes/no': 'yesno'
};

export const FENCE = /^\s{0,3}(```|~~~)/;
export const QUESTION = /^##\s+(.*?)\s*$/;
export const MARKER = /\s*\{([^{}]*)\}\s*$/;
export const FRONT_LINE = /^([A-Za-z][A-Za-z ]*?)\s*:\s*(.*?)\s*$/;

export function unquote(value: string): string {
	const quoted = /^(['"])(.*)\1$/.exec(value);
	return quoted ? quoted[2]! : value;
}

export function frontEnd(lines: string[]): number {
	if (lines[0] !== '---') return -1;
	for (let at = 1; at < lines.length; at++) {
		if (lines[at] === '---' || lines[at] === '...') return at;
	}
	return -1;
}

export function isFormText(text: string): boolean {
	if (!text.startsWith('---\n')) return false;
	const lines = text.split('\n', 60);
	const end = frontEnd(lines);
	if (end < 0) return false;
	return lines.slice(1, end).some((line) => {
		const match = FRONT_LINE.exec(line);
		return (
			match !== null &&
			match[1]!.toLowerCase() === 'type' &&
			unquote(match[2]!).toLowerCase() === 'form'
		);
	});
}

export function questionTags(text: string): { from: number; to: number }[] {
	if (!isFormText(text)) return [];
	const lines = text.split('\n');
	const end = frontEnd(lines);
	const tags: { from: number; to: number }[] = [];
	let offset = 0;
	let fenced = false;
	for (let at = 0; at < lines.length; offset += lines[at]!.length + 1, at++) {
		if (at <= end) continue;
		const line = lines[at]!;
		if (FENCE.test(line)) fenced = !fenced;
		if (fenced || !QUESTION.test(line)) continue;
		const tag = /\{([^{}]*)\}\s*$/.exec(line);
		if (tag && isQuestionTag(tag[1]!)) {
			tags.push({ from: offset + tag.index, to: offset + tag.index + tag[0].trimEnd().length });
		}
	}
	return tags;
}

function isQuestionTag(inner: string): boolean {
	return inner
		.split(',')
		.map((word) => word.trim().toLowerCase())
		.some(
			(word) =>
				/^id\s*:/.test(word) ||
				word === 'required' ||
				word === 'optional' ||
				Object.hasOwn(kindAliases, word)
		);
}

export function withoutTag(heading: string): string {
	const marker = MARKER.exec(heading);
	return marker && isQuestionTag(marker[1]!) ? heading.slice(0, marker.index) : heading;
}
