import {memo, type ReactElement, useMemo, useRef} from 'react';
import Highcharts from '../../utils/highstockSetup';
import HighchartsReact from 'highcharts-react-official';
import {Box, Paper, Typography} from '@mui/material';

interface Point {
	date: string;
	value: number;
}

interface BalanceGrowthChartProps {
	data: Point[];
	title?: string;
	subtitle?: string;
}

function BalanceGrowthChart({
											 data,
											 title = 'Balance growth',
											 subtitle = 'Your account value over time, including accrued interest.'
										 }: BalanceGrowthChartProps): ReactElement {
	const chartRef = useRef<Highcharts.Chart | null>(null);
	const initialTimelineRef = useRef((() => {
		const now = new Date();
		const currentYear = now.getFullYear();
		return {
			twoYearsAgoStart: new Date(currentYear - 2, 0, 1).getTime(),
			currentYearStart: new Date(currentYear, 0, 1).getTime(),
			nowTimestamp: now.getTime()
		};
	})());
	const { twoYearsAgoStart, currentYearStart, nowTimestamp } = initialTimelineRef.current;

	const chartData = useMemo(
		() =>
			data
				.map((p) => [Date.parse(p.date), p.value] as [number, number])
				.filter(([timestamp]) => Number.isFinite(timestamp))
				.filter(([timestamp]) => timestamp >= twoYearsAgoStart && timestamp <= nowTimestamp),
		[data, twoYearsAgoStart, nowTimestamp]
	);

	const options: Highcharts.Options = useMemo(
		() => ({
			title: {},
			chart: {
				height: 320,
				backgroundColor: 'transparent',
				events: {
					load: function(){
						chartRef.current = this;
					}
				}
			},
			rangeSelector: {
				selected: 3,
				buttons: [
					{type: 'month', count: 1, text: '1M'},
					{type: 'month', count: 3, text: '3M'},
					{type: 'month', count: 6, text: '6M'},
					{type: 'ytd', text: 'YTD'},
					{
						text: 'MTD',
						events: {
							click: function(){
								const chartObj = chartRef.current;

								if(!chartObj) return false;

								const now = new Date();
								const startDate = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

								chartObj?.xAxis?.[0]?.update({
									min: startDate, 
									max: now.getTime()
								});
							}
						}
					},
					{type: 'year', count: 1, text: '1Y'},
					{type: 'all', text: 'All'},
				],
				inputEnabled: true,
				inputDateFormat: '%b %e, %Y',
			},
			xAxis: {
				type: 'datetime',
				min: currentYearStart,
				max: nowTimestamp,
				labels: {
					style: {color: '#6b7280'}
				}
			},
			yAxis: {
				title: {text: 'Balance ($)'},
				labels: {
					style: {color: '#6b7280'}
				},
				gridLineColor: '#e5e7eb'
			},
			tooltip: {
				pointFormat: '<b>${point.y:,.2f}</b>'
			},
			legend: {enabled: false},
			navigator: {enabled: false},
			scrollbar: {enabled: false},
			series: [
				{
					type: 'line',
					name: 'Balance',
					color: '#1e4355',
					lineWidth: 2.5,
					data: chartData
				}
			],
			credits: {enabled: false}
		}),
		[chartData, currentYearStart, nowTimestamp]
	);

	return (
		<Paper
			elevation={1}
			sx={{
				p: 2.5,
				borderRadius: 2,
				border: 1,
				borderColor: 'divider'
			}}
		>
			<Typography variant="subtitle1" fontWeight={600} sx={{mb: 1}}>
				{title}
			</Typography>
			<Typography variant="body2" color="text.secondary" sx={{mb: 2}}>
				{subtitle}
			</Typography>
			<Box sx={{mt: 1}}>
				<HighchartsReact highcharts={Highcharts} constructorType="stockChart" options={options} immutable={false}/>
			</Box>
		</Paper>
	);
}

export default memo(BalanceGrowthChart);
