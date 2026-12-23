/// <reference types="vitest" />
import {defineConfig} from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'
import { fileURLToPath } from 'node:url'
import { injectAppBuildVersionMeta } from './vite.injectBuildVersion'

const frontendRoot = path.dirname(fileURLToPath(import.meta.url))

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
	plugins: [react(), injectAppBuildVersionMeta(frontendRoot)],
	define: {
		'import.meta.env.VITE_DEPLOY_ENV': JSON.stringify(
			process.env.VITE_DEPLOY_ENV ?? process.env.DEPLOY_ENV ?? (mode === 'production' ? '' : ''),
		),
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src')
		}
	},
	server: {
		port: 3000,
		proxy: {
			'/api': {
				target: process.env.VITE_API_PROXY_TARGET || 'http://flowstate.test:8080',
				changeOrigin: true,
				secure: false
			}
		}
	},
	test: {
		globals: true,
		environment: 'jsdom',
		setupFiles: './src/test/setup.ts',
		include: [
			'src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
			'scripts/**/*.test.mjs'
		],
		// RTK Query needs absolute URL in Node.js environment
		env: {
			VITE_API_URL: 'http://localhost/api'
		},
		coverage: {
			provider: 'v8',
			reporter: ['text', 'cobertura', 'html'],
			reportsDirectory: './coverage'
		}
	}
}))
