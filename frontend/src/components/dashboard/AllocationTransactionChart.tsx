import { memo, useMemo, type ReactElement } from 'react';
import Highcharts from '../../utils/highchartsSetup';
import HighchartsReact from 'highcharts-react-official';
import { Box, Typography } from '@mui/material';
import type { PortfolioHistoryPoint } from '../../services/fundsApi';
import {
	getPortfolioChartXAxisLabelFormat,
	parsePortfolioPointDate,
	sortPortfolioPoints,
	spreadSameDayChartTimes,
	startOfDayMs,
	type PortfolioRangeBounds,
} from '../../utils/portfolioChartRange';
import { dashboardColors } from '../../theme';

interface AllocationTransactionChartProps {
	points: PortfolioHistoryPoint[];
	/** Full unfiltered position history; used to carry invested amount into ranged views. */
	allPoints?: PortfolioHistoryPoint[];
	dividendPoints?: PortfolioHistoryPoint[];
	marketValuePoints?: PortfolioHistoryPoint[];
	rangeBounds: PortfolioRangeBounds;
	height?: number;
}

function isValidSharePrice(price: number | null | undefined): price is number {
	return price != null && Number.isFinite(price) && price > 0;
}

/** Cash invested for one chart point: shares added × price at that purchase or conversion. */
function incrementalInvestedAmount(point: PortfolioHistoryPoint): number {
	const shares = point.signedValue ?? 0;
	const price = point.sharePrice;
	if (shares <= 0 || !isValidSharePrice(price)) {
		return 0;
	}
	return Number((shares * price).toFixed(2));
}

function hasPurchaseSharePrices(points: PortfolioHistoryPoint[]): boolean {
	return points.some(
		(point) => isChartPurchasePoint(point) && isValidSharePrice(point.sharePrice)
	);
}

/** Sum invested amount from purchases/conversions before the visible chart range. */
function computeInvestedAmountBeforeRange(
	allPoints: PortfolioHistoryPoint[],
	rangeBounds: PortfolioRangeBounds
): number {
	let total = 0;
	for (const point of sortPortfolioPoints(allPoints)) {
		const pointMs = startOfDayMs(parsePortfolioPointDate(point.date));
		if (pointMs >= rangeBounds.startMs) {
			break;
		}
		if (!isChartPurchasePoint(point)) {
			continue;
		}
		total = Number((total + incrementalInvestedAmount(point)).toFixed(2));
	}
	return total;
}

const POSITION_COLOR = dashboardColors.graphAndIconBg;
const DIVIDEND_COLOR = '#2d6a7a';
const MARKET_VALUE_COLOR = '#b45309';

function formatShareCount(value: number): string {
	if (!Number.isFinite(value)) {
		return '0';
	}
	const rounded = Number(value.toFixed(2));
	return rounded.toLocaleString('en-US', {
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	});
}

function formatShareAxisLabel(value: number): string {
	const abs = Math.abs(value);
	if (abs >= 1_000_000) {
		return `${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
	}
	if (abs >= 1_000) {
		return `${Math.round(value / 1_000)}K`;
	}
	return formatShareCount(value);
}

function formatDividendAxisLabel(value: number): string {
	const abs = Math.abs(value);
	if (abs >= 1_000_000) {
		return `$${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
	}
	if (abs >= 1_000) {
		return `$${Math.round(value / 1_000)}K`;
	}
	return `$${Math.round(value)}`;
}

function portfolioPointToChartX(dateIso: string): number {
	const parsedMs = Date.parse(dateIso);
	if (!Number.isNaN(parsedMs)) {
		return parsedMs;
	}
	const parsed = parsePortfolioPointDate(dateIso);
	return startOfDayMs(parsed) + 12 * 60 * 60 * 1000;
}

function isChartPurchasePoint(point: PortfolioHistoryPoint): boolean {
	return point.signedValue != null && point.signedValue > 0;
}

function buildPositionSeriesData(
	points: PortfolioHistoryPoint[],
	investedBaseline = 0
) {
	const chartPoints = points.filter(isChartPurchasePoint);
	const chartTimes = spreadSameDayChartTimes(chartPoints, portfolioPointToChartX);
	const useInvestedAmount = hasPurchaseSharePrices(points);
	let cumulativeInvested = investedBaseline;

	return chartPoints.map((point, index) => {
		cumulativeInvested = Number(
			(cumulativeInvested + incrementalInvestedAmount(point)).toFixed(2)
		);

		return {
			x: chartTimes[index],
			y: useInvestedAmount ? cumulativeInvested : point.value,
			marker: {
				enabled: true,
				radius: index === chartPoints.length - 1 ? 5 : 4,
			},
			custom: {
				label: point.label ?? 'Transaction',
				signedValue: point.signedValue ?? 0,
				shareCount: point.value,
				investedAmount: cumulativeInvested,
				eventSharePrice: point.sharePrice,
			},
		};
	});
}

function isChartDividendPoint(point: PortfolioHistoryPoint): boolean {
	return point.signedValue != null && point.signedValue > 0;
}

function isChartMarketValuePoint(point: PortfolioHistoryPoint): boolean {
	return point.value != null && point.value > 0;
}

function buildMarketValueSeriesData(points: PortfolioHistoryPoint[]) {
	const chartPoints = sortPortfolioPoints(points).filter(isChartMarketValuePoint);
	const chartTimes = spreadSameDayChartTimes(chartPoints, portfolioPointToChartX);

	return chartPoints
		.map((point, index) => ({
			x: chartTimes[index],
			y: point.value,
			marker: {
				enabled: true,
				radius: index === chartPoints.length - 1 ? 4 : 3,
			},
			custom: {
				label: point.label ?? 'Market value',
				signedValue: point.signedValue ?? 0,
			},
		}))
		.sort((a, b) => a.x - b.x);
}

function buildDividendSeriesData(points: PortfolioHistoryPoint[]) {
	const chartPoints = points.filter(isChartDividendPoint);
	const chartTimes = spreadSameDayChartTimes(chartPoints, portfolioPointToChartX);

	return chartPoints.map((point, index) => ({
		x: chartTimes[index],
		y: point.value,
		marker: {
			enabled: true,
			radius: index === chartPoints.length - 1 ? 5 : 4,
		},
		custom: {
			label: point.label ?? 'Dividend',
			signedValue: point.signedValue ?? 0,
		},
	}));
}

function formatSummaryCurrency(value: number): string {
	return new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency: 'USD',
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	}).format(value);
}

function computeSharePositionSummary(
	points: PortfolioHistoryPoint[],
	investedBaseline = 0
) {
	let sharesFromDividends = 0;
	let totalInvestedAmount = investedBaseline;

	for (const point of points) {
		if (!isChartPurchasePoint(point)) {
			continue;
		}
		totalInvestedAmount = Number(
			(totalInvestedAmount + incrementalInvestedAmount(point)).toFixed(2)
		);
		if (point.type === 'dividend_reinvest') {
			sharesFromDividends += point.signedValue ?? 0;
		}
	}

	const purchasePoints = points.filter(isChartPurchasePoint);
	const lastPoint = purchasePoints.length > 0 ? purchasePoints[purchasePoints.length - 1] : null;
	const totalPurchasedShares = lastPoint?.value ?? 0;

	return {
		totalPurchasedShares: Number(totalPurchasedShares.toFixed(2)),
		sharesFromDividends: Number(sharesFromDividends.toFixed(2)),
		totalInvestedAmount,
		hasInvestedAmount: hasPurchaseSharePrices(points),
	};
}

function computeDividendCashSummary(points: PortfolioHistoryPoint[]) {
	const dividendPoints = points.filter(isChartDividendPoint);
	const lastPoint = dividendPoints.length > 0 ? dividendPoints[dividendPoints.length - 1] : null;

	return {
		totalDividendCash: Number((lastPoint?.value ?? 0).toFixed(2)),
	};
}

function computeMarketValueSummary(points: PortfolioHistoryPoint[]) {
	const marketValuePoints = points.filter(isChartMarketValuePoint);
	const lastPoint = marketValuePoints.length > 0 ? marketValuePoints[marketValuePoints.length - 1] : null;

	return {
		currentMarketValue: Number((lastPoint?.value ?? 0).toFixed(2)),
	};
}

function AllocationTransactionChart({
	points,
	allPoints,
	dividendPoints = [],
	marketValuePoints = [],
	rangeBounds,
	height = 220,
}: AllocationTransactionChartProps): ReactElement {
	const positionHistory = allPoints ?? points;
	const hasPositionSeries = points.some(isChartPurchasePoint);
	const hasDividendSeries = dividendPoints.some(isChartDividendPoint);
	const hasMarketValueSeries = marketValuePoints.some(isChartMarketValuePoint);
	const usePositionInvestedAmount =
		hasPositionSeries && hasPurchaseSharePrices(positionHistory);
	const investedBaseline = useMemo(
		() => computeInvestedAmountBeforeRange(positionHistory, rangeBounds),
		[positionHistory, rangeBounds]
	);
	const needsShareAxis = hasPositionSeries && !usePositionInvestedAmount;
	const needsDollarAxis = hasDividendSeries || hasMarketValueSeries || usePositionInvestedAmount;
	const summary = computeSharePositionSummary(points, investedBaseline);
	const dividendSummary = computeDividendCashSummary(dividendPoints);
	const marketValueSummary = computeMarketValueSummary(marketValuePoints);

	const options = useMemo((): Highcharts.Options => {
		const series: Highcharts.SeriesOptionsType[] = [];
		const yAxis: Highcharts.YAxisOptions[] = [];
		let dollarAxisIndex: number | null = null;

		if (needsShareAxis) {
			yAxis.push({
				title: { text: undefined },
				min: 0,
				labels: {
					formatter: function () {
						return formatShareAxisLabel(Number(this.value));
					},
					style: { color: '#6b7280', fontSize: '11px' },
				},
				gridLineColor: '#e5e7eb',
			});
		}

		if (needsDollarAxis) {
			dollarAxisIndex = yAxis.length;
			yAxis.push({
				title: { text: undefined },
				min: 0,
				opposite: needsShareAxis,
				labels: {
					formatter: function () {
						return formatDividendAxisLabel(Number(this.value));
					},
					style: { color: '#6b7280', fontSize: '11px' },
				},
				gridLineWidth: needsShareAxis ? 0 : 1,
				gridLineColor: '#e5e7eb',
			});
		}

		if (hasPositionSeries) {
			const positionYAxis = usePositionInvestedAmount && dollarAxisIndex != null
				? dollarAxisIndex
				: 0;

			series.push({
				type: 'areaspline',
				name: 'Shares Purchased',
				yAxis: positionYAxis,
				color: POSITION_COLOR,
				lineWidth: 2.5,
				fillColor: {
					linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
					stops: [
						[0, 'rgba(30, 67, 85, 0.35)'],
						[1, 'rgba(30, 67, 85, 0.02)'],
					],
				},
				marker: {
					enabled: true,
					fillColor: POSITION_COLOR,
					lineColor: POSITION_COLOR,
					lineWidth: 0,
				},
				data: buildPositionSeriesData(points, investedBaseline),
			});
		}

		if (hasDividendSeries && dollarAxisIndex != null) {
			series.push({
				type: 'spline',
				name: 'Dividends',
				yAxis: dollarAxisIndex,
				color: DIVIDEND_COLOR,
				lineWidth: 2.5,
				marker: {
					enabled: true,
					fillColor: DIVIDEND_COLOR,
					lineColor: DIVIDEND_COLOR,
					lineWidth: 0,
					radius: 3,
				},
				data: buildDividendSeriesData(dividendPoints),
			});
		}

		if (hasMarketValueSeries && dollarAxisIndex != null) {
			series.push({
				type: 'spline',
				name: 'Market Value',
				yAxis: dollarAxisIndex,
				color: MARKET_VALUE_COLOR,
				lineWidth: 2.5,
				marker: {
					enabled: true,
					fillColor: MARKET_VALUE_COLOR,
					lineColor: MARKET_VALUE_COLOR,
					lineWidth: 0,
					radius: 3,
				},
				data: buildMarketValueSeriesData(marketValuePoints),
			});
		}

		return {
			chart: {
				type: 'areaspline',
				backgroundColor: 'transparent',
				height,
				spacing: [8, 8, 8, 4],
				animation: false,
			},
			title: { text: undefined },
			credits: { enabled: false },
			legend: {
				enabled: series.length > 1,
				itemStyle: { fontWeight: '500', fontSize: '11px' },
			},
			xAxis: {
				type: 'datetime',
				min: rangeBounds.startMs,
				max: rangeBounds.endMs,
				labels: {
					format: `{value:${getPortfolioChartXAxisLabelFormat(rangeBounds)}}`,
					style: { color: '#6b7280', fontSize: '11px' },
				},
				lineWidth: 0,
				tickWidth: 0,
				gridLineWidth: 0,
			},
			yAxis,
			tooltip: {
				shared: true,
				useHTML: true,
				xDateFormat: '%b %e, %Y',
				pointFormatter: function () {
					const ctx = this as Highcharts.Point & {
						custom?: {
							label?: string;
							shareCount?: number;
							investedAmount?: number;
							eventSharePrice?: number;
						};
						series: Highcharts.Series;
					};
					const label = ctx.custom?.label ?? String(this.series.name);
					if (this.series.name === 'Dividends') {
						const total = formatSummaryCurrency(Math.abs(Number(this.y ?? 0)));
						return `<span style="color:${String(this.color)}">●</span> ${label}<br/>Total dividends: <b>${total}</b><br/>`;
					}
					if (this.series.name === 'Market Value') {
						const total = formatSummaryCurrency(Math.abs(Number(this.y ?? 0)));
						return `<span style="color:${String(this.color)}">●</span> ${label}<br/>Market value: <b>${total}</b><br/>`;
					}
					if (usePositionInvestedAmount) {
						const invested = formatSummaryCurrency(
							Math.abs(ctx.custom?.investedAmount ?? Number(this.y ?? 0))
						);
						const shares = formatShareCount(ctx.custom?.shareCount ?? 0);
						return `<span style="color:${String(this.color)}">●</span> ${label}<br/>Invested amount: <b>${invested}</b> (${shares} shares)<br/>`;
					}
					const total = formatShareCount(Number(this.y ?? 0));
					return `<span style="color:${String(this.color)}">●</span> ${label}<br/>Total purchased shares: <b>${total}</b><br/>`;
				},
			},
			plotOptions: {
				series: {
					animation: false,
				},
				areaspline: {
					states: {
						hover: {
							lineWidthPlus: 0,
						},
					},
				},
				spline: {
					states: {
						hover: {
							lineWidthPlus: 0,
						},
					},
				},
			},
			series,
		};
	}, [
		points,
		dividendPoints,
		marketValuePoints,
		rangeBounds,
		hasPositionSeries,
		hasDividendSeries,
		hasMarketValueSeries,
		needsShareAxis,
		needsDollarAxis,
		usePositionInvestedAmount,
		investedBaseline,
		height,
	]);

	if (!hasPositionSeries && !hasDividendSeries && !hasMarketValueSeries) {
		return (
			<Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
				No share purchases for the selected date range.
			</Typography>
		);
	}

	return (
		<Box sx={{ mt: 1, minWidth: 0, width: '100%' }}>
			<HighchartsReact
				highcharts={Highcharts}
				options={options}
				immutable={false}
				updateArgs={[true, true, false]}
			/>
			{(hasPositionSeries || hasDividendSeries || hasMarketValueSeries) && (
				<Box
					sx={{
						display: 'grid',
						gridTemplateColumns: {
							xs: '1fr',
							sm: 'repeat(2, 1fr)',
							md: 'repeat(3, 1fr)',
						},
						gap: 2,
						mt: 2,
						pt: 1.5,
						borderTop: 1,
						borderColor: 'divider',
					}}
				>
					{hasPositionSeries && (
						<Box>
							<Typography variant="caption" color="text.secondary" display="block">
								{usePositionInvestedAmount ? 'Invested Amount' : 'Total Shares Purchased'}
							</Typography>
							<Typography variant="subtitle1" fontWeight={700}>
								{usePositionInvestedAmount
									? formatSummaryCurrency(summary.totalInvestedAmount)
									: formatShareCount(summary.totalPurchasedShares)}
							</Typography>
							{usePositionInvestedAmount ? (
								<Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
									{formatShareCount(summary.totalPurchasedShares)} shares
									{summary.sharesFromDividends > 0
										? ` (including ${formatShareCount(summary.sharesFromDividends)} from dividends)`
										: ''}
								</Typography>
							) : (
								summary.sharesFromDividends > 0 && (
									<Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
										Including {formatShareCount(summary.sharesFromDividends)} shares from dividends
									</Typography>
								)
							)}
						</Box>
					)}
					{hasDividendSeries && (
						<Box>
							<Typography variant="caption" color="text.secondary" display="block">
								Total Dividends
							</Typography>
							<Typography variant="subtitle1" fontWeight={700}>
								{formatSummaryCurrency(dividendSummary.totalDividendCash)}
							</Typography>
						</Box>
					)}
					{hasMarketValueSeries && (
						<Box>
							<Typography variant="caption" color="text.secondary" display="block">
								Market Value
							</Typography>
							<Typography variant="subtitle1" fontWeight={700}>
								{formatSummaryCurrency(marketValueSummary.currentMarketValue)}
							</Typography>
						</Box>
					)}
				</Box>
			)}
		</Box>
	);
}

export default memo(AllocationTransactionChart);
