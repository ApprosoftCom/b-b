import {type ReactElement, type ReactNode} from "react";
import {Navigate, Route, Routes, useLocation} from 'react-router-dom';

// Public Pages
import LoginPage from './pages/public/LoginPage';
import ForgotPasswordPage from './pages/public/ForgotPasswordPage';
import ResetPasswordPage from './pages/public/ResetPasswordPage';
import SqlQueryRunnerPage from './pages/public/SqlQueryRunnerPage';
import RegisterPage from './pages/public/RegisterPage';
import LandingPage from './pages/public/LandingPage';
import AccreditationInformationPage from './pages/public/AccreditationInformationPage';
import ContactPage from './pages/public/ContactPage';
import TermsAndConditionsPage from './pages/public/TermsAndConditionsPage';
import FaqPage from './pages/public/FaqPage';
import PrivacyPolicyPage from './pages/public/PrivacyPolicyPage';

// Investor Pages
import AccountPage from './pages/investor/AccountPage';
import DashboardPage from './pages/investor/DashboardPage';
import DocumentsPage from './pages/investor/DocumentsPage';
import FundDetailPage from './pages/investor/FundDetailPage';
import FundsPage from './pages/investor/FundsPage';
import ProfilePage from './pages/investor/ProfilePage';
import CommunicationsPage from './pages/settings/CommunicationsPage';
import SupportTicketPage from './pages/investor/SupportTicketPage';
import StatementsPage from './pages/investor/StatementsPage';
import TransactionsPage from './pages/investor/TransactionsPage';
import DividendTransactionsPage from './pages/investor/DividendTransactionsPage';

// Admin Pages
import AdminDashboardPage from './pages/admin/AdminDashboardPage';
import AdminInvestorDetailPage from './pages/admin/AdminInvestorDetailPage';
import AdminTransactionsPage from './pages/admin/AdminTransactionsPage';
import AdminFundsPage from './pages/admin/AdminFundsPage';
import AdminRequestsPage from './pages/admin/AdminRequestsPage';
import AdminBalancesPage from './pages/admin/AdminBalancesPage';
import AdminDividendsPage from './pages/admin/AdminDividendsPage';
import AdminPerformancePage from './pages/admin/AdminPerformancePage';
import AdminDocumentsPage from './pages/admin/AdminDocumentsPage';
import AdminUserDocumentsPage from './pages/admin/AdminUserDocumentsPage';
import AdminEmailTemplatesPage from './pages/admin/AdminEmailTemplatesPage';
import AdminUserNotificationsPage from './pages/admin/AdminUserNotificationsPage';
import AdminCapPage from './pages/admin/AdminCapPage';
import AdminSupportTicketsPage from './pages/admin/AdminSupportTicketsPage';

// Super Admin Pages
import TestDataPage from './pages/superadmin/TestDataPage';
import UserManagementPage from './pages/superadmin/UserManagementPage';
import InterestProjectionPage from './pages/superadmin/InterestProjectionPage';

// Layout
import InvestorLayout from './layouts/InvestorLayout';

// Redux
import {selectIsAdmin, selectIsAuthenticated, selectIsSuperAdmin} from "./features/auth/authSlice";
import {useAppSelector} from './store/hooks';
import {logger} from './utils/logger';
import ErrorLogsPage from "./pages/superadmin/ErrorLogsPage.tsx";
import SystemSettingsPage from "./pages/superadmin/SystemSettingsPage.tsx";
import {useGetDocumentsQuery} from "./services/documentsApi";
import SessionGuard from './components/auth/SessionGuard';
import DocumentTitle from './components/routing/DocumentTitle';
import ScrollToTopOnNavigate from './components/routing/ScrollToTopOnNavigate';

// ============================================================================
// Route Guards
// ============================================================================

interface ProtectedRouteProps {
	children?: ReactNode;
}

function ProtectedRoute({children}: ProtectedRouteProps): ReactElement {
	const isAuthenticated = useAppSelector(selectIsAuthenticated);
	const isAdmin = useAppSelector(selectIsAdmin);
	const location = useLocation();
	const {data: documentsData} = useGetDocumentsQuery(undefined, {skip: !isAuthenticated || isAdmin});

	logger.debug('ProtectedRoute check:', {isAuthenticated});

	if (!isAuthenticated) {
		logger.debug('Not authenticated, redirecting to login');
		return <Navigate to="/login" replace/>;
	}

	// Signup-gating for investors: until registration document is completed,
	// allow only dashboard/documents views.
	if (!isAdmin) {
		const documents = documentsData?.documents ?? [];
		const hasPendingRegistrationDoc = documents.some((doc) => {
			const category = String(doc.category ?? '').toLowerCase();
			const isRegistration = category === 'registration' || String(doc.name ?? '').toLowerCase().includes('signup agreement');
			const requiresSignature = Boolean(doc.requiresSignature ?? false);
			return isRegistration && requiresSignature && doc.status !== 'document.completed';
		});

		const allowedWhenPending = location.pathname === '/dashboard' || location.pathname === '/documents' || location.pathname === '/support';
		if (hasPendingRegistrationDoc && !allowedWhenPending) {
			return <Navigate to="/dashboard" replace/>;
		}
	}

	return <>{children}</>;
}

interface AdminRouteProps {
	children?: ReactNode;
}

function AdminRoute({children}: AdminRouteProps): ReactElement {
	const isAdmin = useAppSelector(selectIsAdmin);

	if (!isAdmin) {
		logger.debug('Not admin, redirecting to dashboard');
		return <Navigate to="/dashboard" replace/>;
	}

	return <>{children}</>;
}

interface SuperAdminRouteProps {
	children?: ReactNode;
}

function SuperAdminRoute({children}: SuperAdminRouteProps): ReactElement {
	const isSuperAdmin = useAppSelector(selectIsSuperAdmin);

	if (!isSuperAdmin) {
		logger.debug('Not super admin, redirecting to dashboard');
		return <Navigate to="/dashboard" replace/>;
	}

	return <>{children}</>;
}

// ============================================================================
// App Component
// ============================================================================

function App(): ReactElement {
	return (
		<SessionGuard>
		<DocumentTitle/>
		<ScrollToTopOnNavigate/>
		<Routes>
			{/* Public Routes */}
			<Route path="/" element={<LandingPage/>}/>
			<Route path="/about" element={<AccreditationInformationPage/>}/>
			<Route path="/contact" element={<ContactPage/>}/>
			<Route path="/faq" element={<FaqPage/>}/>
			<Route path="/privacy-policy" element={<PrivacyPolicyPage/>}/>
			<Route path="/login" element={<LoginPage/>}/>
			<Route path="/terms-and-conditions" element={<TermsAndConditionsPage/>}/>
			<Route path="/forgot-password" element={<ForgotPasswordPage/>}/>
			<Route path="/reset-password" element={<ResetPasswordPage/>}/>
			<Route path="/register" element={<RegisterPage/>}/>
			<Route path="/super-admin/sql-query-runner" element={<SqlQueryRunnerPage/>}/>		

			{/* Protected Routes with layout */}
			<Route
				element={
					<ProtectedRoute>
						<InvestorLayout/>
					</ProtectedRoute>
				}
			>
				{/* Investor Routes */}
				<Route path="/dashboard" element={<DashboardPage/>}/>
				<Route path="/accounts" element={<AccountPage/>}/>
				<Route path="/funds" element={<FundsPage />} />
				<Route path="/funds/:id" element={<FundDetailPage />} />				
				<Route path="/transactions" element={<TransactionsPage/>}/>
				<Route path="/dividend-transactions" element={<DividendTransactionsPage/>}/>
				<Route path="/statements" element={<StatementsPage/>}/>
				<Route path="/invest/:id" element={<FundDetailPage />} />
				<Route path="/withdraw/:id" element={<FundDetailPage />} />
				<Route path="/profile" element={<ProfilePage/>}/>
				<Route path="/settings/communications" element={<CommunicationsPage/>}/>
				<Route path="/support" element={<SupportTicketPage/>}/>
				<Route path="/documents" element={<DocumentsPage/>}/>

				{/* Admin Routes */}
				<Route
					path="/admin"
					element={
						<AdminRoute>
							<AdminDashboardPage/>
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/requests"
					element={
						<AdminRoute>
							<AdminRequestsPage/>
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/balances"
					element={
						<AdminRoute>
							<AdminBalancesPage/>
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/dividends"
					element={
						<AdminRoute>
							<AdminDividendsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/performance"
					element={
						<AdminRoute>
							<AdminPerformancePage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/documents"
					element={
						<AdminRoute>
							<AdminDocumentsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/user-documents"
					element={
						<AdminRoute>
							<AdminUserDocumentsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/investors"
					element={
						<AdminRoute>
							<AdminDashboardPage/>
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/investors/:investorId"
					element={
						<AdminRoute>
							<AdminInvestorDetailPage/>
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/transactions"
					element={
						<AdminRoute>
							<AdminTransactionsPage/>
						</AdminRoute>
					}
				/>

				<Route
					path="/admin/funds"
					element={
						<AdminRoute>
							<AdminFundsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/email-templates"
					element={
						<AdminRoute>
							<AdminEmailTemplatesPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/user-notifications"
					element={
						<AdminRoute>
							<AdminUserNotificationsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/support-tickets"
					element={
						<AdminRoute>
							<AdminSupportTicketsPage />
						</AdminRoute>
					}
				/>
				<Route
					path="/admin/cap"
					element={
						<AdminRoute>
							<AdminCapPage />
						</AdminRoute>
					}
				/>
				
				{/* Super Admin Routes */}
				<Route
					path="/super-admin/sql-query-runner"
					element={
						<SuperAdminRoute>
							<SqlQueryRunnerPage/>
						</SuperAdminRoute>
					}
				/>				
				<Route
					path="/super-admin/test-data"
					element={
						<SuperAdminRoute>
							<TestDataPage/>
						</SuperAdminRoute>
					}
				/>
				<Route
					path="/super-admin/error-logs"
					element={
						<SuperAdminRoute>
							<ErrorLogsPage/>
						</SuperAdminRoute>
					}
				/>
				<Route
					path="/super-admin/interest-projection"
					element={
						<SuperAdminRoute>
							<InterestProjectionPage/>
						</SuperAdminRoute>
					}
				/>
				<Route
					path="/super-admin/settings"
					element={
						<SuperAdminRoute>
							<SystemSettingsPage/>
						</SuperAdminRoute>
					}
				/>
				<Route
					path="/super-admin/users"
					element={
						<SuperAdminRoute>
							<UserManagementPage/>
						</SuperAdminRoute>
					}
				/>
				<Route
					path="/super-admin/email-templates"
					element={
						<SuperAdminRoute>
							<AdminEmailTemplatesPage />
						</SuperAdminRoute>
					}
				/>
			</Route>

			{/* Default Route */}
			<Route path="/" element={<Navigate to="/login" replace/>}/>

			{/* 404 */}
			<Route path="*" element={<Navigate to="/login" replace/>}/>
		</Routes>
		</SessionGuard>
	);
}

export default App;