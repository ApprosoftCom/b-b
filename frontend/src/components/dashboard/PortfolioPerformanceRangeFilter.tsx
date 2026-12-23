import { useState, type ReactElement } from 'react';
import { Box, Button, Popover, useMediaQuery, useTheme } from '@mui/material';
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDateFns } from '@mui/x-date-pickers/AdapterDateFns';
import { StaticDateRangePicker } from '@mui/x-date-pickers-pro/StaticDateRangePicker';
import { dashboardColors } from '../../theme';
import {
	formatPortfolioDateRangeLabel,
	PORTFOLIO_CHART_RANGE_OPTIONS,
	type PortfolioChartRange,
	type PortfolioPresetChartRange,
	type PortfolioRangeBounds,
} from '../../utils/portfolioChartRange';

interface PortfolioPerformanceRangeFilterProps {
	selectedRange: PortfolioChartRange;
	rangeBounds: PortfolioRangeBounds;
	onPresetRangeChange: (range: PortfolioPresetChartRange) => void;
	onCustomRangeChange: (start: Date, end: Date) => void;
}

export default function PortfolioPerformanceRangeFilter({
	selectedRange,
	rangeBounds,
	onPresetRangeChange,
	onCustomRangeChange,
}: PortfolioPerformanceRangeFilterProps): ReactElement {
	const theme = useTheme();
	const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
	const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
	const [draftRange, setDraftRange] = useState<[Date | null, Date | null]>([
		rangeBounds.start,
		rangeBounds.end,
	]);

	const isDatePickerOpen = anchorEl != null;
	const dateRangeLabel = formatPortfolioDateRangeLabel(rangeBounds);
	const canApply = draftRange[0] != null && draftRange[1] != null;

	const openDatePicker = (target: HTMLElement) => {
		setDraftRange([rangeBounds.start, rangeBounds.end]);
		setAnchorEl(target);
	};

	const closeDatePicker = () => {
		setAnchorEl(null);
	};

	const applyCustomRange = () => {
		const [start, end] = draftRange;
		if (start == null || end == null) {
			return;
		}
		onCustomRangeChange(start, end);
		closeDatePicker();
	};

	return (
		<LocalizationProvider dateAdapter={AdapterDateFns}>
			<Box
				sx={{
					display: 'flex',
					alignItems: { xs: 'stretch', sm: 'center' },
					justifyContent: 'space-between',
					flexDirection: { xs: 'column', sm: 'row' },
					flexWrap: 'wrap',
					gap: 1.5,
					mb: 1.5,
				}}
			>
				<Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
					{PORTFOLIO_CHART_RANGE_OPTIONS.map((option) => {
						const isActive = selectedRange === option.value;
						return (
							<Button
								key={option.value}
								size="small"
								variant={isActive ? 'contained' : 'outlined'}
								onClick={() => onPresetRangeChange(option.value)}
								sx={{
									minWidth: 44,
									px: 1.25,
									py: 0.25,
									fontSize: '0.8125rem',
									fontWeight: 600,
									lineHeight: 1.6,
									textTransform: 'none',
									borderRadius: 1.5,
									borderColor: 'divider',
									color: isActive ? dashboardColors.graphAndIconFg : 'text.primary',
									backgroundColor: isActive ? dashboardColors.graphAndIconBg : 'background.paper',
									boxShadow: 'none',
									'&:hover': {
										backgroundColor: isActive ? dashboardColors.graphAndIconBg : 'grey.50',
										boxShadow: 'none',
									},
								}}
							>
								{option.label}
							</Button>
						);
					})}
				</Box>
				<Button
					size="small"
					onClick={(event) => openDatePicker(event.currentTarget)}
					endIcon={<CalendarMonthOutlinedIcon sx={{ fontSize: 18 }} />}
					aria-label="Select custom date range"
					aria-expanded={isDatePickerOpen}
					sx={{
						color: dashboardColors.graphAndIconBg,
						fontWeight: 500,
						fontSize: '0.875rem',
						textTransform: 'none',
						whiteSpace: 'nowrap',
						px: 0.5,
						py: 0.25,
						minWidth: 0,
						alignSelf: { xs: 'flex-start', sm: 'center' },
						maxWidth: { xs: '100%', sm: 'none' },
						overflow: 'hidden',
						textOverflow: 'ellipsis',
						'&:hover': {
							backgroundColor: 'grey.50',
						},
					}}
				>
					{dateRangeLabel}
				</Button>
			</Box>
			<Popover
				open={isDatePickerOpen}
				anchorEl={anchorEl}
				onClose={closeDatePicker}
				anchorOrigin={{ vertical: 'bottom', horizontal: isMobile ? 'left' : 'right' }}
				transformOrigin={{ vertical: 'top', horizontal: isMobile ? 'left' : 'right' }}
				slotProps={{
					paper: {
						sx: { mt: 0.5, maxWidth: 'calc(100vw - 32px)' },
					},
				}}
			>
				<StaticDateRangePicker
					value={draftRange}
					calendars={isMobile ? 1 : 2}
					onChange={(newValue) => setDraftRange(newValue)}
					slotProps={{
						actionBar: { actions: [] },
					}}
				/>
				<Box
					sx={{
						display: 'flex',
						justifyContent: 'flex-end',
						gap: 1,
						px: 2,
						pb: 1.5,
						pt: 0.5,
						borderTop: 1,
						borderColor: 'divider',
					}}
				>
					<Button size="small" onClick={closeDatePicker} sx={{ textTransform: 'none' }}>
						Cancel
					</Button>
					<Button
						size="small"
						variant="contained"
						disabled={!canApply}
						onClick={applyCustomRange}
						sx={{
							textTransform: 'none',
							backgroundColor: dashboardColors.graphAndIconBg,
							'&:hover': {
								backgroundColor: dashboardColors.graphAndIconBg,
								filter: 'brightness(0.92)',
							},
						}}
					>
						Apply
					</Button>
				</Box>
			</Popover>
		</LocalizationProvider>
	);
}
