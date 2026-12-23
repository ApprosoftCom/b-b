import { useMemo } from 'react';
import type { ReactElement } from 'react';
import {
	Alert,
	Chip,
	Link,
	Paper,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableRow,
	Typography,
} from '@mui/material';
import ScrollableTableContainer from '../ScrollableTableContainer';
import { Link as RouterLink } from 'react-router-dom';
import { dashboardColors } from '../../theme';
import { useGetFundRequestsQuery, type FundCashflowRequest } from '../../services/fundsApi';
import { formatShareCount, roundPurchaseShares } from '../../utils/fundShares';
import { transactionTypeChipSx } from '../../utils/transactionDisplay';

const purchaseRequestTableHeadCellSx = {
	fontWeight: 700,
	color: 'text.primary',
	borderBottom: '1px solid',
	borderColor: 'divider',
	bgcolor: 'grey.50',
	px: 1.5,
	py: 1,
	fontSize: '0.875rem',
	whiteSpace: 'nowrap',
} as const;

const purchaseRequestTableBodyCellSx = {
	px: 1.5,
	py: 1.25,
	borderBottom: '1px solid',
	borderColor: 'divider',
	fontSize: '0.875rem',
	verticalAlign: 'middle',
} as const;

/** Shrink-to-fit column for the short type chip (e.g. "Purchase"). */
const purchaseRequestTypeCellSx = {
	width: '1%',
	whiteSpace: 'nowrap',
	px: 0.5,
	pr: 0.75,
	py: 0.75,
} as const;

/** Overrides the global 9.5rem type-chip width for this narrow table column. */
const purchaseRequestTypeChipSx = {
	minWidth: 'auto',
	width: 'auto',
	'& .MuiChip-label': {
		width: 'auto',
		px: 0.75,
		py: 0.125,
		display: 'inline',
		textAlign: 'left',
	},
} as const;

const pendingStatusChipSx = {
	fontWeight: 600,
	fontSize: '0.75rem',
	bgcolor: '#fff4e6',
	color: '#ea580c',
} as const;

function formatStatusLabel(status: string): string {
	const normalized = status.trim().toLowerCase();
	if (normalized === '') return '—';
	return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function formatRequestTypeLabel(requestType: string): string {
	const normalized = String(requestType).trim().toLowerCase();
	if (normalized === 'add_funds') return 'Purchase';
	return normalized.replace(/_/g, ' ');
}

function formatRequestNote(request: FundCashflowRequest): string {
	const status = request.status.trim().toLowerCase();
	if (status === 'rejected') {
		const reason = request.reason?.trim();
		return reason ? `Rejected: ${reason}` : 'Request rejected';
	}
	if (status === 'pending') {
		return request.notes?.trim() || request.reason?.trim() || 'Pending admin approval';
	}
	if (status === 'approved') {
		return request.notes?.trim() || 'Approved by admin';
	}
	const notes = request.notes?.trim();
	return notes !== '' && notes != null ? notes : '—';
}

function formatCurrency(value: string): string {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return '—';
	return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 }).format(amount);
}

function formatPurchaseSharesCell(shares: string | null, amount: string): string {
	if (shares == null || shares.trim() === '') {
		return '—';
	}
	const count = roundPurchaseShares(Number(shares));
	if (!Number.isFinite(count) || count <= 0) {
		return '—';
	}
	const shareLabel = `${formatShareCount(count)} share${count === 1 ? '' : 's'}`;
	const amountNum = Number(amount);
	if (Number.isFinite(amountNum) && amountNum > 0) {
		const price = Number((amountNum / count).toFixed(4));
		if (Number.isFinite(price) && price > 0) {
			return `${shareLabel} @ $${price.toFixed(2)}`;
		}
	}
	return shareLabel;
}

function formatDate(iso: string): string {
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return '—';
	return parsed.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

interface Props {
	fundNameById: Map<string, string>;
	pollingIntervalMs?: number;
	skip?: boolean;
}

export default function LatestSharePurchaseRequestSection({
	fundNameById,
	pollingIntervalMs = 15000,
	skip = false,
}: Props): ReactElement {
	const { data, isLoading, isError } = useGetFundRequestsQuery(undefined, {
		skip,
		refetchOnMountOrArgChange: true,
		refetchOnFocus: true,
		refetchOnReconnect: true,
		pollingInterval: skip ? 0 : pollingIntervalMs,
	});

	const latestPurchase = useMemo(() => {
		const purchases = (data?.requests ?? []).filter(
			(r) => String(r.requestType).trim().toLowerCase() === 'add_funds',
		);
		return purchases.length > 0 ? purchases[0] : null;
	}, [data?.requests]);

	const showInitialLoading = isLoading && latestPurchase == null;
	const fundName =
		latestPurchase == null
			? ''
			: fundNameById.get(latestPurchase.fundId) ?? `Investment ${latestPurchase.fundId}`;

	if (showInitialLoading) {
		return (
			<Paper sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0, overflow: 'hidden' }}>
				<Skeleton variant="text" width={280} height={32} sx={{ mb: 1 }} />
				<Skeleton variant="rounded" height={120} />
			</Paper>
		);
	}

	return (
		<Paper sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0, overflow: 'hidden' }}>
			<Typography variant="h6" fontWeight="bold" gutterBottom sx={{ mb: 0.5 }}>
				Latest share purchase request
			</Typography>

			{isError && latestPurchase == null ? (
				<Alert severity="error">Unable to load your share purchase requests. Please try again later.</Alert>
			) : latestPurchase == null ? (
				<Alert severity="info">No share purchase requests yet. Use Purchase Shares on an investment to submit one.</Alert>
			) : (
				<>
					<ScrollableTableContainer
						sx={{
							border: '1px solid',
							borderColor: 'divider',
							borderRadius: 2,
							bgcolor: 'background.paper',
						}}
					>
						<Table size="medium">
							<TableHead>
								<TableRow>
									<TableCell sx={purchaseRequestTableHeadCellSx}>Submitted</TableCell>
									<TableCell sx={purchaseRequestTableHeadCellSx}>Investment</TableCell>
									<TableCell sx={{ ...purchaseRequestTableHeadCellSx, ...purchaseRequestTypeCellSx }}>
										Type
									</TableCell>
									<TableCell sx={purchaseRequestTableHeadCellSx} align="right">Shares</TableCell>
									<TableCell sx={purchaseRequestTableHeadCellSx} align="right">Amount</TableCell>
									<TableCell sx={purchaseRequestTableHeadCellSx} align="center">Status</TableCell>
									<TableCell sx={purchaseRequestTableHeadCellSx}>Note</TableCell>
								</TableRow>
							</TableHead>
							<TableBody>
								<TableRow
									hover
									sx={{
										'&:last-child td': { borderBottom: 0 },
										'&:hover': { bgcolor: 'grey.50' },
									}}
								>
									<TableCell sx={purchaseRequestTableBodyCellSx}>
										{formatDate(latestPurchase.createdAt)}
									</TableCell>
									<TableCell sx={{ ...purchaseRequestTableBodyCellSx, fontWeight: 700 }}>
										{fundName}
									</TableCell>
									<TableCell sx={{ ...purchaseRequestTableBodyCellSx, ...purchaseRequestTypeCellSx }}>
										<Chip
											size="small"
											label={formatRequestTypeLabel(latestPurchase.requestType)}
											sx={{
												...transactionTypeChipSx(latestPurchase.requestType),
												...purchaseRequestTypeChipSx,
											}}
										/>
									</TableCell>
									<TableCell sx={purchaseRequestTableBodyCellSx} align="right">
										{formatPurchaseSharesCell(latestPurchase.shares, latestPurchase.amount)}
									</TableCell>
									<TableCell
										sx={{ ...purchaseRequestTableBodyCellSx, fontWeight: 700 }}
										align="right"
									>
										{formatCurrency(latestPurchase.amount)}
									</TableCell>
									<TableCell sx={purchaseRequestTableBodyCellSx} align="center">
										{(() => {
											const normalizedStatus = latestPurchase.status.trim().toLowerCase();
											const isCompleted = normalizedStatus === 'completed';
											const isApproved = normalizedStatus === 'approved';
											const isPending = normalizedStatus === 'pending';
											const useBrandCompleted = isCompleted || isApproved;
											return (
												<Chip
													size="small"
													label={formatStatusLabel(latestPurchase.status)}
													color={
														useBrandCompleted || isPending
															? undefined
															: normalizedStatus === 'rejected' || normalizedStatus === 'failed'
																? 'error'
																: 'default'
													}
													sx={{
														...(useBrandCompleted
															? {
																	fontWeight: 600,
																	fontSize: '0.75rem',
																	bgcolor: dashboardColors.graphAndIconBg,
																	color: dashboardColors.graphAndIconFg,
																}
															: isPending
																? pendingStatusChipSx
																: {
																		fontWeight: 600,
																		fontSize: '0.75rem',
																	}),
													}}
												/>
											);
										})()}
									</TableCell>
									<TableCell sx={{ ...purchaseRequestTableBodyCellSx, maxWidth: 280 }}>
										<Typography
											variant="body2"
											sx={{ whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: 1.4 }}
										>
											{formatRequestNote(latestPurchase)}
										</Typography>
									</TableCell>
								</TableRow>
							</TableBody>
						</Table>
					</ScrollableTableContainer>
					<Typography variant="body2" color="text.secondary" sx={{ mt: 1.25 }}>
						Most recent share purchase submissions and status updates.{' '}
						<Link component={RouterLink} to="/transactions" underline="hover">
							View full history
						</Link>
					</Typography>
				</>
			)}
		</Paper>
	);
}
