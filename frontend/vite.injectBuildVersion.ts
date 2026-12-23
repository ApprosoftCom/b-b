import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

export function readBuildLabelFromSource(rootDir: string): string {
	try {
		const source = readFileSync(join(rootDir, 'src', 'buildLabel.ts'), 'utf8');
		const match = source.match(/export const BUILD_LABEL = ("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*');/);
		if (match == null) return 'unknown.local';
		return JSON.parse(match[1].replace(/^'/, '"').replace(/'$/, '"')) as string;
	} catch {
		return 'unknown.local';
	}
}

/** Injects a build label into index.html so deployed SPAs can detect new releases. */
export function injectAppBuildVersionMeta(rootDir: string): Plugin {
	return {
		name: 'inject-app-build-version-meta',
		transformIndexHtml(html) {
			const label = readBuildLabelFromSource(rootDir);
			const tag = `<meta name="app-build-version" content="${label}" />`;
			if (html.includes('name="app-build-version"')) {
				return html.replace(/<meta\s+name="app-build-version"\s+content="[^"]*"\s*\/?>/i, tag);
			}
			return html.replace('<head>', `<head>\n    ${tag}`);
		},
	};
}
