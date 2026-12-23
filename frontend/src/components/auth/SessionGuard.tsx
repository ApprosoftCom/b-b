import { type ReactElement, type ReactNode, useEffect } from 'react';
import { useAppDispatch, useAppSelector } from '../../store/hooks';
import { selectIsAuthenticated } from '../../features/auth/authSlice';
import { forceAuthLogout, validateAuthSession } from '../../utils/authSession';

const SESSION_CHECK_INTERVAL_MS = 5 * 60 * 1000;

interface SessionGuardProps {
	children: ReactNode;
}

/**
 * Validates the server-side idle session while the user is authenticated.
 * On expiry, clears persisted auth and sends the user back to login.
 */
export default function SessionGuard({ children }: SessionGuardProps): ReactElement {
	const dispatch = useAppDispatch();
	const isAuthenticated = useAppSelector(selectIsAuthenticated);
	const accessToken = useAppSelector((state) => state.auth.accessToken);

	useEffect(() => {
		if (!isAuthenticated) {
			return;
		}

		const checkSession = async (): Promise<void> => {
			const valid = await validateAuthSession(accessToken);
			if (!valid) {
				await forceAuthLogout(dispatch, { sessionExpired: true });
			}
		};

		void checkSession();

		const onFocus = (): void => {
			void checkSession();
		};
		window.addEventListener('focus', onFocus);

		const intervalId = window.setInterval(() => {
			void checkSession();
		}, SESSION_CHECK_INTERVAL_MS);

		return () => {
			window.removeEventListener('focus', onFocus);
			window.clearInterval(intervalId);
		};
	}, [accessToken, dispatch, isAuthenticated]);

	return <>{children}</>;
}
