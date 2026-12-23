import type { ReactElement } from 'react';
import { Typography } from '@mui/material';

interface VisuallyHiddenPageHeadingProps {
	children: string;
}

/** Provides a page-level heading without changing an established form layout. */
export default function VisuallyHiddenPageHeading({
	children,
}: VisuallyHiddenPageHeadingProps): ReactElement {
	return (
		<Typography
			component="h1"
			sx={{
				position: 'absolute',
				width: 1,
				height: 1,
				p: 0,
				m: -1,
				overflow: 'hidden',
				clip: 'rect(0 0 0 0)',
				whiteSpace: 'nowrap',
				border: 0,
			}}
		>
			{children}
		</Typography>
	);
}
