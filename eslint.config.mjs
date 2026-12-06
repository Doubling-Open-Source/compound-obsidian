// Obsidian's lint rules, set up the way the plugin directory runs them on each release.
import obsidianmd from 'eslint-plugin-obsidianmd';

const securityErrors = [
	'no-eval',
	'no-implied-eval',
	'@typescript-eslint/no-implied-eval',
	'no-new-func',
	'no-unsanitized/method',
	'no-unsanitized/property',
	'obsidianmd/regex-lookbehind',
	'obsidianmd/no-forbidden-elements'
];

const newPluginErrors = [
	'obsidianmd/settings-tab/no-manual-html-headings',
	'obsidianmd/settings-tab/no-problematic-settings-headings',
	'obsidianmd/sample-names',
	'obsidianmd/no-sample-code',
	'obsidianmd/platform',
	'obsidianmd/detach-leaves',
	'obsidianmd/no-static-styles-assignment'
];

const newPluginTypedErrors = [
	'obsidianmd/no-plugin-as-component',
	'obsidianmd/no-view-references-in-plugin',
	'obsidianmd/no-unsupported-api'
];

const keepsSeverity = (rule) => rule.startsWith('eslint-comments/') || securityErrors.includes(rule);

function asWarnings(config) {
	if (!config.rules) return config;
	const rules = Object.fromEntries(
		Object.entries(config.rules).map(([rule, setting]) => {
			const [level, ...options] = Array.isArray(setting) ? setting : [setting];
			const error = level === 'error' || level === 2;
			return [rule, error && !keepsSeverity(rule) ? ['warn', ...options] : setting];
		})
	);
	return { ...config, rules };
}

const leftOut = [
	'main.js',
	'**/*.min.js',
	'**/{dist,build,out,release}/**/*.{js,cjs,mjs,jsx}',
	'node_modules',
	'dist',
	'build',
	'pkg',
	'test-vault',
	'.obsidian',
	'**/.obsidian/**',
	'esbuild.config.mjs',
	'version-bump.mjs',
	'**/*.test.*',
	'**/*.tests.*',
	'**/*.spec.*',
	'**/*.specs.*',
	'**/test/**',
	'**/tests/**',
	'**/__tests__/**',
	'**/mocks/**',
	'**/__mocks__/**',
	'**/*.cjs',
	'**/*.mjs',
	'**/*.cts',
	'**/*.mts',
	'**/vite*',
	'**/scripts/**',
	'**/docs/**',
	'**/i18n/**',
	'**/i18next/**',
	'**/locale/**',
	'**/locales/**',
	'**/translations/**',
	'**/l10n/**',
	'.pnpm-store',
	'**/testUtils**',
	'automation/**',
	'**/e2e/**',
	'**/e2e-tests/**',
	'**/*.e2e.*',
	'**/wdio.conf.*',
	'**/wdio.*.conf.*',
	'**/playwright.config.*',
	'**/{astro,babel,commitlint,docusaurus,esbuild,eslint,jest,oxlint,postcss,prettier,rolldown,rollup,stylelint,svelte,tailwind,tsdown,tsup,uno,webpack}.config.*',
	'**/{eslint,jest}.*.config.*',
	'**/jest.setup.*',
	'**/.{babelrc,eslintrc,mocharc,prettierrc}.*'
];

const code = ['**/*.{ts,cts,mts,tsx,js,cjs,mjs,jsx}'];
const typescript = ['**/*.{ts,cts,mts,tsx}'];

export default [
	{ ignores: leftOut },
	{
		languageOptions: {
			parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
		}
	},
	...[
		...obsidianmd.configs.recommended,
		{
			files: code,
			rules: {
				'no-undef': 'off',
				'@typescript-eslint/no-unsafe-member-access': 'warn',
				'@typescript-eslint/no-unsafe-assignment': 'warn',
				'@typescript-eslint/no-unsafe-argument': 'warn',
				'@typescript-eslint/no-unsafe-call': 'warn',
				'@typescript-eslint/no-unsafe-return': 'warn',
				'@typescript-eslint/restrict-template-expressions': 'off',
				'@typescript-eslint/no-base-to-string': 'off',
				'import/no-unresolved': 'off',
				'obsidianmd/commands/no-command-in-command-id': 'warn',
				'obsidianmd/commands/no-plugin-id-in-command-id': 'warn'
			}
		}
	].map(asWarnings),
	{
		files: code,
		rules: {
			'no-eval': 'error',
			'no-unsanitized/method': 'error',
			'no-unsanitized/property': 'error',
			'obsidianmd/regex-lookbehind': 'error',
			'obsidianmd/no-forbidden-elements': 'error',
			...Object.fromEntries(newPluginErrors.map((rule) => [rule, 'error']))
		}
	},
	{ files: ['**/*.{js,cjs,mjs,jsx}'], rules: { 'no-implied-eval': 'error' } },
	{
		files: typescript,
		rules: {
			'@typescript-eslint/no-implied-eval': 'error',
			...Object.fromEntries(newPluginTypedErrors.map((rule) => [rule, 'error']))
		}
	},
	{ linterOptions: { reportUnusedDisableDirectives: 'off', reportUnusedInlineConfigs: 'off' } }
];
