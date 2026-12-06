// Uses setTimeout, not window.setTimeout, because this also runs in Node.
import { firestoreDatabase } from '@compound/client-contract/database';
import {
	collection,
	doc,
	limit as fullLimit,
	onSnapshot,
	orderBy,
	query,
	Timestamp as FullTimestamp,
	where,
	type Firestore
} from 'firebase/firestore';
import {
	Bytes,
	collection as liteCollection,
	doc as liteDoc,
	getDoc,
	getDocs,
	limit as liteLimit,
	orderBy as liteOrderBy,
	query as liteQuery,
	serverTimestamp as liteTime,
	Timestamp as LiteTimestamp,
	where as liteWhere,
	documentId,
	startAfter,
	writeBatch,
	type DocumentSnapshot,
	type QueryConstraint,
	type DocumentData,
	type Firestore as LiteFirestore
} from 'firebase/firestore/lite';
import {
	get as dbGet,
	limitToFirst,
	onDisconnect,
	onValue,
	query as dbQuery,
	ref,
	remove,
	serverTimestamp as dbTime,
	update,
	type Database
} from 'firebase/database';
import { joinBytes, toBytes, type RowBody } from './rows.ts';
import { sharedLimits } from '@compound/client-contract/limits';
import type {
	LiveTransport,
	Pointer,
	PresenceEntry,
	PresenceList,
	PublishedDoc,
	RowRecord,
	StateDoc
} from './transport.ts';

const CALL_WAIT_MS = 15_000;

function bounded<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		work,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => {
				reject(Object.assign(new Error('This call took too long.'), { code: 'unknown' }));
			}, CALL_WAIT_MS);
		})
	]).finally(() => clearTimeout(timer));
}

function tsOf(data: DocumentData): number | null {
	const ts = data.ts as { toMillis?: () => number } | null | undefined;
	return typeof ts?.toMillis === 'function' ? ts.toMillis() : null;
}

function databaseCode(error: unknown): string {
	const text = String((error as { code?: unknown })?.code ?? (error as Error)?.message ?? '');
	return /permission.denied/i.test(text) ? 'permission-denied' : 'unavailable';
}

function wrapDatabaseError(error: unknown): Error {
	return Object.assign(new Error('The Realtime Database said no.'), {
		code: databaseCode(error)
	});
}

export interface FirebaseTransportOptions {
	pageId: string;
	uid: string;
	full: Firestore;
	lite: LiteFirestore;
	database: Database;
	/** Firestore's REST API, for a last send that outlives a closing tab. */
	leaving?: { restBase: string; token: () => string | null; send: typeof fetch };
}

/** Browsers allow keepalive requests of at most 64 KiB in total. */
const LEAVING_MOST_BYTES = 60_000;

function base64(bytes: Uint8Array): string {
	let text = '';
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text);
}

export function firebaseTransport(options: FirebaseTransportOptions): LiveTransport {
	const { pageId, uid, full, lite, database } = options;
	const rowsPath = (epoch: number) => `pages/${pageId}/text/${epoch}/rows`;
	const statePath = (epoch: number, name: string) => `pages/${pageId}/text/${epoch}/state/${name}`;
	const presencePath = (epoch: number) => `presence/${pageId}/${epoch}`;
	const pointerPath = `pageEpochs/${pageId}`;
	const armed = new Set<string>();

	return {
		listenPointer(next, fail) {
			return onSnapshot(
				doc(full, pointerPath),
				{ includeMetadataChanges: true },
				(snapshot) =>
					next((snapshot.data() as Pointer | undefined) ?? null, snapshot.metadata.fromCache),
				(error) => fail(error.code)
			);
		},

		listenRows(epoch, sinceMs, limit, next, fail) {
			const rows = collection(full, rowsPath(epoch));
			const asked =
				sinceMs === null
					? query(rows, orderBy('ts'), fullLimit(limit))
					: query(
							rows,
							where('ts', '>=', FullTimestamp.fromMillis(sinceMs)),
							orderBy('ts'),
							fullLimit(limit)
						);
			return onSnapshot(
				asked,
				{ includeMetadataChanges: true },
				(snapshot) => {
					const added: RowRecord[] = [];
					const removed: string[] = [];
					for (const change of snapshot.docChanges()) {
						if (change.type === 'removed') removed.push(change.doc.id);
						if (change.type !== 'added') continue;
						const data = change.doc.data();
						added.push({ id: change.doc.id, data, tsMs: tsOf(data) });
					}
					next({
						added,
						removed,
						size: snapshot.size,
						fromCache: snapshot.metadata.fromCache
					});
				},
				(error) => fail(error.code)
			);
		},

		async readPointer() {
			const snapshot = await bounded(getDoc(liteDoc(lite, pointerPath)));
			return (snapshot.data() as Pointer | undefined) ?? null;
		},

		async readState(epoch, name) {
			const snapshot = await bounded(getDoc(liteDoc(lite, statePath(epoch, name))));
			const data = snapshot.data();
			if (!data) return null;
			return { snapshot: toBytes(data.snapshot), chunkCount: data.chunkCount } as StateDoc;
		},

		async readChunks(epoch, name, count) {
			const pieces: Uint8Array[] = [];
			for (let n = 0; n < count; n++) {
				const snapshot = await bounded(
					getDoc(liteDoc(lite, `${statePath(epoch, name)}/chunks/${n}`))
				);
				const data = snapshot.data();
				if (!data) return null;
				pieces.push(toBytes(data.bytes));
			}
			return joinBytes(pieces);
		},

		async readRows(epoch, sinceMs, limit, after) {
			const parts: QueryConstraint[] = [];
			if (sinceMs !== null) parts.push(liteWhere('ts', '>=', LiteTimestamp.fromMillis(sinceMs)));
			parts.push(liteOrderBy('ts'), liteOrderBy(documentId()));
			if (after?.cursor) parts.push(startAfter(after.cursor as DocumentSnapshot));
			parts.push(liteLimit(limit));
			const snapshot = await bounded(
				getDocs(liteQuery(liteCollection(lite, rowsPath(epoch)), ...parts))
			);
			return snapshot.docs.map((row) => {
				const data = row.data();
				return { id: row.id, data, tsMs: tsOf(data), cursor: row };
			});
		},

		async readRow(epoch, id) {
			const snapshot = await bounded(getDoc(liteDoc(lite, `${rowsPath(epoch)}/${id}`)));
			const data = snapshot.data();
			return data ? { id, data, tsMs: tsOf(data) } : null;
		},

		async readPublished(epoch) {
			const snapshot = await bounded(getDoc(liteDoc(lite, statePath(epoch, 'swept'))));
			const data = snapshot.data();
			if (!data) return null;
			return {
				version: data.version,
				snapshot: toBytes(data.snapshot),
				upToMs: data.upToMs
			} as PublishedDoc;
		},

		async readPublishedState(epoch) {
			const snapshot = await bounded(getDoc(liteDoc(lite, statePath(epoch, 'sweptState'))));
			const data = snapshot.data();
			return data?.update ? toBytes(data.update) : null;
		},

		async writeRow(epoch, row: RowBody, withMarker) {
			const batch = writeBatch(lite);
			const body: DocumentData = {
				update: Bytes.fromUint8Array(row.update),
				author: uid,
				ts: liteTime()
			};
			if (row.parts !== undefined) {
				body.updateId = row.updateId;
				body.part = row.part;
				body.parts = row.parts;
			}
			batch.set(liteDoc(lite, `${rowsPath(epoch)}/${row.id}`), body);
			if (withMarker) {
				batch.set(liteDoc(lite, `dirtyPages/${pageId}`), { at: liteTime(), by: uid });
			}
			await bounded(batch.commit());
		},

		sendWhileLeaving(epoch, rows, withMarker) {
			const leaving = options.leaving;
			const token = leaving?.token();
			if (!leaving || !token) return false;
			const project = lite.app.options.projectId;
			const root = `projects/${project}/databases/${firestoreDatabase}/documents`;
			const time = [{ fieldPath: 'ts', setToServerValue: 'REQUEST_TIME' }];
			const writes: unknown[] = rows.map((row) => ({
				update: {
					name: `${root}/${rowsPath(epoch)}/${row.id}`,
					fields: {
						update: { bytesValue: base64(row.update) },
						author: { stringValue: uid },
						...(row.parts === undefined
							? {}
							: {
									updateId: { stringValue: row.updateId },
									part: { integerValue: String(row.part) },
									parts: { integerValue: String(row.parts) }
								})
					}
				},
				updateTransforms: time,
				currentDocument: { exists: false }
			}));
			if (withMarker) {
				writes.push({
					update: { name: `${root}/dirtyPages/${pageId}`, fields: { by: { stringValue: uid } } },
					updateTransforms: [{ fieldPath: 'at', setToServerValue: 'REQUEST_TIME' }]
				});
			}
			const body = JSON.stringify({ writes });
			if (body.length > LEAVING_MOST_BYTES) return false;
			void leaving
				.send(`${leaving.restBase}/${root}:commit`, {
					method: 'POST',
					keepalive: true,
					headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
					body
				})
				.catch(() => undefined);
			return true;
		},

		listenPresence(epoch, next, fail) {
			return onValue(
				dbQuery(ref(database, presencePath(epoch)), limitToFirst(sharedLimits.livePeopleListed)),
				(snapshot) => {
					const list: PresenceList = new Map();
					const value = (snapshot.val() ?? {}) as Record<string, Record<string, PresenceEntry>>;
					for (const [person, slots] of Object.entries(value)) {
						list.set(person, new Map(Object.entries(slots)));
					}
					next(list);
				},
				(error) => fail(databaseCode(error))
			);
		},

		onConnected(next) {
			return onValue(ref(database, '.info/connected'), (snapshot) => {
				const connected = snapshot.val() === true;
				if (!connected) armed.clear();
				next(connected);
			});
		},

		async writePresence(epoch, slot, entry) {
			const at = ref(database, `${presencePath(epoch)}/${uid}/${slot}`);
			try {
				const path = `${presencePath(epoch)}/${uid}/${slot}`;
				if (!armed.has(path)) {
					await bounded(onDisconnect(at).remove());
					armed.add(path);
				}
				await bounded(
					update(ref(database), {
						[path]: { ...entry, at: dbTime() },
						[`presenceLast/${pageId}/${uid}/${slot}`]: dbTime()
					})
				);
			} catch (error) {
				throw wrapDatabaseError(error);
			}
		},

		async leavePresence(epoch, slot) {
			const at = ref(database, `${presencePath(epoch)}/${uid}/${slot}`);
			armed.delete(`${presencePath(epoch)}/${uid}/${slot}`);
			try {
				await bounded(onDisconnect(at).cancel());
			} catch {
				// The entry clears itself when the connection drops.
			}
			try {
				await bounded(remove(at));
			} catch (error) {
				throw wrapDatabaseError(error);
			}
		},

		async readName(person) {
			try {
				const snapshot = await bounded(dbGet(ref(database, `passCopies/${pageId}/${person}/name`)));
				return (snapshot.val() as string | null) ?? null;
			} catch (error) {
				throw wrapDatabaseError(error);
			}
		}
	};
}
