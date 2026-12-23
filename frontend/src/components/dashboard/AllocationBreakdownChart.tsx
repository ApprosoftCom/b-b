import type { ReactElement } from 'react';
import { Box, Paper, Typography } from '@mui/material';
import Highcharts from '../../utils/highchartsSetup';
import HighchartsReact from 'highcharts-react-official';
import { dashboardColors } from '../../theme';

interface FundAllocationSlice {
	name: string;
	value: number;
}

interface AllocationBreakdownChartProps {
	funds: FundAllocationSlice[];
	/* cashPercent?: number; */
}

function formatPercent(value: number): string {
	return `${value.toFixed(1)}%`;
}

export default function AllocationBreakdownChart({
	funds,
	/* cashPercent = 0 */
}: AllocationBreakdownChartProps): ReactElement {
	const chartPalette = [
		dashboardColors.graphAndIconBg,
		'#5856c3',
		'#12d87a',
		'#ffb020',
		'#ff5a5f',
		'#36cfc9',
		'#8b5cf6'
	];
	const validFunds = funds
		.map((fund) => ({
			name: fund.name,
			value: Number.isFinite(fund.value) ? Math.max(0, fund.value) : 0
		}))
		.filter((fund) => fund.value > 0);
	const totalFundValue = validFunds.reduce((sum, fund) => sum + fund.value, 0);
	const chartSeries = validFunds.map((fund, idx) => ({
		name: fund.name,
		y: totalFundValue > 0 ? Number(((fund.value / totalFundValue) * 100).toFixed(1)) : 0,
		color: chartPalette[idx % chartPalette.length]
	}));
	
	/* const displayCashPercent = Number.isFinite(cashPercent) ? Math.max(0, cashPercent) : 0; */

	const options: Highcharts.Options = {
		chart: {
			type: 'pie',
			backgroundColor: 'transparent',
			height: 260,
			spacing: [8, 8, 8, 8]
		},
		title: {
			useHTML: true,
			text: `<span style="font-size: 13px; font-weight: 600; color: #0f172a;">Investment Mix</span><br/><span style="font-size: 17px; font-weight: 700; color: #14532d;">${validFunds.length} Investment${validFunds.length === 1 ? '' : 's'}</span>`,
			align: 'center',
			verticalAlign: 'middle',
			y: 8
		},
		tooltip: {
			pointFormatter: function pointFormatter() {
				return `<b>${this.name}: ${formatPercent(Number(this.y))}</b>`;
			}
		},
		legend: { enabled: false },
		credits: { enabled: false },
		plotOptions: {
			pie: {
				innerSize: '68%',
				borderWidth: 2,
				borderColor: '#ffffff',
				dataLabels: { enabled: false },
				states: {
					hover: {
						enabled: false
					}
				}
			}
		},
		series: [
			{
				type: 'pie',
				data: chartSeries
			}
		]
	};

	return (
		<Box sx={{ display: 'grid', gap: 2, minWidth: 0 }}>
			<Typography variant="h6" sx={{ mb: 1 }}>Allocation Breakdown</Typography>
			<Paper sx={{ p: { xs: 2, sm: 3 }, minWidth: 0, overflow: 'hidden' }}>
				<Box
					sx={{
						display: 'grid',
						gridTemplateColumns: { xs: '1fr', sm: '1fr 1.2fr' },
						alignItems: 'center',
						gap: 2
					}}
				>
					<Box>
						{validFunds.length === 0 ? (
							<Typography variant="body2" color="text.secondary">
								No active investment allocations.
							</Typography>
						) : (
							validFunds.map((fund, idx) => {
								const percent = totalFundValue > 0 ? (fund.value / totalFundValue) * 100 : 0;
								return (
									<Box key={fund.name}>
										<Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', py: 1 }}>
											<Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
												<Box
													sx={{
														width: 14,
														height: 14,
														borderRadius: '50%',
														bgcolor: chartPalette[idx % chartPalette.length]
													}}
												/>
												<Typography variant="body2">{fund.name}</Typography>
											</Box>
											<Typography variant="body2" fontWeight={700}>
												{formatPercent(percent)}
											</Typography>
										</Box>
										{idx < validFunds.length - 1 && <Box sx={{ borderTop: '1px solid', borderColor: 'divider' }} />}
									</Box>
								);
							})
						)}
						<Box sx={{ borderTop: '1px solid', borderColor: 'divider', mt: 1 }} />
							{/*<Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', py: 1 }}>
							<Typography variant="body1" color="text.secondary">Cash</Typography>
							<Typography variant="h6" color="text.secondary">{formatPercent(displayCashPercent)}</Typography>
							</Box>*/}
					</Box>
					<Box sx={{ minHeight: 240, minWidth: 0, width: '100%' }}>
						<HighchartsReact highcharts={Highcharts} options={options} />
					</Box>
				</Box>
			</Paper>
		</Box>
	);
}
