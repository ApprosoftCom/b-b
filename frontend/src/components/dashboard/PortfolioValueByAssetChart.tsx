import { memo, type ReactElement, useMemo, useRef } from 'react';
import Highcharts from '../../utils/highstockSetup';
import HighchartsReact from 'highcharts-react-official';
import { Box, Paper, Typography } from '@mui/material';
import { dashboardColors } from '../../theme';

export interface PortfolioHistoryPoint {
	date: string;
	value: number;
}

export interface PortfolioHistorySeries {
	fundId: string;
	fundName: string;
	points: PortfolioHistoryPoint[];
}

interface PortfolioValueByAssetChartProps {
	series: PortfolioHistorySeries[];
	total?: PortfolioHistoryPoint[];
	title?: string;
	subtitle?: string;
}

const SERIES_COLORS = [
	'#1e4355',
	'#2d6a7a',
	'#40916c',
	'#52b788',
	'#b08968',
	'#7f5539',
	'#6c757d',
	'#495057',
];

function PortfolioValueByAssetChart({
	series,
	title = 'Portfolio value by asset',
	subtitle = 'Investment allocation value over time, including share price marks.',
}: PortfolioValueByAssetChartProps): ReactElement {
	const chartRef = useRef<Highcharts.Chart | null>(null);
	const initialTimelineRef = useRef((() => {
		const now = new Date();
		const currentYear = now.getFullYear();
		return {
			twoYearsAgoStart: new Date(currentYear - 2, 0, 1).getTime(),
			currentYearStart: new Date(currentYear, 0, 1).getTime(),
			nowTimestamp: now.getTime(),
		};
	})());
	const { twoYearsAgoStart, currentYearStart, nowTimestamp } = initialTimelineRef.current;

	const highchartsSeries = useMemo((): Highcharts.SeriesOptionsType[] => {
		return series.map((entry, index) => {
			const data = entry.points
				.map((p) => [Date.parse(p.date), p.value] as [number, number])
				.filter(([timestamp]) => Number.isFinite(timestamp))
				.filter(([timestamp]) => timestamp >= twoYearsAgoStart && timestamp <= nowTimestamp);

			return {
				type: 'areaspline',
				name: entry.fundName,
				color: SERIES_COLORS[index % SERIES_COLORS.length],
				fillOpacity: 0.35,
				lineWidth: 2,
				data,
			};
		});
	}, [series, twoYearsAgoStart, nowTimestamp]);

	const options: Highcharts.Options = useMemo(
		() => ({
			title: {},
			chart: {
				height: 340,
				backgroundColor: 'transparent',
				events: {
					load: function () {
						chartRef.current = this;
					},
				},
			},
			rangeSelector: {
				selected: 3,
				buttons: [
					{ type: 'month', count: 1, text: '1M' },
					{ type: 'month', count: 3, text: '3M' },
					{ type: 'month', count: 6, text: '6M' },
					{ type: 'ytd', text: 'YTD' },
					{
						text: 'MTD',
						events: {
							click: function () {
								const chartObj = chartRef.current;
								if (!chartObj) return false;
								const now = new Date();
								const startDate = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
								chartObj.xAxis?.[0]?.update({
									min: startDate,
									max: now.getTime(),
								});
							},
						},
					},
					{ type: 'year', count: 1, text: '1Y' },
					{ type: 'all', text: 'All' },
				],
				inputEnabled: true,
				inputDateFormat: '%b %e, %Y',
			},
			xAxis: {
				type: 'datetime',
				min: currentYearStart,
				max: nowTimestamp,
				labels: {
					style: { color: '#6b7280' },
				},
			},
			yAxis: {
				title: { text: 'Portfolio value ($)' },
				labels: {
					style: { color: '#6b7280' },
				},
				gridLineColor: '#e5e7eb',
			},
			tooltip: {
				shared: true,
				valuePrefix: '$',
				valueDecimals: 2,
			},
			plotOptions: {
				areaspline: {
					stacking: 'normal',
					marker: { enabled: false },
				},
			},
			legend: {
				enabled: true,
				itemStyle: { fontWeight: '500' },
			},
			navigator: { enabled: false },
			scrollbar: { enabled: false },
			series: highchartsSeries,
			credits: { enabled: false },
		}),
		[highchartsSeries, currentYearStart, nowTimestamp]
	);

	if (series.length === 0 || highchartsSeries.every((s) => (s as { data?: unknown[] }).data?.length === 0)) {
		return (
			<Paper
				elevation={1}
				sx={{
					p: 2.5,
					borderRadius: 2,
					border: 1,
					borderColor: 'divider',
				}}
			>
				<Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1 }}>
					{title}
				</Typography>
				<Typography variant="body2" color="text.secondary">
					No fund position history yet. Purchase shares in a fund to see portfolio value over time.
				</Typography>
			</Paper>
		);
	}

	return (
		<Paper
			elevation={1}
			sx={{
				p: 2.5,
				borderRadius: 2,
				border: 1,
				borderColor: 'divider',
			}}
		>
			<Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1 }}>
				{title}
			</Typography>
			<Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
				{subtitle}
			</Typography>
			<Box
				sx={{
					mt: 1,
					'& .highcharts-range-selector-buttons .highcharts-button-box': {
						fill: dashboardColors.graphAndIconBg,
					},
				}}
			>
				<HighchartsReact highcharts={Highcharts} constructorType="stockChart" options={options} immutable={false} />
			</Box>
		</Paper>
	);
}

export default memo(PortfolioValueByAssetChart);
