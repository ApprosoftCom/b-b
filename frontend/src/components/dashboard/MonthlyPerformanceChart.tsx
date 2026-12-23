import React, { useMemo } from 'react';
import Highcharts from '../../utils/highchartsSetup';
import HighchartsReact from 'highcharts-react-official';
import { Box, Paper, Typography } from '@mui/material';
import { useGetFundLedgerTransactionsQuery } from '../../services/transactionApi';
import { dashboardColors } from '../../theme';
import { formatTransactionTypeLabel } from '../../utils/transactionDisplay';
import {
	buildMonthlyTypeDisplays,
	currentUtcCalendarMonthKey,
	formatCalendarMonthLabel,
	isExcludedMonthlyPerformanceType,
	resolveCurrentMonthLedgerActivity,
} from '../../utils/monthlyLedgerIncome';

interface MonthlyPerformanceChartProps {
    accountId: number;
}

function formatMonthLabel(monthKey: string): string {
    const [yearRaw, monthRaw] = monthKey.split('-');
    const year = Number(yearRaw);
    const month = Number(monthRaw);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        return monthKey;
    }
    return new Date(year, month - 1, 1).toLocaleString('en-US', { month: 'short', year: '2-digit' });
}

function formatCurrency(value: number): string {
    return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
    }).format(value);
}

function formatSignedCurrency(value: number): string {
    const abs = Math.abs(value);
    return `${value >= 0 ? '+' : '-'}${formatCurrency(abs)}`;
}

function valueColor(value: number): string {
    if (value > 0) return dashboardColors.graphAndIconBg;
    if (value < 0) return 'error.main';
    return 'text.secondary';
}

export default function MonthlyPerformanceChart({ accountId }: MonthlyPerformanceChartProps): React.ReactElement {
    const { data: transactionData, isLoading, isError } = useGetFundLedgerTransactionsQuery(
        undefined,
        {
            skip: accountId === 0,
            refetchOnMountOrArgChange: true,
            pollingInterval: 10000
        }
    );

    const currentMonthKey = currentUtcCalendarMonthKey();
    const currentMonthLabel = formatCalendarMonthLabel(currentMonthKey);

    const currentMonthActivity = useMemo(
        () => resolveCurrentMonthLedgerActivity(
            transactionData?.monthlyActivity,
            transactionData?.transactions,
            currentMonthKey
        ),
        [transactionData?.monthlyActivity, transactionData?.transactions, currentMonthKey]
    );

    const currentMonthTypeDisplays = useMemo(
        () => buildMonthlyTypeDisplays(currentMonthActivity.byType, formatTransactionTypeLabel),
        [currentMonthActivity.byType]
    );

    const monthlyRows = useMemo(() => {
        const activity = transactionData?.monthlyActivity;
        // Prefer monthlyActivity (cash/operating types). Do not fall back to
        // monthlyGainLoss — that series is admin Gain/Loss only and is excluded
        // from Monthly Performance when posted from /admin/balances.
        if (activity == null || activity.length === 0) {
            return [];
        }
        return [...activity]
            .map((row) => {
                const byType = row.byType.filter((entry) => !isExcludedMonthlyPerformanceType(entry.type));
                const net = byType.reduce((sum, entry) => sum + Number(entry.signedTotal), 0);
                return { month: row.month, net: net.toFixed(2), hasTypes: byType.length > 0 };
            })
            .filter((row) => row.hasTypes || Number(row.net) !== 0)
            .sort((a, b) => a.month.localeCompare(b.month))
            .map(({ month, net }) => ({ month, net }));
    }, [transactionData?.monthlyActivity]);

    const ytdSum = Number(transactionData?.ytd?.performancePnl ?? 0);
    const sinceInceptionSum = Number(transactionData?.summary?.netChange ?? 0);

    const monthlyCategories = monthlyRows.map((row) => formatMonthLabel(row.month));
    const monthlyNetChange = monthlyRows.map((row) => Number(row.net ?? 0));

    const chartData = monthlyNetChange.map((value) => ({
        y: Number(value.toFixed(0)),
        color: value >= 0 ? dashboardColors.graphAndIconBg : '#666'
    }));

    const options: Highcharts.Options = {
        chart: {
            type: 'bar',
            backgroundColor: 'transparent',
            height: 360
        },
        title: { text: undefined },
        xAxis: {
            categories: monthlyCategories,
            title: { text: undefined },
            labels: {
                style: { color: '#6b7280' }
            }
        },
        yAxis: {
            title: { text: 'Net change ($)' },
            labels: {
                format: '${value:,.0f}',
                style: { color: '#6b7280' }
            },
            gridLineColor: '#e5e7eb'
        },
        tooltip: {
            pointFormat: '<b>${point.y:,.0f}</b>'
        },
        legend: { enabled: false },
        plotOptions: {
            bar: {
                borderRadius: 4,
                dataLabels: {
                    enabled: true,
                    formatter: function () {
                        const context = this as { y?: number; point?: { category?: string }; category?: string };
                        if (context.y === 0) {
                            return String(context.point?.category ?? context.category);
                        }

                        return `$${Highcharts.numberFormat(Number(context.y), 0, '.', ',')}`;
                    },
                    style: {
                        fontWeight: '600',
                        color: '#0f172a',
                        textOutline: 'none',
                        fontSize: '11px'
                    }
                }
            }
        },
        series: [
            {
                type: 'bar',
                name: 'Monthly net change',
                data: chartData,
                colorByPoint: true
            }
        ],
        credits: { enabled: false }
    };

    const formattedYtd = `${ytdSum >= 0 ? '+' : ''}${formatCurrency(ytdSum)}`;
    const formattedSinceInception = `${sinceInceptionSum >= 0 ? '+' : ''}${formatCurrency(sinceInceptionSum)}`;
    const formattedCurrentMonthNet = formatSignedCurrency(currentMonthActivity.netChange);

    return (
        <Box sx={{ display: 'grid', gap: 2 }}>
            <Typography variant="h6" sx={{ mb: 1 }}>
                Monthly Performance
            </Typography>

            <Paper sx={{ p: 2 }}>
                <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                    {currentMonthLabel}
                </Typography>
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
                    Completed deposits, withdrawals, dividends, and transfers this calendar month
                    (excludes Gain, Loss, Fee, and Adjustment from Balances)
                </Typography>

                {accountId === 0 || isLoading ? (
                    <Typography variant="body2" color="text.secondary">
                        Loading performance data...
                    </Typography>
                ) : isError ? (
                    <Typography variant="body2" color="error">
                        Failed to load performance history.
                    </Typography>
                ) : (
                    <>
                        {currentMonthTypeDisplays.length === 0 ? (
                            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                                No completed transactions for {currentMonthLabel} yet.
                            </Typography>
                        ) : (
                            <Box
                                sx={{
                                    display: 'grid',
                                    gap: 1.5,
                                    gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(3, 1fr)', md: 'repeat(4, 1fr)' },
                                    mb: 2,
                                }}
                            >
                                {currentMonthTypeDisplays.map((entry) => (
                                    <Paper
                                        key={entry.type}
                                        sx={{ p: 1.5, borderRadius: 2, border: 1, borderColor: 'divider' }}
                                    >
                                        <Typography variant="caption" color="text.secondary" display="block">
                                            {entry.label}
                                        </Typography>
                                        <Typography
                                            variant="subtitle1"
                                            fontWeight={700}
                                            sx={{ color: valueColor(entry.value) }}
                                        >
                                            {formatSignedCurrency(entry.value)}
                                        </Typography>
                                    </Paper>
                                ))}
                            </Box>
                        )}

                        <Box sx={{ mt: 1.5, mb: 2 }}>
                            <Typography variant="caption" color="text.secondary">
                                Net change this month
                            </Typography>
                            <Typography
                                variant="h6"
                                fontWeight={700}
                                sx={{ color: valueColor(currentMonthActivity.netChange) }}
                            >
                                {formattedCurrentMonthNet}
                            </Typography>
                        </Box>

                        <Typography variant="subtitle2" sx={{ mb: 1 }}>
                            Monthly performance by calendar month
                        </Typography>

                        {monthlyRows.length === 0 ? (
                            <Typography variant="body2" color="text.secondary">
                                No completed transaction history is available yet.
                            </Typography>
                        ) : (
                            <>
                                <Box sx={{ mt: 1 }}>
                                    <HighchartsReact highcharts={Highcharts} options={options} />
                                </Box>
                                <Box sx={{ display: 'grid', gap: 2, mt: 2, gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' } }}>
                                    <Paper sx={{ p: 2, borderRadius: 2, border: 1, borderColor: 'divider' }}>
                                        <Typography variant="subtitle2" color="text.secondary" sx={{ mb: 0.5 }}>
                                            YTD Performance
                                        </Typography>
                                        <Typography variant="h6" color={ytdSum >= 0 ? dashboardColors.graphAndIconBg : 'error.main'}>
                                            {formattedYtd}
                                        </Typography>
                                        <Typography variant="caption" color="text.secondary">
                                            Net change since January 1
                                        </Typography>
                                    </Paper>
                                    <Paper sx={{ p: 2, borderRadius: 2, border: 1, borderColor: 'divider' }}>
                                        <Typography variant="subtitle2" color="text.secondary" sx={{ mb: 0.5 }}>
                                            Since Inception
                                        </Typography>
                                        <Typography variant="h6" color={sinceInceptionSum >= 0 ? dashboardColors.graphAndIconBg : 'error.main'}>
                                            {formattedSinceInception}
                                        </Typography>
                                        <Typography variant="caption" color="text.secondary">
                                            Net change since first posted ledger transaction
                                        </Typography>
                                    </Paper>
                                </Box>
                            </>
                        )}
                    </>
                )}
            </Paper>
        </Box>
    );
}
