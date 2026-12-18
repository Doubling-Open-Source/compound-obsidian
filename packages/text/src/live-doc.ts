import type * as Y from 'yjs';

export type LiveStatus =
	| 'opening'
	| 'alone'
	| 'live'
	| 'resting'
	| 'offline'
	| 'unavailable'
	| 'read-only'
	| 'locked'
	| 'stuck';

export interface RemoteText {
	client: number;
	paceMs: number;
}

export type Place = Uint8Array;

export interface CursorState {
	anchor: Place;
	head: Place;
}

export interface RemoteCursor extends CursorState {
	client: number;
	name: string;
	colour: number;
	typing: boolean;
}

export interface LiveDoc {
	readonly ydoc: Y.Doc;
	readonly ytext: Y.Text;
	readonly remoteOrigin: unknown;

	status(): LiveStatus;
	onStatus(listener: (status: LiveStatus) => void): () => void;

	onRemoteText(listener: (text: RemoteText) => void): () => void;

	restsUntil?(): number | null;
	/** Heard when the text starts going through the server, and when it is back on the database. */
	onThroughServer?(listener: (throughServer: boolean) => void): () => void;

	noteInput(): void;

	setCursor(cursor: CursorState | null): void;
	cursors(): readonly RemoteCursor[];
	onCursors(listener: (cursors: readonly RemoteCursor[]) => void): () => void;

	unsentCount?(): number;
	onUnsent?(listener: (count: number) => void): () => void;
	downloadUnsent?(): void;
	people?(): LivePeople;
	onPeople?(listener: (people: LivePeople) => void): () => void;
	onComments?(listener: () => void): () => void;
	lostAccess?(): void;
	renewSoon?(spreadMs: number): void;

	flush(): Promise<void>;
	destroy(): void;
}

export type LiveProblem = 'budget' | 'refused' | 'row-refused' | 'too-large' | 'gap';

export interface LivePerson {
	id: string;
	name: string;
	colour: number;
	connections: number;
}

export interface LivePeople {
	people: readonly LivePerson[];
	more: boolean;
	connections: number;
}

export interface LivePage extends LiveDoc {
	problem(): LiveProblem | null;
	people(): LivePeople;
	onPeople(listener: (people: LivePeople) => void): () => void;
	unsentCount(): number;
	onUnsent(listener: (count: number) => void): () => void;
	unsentText(): string;
	lostAccess(): void;
	renewSoon(spreadMs: number): void;
}
