import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
	// Global ignores
	{
		ignores: ['dist', 'node_modules', '*.config.js', '**/*.d.ts']
	},

	// Base recommended rules
	js.configs.recommended,

	// TypeScript recommended (not strict)
	...tseslint.configs.recommended,

	// Main config for TS/TSX files
	{
		files: ['**/*.{ts,tsx}'],
		languageOptions: {
			ecmaVersion: 2022,
			globals: globals.browser,
			parserOptions: {
				project: ['./tsconfig.app.json', './tsconfig.node.json'],
				tsconfigRootDir: import.meta.dirname
			}
		},
		plugins: {
			'react-hooks': reactHooks,
			'react-refresh': reactRefresh
		},
		rules: {
			// React Hooks
			...reactHooks.configs.recommended.rules,

			// React Refresh
			'react-refresh/only-export-components': [
				'warn',
				{allowConstantExport: true}
			],

			// TypeScript - relaxed for now
			'@typescript-eslint/no-explicit-any': 'warn',
			'@typescript-eslint/no-unused-vars': [
				'warn',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
					caughtErrorsIgnorePattern: '^_'
				}
			],

			// General
			'no-console': ['warn', {allow: ['warn', 'error']}],
			'no-debugger': 'warn',
			'prefer-const': 'warn'
		}
	}
];