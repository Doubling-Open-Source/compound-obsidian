export interface SyncConfig {
	site: string;
	api: string;
	files: string;
	root: string;
	projectId: string;
	apiKey: string;
	authEmulator?: string;
	firestoreEmulator?: { host: string; port: number };
	databaseURL?: string;
	databaseEmulator?: number;
	deviceName: string;
}
