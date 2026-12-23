import {type ReactElement} from 'react';
import {Link as RouterLink } from 'react-router-dom';
import {
	Box,
	Container,
	Grid,
	Link,
	Stack,
	Typography
} from '@mui/material';
const OFF_WHITE = '#faf9f7';
const MUTED = '#4a5568';
const NAVY = '#002147';

export default function PublicSiteFooter(): ReactElement {	
	return (	
		<Box component="footer" sx={{backgroundColor: OFF_WHITE, py: 5, borderTop: '1px solid rgba(0, 33, 71, 0.06)'}}>
			<Container maxWidth="lg">
				<Grid container spacing={4}>
					<Grid size={{xs: 12, sm: 6, md: 6}}>
						<Box
							component={RouterLink}
							to="/"
							aria-label="Bucket And Barrel home"
							sx={{display: 'inline-flex', mb: 1, lineHeight: 0}}
						>
							<Box
								component="img"
								src="/landing/main-logo-small.png"
								alt="Bucket And Barrel"
								sx={{height: 44, width: 'auto'}}
							/>
						</Box>
						<Typography variant="body2" sx={{color: MUTED, lineHeight: 1.6}}>
							Private opportunities with professional guidance.
						</Typography>
					</Grid>
					<Grid size={{xs: 12, sm: 6, md: 2}}>
						<Typography component="h2" variant="subtitle2" sx={{fontWeight: 800, color: NAVY, mb: 1.5}}>
							Company
						</Typography>
						<Stack spacing={1}>
							<Link component={RouterLink} to="/#about" underline="hover" sx={{color: MUTED, fontSize: '0.9rem'}}>
								About
							</Link>
							<Link component={RouterLink} to="/contact" underline="hover" sx={{color: MUTED, fontSize: '0.9rem'}}>
								Contact Support
							</Link>
						</Stack>
					</Grid>
					<Grid size={{xs: 12, sm: 6, md: 2}}>
						<Typography component="h2" variant="subtitle2" sx={{fontWeight: 800, color: NAVY, mb: 1.5}}>
							Resources
						</Typography>
						<Stack spacing={1}>
							<Link component={RouterLink} to="/faq" underline="hover" sx={{color: MUTED, fontSize: '0.9rem'}}>
								FAQ
							</Link>
						</Stack>
					</Grid>
					<Grid size={{xs: 12, sm: 6, md: 2}}>
						<Typography component="h2" variant="subtitle2" sx={{fontWeight: 800, color: NAVY, mb: 1.5}}>
							Legal
						</Typography>
						<Stack spacing={1}>
							<Link component={RouterLink} to="/privacy-policy" underline="hover" sx={{color: MUTED, fontSize: '0.9rem'}}>
								Privacy Policy
							</Link>
							<Link component={RouterLink} to="/terms-and-conditions" underline="hover" sx={{color: MUTED, fontSize: '0.9rem'}}>
								Terms of Service
							</Link>
						</Stack>
					</Grid>
				</Grid>
				<Typography variant="caption" sx={{display: 'block', mt: 4, color: MUTED}}>
					© {new Date().getFullYear()} Bucket And Barrel. All rights reserved.
				</Typography>
			</Container>
		</Box>
	);
}