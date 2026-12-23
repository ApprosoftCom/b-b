import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

const BRAND_TITLE = 'Bucket And Barrel';

const PAGE_TITLES: Record<string, string> = {
	'/about': 'About',
	'/contact': 'Contact',
	'/faq': 'FAQ',
	'/privacy-policy': 'Privacy Policy',
	'/login': 'Login',
	'/terms-and-conditions': 'Terms of Service',
	'/forgot-password': 'Forgot Password',
	'/reset-password': 'Reset Password',
	'/register': 'Register',
	'/dashboard': 'Dashboard',
	'/accounts': 'Account',
	'/funds': 'Funds',
	'/transactions': 'Transactions',
	'/dividend-transactions': 'Dividend Transactions',
	'/statements': 'Statements',
	'/profile': 'Profile',
	'/settings/communications': 'Communication Preferences',
	'/support': 'Support',
	'/documents': 'Documents',
	'/admin': 'Admin Dashboard',
	'/admin/requests': 'Fund Requests',
	'/admin/balances': 'Balances',
	'/admin/dividends': 'Dividends',
	'/admin/performance': 'Performance',
	'/admin/documents': 'Admin Documents',
	'/admin/user-documents': 'User Documents',
	'/admin/investors': 'Investors',
	'/admin/transactions': 'Admin Transactions',
	'/admin/funds': 'Admin Funds',
	'/admin/email-templates': 'Email Templates',
	'/admin/user-notifications': 'User Notifications',
	'/admin/support-tickets': 'Support Tickets',
	'/admin/cap': 'Fund Cap',
	'/super-admin/sql-query-runner': 'SQL Query Runner',
	'/super-admin/test-data': 'Test Data',
	'/super-admin/error-logs': 'Error Logs',
	'/super-admin/interest-projection': 'Interest Projection',
	'/super-admin/settings': 'System Settings',
	'/super-admin/users': 'User Management',
	'/super-admin/email-templates': 'Email Templates',
};

function normalizePathname(pathname: string): string {
	if (pathname === '/') {
		return pathname;
	}
	return pathname.replace(/\/+$/, '');
}

function titleForPathname(pathname: string): string {
	const normalizedPathname = normalizePathname(pathname);
	if (normalizedPathname === '/') {
		return BRAND_TITLE;
	}

	let pageTitle = PAGE_TITLES[normalizedPathname];
	if (pageTitle === undefined) {
		if (/^\/admin\/investors\/[^/]+$/.test(normalizedPathname)) {
			pageTitle = 'Investor Details';
		} else if (/^\/(?:funds|invest|withdraw)\/[^/]+$/.test(normalizedPathname)) {
			pageTitle = 'Fund Details';
		}
	}

	return pageTitle === undefined ? BRAND_TITLE : `${BRAND_TITLE} - ${pageTitle}`;
}

export default function DocumentTitle(): null {
	const { pathname } = useLocation();

	useEffect(() => {
		document.title = titleForPathname(pathname);
	}, [pathname]);

	return null;
}
