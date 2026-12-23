import {StrictMode} from 'react'
import {createRoot} from 'react-dom/client'
import {Provider} from 'react-redux'
import {PersistGate} from 'redux-persist/integration/react';
import {BrowserRouter} from 'react-router-dom';
import {ThemeProvider} from '@mui/material/styles';
import {CssBaseline} from "@mui/material";

import {persistor, store} from './store/store';
import {theme} from './theme';
import {PersistLoading} from './components/common/PersistLoading';
import {BUILD_LABEL} from './buildLabel';
import {
	bootstrapBuildAutoRefresh,
	resolvePollIntervalFromEnv,
} from './utils/buildAutoRefresh';
import App from './App'
import './index.css'

// MUI Data Grid Premium
import {LicenseInfo} from '@mui/x-license';

LicenseInfo.setLicenseKey('13efddd09831fe2879cd2b3800e97fafTz0xMTk0NTksRT0xNzkwMjA3OTk5MDAwLFM9cHJlbWl1bSxMTT1zdWJzY3JpcHRpb24sUFY9aW5pdGlhbCxLVj0y');

// Route-specific titles are applied by DocumentTitle after the app mounts.
document.title = 'Bucket And Barrel';

bootstrapBuildAutoRefresh({
	isProd: import.meta.env.PROD,
	deployEnv: import.meta.env.VITE_DEPLOY_ENV,
	buildLabel: BUILD_LABEL,
	explicitSetting: import.meta.env.VITE_BUILD_AUTO_REFRESH,
	intervalMs: resolvePollIntervalFromEnv(import.meta.env.VITE_BUILD_AUTO_REFRESH_INTERVAL_MS),
});

const rootElement = document.getElementById('root');

if (rootElement === null) {
	throw new Error('Root element not found');
}

createRoot(rootElement).render(
	<StrictMode>
		<Provider store={store}>
			<PersistGate loading={<PersistLoading/>} persistor={persistor}>
				<ThemeProvider theme={theme}>
					<CssBaseline/>
					<BrowserRouter>
						<App/>
					</BrowserRouter>
				</ThemeProvider>
			</PersistGate>
		</Provider>
	</StrictMode>
);
