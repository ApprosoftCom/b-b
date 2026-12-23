import { useEffect, useMemo, useState } from 'react';
import { Box, Paper, Typography, Chip, Button, Pagination } from '@mui/material';
import { type PortfolioHistorySeries } from '../../services/fundsApi';
import { useNavigate } from 'react-router-dom';
import { dashboardColors } from '../../theme';
import {
	createPortfolioRangeBounds,
	filterPortfolioPointsByRange,
	getLocalTodayDate,
	getPortfolioDataBounds,
	getPortfolioRangeBounds,
	type PortfolioChartRange,
	type PortfolioPresetChartRange,
	type PortfolioRangeBounds,
} from '../../utils/portfolioChartRange';
import AllocationTransactionChart from './AllocationTransactionChart';
import PortfolioPerformanceRangeFilter from './PortfolioPerformanceRangeFilter';

export interface Allocation {
    id: string;
    fundId: string;
    name: string;
    invested: number;
    /** Mark-to-market share position (excludes dividend cash). */
    positionMarketValue: number;
    /** Remaining value including dividend whole shares (matches Request to Sell). */
    remainingInvestmentValue?: number;
    dividendsTotal?: number;
    dividendsReceivedTotal?: number;
    gainPct: number;
    percentOfPortfolio: number;
    sharesOwned?: number | null;
    sharePrice?: number | null;
    usesSharePricing?: boolean;
    sharePositionCost?: number;
}

const AllocationCard: React.FC<{
    allocation: Allocation;
    portfolioSeries?: PortfolioHistorySeries | null;
    portfolioHistoryLoading?: boolean;
    rangeBounds: PortfolioRangeBounds;
}> = ({ allocation, portfolioSeries, portfolioHistoryLoading = false, rangeBounds }) => {
    const hasPortfolioChartData = useMemo(() => {
        if (portfolioSeries == null) {
            return false;
        }
        return (
            (portfolioSeries.points?.length ?? 0) > 0
            || (portfolioSeries.dividendPoints?.length ?? 0) > 0
            || (portfolioSeries.marketValuePoints?.length ?? 0) > 0
        );
    }, [portfolioSeries]);

    const rawPositionPoints = portfolioSeries?.points ?? [];

    const filteredPoints = useMemo(() => {
        return filterPortfolioPointsByRange(rawPositionPoints, rangeBounds);
    }, [rawPositionPoints, rangeBounds]);

    const filteredDividendPoints = useMemo(() => {
        const rawPoints = portfolioSeries?.dividendPoints ?? [];
        return filterPortfolioPointsByRange(rawPoints, rangeBounds);
    }, [portfolioSeries, rangeBounds]);

    const filteredMarketValuePoints = useMemo(() => {
        const rawPoints = portfolioSeries?.marketValuePoints ?? [];
        return filterPortfolioPointsByRange(rawPoints, rangeBounds);
    }, [portfolioSeries, rangeBounds]);

    return (
        <Paper sx={{ p: { xs: 2, sm: 3 }, minWidth: 0 }}>
            <Chip label="ACTIVE" size="small" sx={{ mb: 1, bgcolor: dashboardColors.graphAndIconBg, color: dashboardColors.graphAndIconFg }} />
            <Box
                sx={{
                    display: 'flex',
                    alignItems: { xs: 'flex-start', sm: 'center' },
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 1,
                    mb: 2,
                }}
            >
                <Typography
                    variant="h6"
                    fontWeight={700}
                    sx={{ minWidth: 0, flex: '1 1 12rem', wordBreak: 'break-word' }}
                >
                    {allocation.name}
                    {allocation.sharesOwned != null && allocation.sharesOwned > 0
                        ? ` (Purchased Shares ${allocation.sharesOwned.toLocaleString()})`
                        : ''}
                </Typography>
                <Typography
                    variant="caption"
                    sx={{
                        border: '1px solid',
                        px: 1,
                        py: 0.25,
                        borderRadius: 1,
                        color: 'text.secondary',
                        flexShrink: 0,
                        whiteSpace: 'nowrap',
                    }}
                >
                    Investment Position
                </Typography>
            </Box>

            <Box sx={{ mt: 2 }}>
                <Typography variant="caption" color="text.secondary">
                    Each point shows total purchased shares after a purchase or dividend conversion
                </Typography>
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
                    Sales are not counted or shown. Market value uses the share price at each purchase or price mark, not today&apos;s price.
                </Typography>
                {portfolioHistoryLoading && !hasPortfolioChartData ? (
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                        Loading transaction history...
                    </Typography>
                ) : (
                    <AllocationTransactionChart
                        points={filteredPoints}
                        allPoints={rawPositionPoints}
                        dividendPoints={filteredDividendPoints}
                        marketValuePoints={filteredMarketValuePoints}
                        rangeBounds={rangeBounds}
                    />
                )}
            </Box>
        </Paper>
    );
};

export default function AllocationCards({
    allocations = [],
    portfolioSeries = [],
    portfolioHistoryLoading = false,
}: {
    allocations?: Allocation[];
    portfolioSeries?: PortfolioHistorySeries[];
    portfolioHistoryLoading?: boolean;
}) {
    const navigate = useNavigate();
    const [page, setPage] = useState(1);
    const [selectedRange, setSelectedRange] = useState<PortfolioChartRange>('YTD');
    const [customRange, setCustomRange] = useState<{ start: Date; end: Date } | null>(null);
    const pageSize = 2;

    const portfolioSeriesByFundId = useMemo(() => {
        return new Map(portfolioSeries.map((entry) => [String(entry.fundId), entry]));
    }, [portfolioSeries]);

    const hasAllocations = allocations.length > 0;
    const totalPages = Math.max(1, Math.ceil(allocations.length / pageSize));

    useEffect(() => {
        setPage(1);
    }, [allocations.length]);

    useEffect(() => {
        if (page > totalPages) {
            setPage(totalPages);
        }
    }, [page, totalPages]);

    const paginatedAllocations = allocations.slice((page - 1) * pageSize, page * pageSize);

    const sectionBounds = useMemo(() => {
        const allPoints = portfolioSeries.flatMap((series) => [
            ...series.points,
            ...(series.dividendPoints ?? []),
            ...(series.marketValuePoints ?? []),
        ]);
        return getPortfolioDataBounds(allPoints);
    }, [portfolioSeries]);

    const rangeBounds = useMemo((): PortfolioRangeBounds => {
        if (selectedRange === 'CUSTOM' && customRange != null) {
            return createPortfolioRangeBounds(customRange.start, customRange.end);
        }

        if (sectionBounds != null) {
            return getPortfolioRangeBounds(
                selectedRange as PortfolioPresetChartRange,
                sectionBounds.latest,
                sectionBounds.earliest
            );
        }

        const end = getLocalTodayDate();
        const earliest = new Date(end);
        earliest.setFullYear(earliest.getFullYear() - 5);
        return getPortfolioRangeBounds(selectedRange as PortfolioPresetChartRange, end, earliest);
    }, [sectionBounds, selectedRange, customRange]);

    const handlePresetRangeChange = (range: PortfolioPresetChartRange) => {
        setCustomRange(null);
        setSelectedRange(range);
    };

    const handleCustomRangeChange = (start: Date, end: Date) => {
        setCustomRange({ start, end });
        setSelectedRange('CUSTOM');
    };

    return (
        <Box sx={{ display: 'grid', gap: 2, minWidth: 0 }}>
            <Typography variant="h6" sx={{ mb: 1 }}>Portfolio Performance</Typography>
            {hasAllocations ? (
                <>
                    <PortfolioPerformanceRangeFilter
                        selectedRange={selectedRange}
                        rangeBounds={rangeBounds}
                        onPresetRangeChange={handlePresetRangeChange}
                        onCustomRangeChange={handleCustomRangeChange}
                    />
                    {paginatedAllocations.map((allocation) => (
                        <AllocationCard
                            key={allocation.id}
                            allocation={allocation}
                            portfolioSeries={portfolioSeriesByFundId.get(String(allocation.fundId)) ?? null}
                            portfolioHistoryLoading={portfolioHistoryLoading}
                            rangeBounds={rangeBounds}
                        />
                    ))}
                </>
            ) : (
                <Paper
                    sx={{
                        p: 3,
                        borderRadius: 2,
                        border: '1px dashed',
                        borderColor: 'divider',
                        textAlign: 'center'
                    }}
                >
                    <Typography variant="subtitle1" fontWeight={600} gutterBottom>
                        No investments found for this filter
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                        Try switching the filter or browse available investments.
                    </Typography>
                    <Button variant="outlined" size="small" onClick={() => navigate('/funds')}>
                        Browse Investments
                    </Button>
                </Paper>
            )}
            {hasAllocations && totalPages > 1 && (
                <Box sx={{ display: 'flex', justifyContent: 'center', mt: 1 }}>
                    <Pagination
                        count={totalPages}
                        page={page}
                        onChange={(_event, value) => setPage(value)}
                        color="primary"
                        size="small"
                    />
                </Box>
            )}
        </Box>
    );
}
