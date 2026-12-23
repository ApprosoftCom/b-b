import { useEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

/**
 * Starts a newly opened page at the top instead of inheriting the previous
 * page's scroll offset. Back/forward keeps the restored position, and in-page
 * anchors (e.g. /#about) are left to the target page's own hash handling.
 */
export default function ScrollToTopOnNavigate(): null {
	const { pathname, hash } = useLocation();
	const navigationType = useNavigationType();
	const previousPathnameRef = useRef(pathname);

	useEffect(() => {
		const pathnameChanged = previousPathnameRef.current !== pathname;
		previousPathnameRef.current = pathname;

		if (!pathnameChanged || navigationType === 'POP' || hash !== '') {
			return;
		}

		window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
	}, [pathname, hash, navigationType]);

	return null;
}
