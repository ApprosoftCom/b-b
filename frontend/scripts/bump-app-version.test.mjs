import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	bumpAppVersion,
	formatAppVersion,
	readDisplayVersion,
	resolveDeployEnv,
} from './bump-app-version.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERSION_FILE = join(__dirname, '..', '.app-version.json');
const PUBLIC_VERSION_FILE = join(__dirname, '..', 'public', 'version.json');

describe('bump-app-version', () => {
	const envSnapshot = {...process.env};

	beforeEach(() => {
		process.env = {...envSnapshot};
		delete process.env.VITE_DEPLOY_ENV;
		delete process.env.DEPLOY_ENV;
		delete process.env.APP_ENV;
		delete process.env.BITBUCKET_BRANCH;
		if (existsSync(VERSION_FILE)) rmSync(VERSION_FILE);
	});

	afterEach(() => {
		process.env = envSnapshot;
		if (existsSync(VERSION_FILE)) rmSync(VERSION_FILE);
	});

	it('resolves deploy env from VITE_DEPLOY_ENV', () => {
		process.env.VITE_DEPLOY_ENV = 'test';
		expect(resolveDeployEnv()).toBe('test');
	});

	it('maps Bitbucket main branch to prod', () => {
		process.env.BITBUCKET_BRANCH = 'main';
		expect(resolveDeployEnv()).toBe('prod');
	});

	it('increments patch per environment on each build', () => {
		process.env.VITE_DEPLOY_ENV = 'test';

		expect(bumpAppVersion()).toBe('0.0.1.test');
		expect(bumpAppVersion()).toBe('0.0.2.test');
		expect(bumpAppVersion()).toBe('0.0.3.test');

		const state = JSON.parse(readFileSync(VERSION_FILE, 'utf8'));
		expect(state.environments.test.patch).toBe(3);
	});

	it('keeps independent counters per environment', () => {
		process.env.VITE_DEPLOY_ENV = 'test';
		bumpAppVersion();
		bumpAppVersion();

		process.env.VITE_DEPLOY_ENV = 'prod';
		expect(bumpAppVersion()).toBe('0.0.1.prod');

		const state = JSON.parse(readFileSync(VERSION_FILE, 'utf8'));
		expect(state.environments.test.patch).toBe(2);
		expect(state.environments.prod.patch).toBe(1);
	});

	it('readDisplayVersion returns last built label', () => {
		process.env.VITE_DEPLOY_ENV = 'test';
		bumpAppVersion();
		expect(readDisplayVersion()).toBe('0.0.1.test');
	});

	it('writes src/buildLabel.ts for the frontend bundle', () => {
		process.env.VITE_DEPLOY_ENV = 'test';
		bumpAppVersion();
		const source = readFileSync(join(__dirname, '..', 'src', 'buildLabel.ts'), 'utf8');
		expect(source).toContain("export const BUILD_LABEL = \"0.0.1.test\"");
	});

	it('writes public/version.json for runtime build detection', () => {
		process.env.VITE_DEPLOY_ENV = 'test';
		bumpAppVersion();
		const manifest = JSON.parse(readFileSync(PUBLIC_VERSION_FILE, 'utf8'));
		expect(manifest.version).toBe('0.0.1.test');
		expect(typeof manifest.builtAt).toBe('string');
	});

	it('formats version string', () => {
		expect(formatAppVersion({major: 0, minor: 0, patch: 4}, 'test')).toBe('0.0.4.test');
	});

	it('continues from an existing saved counter', () => {
		writeFileSync(
			VERSION_FILE,
			`${JSON.stringify({environments: {test: {major: 0, minor: 0, patch: 12}}}, null, 2)}\n`,
			'utf8'
		);
		process.env.VITE_DEPLOY_ENV = 'test';
		expect(bumpAppVersion()).toBe('0.0.13.test');
	});
});
