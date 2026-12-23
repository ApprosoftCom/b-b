import { Paper, Typography, Box, Button, Link } from '@mui/material';
import { useNavigate } from 'react-router-dom';
import { useGetFundLedgerTransactionsQuery, type FundLedgerTransaction } from '../../services/transactionApi';
import { formatShareCount, roundPurchaseShares } from '../../utils/fundShares';
import { signedLedgerAmount } from '../../utils/monthlyLedgerIncome';

import {
    ScheduleOutlined as PendingIcon,
    DescriptionOutlined as StatementIcon,
    ArrowUpward as PositiveIcon,
    ArrowDownward as NegativeIcon,
} from '@mui/icons-material';
interface Props {
    accountId: number;
}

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

function formatDisplayValue(
    status: string,
    amount: string,
    isCredit: boolean,
    hasStatementNote: boolean,
): { label: string; color: string; isLink: boolean } {
    const normalizedStatus = String(status ?? '').trim().toLowerCase();
    if (hasStatementNote) {
        return { label: 'View', color: '#2563eb', isLink: true };
    }
    if (normalizedStatus === 'pending') {
        return { label: 'Pending', color: '#f59e0b', isLink: false };
    }
    const prefix = isCredit ? '+' : '-';
    return {
        label: `${prefix}${formatCurrency(amount)}`,
        color: isCredit ? '#16a34a' : '#dc2626',
        isLink: false,
    };
}

function normalizeType(type: string): string {
    return String(type ?? '').trim().toLowerCase();
}

function isCompletedLedgerStatus(status: string): boolean {
    const normalizedStatus = String(status ?? '').trim().toLowerCase();
    return normalizedStatus === 'completed' || normalizedStatus === 'approved';
}

function resolveWithdrawalShareCount(
    shares: string | null | undefined,
    amount: string,
    purchasedSharePrice: string | null | undefined,
): number | null {
    const sharesRaw = shares?.trim();
    if (sharesRaw != null && sharesRaw !== '') {
        const count = roundPurchaseShares(Number(sharesRaw));
        if (Number.isFinite(count) && count > 0) {
            return count;
        }
    }

    const amountNum = Number(amount);
    const price = Number(purchasedSharePrice ?? '');
    if (Number.isFinite(amountNum) && amountNum > 0 && Number.isFinite(price) && price > 0) {
        const count = roundPurchaseShares(amountNum / price);
        const expected = Number((count * price).toFixed(2));
        if (count > 0 && Math.abs(expected - amountNum) <= 0.01) {
            return count;
        }
    }

    return null;
}

function formatSharesSoldTitle(shareCount: number | null): string {
    if (shareCount == null) {
        return 'Shares Sold';
    }
    const label = `${formatShareCount(shareCount)} share${shareCount === 1 ? '' : 's'}`;
    return `Shares Sold (${label})`;
}

function createActivityRow(tx: FundLedgerTransaction) {
    const normalizedType = normalizeType(tx.type);
    const normalizedStatus = String(tx.status ?? '').trim().toLowerCase();
    const note = String(tx.note ?? '').trim();
    const hasStatementNote = /statement/i.test(note);
    const isPurchase = normalizedType === 'deposit' || normalizedType === 'add_funds' || normalizedType === 'purchase_shares';
    const isWithdrawal = normalizedType === 'withdrawal';
    const isDividend = normalizedType === 'dividend';
    const isCompleted = isCompletedLedgerStatus(tx.status);
    const amountNum = Number(tx.amount);
    const isCredit = signedLedgerAmount(tx.type, amountNum) > 0;
    const fundLabel = tx.fundName || `Investment ${String(tx.fundId)}`;
    const withdrawalShareCount = isWithdrawal
        ? resolveWithdrawalShareCount(tx.shares, tx.amount, tx.purchasedSharePrice)
        : null;

    const rowTitle = hasStatementNote
        ? 'Monthly Statement Available'
        : isPurchase && isCompleted
            ? 'Share Purchase Completed'
            : isPurchase && normalizedStatus === 'pending'
                ? 'Share Purchase Requested'
                : isWithdrawal && normalizedStatus === 'pending'
                    ? withdrawalShareCount != null
                        ? `Withdrawal Requested · ${formatShareCount(withdrawalShareCount)} share${withdrawalShareCount === 1 ? '' : 's'}`
                        : 'Withdrawal Requested'
                    : isWithdrawal && isCompleted
                        ? formatSharesSoldTitle(withdrawalShareCount)
                        : isDividend && isCompleted
                            ? 'Dividend Received'
                            : isDividend && normalizedStatus === 'pending'
                                ? 'Dividend Pending'
                                : normalizedType === 'gain'
                                    ? 'Monthly Gain Posted'
                                    : normalizedType === 'loss'
                                        ? 'Monthly Loss Posted'
                                        : 'Account Activity';

    const rowSubtitle = hasStatementNote
        ? note || 'Monthly account statement'
        : fundLabel;

    const icon = hasStatementNote
        ? StatementIcon
        : normalizedStatus === 'pending'
            ? PendingIcon
            : isCredit
                ? PositiveIcon
                : NegativeIcon;

    const iconColors = hasStatementNote
        ? { bg: '#e6efff', fg: '#2563eb' }
        : normalizedStatus === 'pending'
            ? { bg: '#fff4df', fg: '#f59e0b' }
            : isCredit
                ? { bg: '#e9f8ef', fg: '#16a34a' }
                : { bg: '#ffe8e8', fg: '#dc2626' };

    const txDate = tx.effectiveDate ?? tx.createdAt ?? '';
    const rightSide = formatDisplayValue(tx.status, tx.amount, isCredit, hasStatementNote);

    return {
        id: tx.id,
        title: rowTitle,
        subtitle: rowSubtitle,
        dateLabel: txDate ? formatDate(txDate) : '-',
        rightLabel: rightSide.label,
        rightColor: rightSide.color,
        rightIsLink: rightSide.isLink,
        icon,
        iconBg: iconColors.bg,
        iconColor: iconColors.fg,
    };
}

export default function RecentActivityTable({ accountId }: Props) {
    const navigate = useNavigate();
    const { data, isLoading, isError, refetch } = useGetFundLedgerTransactionsQuery(
        undefined,
        {
            skip: accountId === 0,
            refetchOnMountOrArgChange: true,
            pollingInterval: 10000
        }
    );
    const transactions = (data?.transactions ?? []).slice(0, 4).map(createActivityRow);

    return (
		<Paper sx={{ p: { xs: 1.5, sm: 2 }, minWidth: 0 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                <Typography variant="h6" fontWeight="bold">
                    Recent Activity
                </Typography>
                <Button size="small" variant="text" onClick={() => navigate('/transactions')}>
                    View All
                </Button>
            </Box>

            {isError && (
                <Box sx={{ mb: 2, display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Typography variant="caption" color="error">
                        Failed to load transactions.
                    </Typography>
                    <Button size="small" onClick={() => refetch()}>
                        Retry
                    </Button>
                </Box>
            )}

            {isLoading ? (
                <Box sx={{ py: 2 }}>
                    <Typography variant="body2" color="text.secondary">Loading recent activity...</Typography>
                </Box>
            ) : transactions.length === 0 ? (
                <Box sx={{ py: 2 }}>
                    <Typography variant="body2" color="text.secondary">No recent activity</Typography>
                </Box>
            ) : (
                <Box sx={{ display: 'grid' }}>
                    {transactions.map((row, idx) => {
                        const Icon = row.icon;
                        return (
                            <Box
                                key={row.id}
                                sx={{
                                    display: 'flex',
                                    flexDirection: { xs: 'column', sm: 'row' },
                                    alignItems: { xs: 'stretch', sm: 'center' },
                                    gap: { xs: 0.75, sm: 1.25 },
                                    py: 1.25,
                                    borderBottom: idx < transactions.length - 1 ? '1px solid' : 'none',
                                    borderColor: 'divider',
                                }}
                            >
                                <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.25, minWidth: 0, flex: 1 }}>
                                <Box
                                    sx={{
                                        width: 38,
                                        height: 38,
                                        borderRadius: '50%',
                                        bgcolor: row.iconBg,
                                        color: row.iconColor,
                                        display: 'grid',
                                        placeItems: 'center',
                                        flexShrink: 0,
                                    }}
                                >
                                    <Icon fontSize="small" />
                                </Box>
                                <Box sx={{ minWidth: 0, flex: 1 }}>
                                    <Typography variant="body2" fontWeight={700} sx={{ wordBreak: 'break-word' }} title={row.title}>
                                        {row.title}
                                    </Typography>
                                    <Typography variant="body2" color="text.secondary" sx={{ wordBreak: 'break-word' }} title={row.subtitle}>
                                        {row.subtitle}
                                    </Typography>
                                </Box>
                                </Box>
                                <Box
                                    sx={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: 1.5,
                                        pl: { xs: 6.75, sm: 0 },
                                        flexShrink: 0,
                                    }}
                                >
                                <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                                    {row.dateLabel}
                                </Typography>
                                {row.rightIsLink ? (
                                    <Link
                                        component="button"
                                        type="button"
                                        underline="hover"
                                        onClick={() => navigate('/transactions')}
                                        sx={{ color: row.rightColor, fontWeight: 700, fontSize: '1rem', whiteSpace: 'nowrap' }}
                                    >
                                        {row.rightLabel}
                                    </Link>
                                ) : (
                                    <Typography
                                        variant="body2"
                                        fontWeight={700}
                                        sx={{ color: row.rightColor, whiteSpace: 'nowrap' }}
                                    >
                                        {row.rightLabel}
                                    </Typography>
                                )}
                                </Box>
                            </Box>
                        );
                    })}
                </Box>
            )}
        </Paper>
    );
}

