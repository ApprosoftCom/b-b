import {TableContainer, type TableContainerProps} from '@mui/material';
import type {SxProps, Theme} from '@mui/material/styles';

/** Shared horizontal-scroll styles for wide tables and DataGrid wrappers on small screens. */
export const horizontalScrollBoxSx: SxProps<Theme> = {
	width: '100%',
	maxWidth: '100%',
	minWidth: 0,
	overflowX: 'auto',
	WebkitOverflowScrolling: 'touch'
};

export default function ScrollableTableContainer({
	sx,
	...props
}: TableContainerProps): React.ReactElement {
	return (
		<TableContainer
			{...props}
			sx={[horizontalScrollBoxSx, ...(Array.isArray(sx) ? sx : sx != null ? [sx] : [])]}
		/>
	);
}
