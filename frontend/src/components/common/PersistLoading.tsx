import {type ReactElement} from 'react';
import {Box, CircularProgress} from '@mui/material';

/**
 * Loading component shown while redux-persist rehydrates state.
 */
export function PersistLoading(): ReactElement {
	return (
		<Box
			sx={{
				display: 'flex',
				justifyContent: 'center',
				alignItems: 'center',
				minHeight: '100vh',
				backgroundColor: '#f9fafb'
			}}
		>
			<CircularProgress/>
		</Box>
	);
}
