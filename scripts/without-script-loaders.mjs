// The parts of Firebase that add a script element to a page, kept out of the plugin's file, since
// Obsidian's plugin directory refuses a plugin that can. Compound's main repository keeps this as
// apps/obsidian-plugin/without-script-loaders.ts. The plugin's public repository gets it as
// scripts/without-script-loaders.mjs, with the types taken out, so both builds give the same main.js.
import { readFileSync } from 'node:fs';

/** Where the live database's fallback for when WebSockets fail starts in Firebase's code. */
const pollingFrame = 'class FirebaseIFrameScriptHolder {';

/**
 * The live database's code without its fallback for when WebSockets fail, which loads each answer
 * as a script in a hidden frame. The plugin calls `forceWebSockets` before it opens the database,
 * so the fallback never runs. What stays throws if anything ever asks for it. If a newer Firebase
 * changed the code cut out, this throws, and the build stops.
 */
export function withoutPollingFrame(code, path) {
	const from = code.indexOf(pollingFrame);
	const to = from < 0 ? -1 : code.indexOf('\n}\n', from);
	const cut = to < 0 ? '' : code.slice(from, to + 2);
	const count = (text, part) => text.split(part).length - 1;
	if (
		count(code, pollingFrame) !== 1 ||
		count(code, 'new FirebaseIFrameScriptHolder(') !== 1 ||
		count(cut, "createElement('script')") !== 1 ||
		count(code, "createElement('script')") !== 1 ||
		code.includes('createElement("script")')
	) {
		throw new Error(
			`${path} changed: the live database's fallback for when WebSockets fail isn't where the ` +
				'plugin build expects it. Check what the new Firebase does before building.'
		);
	}
	const kept = [
		pollingFrame,
		'    constructor() {',
		"        throw new Error('The live database connects by WebSocket only.');",
		'    }',
		'}'
	].join('\n');
	return code.slice(0, from) + kept + code.slice(to + 2);
}

/**
 * Keeps out of the file the two parts of Firebase that add a script element to a page, which
 * Obsidian's plugin directory refuses. Firebase's sign-in code comes from its build for browser
 * extensions, which has no way to load scripts; the plugin signs in only with a token, which needs
 * none. The live database comes without its fallback for when WebSockets fail
 * (`withoutPollingFrame`). The Mac's sync client and the website build Firebase their own way.
 */
export const withoutScriptLoaders = {
	name: 'without-script-loaders',
	setup(plugin) {
		plugin.onResolve({ filter: /^firebase\/auth$/ }, async ({ kind, importer, resolveDir }) => {
			const found = await plugin.resolve('firebase/auth/web-extension', {
				kind,
				importer,
				resolveDir
			});
			if (found.errors.length) return { errors: found.errors };
			return { path: found.path, namespace: found.namespace, sideEffects: found.sideEffects };
		});
		plugin.onLoad(
			{ filter: /[\\/]node_modules[\\/]@firebase[\\/]database[\\/]dist[\\/]index\.esm\.js$/ },
			({ path }) => ({
				contents: withoutPollingFrame(readFileSync(path, 'utf8'), path),
				loader: 'js'
			})
		);
	}
};
