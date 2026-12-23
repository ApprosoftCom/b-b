/// <reference types="vite/client" />

declare interface ImportMetaEnv {
	readonly VITE_APP_NAME: string;
	readonly VITE_API_URL: string;
	readonly VITE_DEBUG_LOGGING: string;
	readonly VITE_LOG_LEVEL: string;
	readonly VITE_BUILD_AUTO_REFRESH?: string;
	readonly VITE_BUILD_AUTO_REFRESH_INTERVAL_MS?: string;
	readonly VITE_DEPLOY_ENV?: string;
}
