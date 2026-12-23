import { type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import {
	Alert,
	Box,
	Paper,
	Table,
	TableBody,
	TableCell,
	TableContainer,
	TableHead,
	TableRow,
	TextField,
	Typography
} from '@mui/material';
import type {
	AdminCapCompanyValuation,
	AdminCapHoldingRow,
	AdminCapOwnershipCapTable
} from '../../services/adminApi';
import { useUpdateAdminCapCompanyValuationMutation } from '../../services/adminApi';
import { dashboardColors } from '../../theme';
import {
	computeCapValuation,
	formatCapCurrency,
	formatCapOwnershipPct,
	formatCapOwnershipShares,
	formatCapPct,
	formatCapShares,
	normalizeCapSavedValue,
	parseCapNumericInput,
	roundCapOwnershipShares
} from '../../utils/capValuationCalculations';

const inputCellSx = {
	backgroundColor: 'grey.100',
	'& .MuiInputBase-input': {
		color: 'info.main',
		fontWeight: 600,
		textAlign: 'right'
	},
	'& .MuiOutlinedInput-notchedOutline': {
		borderColor: 'grey.300'
	}
} as const;

const summaryRowSx = {
	'& td': {
		fontWeight: 700,
		borderTop: '2px solid',
		borderColor: 'common.black'
	}
} as const;

interface CapAnalysisPanelProps {
	fundId: string;
	valuation: AdminCapCompanyValuation;
	ownershipCapTable: AdminCapOwnershipCapTable;
	/** Unsold shares still available in the offering (from cap summary). */
	availableShares: string | null;
	/** Shares sold to investors (from cap summary). */
	sharesPurchased: string | null;
	holdingRows: AdminCapHoldingRow[];
	managerName: string | null;
}

function investorCapitalAmount(
	investor: AdminCapOwnershipCapTable['investors'][number]
): number | null {
	return parseCapNumericInput(
		normalizeCapSavedValue(investor.capitalOverride ?? investor.defaultCapital)
	);
}

export default function CapAnalysisPanel({
	fundId,
	valuation,
	ownershipCapTable,
	availableShares,
	sharesPurchased,
	holdingRows,
	managerName
}: CapAnalysisPanelProps): ReactElement {
	const [preMoneyValueInput, setPreMoneyValueInput] = useState('');
	const [preMoneySharesInput, setPreMoneySharesInput] = useState('');
	const [saveError, setSaveError] = useState<string | null>(null);
	const [updateValuation, { isLoading: isSaving }] = useUpdateAdminCapCompanyValuationMutation();

	const savedPreMoneyValue = normalizeCapSavedValue(valuation.preMoneyValuation);
	const savedPreMoneyShares = normalizeCapSavedValue(valuation.preMoneyShares);

	useEffect(() => {
		setPreMoneyValueInput(savedPreMoneyValue);
		setPreMoneySharesInput(savedPreMoneyShares);
		setSaveError(null);
	}, [fundId, savedPreMoneyValue, savedPreMoneyShares]);

	const investorRows = useMemo(() => {
		return ownershipCapTable.investors.map((investor) => ({
			...investor,
			capital: investorCapitalAmount(investor)
		}));
	}, [ownershipCapTable.investors]);

	const newEquityValue = useMemo(() => {
		if (investorRows.length === 0) {
			return parseCapNumericInput(valuation.investmentsTotal);
		}
		let total = 0;
		let hasValue = false;
		for (const row of investorRows) {
			if (row.capital != null && row.capital > 0) {
				total += row.capital;
				hasValue = true;
			}
		}
		return hasValue ? total : parseCapNumericInput(valuation.investmentsTotal);
	}, [investorRows, valuation.investmentsTotal]);

	const remainingShares = useMemo(() => parseCapNumericInput(availableShares ?? ''), [availableShares]);

	const holdingsByUserId = useMemo(() => {
		const map = new Map<string, AdminCapHoldingRow>();
		for (const row of holdingRows) {
			map.set(row.userId, row);
		}
		return map;
	}, [holdingRows]);

	const valuationCalcs = useMemo(
		() =>
			computeCapValuation({
				preMoneyValue: parseCapNumericInput(preMoneyValueInput),
				preMoneyShares: parseCapNumericInput(preMoneySharesInput),
				newEquityValue
			}),
		[preMoneySharesInput, preMoneyValueInput, newEquityValue]
	);

	const ownershipRows = useMemo(() => {
		const { perShare } = valuationCalcs;
		const purchasedSharesNum = parseCapNumericInput(sharesPurchased ?? '');

		const investors = investorRows.map((row) => {
			const holding = holdingsByUserId.get(row.userId);
			const actualShares = holding != null ? parseCapNumericInput(holding.sharesOrUnits ?? '') : null;
			const rawPrefShares =
				actualShares != null && actualShares >= 0
					? actualShares
					: perShare != null && perShare > 0 && row.capital != null && row.capital > 0
						? row.capital / perShare
						: null;
			const prefShares = roundCapOwnershipShares(rawPrefShares);
			const totalShares = prefShares;
			return {
				...row,
				prefShares,
				totalShares
			};
		});

		const totalPrefShares = roundCapOwnershipShares(
			investors.reduce(
				(sum, row) => sum + (row.prefShares != null && row.prefShares > 0 ? row.prefShares : 0),
				0
			)
		);

		const investorShareTotal = totalPrefShares ?? 0;

		const offeringTotal = roundCapOwnershipShares(
			purchasedSharesNum != null && remainingShares != null
				? purchasedSharesNum + remainingShares
				: null
		);

		// Manager / investment inventory = fund offering availability (includes shares
		// returned by admin Loss and Fee). Prefer API availableShares; fall back to
		// offering total minus investor holdings only when availability is missing.
		const foundersCommonShares = roundCapOwnershipShares(
			remainingShares != null
				? remainingShares
				: offeringTotal != null
					? Math.max(0, offeringTotal - investorShareTotal)
					: null
		);

		const foundersCapital =
			foundersCommonShares != null
				? foundersCommonShares === 0
					? 0
					: perShare != null && perShare > 0
						? foundersCommonShares * perShare
						: null
				: null;

		const foundersTotalShares = foundersCommonShares;

		const totalCommonShares = foundersCommonShares != null && foundersCommonShares >= 0 ? foundersCommonShares : 0;

		const ownershipDenominator =
			offeringTotal != null && offeringTotal > 0
				? offeringTotal
				: roundCapOwnershipShares(
					totalCommonShares > 0 || investorShareTotal > 0
						? totalCommonShares + investorShareTotal
						: valuationCalcs.postMoneyShares
				);

		const foundersOwnershipPct =
			ownershipDenominator != null
			&& ownershipDenominator > 0
			&& foundersTotalShares != null
			&& foundersTotalShares >= 0
				? (100 * foundersTotalShares) / ownershipDenominator
				: null;

		const investorsWithPct = investors.map((row) => {
			const holding = holdingsByUserId.get(row.userId);
			const parsedFullyDiluted =
				holding?.ownershipPctFullyDiluted != null
					? parseCapNumericInput(holding.ownershipPctFullyDiluted)
					: null;

			let ownershipPct: number | null = null;
			if (
				ownershipDenominator != null
				&& ownershipDenominator > 0
				&& row.totalShares != null
				&& row.totalShares > 0
			) {
				ownershipPct = (100 * row.totalShares) / ownershipDenominator;
			} else if (parsedFullyDiluted != null && parsedFullyDiluted > 0) {
				ownershipPct = parsedFullyDiluted;
			}

			return {
				...row,
				ownershipPct
			};
		});

		const investorOwnershipTotal = investorsWithPct.reduce(
			(sum, row) => sum + (row.ownershipPct != null && row.ownershipPct > 0 ? row.ownershipPct : 0),
			0
		);

		const foundersOwnershipPctFinal =
			investorOwnershipTotal > 0 && foundersOwnershipPct != null
				? 100 - investorOwnershipTotal
				: foundersOwnershipPct;

		const totalCapital =
			(foundersCapital ?? 0)
			+ investorsWithPct.reduce((sum, row) => sum + (row.capital != null && row.capital > 0 ? row.capital : 0), 0);

		return {
			founders: {
				capital: foundersCapital,
				commonShares: foundersCommonShares,
				totalShares: foundersTotalShares,
				ownershipPct: foundersOwnershipPctFinal
			},
			investors: investorsWithPct,
			totals: {
				capital: totalCapital,
				commonShares: foundersCommonShares != null ? foundersCommonShares : null,
				prefShares: totalPrefShares != null && totalPrefShares > 0 ? totalPrefShares : null,
				totalShares: ownershipDenominator,
				ownershipPct: ownershipDenominator != null && ownershipDenominator > 0 ? 100 : null
			}
		};
	}, [holdingsByUserId, investorRows, remainingShares, sharesPurchased, valuationCalcs]);

	const persistCapAnalysis = useCallback(async (): Promise<void> => {
		const nextPreMoneyValue = normalizeCapSavedValue(preMoneyValueInput === '' ? null : preMoneyValueInput);
		const nextPreMoneyShares = normalizeCapSavedValue(preMoneySharesInput === '' ? null : preMoneySharesInput);

		const unchanged =
			nextPreMoneyValue === savedPreMoneyValue
			&& nextPreMoneyShares === savedPreMoneyShares;

		if (unchanged) {
			return;
		}

		if (nextPreMoneyValue !== '' && parseCapNumericInput(nextPreMoneyValue) == null) {
			setSaveError('Pre-money valuation must be a non-negative number.');
			return;
		}
		if (nextPreMoneyShares !== '' && parseCapNumericInput(nextPreMoneyShares) == null) {
			setSaveError('Pre-money shares must be a non-negative number.');
			return;
		}

		setSaveError(null);
		try {
			await updateValuation({
				fundId,
				preMoneyValuation: nextPreMoneyValue === '' ? null : nextPreMoneyValue,
				preMoneyShares: nextPreMoneyShares === '' ? null : nextPreMoneyShares
			}).unwrap();
		} catch {
			setSaveError('Failed to save cap analysis. Try again.');
		}
	}, [
		fundId,
		preMoneySharesInput,
		preMoneyValueInput,
		savedPreMoneyShares,
		savedPreMoneyValue,
		updateValuation
	]);

	const seriesLabel = valuation.seriesLabel?.trim() !== '' ? valuation.seriesLabel : 'Series A';
	const managerRowLabel = managerName != null && managerName.trim() !== '' ? managerName.trim() : '—';

	return (
		<Box sx={{ mb: 2 }}>
			<Paper sx={{ mb: 2, overflow: 'hidden' }}>
				<Box
					sx={{
						backgroundColor: dashboardColors.graphAndIconBg,
						color: dashboardColors.graphAndIconFg,
						px: 2,
						py: 1.25,
						textAlign: 'left'
					}}
				>
					<Typography variant="subtitle1" fontWeight={700}>
						Company Valuation
					</Typography>
				</Box>

				<TableContainer>
					<Table size="small">
						<TableHead>
							<TableRow>
								<TableCell sx={{ width: '28%' }} />
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Total Value ($)
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Per Share ($)
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									# of Shares
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									% of Total
								</TableCell>
							</TableRow>
						</TableHead>
						<TableBody>
							<TableRow>
								<TableCell colSpan={5} sx={{ fontWeight: 700, borderBottom: 'none', pt: 1.5, pb: 0.5 }}>
									{seriesLabel}
								</TableCell>
							</TableRow>

							<TableRow>
								<TableCell>Pre-Money Valuation</TableCell>
								<TableCell align="right" sx={inputCellSx}>
									<TextField
										variant="outlined"
										size="small"
										fullWidth
										placeholder="0.00"
										value={preMoneyValueInput}
										onChange={(e) => { setPreMoneyValueInput(e.target.value); }}
										onBlur={() => { void persistCapAnalysis(); }}
										disabled={isSaving}
										inputProps={{ inputMode: 'decimal', 'aria-label': 'Pre-money total value' }}
									/>
								</TableCell>
								<TableCell align="right">{formatCapCurrency(valuationCalcs.perShare)}</TableCell>
								<TableCell align="right" sx={inputCellSx}>
									<TextField
										variant="outlined"
										size="small"
										fullWidth
										placeholder="0"
										value={preMoneySharesInput}
										onChange={(e) => { setPreMoneySharesInput(e.target.value); }}
										onBlur={() => { void persistCapAnalysis(); }}
										disabled={isSaving}
										inputProps={{ inputMode: 'decimal', 'aria-label': 'Pre-money number of shares' }}
									/>
								</TableCell>
								<TableCell align="right">{formatCapPct(valuationCalcs.preMoneyPct)}</TableCell>
							</TableRow>

							<TableRow>
								<TableCell>New Equity Raised</TableCell>
								<TableCell align="right">{formatCapCurrency(newEquityValue)}</TableCell>
								<TableCell align="right">{formatCapCurrency(valuationCalcs.perShare)}</TableCell>
								<TableCell align="right">{formatCapShares(valuationCalcs.newEquityShares)}</TableCell>
								<TableCell align="right">{formatCapPct(valuationCalcs.newEquityPct)}</TableCell>
							</TableRow>

							<TableRow sx={summaryRowSx}>
								<TableCell>Post-Money Valuation</TableCell>
								<TableCell align="right">{formatCapCurrency(valuationCalcs.postMoneyValue)}</TableCell>
								<TableCell align="right">{formatCapCurrency(valuationCalcs.perShare)}</TableCell>
								<TableCell align="right">{formatCapShares(valuationCalcs.postMoneyShares)}</TableCell>
								<TableCell align="right">
									{valuationCalcs.postMoneyValue != null && valuationCalcs.postMoneyValue > 0 ? '100.0%' : '—'}
								</TableCell>
							</TableRow>
						</TableBody>
					</Table>
				</TableContainer>
			</Paper>

			<Paper sx={{ overflow: 'hidden' }}>
				<Box
					sx={{
						backgroundColor: dashboardColors.graphAndIconBg,
						color: dashboardColors.graphAndIconFg,
						px: 2,
						py: 1.25,
						textAlign: 'left'
					}}
				>
					<Typography variant="subtitle1" fontWeight={700}>
						Company Ownership Cap Table
					</Typography>
				</Box>

				<TableContainer>
					<Table size="small">
						<TableHead>
							<TableRow>
								<TableCell sx={{ fontWeight: 700 }}>Shareholders</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Capital ($)
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Common Shares
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Pref. Shares
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									Total Shares
								</TableCell>
								<TableCell align="right" sx={{ fontWeight: 700 }}>
									% Ownership
								</TableCell>
							</TableRow>
						</TableHead>
						<TableBody>
							<TableRow>
								<TableCell sx={{ fontWeight: 700 }}>{managerRowLabel}</TableCell>
								<TableCell align="right">{formatCapCurrency(ownershipRows.founders.capital)}</TableCell>
								<TableCell align="right">{formatCapOwnershipShares(ownershipRows.founders.commonShares)}</TableCell>
								<TableCell align="right">—</TableCell>
								<TableCell align="right">{formatCapOwnershipShares(ownershipRows.founders.totalShares)}</TableCell>
								<TableCell align="right">{formatCapOwnershipPct(ownershipRows.founders.ownershipPct)}</TableCell>
							</TableRow>

							{ownershipRows.investors.length === 0 ? (
								<TableRow>
									<TableCell colSpan={6}>
										<Typography variant="body2" color="text.secondary">
											No investor positions for this fund yet.
										</Typography>
									</TableCell>
								</TableRow>
							) : (
								ownershipRows.investors.map((row) => (
									<TableRow key={row.userId}>
										<TableCell>{row.name}</TableCell>
										<TableCell align="right">{formatCapCurrency(row.capital)}</TableCell>
										<TableCell align="right">—</TableCell>
										<TableCell align="right">{formatCapOwnershipShares(row.prefShares)}</TableCell>
										<TableCell align="right">{formatCapOwnershipShares(row.totalShares)}</TableCell>
										<TableCell align="right">{formatCapOwnershipPct(row.ownershipPct)}</TableCell>
									</TableRow>
								))
							)}

							<TableRow sx={summaryRowSx}>
								<TableCell>Total</TableCell>
								<TableCell align="right">{formatCapCurrency(ownershipRows.totals.capital)}</TableCell>
								<TableCell align="right">{formatCapOwnershipShares(ownershipRows.totals.commonShares)}</TableCell>
								<TableCell align="right">{formatCapOwnershipShares(ownershipRows.totals.prefShares)}</TableCell>
								<TableCell align="right">{formatCapOwnershipShares(ownershipRows.totals.totalShares)}</TableCell>
								<TableCell align="right">
									{ownershipRows.totals.ownershipPct != null ? '100.0%' : '—'}
								</TableCell>
							</TableRow>
						</TableBody>
					</Table>
				</TableContainer>
			</Paper>

			{saveError !== null ? (
				<Alert severity="error" sx={{ mt: 2 }}>
					{saveError}
				</Alert>
			) : null}
		</Box>
	);
}
