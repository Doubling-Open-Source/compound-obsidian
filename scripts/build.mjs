// Builds main.js. The same source always gives the same file, so it can be compared with each release.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { withoutScriptLoaders } from './without-script-loaders.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const notice = readFileSync(`${root}NOTICE`, 'utf8').trim();
if (notice.includes('*/')) throw new Error('NOTICE holds */, which would end the comment.');
const phone = JSON.parse(readFileSync(`${root}production.json`, 'utf8'));

await build({
	entryPoints: ['src/main.ts'],
	outfile: 'main.js',
	absWorkingDir: root,
	bundle: true,
	format: 'cjs',
	platform: 'browser',
	target: 'es2022',
	// Obsidian loads plugins as CommonJS, so Node's modules on desktop load with require.
	supported: { 'dynamic-import': false },
	external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*', 'crypto', 'fs', 'net', 'path', 'timers'],
	plugins: [withoutScriptLoaders],
	define: { PHONE_CONFIG: JSON.stringify(phone) },
	logLevel: 'warning',
	legalComments: 'eof',
	footer: { js: `/*!\n${notice}\n*/` }
});
