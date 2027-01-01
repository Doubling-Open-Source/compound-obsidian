import {
	API_BASE,
	type Created,
	type Me,
	type PageOpen,
	type PageSharing,
	type PassBatch,
	type Renamed,
	type Sidebar
} from './api.ts';
import type {
	DeviceExchange,
	DeviceSession,
	DeviceSignedOut,
	SaveResult,
	SaveResults,
	SyncChanges,
	SyncChildren,
	CopyPlace,
	SyncCopies,
	SyncMoved,
	SyncNotice,
	SyncPageState,
	SyncTexts,
	TextSave
} from './sync.ts';

export interface DeviceCalls {
	me: { input: Record<string, never>; output: Me };
	sidebar: { input: { workspaceId: string; have?: string }; output: Sidebar };
	openPage: { input: { pageId: string }; output: PageOpen };
	passes: { input: { pageIds: string[] }; output: PassBatch };
	releasePasses: { input: { pageIds: string[]; all?: boolean }; output: Record<string, never> };
	createPage: {
		input: {
			workspaceId: string;
			parentId: string | null;
			title: string;
			folder?: boolean;
			text?: string;
			createKey?: string;
		};
		output: Created;
	};
	renamePage: { input: { pageId: string; title: string }; output: Renamed };
	exchangeDevice: {
		input: { code: string; verifier: string; version?: string };
		output: DeviceExchange;
	};
	deviceSession: {
		input: {
			deviceId: string;
			secret: string;
			version?: string;
			signOut?: true;
			counter?: number;
			attempt?: string;
		};
		output: DeviceSession | DeviceSignedOut;
	};
	revokeDevice: { input: { deviceId: string }; output: Record<string, never> };
	syncChildren: {
		input: { parentId: string; have?: number; after?: string };
		output: SyncChildren;
	};
	syncPages: { input: { pageIds: string[] }; output: { pages: SyncPageState[] } };
	syncTexts: { input: { pageIds: string[] }; output: SyncTexts };
	saveText: { input: { pageId: string; base: string | null; text: string }; output: SaveResult };
	saveTexts: { input: { saves: TextSave[] }; output: SaveResults };
	useMine: { input: { pageId: string; versionId: string }; output: { text: string; hash: string } };
	syncChanges: { input: { workspaceId: string; cursor?: number }; output: SyncChanges };
	syncDelete: {
		input: { pageId: string; seen: Record<string, string> };
		output: Record<string, never>;
	};
	syncMove: {
		input: { pageId: string; parentId: string; token?: string; canAsk?: true };
		output: SyncMoved;
	};
	syncMoves: {
		input: { pageIds: string[]; parentId: string; token?: string; canAsk?: true };
		output: SyncMoved;
	};
	syncCopies: { input: { copies: CopyPlace[] }; output: SyncCopies };
	syncNotice: { input: SyncNotice; output: Record<string, never> };
	syncSharing: {
		input: { pageId: string };
		output: { sharing: PageSharing | null; public?: true };
	};
}

export type DeviceCallName = keyof DeviceCalls;
export type DeviceCallInput<K extends DeviceCallName> = DeviceCalls[K]['input'];
export type DeviceCallOutput<K extends DeviceCallName> = DeviceCalls[K]['output'];

export interface ApiRoute {
	cost: number;
	perHour: number;
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	retry: boolean;
}

export const deviceCallBudgets = {
	me: { cost: 5, perHour: 600 },
	sidebar: { cost: 12, perHour: 3_600 },
	openPage: { cost: 10, perHour: 2_400 },
	passes: { cost: 10, perHour: 2_000 },
	releasePasses: { cost: 1, perHour: 120 },
	createPage: { cost: 30, perHour: 6_000 },
	renamePage: { cost: 5, perHour: 1_200 },
	exchangeDevice: { cost: 2, perHour: 20 },
	deviceSession: { cost: 2, perHour: 30 },
	revokeDevice: { cost: 2, perHour: 20 },
	syncChildren: { cost: 8, perHour: 45_000 },
	syncPages: { cost: 13, perHour: 3_000 },
	syncTexts: { cost: 60, perHour: 3_000 },
	saveText: { cost: 6, perHour: 3_600 },
	saveTexts: { cost: 60, perHour: 6_000 },
	useMine: { cost: 8, perHour: 60 },
	syncChanges: { cost: 40, perHour: 1_200 },
	syncDelete: { cost: 30, perHour: 3_000 },
	syncMove: { cost: 36, perHour: 1_200 },
	syncMoves: { cost: 48, perHour: 600 },
	syncCopies: { cost: 10, perHour: 1_200 },
	syncNotice: { cost: 6, perHour: 600 },
	syncSharing: { cost: 8, perHour: 2_400 }
} as const satisfies Record<DeviceCallName, Pick<ApiRoute, 'cost' | 'perHour'>>;

function route(
	name: DeviceCallName,
	method: ApiRoute['method'],
	path: string,
	retry: boolean
): ApiRoute {
	const { cost, perHour } = deviceCallBudgets[name];
	return { method, path, retry, cost, perHour };
}

export const deviceCallRoutes: Record<DeviceCallName, ApiRoute> = {
	me: route('me', 'GET', '/me', true),
	sidebar: route('sidebar', 'GET', '/workspaces/:workspaceId/sidebar', true),
	openPage: route('openPage', 'POST', '/pages/:pageId/open', true),
	passes: route('passes', 'POST', '/passes', true),
	releasePasses: route('releasePasses', 'POST', '/passes/release', false),
	createPage: route('createPage', 'POST', '/pages', false),
	renamePage: route('renamePage', 'PATCH', '/pages/:pageId', false),
	exchangeDevice: route('exchangeDevice', 'POST', '/devices/exchange', false),
	deviceSession: route('deviceSession', 'POST', '/devices/session', true),
	revokeDevice: route('revokeDevice', 'POST', '/devices/:deviceId/revoke', false),
	syncChildren: route('syncChildren', 'GET', '/sync/parents/:parentId/children', true),
	syncPages: route('syncPages', 'POST', '/sync/pages', true),
	syncTexts: route('syncTexts', 'POST', '/sync/texts', true),
	saveText: route('saveText', 'POST', '/pages/:pageId/text', false),
	saveTexts: route('saveTexts', 'POST', '/sync/texts/save', false),
	useMine: route('useMine', 'POST', '/pages/:pageId/use-mine', false),
	syncChanges: route('syncChanges', 'GET', '/sync/workspaces/:workspaceId/changes', true),
	syncDelete: route('syncDelete', 'POST', '/sync/pages/:pageId/delete', false),
	syncMove: route('syncMove', 'POST', '/sync/pages/:pageId/move', false),
	syncMoves: route('syncMoves', 'POST', '/sync/moves', false),
	syncCopies: route('syncCopies', 'POST', '/sync/copies', true),
	syncNotice: route('syncNotice', 'POST', '/sync/notices', false),
	syncSharing: route('syncSharing', 'GET', '/sync/pages/:pageId/sharing', true)
};

export interface ApiRequest {
	method: ApiRoute['method'];
	url: string;
	body: string | null;
}

export function requestOn(route: ApiRoute, input: object): ApiRequest {
	const rest: Record<string, unknown> = { ...input };
	const path = route.path.replace(/:(\w+)/g, (_, key: string) => {
		const value = rest[key];
		delete rest[key];
		return encodeURIComponent(String(value));
	});
	if (route.method === 'GET' || route.method === 'DELETE') {
		const query = new URLSearchParams(
			Object.entries(rest).map(([key, value]) => [key, String(value)])
		).toString();
		return {
			method: route.method,
			url: `${API_BASE}${path}${query ? `?${query}` : ''}`,
			body: null
		};
	}
	return { method: route.method, url: `${API_BASE}${path}`, body: JSON.stringify(rest) };
}

export function deviceRequest<K extends DeviceCallName>(
	name: K,
	input: DeviceCallInput<K>
): ApiRequest {
	return requestOn(deviceCallRoutes[name], input);
}
