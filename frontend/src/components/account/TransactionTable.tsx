// src/components/account/TransactionTable.tsx
import type {ReactElement} from 'react';
import {
	Box,
	Chip,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableContainer,
	TableHead,
	TablePagination,
	TableRow,
	Typography
} from '@mui/material';
import {
	ArrowDownward as WithdrawalIcon,
	ArrowUpward as DepositIcon,
	AttachMoney as LoanIcon,
	Percent as InterestIcon,
	Receipt as FeeIcon,
	SwapHoriz as TransferIcon
} from '@mui/icons-material';
import type {Transaction} from '../../services/transactionApi.ts';

// ============================================================================
// Types
// ============================================================================

interface TransactionTableProps {
	transactions: Transaction[];
	total: number;
	page: number;
	limit: number;
	onPageChange: (page: number) => void;
	onRowsPerPageChange: (limit: number) => void;
	isLoading?: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const transactionTypeConfig: Record<
	Transaction['transactionType'],
	{ label: string; icon: typeof DepositIcon; color: 'success' | 'error' | 'info' | 'warning' | 'default' }
> = {
	deposit: {label: 'Investment', icon: DepositIcon, color: 'success'},
	withdrawal: {label: 'Withdrawal', icon: WithdrawalIcon, color: 'error'},
	transfer_in: {label: 'Transfer In', icon: TransferIcon, color: 'success'},
	transfer_out: {label: 'Transfer Out', icon: TransferIcon, color: 'error'},
	interest: {label: 'Interest', icon: InterestIcon, color: 'success'},
	fee: {label: 'Fee', icon: FeeIcon, color: 'warning'},
	loan_disbursement: {label: 'Loan Disbursement', icon: LoanIcon, color: 'info'},
	loan_payment: {label: 'Loan Payment', icon: LoanIcon, color: 'default'}
};

const statusColors: Record<Transaction['status'], 'success' | 'warning' | 'error' | 'default'> = {
	completed: 'success',
	pending: 'warning',
	failed: 'error',
	reversed: 'default'
};

// Skeleton row indices for loading state
const SKELETON_ROWS: readonly number[] = [0, 1, 2, 3, 4];

// ============================================================================
// Helper Functions
// ============================================================================

function formatCurrency(value: string | number): string {
	const num = typeof value === 'string' ? parseFloat(value) : value;
	return new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency: 'USD',
		minimumFractionDigits: 2
	}).format(num);
}

function formatDate(dateString: string): string {
	return new Date(dateString).toLocaleDateString('en-US', {
		year: 'numeric',
		month: 'short',
		day: 'numeric'
	});
}

function formatTime(dateString: string): string {
	return new Date(dateString).toLocaleTimeString('en-US', {
		hour: 'numeric',
		minute: '2-digit'
	});
}

// ============================================================================
// Component
// ============================================================================

export default function TransactionTable({
											 transactions,
											 total,
											 page,
											 limit,
											 onPageChange,
											 onRowsPerPageChange,
											 isLoading = false
										 }: TransactionTableProps): ReactElement {
	const handleChangePage = (_event: unknown, newPage: number): void => {
		onPageChange(newPage + 1); // API uses 1-based pages
	};

	const handleChangeRowsPerPage = (event: React.ChangeEvent<HTMLInputElement>): void => {
		onRowsPerPageChange(parseInt(event.target.value, 10));
		onPageChange(1);
	};

	if (isLoading) {
		return (
			<Box>
				{SKELETON_ROWS.map((index) => (
					<Skeleton key={index} height={60} sx={{mb: 1}}/>
				))}
			</Box>
		);
	}

	if (transactions.length === 0) {
		return (
			<Box sx={{py: 4, textAlign: 'center'}}>
				<Typography variant="body1" color="text.secondary">
					No transactions found
				</Typography>
			</Box>
		);
	}

	return (
		<Box>
			<TableContainer>
				<Table size="small">
					<TableHead>
						<TableRow>
							<TableCell>Date</TableCell>
							<TableCell>Type</TableCell>
							<TableCell>Note</TableCell>
							<TableCell align="right">Amount</TableCell>
							<TableCell align="right">Balance</TableCell>
							<TableCell align="center">Status</TableCell>
						</TableRow>
					</TableHead>
					<TableBody>
						{transactions.map((tx) => {
							const config = transactionTypeConfig[tx.transactionType];
							const Icon = config.icon;
							const isCredit = ['deposit', 'transfer_in', 'interest', 'loan_disbursement'].includes(
								tx.transactionType
							);
							const note = tx.note ?? '-';
							const hasReferenceNumber =
								tx.referenceNumber !== null &&
								tx.referenceNumber !== '';

							return (
								<TableRow
									key={tx.transactionId}
									sx={{
										'&:last-child td, &:last-child th': {border: 0},
										'&:hover': {bgcolor: 'action.hover'}
									}}
								>
									<TableCell>
										<Typography variant="body2" fontWeight={500}>
											{formatDate(tx.createdAt)}
										</Typography>
										<Typography variant="caption" color="text.secondary">
											{formatTime(tx.createdAt)}
										</Typography>
									</TableCell>
									<TableCell>
										<Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
											<Box
												sx={{
													display: 'flex',
													alignItems: 'center',
													justifyContent: 'center',
													width: 28,
													height: 28,
													borderRadius: 1,
													bgcolor: `${config.color}.light`,
													color: `${config.color}.dark`
												}}
											>
												<Icon fontSize="small"/>
											</Box>
											<Typography variant="body2">{config.label}</Typography>
										</Box>
									</TableCell>
									<TableCell>
										<Typography variant="body2">
											{note !== '' ? note.replace("deposit", "investment") : '-'}
										</Typography>
										{hasReferenceNumber && (
											<Typography variant="caption" color="text.secondary">
												Ref: {tx.referenceNumber}
											</Typography>
										)}
									</TableCell>
									<TableCell align="right">
										<Typography
											variant="body2"
											fontWeight={500}
											color={isCredit ? 'success.main' : 'error.main'}
										>
											{isCredit ? '+' : '-'}
											{formatCurrency(tx.amount)}
										</Typography>
									</TableCell>
									<TableCell align="right">
										<Typography variant="body2" fontWeight={500}>
											{formatCurrency(tx.balanceAfter)}
										</Typography>
									</TableCell>
									<TableCell align="center">
										<Chip
											label={tx.status.charAt(0).toUpperCase() + tx.status.slice(1)}
											size="small"
											color={statusColors[tx.status]}
											sx={{fontWeight: 500, fontSize: '0.75rem'}}
										/>
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</TableContainer>

			<TablePagination
				component="div"
				count={total}
				page={page - 1} // MUI uses 0-based pages
				onPageChange={handleChangePage}
				rowsPerPage={limit}
				onRowsPerPageChange={handleChangeRowsPerPage}
				rowsPerPageOptions={[5, 10, 25, 50]}
				sx={{borderTop: 1, borderColor: 'divider'}}
			/>
		</Box>
	);
}