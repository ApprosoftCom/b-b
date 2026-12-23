import type { ReactElement, WheelEvent } from 'react';
import { useEffect, useMemo, useState } from 'react';
import {
	Alert,
	Box,
	Button,
	Dialog,
	DialogActions,
	DialogContent,
	DialogTitle,
	Divider,
	FormControl,
	IconButton,
	InputLabel,
	LinearProgress,
	MenuItem,
	Select,
	TextField,
	Tooltip,
	Typography,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import type { FundPurchaseAvailability, InvestorFund } from '../../services/fundsApi';
import { useGetFundPurchaseAvailabilityQuery } from '../../services/fundsApi';
import { dashboardColors } from '../../theme';
import {
	amountFromShares,
	formatShareCount,
	isPurchaseShareInputAllowed,
	minWholeSharesFromMinInvestment,
	parsePurchaseShareCount,
	parseSharePrice,
} from '../../utils/fundShares';

const OFFERING_CARD_BG = '#E8F4FC';
const OFFERING_ACCENT = dashboardColors.graphAndIconBg;
const OFFERING_STAT_SEP_COLOR = 'error.main';

interface PurchaseSharesDialogProps {
	open: boolean;
	submitting: boolean;
	funds: InvestorFund[];
	fundId: string;
	onFundIdChange: (fundId: string) => void;
	onClose: () => void;
	onSubmit: (payload: { fundId: string; amount: string; shares?: string | null; notes?: string | null }) => Promise<void>;
}

function formatMoney(value: string | number): string {
	const num = Number(value);
	if (!Number.isFinite(num)) {
		return '$0';
	}
	return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(num);
}

function parseTotalSharesFallback(raw: string | null | undefined): number | null {
	if (raw == null || raw.trim() === '') {
		return null;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

/** Stops mouse-wheel from incrementing/decrementing number inputs while scrolling the dialog. */
function preventNumberInputWheelScroll(event: WheelEvent<HTMLInputElement>): void {
	event.currentTarget.blur();
}

export default function PurchaseSharesDialog({
	open,
	submitting,
	funds,
	fundId,
	onFundIdChange,
	onClose,
	onSubmit,
}: PurchaseSharesDialogProps): ReactElement {
	const [sharesInput, setSharesInput] = useState('');
	const [amountInput, setAmountInput] = useState('');
	const [notes, setNotes] = useState('');
	const [validationError, setValidationError] = useState<string | null>(null);

	const selectedFund = useMemo(
		() => funds.find((fund) => fund.id === fundId) ?? null,
		[funds, fundId]
	);
	const sharePrice = parseSharePrice(selectedFund);
	const minWholeShares = minWholeSharesFromMinInvestment(selectedFund);
	const { data: availability, isFetching: availabilityLoading } = useGetFundPurchaseAvailabilityQuery(
		fundId,
		{
			skip: !open || fundId === '',
			refetchOnMountOrArgChange: true,
			refetchOnFocus: true,
			refetchOnReconnect: true,
		}
	);
	const availableShares = availability?.availableShares ?? null;
	const shareCount = parsePurchaseShareCount(sharesInput);
	const calculatedTotal =
		sharePrice != null && shareCount != null ? amountFromShares(shareCount, sharePrice) : null;
	const wireAccountTitle = selectedFund?.wireAccountTitle?.trim() ?? '';
	const wireAccountDetails = selectedFund?.wireAccountDetails?.trim() ?? '';
	const showWireSection = fundId !== '';

	useEffect(() => {
		if (sharePrice != null && shareCount != null) {
			setAmountInput(String(amountFromShares(shareCount, sharePrice)));
		}
	}, [sharePrice, shareCount]);

	useEffect(() => {
		if (!open) {
			setSharesInput('');
			setAmountInput('');
			setNotes('');
			setValidationError(null);
		}
	}, [open]);

	useEffect(() => {
		setValidationError(null);
	}, [fundId, sharesInput, amountInput]);

	const canSubmit = useMemo(() => {
		if (fundId === '') {
			return false;
		}
		if (sharePrice != null) {
			return shareCount != null;
		}
		const amountNum = Number(amountInput);
		return Number.isFinite(amountNum) && amountNum > 0;
	}, [fundId, sharePrice, shareCount, amountInput]);

	const handleSubmit = async (): Promise<void> => {
		setValidationError(null);

		if (fundId === '') {
			setValidationError('Select a fund.');
			return;
		}

		if (sharePrice != null) {
			if (shareCount == null) {
				setValidationError('Enter a valid number of shares (up to 2 decimal places, e.g. 1.25).');
				return;
			}
			if (minWholeShares != null && shareCount < minWholeShares) {
				setValidationError(
					`Minimum purchase is ${formatShareCount(minWholeShares)} share${minWholeShares === 1 ? '' : 's'}.`
				);
				return;
			}
			if (availableShares != null && shareCount > availableShares) {
				setValidationError(
					availableShares === 0
						? 'No shares remaining in this offering.'
						: `Only ${formatShareCount(availableShares)} share${availableShares === 1 ? '' : 's'} remaining in this offering.`
				);
				return;
			}
			const purchaseAmount = amountFromShares(shareCount, sharePrice);
			await onSubmit({
				fundId,
				amount: purchaseAmount.toFixed(2),
				shares: shareCount.toFixed(2),
				notes: notes.trim() === '' ? null : notes,
			});
			return;
		}

		const amountNum = Number(amountInput);
		if (!Number.isFinite(amountNum) || amountNum <= 0) {
			setValidationError('Enter a valid purchase amount.');
			return;
		}
		const minInvestment = Number(selectedFund?.minInvestment ?? 0);
		if (minInvestment > 0 && amountNum < minInvestment) {
			setValidationError(`Purchase must be at least ${formatMoney(minInvestment)}.`);
			return;
		}
		await onSubmit({
			fundId,
			amount: amountNum.toFixed(2),
			shares: null,
			notes: notes.trim() === '' ? null : notes,
		});
	};

	const handleClose = (): void => {
		if (!submitting) {
			onClose();
		}
	};

	return (
		<Dialog
			open={open}
			onClose={handleClose}
			fullWidth
			maxWidth="sm"
			PaperProps={{ sx: { borderRadius: 2 } }}
		>
			<DialogTitle
				sx={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					pr: 1,
					pb: 1.5,
					fontWeight: 700,
				}}
			>
				Purchase Shares
				<IconButton aria-label="Close" onClick={handleClose} disabled={submitting} size="small">
					<CloseIcon fontSize="small" />
				</IconButton>
			</DialogTitle>
			<DialogContent sx={{ pt: 0, pb: 2.5 }}>
				<Box sx={{ display: 'grid', gap: 2.5, pt: 3 }}>
					{validationError != null && <Alert severity="error">{validationError}</Alert>}

					<FormControl fullWidth size="small">
						<InputLabel id="purchase-shares-fund-label">Investment</InputLabel>
						<Select
							labelId="purchase-shares-fund-label"
							value={fundId}
							label="Investment"
							onChange={(e) => onFundIdChange(String(e.target.value))}
						>
							{funds.map((fund) => (
								<MenuItem key={fund.id} value={fund.id}>
									{fund.name}
								</MenuItem>
							))}
						</Select>
					</FormControl>

					{sharePrice != null ? (
						<>
							<OfferingStatusCard
								sharePrice={sharePrice}
								availability={availability}
								availabilityLoading={availabilityLoading}
								totalSharesFallback={selectedFund?.totalShares}
							/>
							<TextField
								fullWidth
								type="number"
								label="Number of shares to purchase"
								placeholder="Enter number of shares"
								value={sharesInput}
								onChange={(e) => {
									const next = e.target.value;
									if (isPurchaseShareInputAllowed(next)) {
										setSharesInput(next);
									}
								}}
								inputProps={{
									min: 0.01,
									step: 0.01,
									max: availableShares != null && availableShares > 0 ? availableShares : undefined,
									onWheel: preventNumberInputWheelScroll,
								}}
								helperText={
									availabilityLoading
										? 'Checking availability…'
										: availableShares != null
											? `Up to ${formatShareCount(availableShares)} share${availableShares === 1 ? '' : 's'} available`
											: minWholeShares != null
												? `Minimum: ${formatShareCount(minWholeShares)} share${minWholeShares === 1 ? '' : 's'}`
												: 'Up to 2 decimal places (e.g. 1.10, 1.25).'
								}
							/>
							<PurchaseSummaryCard
								shareCount={shareCount}
								sharePrice={sharePrice}
								total={calculatedTotal}
							/>
						</>
					) : (
						<>
							<Alert severity="warning">
								Share price is not set for this fund. Enter a wire amount below (legacy mode).
							</Alert>
							<TextField
								fullWidth
								type="number"
								label="Purchase amount (USD)"
								value={amountInput}
								onChange={(e) => setAmountInput(e.target.value)}
								inputProps={{ min: 0, step: 100 }}
							/>
						</>
					)}

					{showWireSection && (
						<WireDetailsCard
							accountTitle={wireAccountTitle}
							accountDetails={wireAccountDetails}
							wireReference={fundId ? 'AUTO-GENERATED-ON-SUBMIT' : ''}
						/>
					)}

					<TextField
						fullWidth
						label="Notes (optional)"
						placeholder="Add any notes (optional)"
						multiline
						minRows={3}
						value={notes}
						onChange={(e) => setNotes(e.target.value)}
					/>

					<Alert
						severity="info"
						icon={<InfoOutlinedIcon fontSize="inherit" />}
						sx={{
							bgcolor: OFFERING_CARD_BG,
							color: 'text.primary',
							alignItems: 'flex-start',
							'& .MuiAlert-icon': { color: OFFERING_ACCENT },
						}}
					>
						After you submit, sign the fund request agreement in Documents. Purchases settle within 2–3 business days after wire confirmation.
					</Alert>
				</Box>
			</DialogContent>
			<DialogActions sx={{ px: 3, pb: 2.5, pt: 0 }}>
				<Button onClick={handleClose} disabled={submitting}>
					Cancel
				</Button>
				<Button
					variant="contained"
					disabled={submitting || !canSubmit}
					onClick={() => {
						void handleSubmit();
					}}
				>
					Submit purchase request
				</Button>
			</DialogActions>
		</Dialog>
	);
}

function OfferingStatusCard({
	sharePrice,
	availability,
	availabilityLoading,
	totalSharesFallback,
}: {
	sharePrice: number;
	availability: FundPurchaseAvailability | undefined;
	availabilityLoading: boolean;
	totalSharesFallback: string | null | undefined;
}): ReactElement {
	const totalShares =
		availability?.totalShares ?? parseTotalSharesFallback(totalSharesFallback) ?? null;
	const soldShares = availability?.allocatedShares ?? 0;
	const pendingShares = availability?.pendingShares ?? 0;
	const availableShares = availability?.availableShares ?? null;
	const reservedShares = soldShares + pendingShares;
	const reservedPct =
		totalShares != null && totalShares > 0
			? Math.min(100, Math.round((reservedShares / totalShares) * 100))
			: 0;
	const progressPct =
		totalShares != null && totalShares > 0 ? Math.min(100, (reservedShares / totalShares) * 100) : 0;

	const availabilityHeadline =
		availabilityLoading
			? 'Checking availability…'
			: availableShares != null
				? `${formatShareCount(availableShares)} Shares Available`
				: '— Shares Available';

	return (
		<Box
			sx={{
				bgcolor: OFFERING_CARD_BG,
				borderRadius: 2,
				px: 2,
				py: 2,
			}}
		>
			<Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.25 }}>
				<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
					<Typography variant="body2" color="text.secondary" fontWeight={500}>
						Offering Status
					</Typography>
					<Tooltip
						title="Shares already sold or reserved by pending requests reduce what is available to purchase."
						arrow
						placement="top"
					>
						<InfoOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary', cursor: 'help' }} />
					</Tooltip>
				</Box>
				<Typography variant="body2" fontWeight={600} color="text.primary">
					{formatMoney(sharePrice)} / Share
				</Typography>
			</Box>

			<Typography
				variant="h5"
				fontWeight={800}
				sx={{ color: OFFERING_ACCENT, lineHeight: 1.2, letterSpacing: '-0.02em' }}
			>
				{availabilityHeadline}
			</Typography>

			{totalShares != null && (
				<Typography
					variant="body2"
					color="text.secondary"
					component="div"
					sx={{ mt: 0.75, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 }}
				>
					<span>{formatShareCount(soldShares)} Sold</span>
					<Box component="span" sx={{ color: OFFERING_STAT_SEP_COLOR, fontWeight: 700, lineHeight: 1 }}>
						·
					</Box>
					<span>{formatShareCount(pendingShares)} Pending</span>
					<Box component="span" sx={{ color: OFFERING_STAT_SEP_COLOR, fontWeight: 700, lineHeight: 1 }}>
						·
					</Box>
					<span>{formatShareCount(totalShares)} Total</span>
				</Typography>
			)}

			{totalShares != null && totalShares > 0 && (
				<Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mt: 1.75 }}>
					<LinearProgress
						variant="determinate"
						value={progressPct}
						sx={{
							flex: 1,
							height: 8,
							borderRadius: 1,
							bgcolor: 'grey.300',
							'& .MuiLinearProgress-bar': {
								borderRadius: 1,
								bgcolor: OFFERING_ACCENT,
							},
						}}
					/>
					<Tooltip
						title={`Reserved = sold (${formatShareCount(soldShares)}) + pending (${formatShareCount(pendingShares)}) = ${formatShareCount(reservedShares)} of ${formatShareCount(totalShares)} total shares (${reservedPct}%).`}
						arrow
						placement="top"
					>
						<Typography
							variant="caption"
							fontWeight={600}
							color="text.secondary"
							sx={{ whiteSpace: 'nowrap', cursor: 'help' }}
						>
							{reservedPct}% Reserved
						</Typography>
					</Tooltip>
				</Box>
			)}

			{totalShares != null && totalShares > 0 && (
				<Typography variant="caption" color="text.secondary" sx={{ mt: 0.75, display: 'block' }}>
					{formatShareCount(reservedShares)} of {formatShareCount(totalShares)} shares reserved or sold
				</Typography>
			)}
		</Box>
	);
}

function PurchaseSummaryCard({
	shareCount,
	sharePrice,
	total,
}: {
	shareCount: number | null;
	sharePrice: number;
	total: number | null;
}): ReactElement {
	return (
		<Box
			sx={{
				bgcolor: 'grey.100',
				borderRadius: 2,
				px: 2,
				py: 1.75,
			}}
		>
			<Typography
				variant="caption"
				color="text.secondary"
				sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 }}
			>
				Purchase summary
			</Typography>
			<Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mt: 1.5 }}>
				<Typography variant="body2" color="text.secondary">
					Share price
				</Typography>
				<Typography variant="body2" fontWeight={600}>
					{formatMoney(sharePrice)}
				</Typography>
			</Box>
			<Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mt: 1 }}>
				<Typography variant="body2" color="text.secondary">
					× Number of shares
				</Typography>
				<Typography variant="body2" fontWeight={600}>
					{shareCount != null ? formatShareCount(shareCount) : '—'}
				</Typography>
			</Box>
			<Divider sx={{ my: 1.5 }} />
			<Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
				<Typography variant="body2" fontWeight={700}>
					Total wire amount
				</Typography>
				<Typography variant="body2" fontWeight={700}>
					{total != null ? formatMoney(total) : '—'}
				</Typography>
			</Box>
		</Box>
	);
}

function WireDetailRow({ label, value, monospace = false }: { label: string; value: string; monospace?: boolean }): ReactElement {
	return (
		<Box
			sx={{
				display: 'flex',
				alignItems: 'baseline',
				gap: 2,
				py: 0.35,
			}}
		>
			<Typography
				variant="body2"
				color="text.secondary"
				sx={{ minWidth: { xs: 108, sm: 128 }, flexShrink: 0 }}
			>
				{label}
			</Typography>
			<Typography
				variant="body2"
				fontWeight={600}
				color="text.primary"
				sx={{
					flex: 1,
					wordBreak: 'break-word',
					whiteSpace: 'pre-wrap',
					...(monospace ? { fontFamily: 'monospace', letterSpacing: '0.02em' } : {}),
				}}
			>
				{value}
			</Typography>
		</Box>
	);
}

function WireDetailsCard({
	accountTitle,
	accountDetails,
	wireReference,
}: {
	accountTitle: string;
	accountDetails: string;
	wireReference: string;
}): ReactElement {
	return (
		<Box
			component="fieldset"
			sx={{
				border: '1px solid',
				borderColor: 'divider',
				borderRadius: 1.5,
				m: 0,
				p: 2,
				pt: 1.25,
			}}
		>
			<Box
				component="legend"
				sx={{
					px: 0.75,
					fontSize: '0.8125rem',
					fontWeight: 700,
					color: 'text.primary',
				}}
			>
				Wire details
			</Box>
			<Box sx={{ display: 'grid', gap: 0.25 }}>
				<WireDetailRow label="Account title" value={accountTitle !== '' ? accountTitle : '—'} />
				<WireDetailRow label="Account details" value={accountDetails !== '' ? accountDetails : '—'} />
				<WireDetailRow
					label="Wire reference"
					value={wireReference || '—'}
					monospace
				/>
			</Box>
		</Box>
	);
}
