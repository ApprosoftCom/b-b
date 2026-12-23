import {type MouseEvent, type ReactElement} from 'react';
import {Link as RouterLink, useLocation, useNavigate} from 'react-router-dom';
import {
	Box,
	Button,
	Container,
	Link,
	Stack
} from '@mui/material';
import {logout, selectIsAuthenticated} from '../../features/auth/authSlice';
import {useLogoutMutation} from '../../services/authApi';
import {useAppDispatch, useAppSelector} from '../../store/hooks';

const NAVY = '#002147';
const GOLD = '#C59358';
const PAGE_BODY_BG = '#ffffff';

const NAV_ITEMS: {label: string; to: string}[] = [
	{label: 'How It Works', to: '/#how-it-works'},
	{label: 'Who We Serve', to: '/#who-we-serve'},
	{label: 'About', to: '/#about'},
	{label: 'Contact Us', to: '/contact'},
];

function scrollToHash(hash: string): void {
	if (!hash.startsWith('#')) return;
	const el = document.getElementById(hash.slice(1));
	if (el) {
		el.scrollIntoView({behavior: 'smooth'});
	}
}

export default function PublicSiteHeader(): ReactElement {
	const navigate = useNavigate();
	const location = useLocation();
	const dispatch = useAppDispatch();
	const isAuthenticated = useAppSelector(selectIsAuthenticated);
	const [logoutApi] = useLogoutMutation();

	const authButtonLabel = isAuthenticated ? 'Log Out' : 'Log In';
	const primaryDestination = isAuthenticated ? '/dashboard' : '/register';
	const primaryCtaLabel = isAuthenticated ? 'Dashboard' : 'Get Started';
	
	const goldButtonSx = {
		backgroundColor: GOLD,
		color: '#fff',
		fontWeight: 700,
		px: 3,
		py: 1.25,
		borderRadius: 2,
		textTransform: 'none' as const,
		fontSize: '1rem',
		'&:hover': {backgroundColor: '#b07d48'}
	};	
	
	const handleAuthButtonClick = async (): Promise<void> => {
		if (!isAuthenticated) {
			navigate('/login');
			return;
		}

		try {
			await logoutApi().unwrap();
		} catch {
			// Keep client state in sync even if API logout fails.
		}

		dispatch(logout());
		navigate('/login');
	};

	const handleNavClick = (to: string) => (event: MouseEvent<HTMLAnchorElement>): void => {
		const hashIndex = to.indexOf('#');
		if (hashIndex === -1) return;

		const path = to.slice(0, hashIndex) || '/';
		const hash = to.slice(hashIndex);
		if (location.pathname === path) {
			event.preventDefault();
			scrollToHash(hash);
			window.history.replaceState(null, '', to);
		}
	};
	
	return (
		<Box
			component="header"
			sx={{
				backgroundColor: PAGE_BODY_BG,
				borderBottom: '1px solid rgba(0, 33, 71, 0.08)',
				position: 'sticky',
				top: 0,
				zIndex: 20
			}}
		>
			<Container maxWidth="lg">
				<Stack
					direction={{xs: 'column', md: 'row'}}
					alignItems={{xs: 'center', md: 'center'}}
					justifyContent="space-between"
					sx={{py: 1.75, gap: 2}}
				>
					<Box
						component={RouterLink}
						to="/"
						aria-label="Bucket And Barrel home"
						sx={{display: 'inline-flex', lineHeight: 0}}
					>
						<Box
							component="img"
							src="/landing/main-logo-small.png"
							alt="Bucket And Barrel"
							sx={{height: {xs: 48, md: 52}, width: 'auto'}}
						/>
					</Box>
					<Stack
						direction="row"
						flexWrap="wrap"
						justifyContent="center"
						useFlexGap
						spacing={3}
						sx={{display: {xs: 'none', md: 'flex'}, color: NAVY}}
					>
						{NAV_ITEMS.map((item) => (
							<Link
								key={item.to}
								component={RouterLink}
								to={item.to}
								onClick={handleNavClick(item.to)}
								underline="hover"
								sx={{
									color: 'inherit',
									fontWeight: 600,
									fontSize: '0.9rem',
									'&:hover': {color: GOLD}
								}}
							>
								{item.label}
							</Link>
						))}
					</Stack>
					<Stack
						direction="row"
						spacing={1.5}
						alignItems="center"
						sx={{width: {xs: '100%', md: 'auto'}, justifyContent: {xs: 'center', md: 'flex-end'}}}
					>
						<Button variant="text" onClick={handleAuthButtonClick} sx={{color: NAVY, fontWeight: 700}}>
							{authButtonLabel}
						</Button>
						<Button variant="contained" component={RouterLink} to={primaryDestination} sx={goldButtonSx}>
							{primaryCtaLabel}
						</Button>
					</Stack>
				</Stack>
			</Container>
		</Box>
	);	
}