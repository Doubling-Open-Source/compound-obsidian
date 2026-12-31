import { sharedLimits, type PhoneKind } from '@compound/client-contract';

export const deviceWords: Record<PhoneKind, string> = {
	iphone: 'iPhone',
	ipad: 'iPad',
	android: 'Android phone'
};

export type WelcomeState =
	| { kind: 'start' }
	| { kind: 'has-notes' | 'icloud' | 'obsidian-sync' | 'mac' }
	| { kind: 'waiting'; shortCode: string; problem?: 'trouble' }
	| { kind: 'signing-in' }
	| { kind: 'expired' | 'refused' }
	| { kind: 'account'; name: string; email: string }
	| { kind: 'account-trouble' }
	| { kind: 'signed-out' }
	| { kind: 'update' }
	| { kind: 'not-allowed' }
	| { kind: 'restart' }
	| { kind: 'again' };

export type WelcomeAction =
	| 'sign-in'
	| 'create'
	| 'check'
	| 'open-again'
	| 'cancel'
	| 'account'
	| 'start'
	| 'sign-out'
	| 'again';

export interface WelcomeButton {
	action: WelcomeAction;
	label: string;
}

export interface WelcomeWords {
	title: string;
	lines: string[];
	actions: WelcomeButton[];
}

const signIn = { action: 'sign-in', label: 'Sign in to Compound' } as const;
const create = { action: 'create', label: 'Create account' } as const;
const check = { action: 'check', label: 'Check again' } as const;
export const tryAgain = 'That didn’t work. Try again.';
const trouble = 'Can’t reach Compound right now. Try again in a moment.';

export function welcomeWords(state: WelcomeState, kind: PhoneKind): WelcomeWords {
	const device = deviceWords[kind];
	const elsewhere = 'Create a new, empty vault, and turn on Compound there.';
	switch (state.kind) {
		case 'start':
			return {
				title: 'Compound',
				lines: ['Your Compound workspaces sync into this vault as folders and notes.'],
				actions: [signIn, create]
			};
		case 'has-notes':
			return {
				title: 'Compound needs an empty vault',
				lines: ['This vault already has notes, so Compound leaves it alone.', elsewhere],
				actions: [check]
			};
		case 'icloud':
			return {
				title: 'Compound can’t sync a vault in iCloud',
				lines: [
					`Create a new vault stored on this ${device}, not in iCloud, and turn on Compound there.`
				],
				actions: []
			};
		case 'obsidian-sync':
			return {
				title: 'Compound can’t sync a vault with Obsidian Sync',
				lines: ['Create a new vault without Obsidian Sync, and turn on Compound there.'],
				actions: [check]
			};
		case 'mac':
			return {
				title: 'This vault is from a Mac',
				lines: ['Compound on a Mac set up this vault, so it syncs only there.', elsewhere],
				actions: []
			};
		case 'waiting':
			return {
				title: `Connect this ${device}`,
				lines: [
					'In the browser, sign in or create an account, then choose Connect.',
					`The page shows the code ${state.shortCode}.`,
					...(state.problem === 'trouble' ? [trouble] : [])
				],
				actions: [
					{ action: 'open-again', label: 'Open the page again' },
					{ action: 'cancel', label: 'Cancel' }
				]
			};
		case 'signing-in':
			return {
				title: `Connect this ${device}`,
				lines: ['Signing in to Compound.'],
				actions: [{ action: 'cancel', label: 'Cancel' }]
			};
		case 'expired':
			return {
				title: 'Compound',
				lines: [
					`You didn’t finish signing in within ${sharedLimits.deviceSignInMs / 60_000} minutes. Start again.`
				],
				actions: [signIn, create]
			};
		case 'refused':
			return {
				title: 'Compound',
				lines: ['That didn’t work. Start again.'],
				actions: [signIn]
			};
		case 'account':
			return {
				title: 'Signed in',
				lines: [`Signed in to Compound as ${state.name} (${state.email}).`],
				actions: [
					{ action: 'start', label: 'Start syncing' },
					{ action: 'sign-out', label: 'Sign out' }
				]
			};
		case 'account-trouble':
			return {
				title: 'Signed in',
				lines: [trouble],
				actions: [
					{ action: 'account', label: 'Try again' },
					{ action: 'sign-out', label: 'Sign out' }
				]
			};
		case 'signed-out':
			return {
				title: `This ${device} was signed out of Compound`,
				lines: ['Your notes stay in this vault. Sign in again to go on syncing them.'],
				actions: [signIn]
			};
		case 'update':
			return {
				title: 'Update the Compound plugin',
				lines: ['This version of the plugin no longer syncs. Update it in Community plugins.'],
				actions: []
			};
		case 'not-allowed':
			return {
				title: 'Compound',
				lines: [`Your Compound account can’t sync on this ${device} yet.`],
				actions: []
			};
		case 'again':
			return {
				title: 'Start again from Compound?',
				lines: [
					'Compound lost track of this vault twice today. Starting again matches your notes to Compound\u2019s pages, and keeps a copy of any that differ.'
				],
				actions: [{ action: 'again', label: 'Start again' }]
			};
		case 'restart':
			return {
				title: 'Restart Obsidian',
				lines: [`Compound can’t use this ${device}’s storage, so it stopped syncing.`],
				actions: []
			};
	}
}

export type PhoneState =
	| 'synced'
	| 'syncing'
	| 'busy'
	| 'unavailable'
	| 'signed-out'
	| 'not-started'
	| 'stopped'
	| 'paused'
	| 'update'
	| 'not-allowed';

export function phoneStateWords(state: PhoneState, kind: PhoneKind): string {
	switch (state) {
		case 'synced':
			return 'Synced';
		case 'syncing':
			return 'Syncing…';
		case 'busy':
			return 'Compound is busy. Syncing starts again in a few minutes.';
		case 'unavailable':
			return 'Can’t reach Compound right now.';
		case 'signed-out':
			return 'Not signed in. Open Compound’s settings to sign in.';
		case 'not-started':
			return 'Not syncing yet. Open Compound to start.';
		case 'stopped':
			return `Compound can’t use this ${deviceWords[kind]}’s storage. Restart Obsidian.`;
		case 'paused':
			return 'Syncing is paused. Turn it back on in Compound’s settings.';
		case 'update':
			return 'Update the Compound plugin to go on syncing.';
		case 'not-allowed':
			return `Your Compound account can’t sync on this ${deviceWords[kind]} yet.`;
	}
}

export function phoneStateShort(state: PhoneState): string {
	switch (state) {
		case 'synced':
			return 'Synced';
		case 'syncing':
			return 'Syncing…';
		case 'busy':
			return 'Compound is busy';
		case 'unavailable':
			return 'Can’t reach Compound';
		case 'signed-out':
			return 'Not signed in';
		case 'not-started':
			return 'Not syncing yet';
		case 'stopped':
			return 'Stopped';
		case 'paused':
			return 'Paused';
		case 'update':
			return 'Update needed';
		case 'not-allowed':
			return 'Not available';
	}
}

export function desktopWords(platform: 'mac' | 'windows' | 'linux'): string {
	if (platform === 'mac') {
		return 'This vault isn’t connected to the Compound Mac app. If you don’t have the Mac app yet, sign in or create an account at compound.doubling.io to download it.';
	}
	return `The Compound plugin doesn’t sync on ${platform === 'windows' ? 'Windows' : 'Linux'} yet. Use Compound in your browser at compound.doubling.io.`;
}

export function signOutWords(unsent: number | null): {
	title: string;
	body: string;
	button: string;
} {
	if (unsent === null) {
		return {
			title: 'Sign out of Compound?',
			body: 'Edits that haven’t reached Compound yet won’t be sent. Your notes stay in this vault.',
			button: 'Sign out'
		};
	}
	return {
		title: 'Sign out of Compound?',
		body:
			unsent > 0
				? `${unsent} ${unsent === 1 ? 'note has' : 'notes have'} edits that haven’t reached Compound yet. They won’t be sent. Your notes stay in this vault.`
				: 'Your notes stay in this vault, and stop syncing.',
		button: 'Sign out'
	};
}

export const settingsWords = {
	account: 'Account',
	status: 'Status',
	syncNow: 'Sync now',
	turnOn: 'Turn syncing back on',
	open: 'Open Compound',
	pause: 'Pause syncing',
	diagnostics: 'Copy diagnostics',
	diagnosticsDetail: 'Copies this device’s ids and sync counts, without note names or text.',
	copied: 'Copied.',
	signOut: 'Sign out',
	signOutRow: 'Sign out of Compound',
	signedIn: 'Signed in',
	notSignedIn: 'Not signed in',
	notSyncing: 'Not syncing yet.',
	anotherAccount: 'Other Compound accounts',
	anotherAccountDetail:
		'Each vault uses one Compound account. To use another account as well, create a new, empty vault and turn on Compound there.'
} as const;

export function accountWords(
	signedIn: boolean,
	account: { name: string; email: string } | null
): string {
	if (!signedIn) return settingsWords.notSignedIn;
	return account ? `${account.name} (${account.email})` : settingsWords.signedIn;
}

export interface SettingsRow {
	desc: string;
	actions: WelcomeButton[];
}

const inOneLine = ({ title, lines }: WelcomeWords): string =>
	[...(title === 'Compound' ? [] : [/[.?]$/.test(title) ? title : `${title}.`]), ...lines].join(
		' '
	);

/**
 * The account row in Obsidian's settings while nobody is signed in. Settings cover the Compound tab
 * on a phone, so the row says and offers what the tab does.
 */
export function accountRow(state: WelcomeState, kind: PhoneKind): SettingsRow {
	const words = welcomeWords(state, kind);
	switch (state.kind) {
		case 'waiting':
		case 'signing-in':
		case 'expired':
		case 'refused':
		case 'signed-out':
		case 'has-notes':
		case 'icloud':
		case 'obsidian-sync':
		case 'mac':
			return { desc: inOneLine(words), actions: words.actions };
		default:
			return {
				desc: settingsWords.notSignedIn,
				actions: welcomeWords({ kind: 'start' }, kind).actions
			};
	}
}

/** The status row between signing in and the first sync. Sign out has a row of its own. */
export function notStartedRow(state: WelcomeState, kind: PhoneKind): SettingsRow {
	const words = welcomeWords(state, kind);
	const actions = words.actions.filter(({ action }) => action !== 'sign-out');
	switch (state.kind) {
		case 'account':
			return { desc: settingsWords.notSyncing, actions };
		case 'account-trouble':
			return { desc: words.lines.join(' '), actions };
		case 'again':
			return { desc: inOneLine(words), actions };
		case 'signing-in':
			return { desc: words.lines.join(' '), actions: [] };
		default:
			return {
				desc: settingsWords.notSyncing,
				actions: [{ action: 'sign-in', label: settingsWords.open }]
			};
	}
}
