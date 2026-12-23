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
	FormControl,
	IconButton,
	InputLabel,
	MenuItem,
	Select,
	TextField,
	Typography,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import type { InvestorAllocation } from '../../services/fundsApi';
import { dashboardColors } from '../../theme';
import {
	formatSellSharesInvestmentLabel,
	WithdrawBalanceSummary,
} from './WithdrawBalanceSummary';

/** Stops mouse-wheel from incrementing/decrementing number inputs while scrolling the dialog. */
function preventNumberInputWheelScroll(event: WheelEvent<HTMLInputElement>): void {
	event.currentTarget.blur();
}
import {
	computeWithdrawableBalanceFromAllocation,
	computeWithdrawableSharesFromAllocation,
	isSharePricedAllocation,
	SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS,
} from '../../utils/fundWithdrawableBalance';
import {
	amountFromShares,
	formatShareCount,
	isPurchaseShareInputAllowed,
	parsePurchaseShareCount,
	parseSharePrice,
	roundPurchaseShares,
} from '../../utils/fundShares';
import { SELL_SHARES_DISABLED_MESSAGE } from '../../utils/sellShares';

const SECTION_ACCENT = dashboardColors.graphAndIconBg;
const READONLY_FIELD_BG = '#f2f3f9';
const NOTICE_BG = '#FFF4E5';
const NOTICE_BORDER = '#FFB74D';

const readonlyAmountFieldSx = {
	'& .MuiOutlinedInput-root': {
		bgcolor: READONLY_FIELD_BG,
		'& fieldset': { borderColor: 'divider' },
	},
	'& .MuiInputBase-input': {
		cursor: 'default',
		fontWeight: 700,
		fontSize: '1.0625rem',
	},
} as const;

interface WithdrawSharesDialogProps {
	open: boolean;
	submitting: boolean;
	allocations: InvestorAllocation[];
	fundId: string;
	onFundIdChange: (fundId: string) => void;
	onClose: () => void;
	onSubmit: (payload: {
		fundId: string;
		amount: string;
		shares?: string | null;
		reason?: string | null;
		notes?: string | null;
	}) => Promise<void>;
	formatAmount: (value: number) => string;
	/** Pending withdrawal shares already submitted by this user, keyed by fundId. */
	pendingWithdrawSharesByFund?: Record<string, number>;
	/** Pending withdrawal $ already submitted by this user, keyed by fundId. */
	pendingWithdrawAmountByFund?: Record<string, number>;
}

const WITHDRAW_REASONS = ['Liquidity Need', 'Reallocation', 'Full Exit', 'Other'] as const;

function SectionHeader({ step, title }: { step: number; title: string }): ReactElement {
	return (
		<Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, mb: 1.5 }}>
			<Box
				sx={{
					width: 28,
					height: 28,
					borderRadius: '50%',
					bgcolor: SECTION_ACCENT,
					color: 'common.white',
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					fontSize: '0.875rem',
					fontWeight: 700,
					flexShrink: 0,
				}}
			>
				{step}
			</Box>
			<Typography variant="subtitle1" fontWeight={700}>
				{title}
			</Typography>
		</Box>
	);
}

export default function WithdrawSharesDialog({
	open,
	submitting,
	allocations,
	fundId,
	onFundIdChange,
	onClose,
	onSubmit,
	formatAmount,
	pendingWithdrawSharesByFund,
	pendingWithdrawAmountByFund,
}: WithdrawSharesDialogProps): ReactElement {
	const [sharesInput, setSharesInput] = useState('');
	const [amountInput, setAmountInput] = useState('');
	const [reason, setReason] = useState('');
	const [notes, setNotes] = useState('');
	const [validationError, setValidationError] = useState<string | null>(null);

	const selectedAllocation = useMemo(
		() => allocations.find((allocation) => allocation.fundId === fundId),
		[allocations, fundId]
	);
	const sharePrice = parseSharePrice(
		selectedAllocation?.sharePrice != null
			? { sharePrice: selectedAllocation.sharePrice }
			: null
	);
	const withdrawableShares = selectedAllocation
		? computeWithdrawableSharesFromAllocation(selectedAllocation, SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS)
		: null;
	const pendingShares = Math.max(
		0,
		roundPurchaseShares(Number(pendingWithdrawSharesByFund?.[fundId] ?? 0))
	);
	const pendingAmount = Math.max(0, Number(pendingWithdrawAmountByFund?.[fundId] ?? 0));
	const remainingShares =
		withdrawableShares != null
			? Math.max(0, withdrawableShares.maxWithdrawableShares - pendingShares)
			: 0;
	const remainingShareProceeds =
		sharePrice != null ? Number((remainingShares * sharePrice).toFixed(2)) : 0;
	const isSharePricedFund = selectedAllocation != null && isSharePricedAllocation(selectedAllocation);
	const usesShareWithdrawal = isSharePricedFund && remainingShares > 0;
	const shareBasedFullyPending = isSharePricedFund && remainingShares <= 0 && pendingShares > 0;
	const noPurchasedSharesToSell =
		isSharePricedFund && remainingShares <= 0 && pendingShares <= 0;
	const shareCount = parsePurchaseShareCount(sharesInput);
	const calculatedTotal =
		sharePrice != null && shareCount != null ? amountFromShares(shareCount, sharePrice) : null;
	const legacyAvailable = selectedAllocation
		? Math.max(
				0,
				computeWithdrawableBalanceFromAllocation(
					selectedAllocation,
					SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS
				).total - pendingAmount
			)
		: 0;
	const sellSharesDisabled = selectedAllocation?.sellSharesEnabled === false;

	useEffect(() => {
		if (sharePrice != null && shareCount != null) {
			setAmountInput(String(amountFromShares(shareCount, sharePrice)));
		}
	}, [sharePrice, shareCount]);

	useEffect(() => {
		if (!open) {
			setSharesInput('');
			setAmountInput('');
			setReason('');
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
		if (sellSharesDisabled) {
			return false;
		}
		if (shareBasedFullyPending) {
			return false;
		}
		if (usesShareWithdrawal) {
			return shareCount != null;
		}
		if (isSharePricedFund) {
			return false;
		}
		const amountNum = Number(amountInput);
		return Number.isFinite(amountNum) && amountNum > 0;
	}, [
		fundId,
		sellSharesDisabled,
		usesShareWithdrawal,
		shareBasedFullyPending,
		isSharePricedFund,
		shareCount,
		amountInput,
	]);

	const handleSubmit = async (): Promise<void> => {
		setValidationError(null);

		if (fundId === '' || selectedAllocation == null) {
			setValidationError('Select an investment.');
			return;
		}

		if (sellSharesDisabled) {
			setValidationError(SELL_SHARES_DISABLED_MESSAGE);
			return;
		}

		if (usesShareWithdrawal && sharePrice != null && withdrawableShares != null) {
			if (shareCount == null) {
				setValidationError(
					'Enter a valid number of shares to withdraw (up to 2 decimal places, e.g. 1.25).'
				);
				return;
			}
			if (shareCount > remainingShares + 1e-9) {
				if (pendingShares > 0) {
					setValidationError(
						`You can request at most ${formatShareCount(remainingShares)} more share${remainingShares === 1 ? '' : 's'} — ${formatShareCount(pendingShares)} share${pendingShares === 1 ? '' : 's'} already pending for this investment.`
					);
				} else {
					setValidationError(
						`You can withdraw at most ${formatShareCount(remainingShares)} share${remainingShares === 1 ? '' : 's'} from this investment.`
					);
				}
				return;
			}
			const withdrawalAmount = amountFromShares(shareCount, sharePrice);
			await onSubmit({
				fundId,
				amount: withdrawalAmount.toFixed(2),
				shares: String(shareCount),
				reason: reason.trim() === '' ? null : reason,
				notes: notes.trim() === '' ? null : notes,
			});
			return;
		}

		const amountNum = Number(amountInput);
		if (!Number.isFinite(amountNum) || amountNum <= 0) {
			setValidationError('Enter a valid withdrawal amount.');
			return;
		}
		if (amountNum > legacyAvailable + 0.01) {
			setValidationError(`Amount exceeds available balance of ${formatAmount(legacyAvailable)}.`);
			return;
		}
		await onSubmit({
			fundId,
			amount: amountNum.toFixed(2),
			shares: null,
			reason: reason.trim() === '' ? null : reason,
			notes: notes.trim() === '' ? null : notes,
		});
	};

	const handleClose = (): void => {
		if (!submitting) {
			onClose();
		}
	};

	const sharesHelperLeft =
		remainingShares > 0
			? `Up to ${formatShareCount(remainingShares)} share${remainingShares === 1 ? '' : 's'}`
			: undefined;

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
					pb: 1,
					fontWeight: 700,
				}}
			>
				Request to Sell
				<IconButton aria-label="Close" onClick={handleClose} disabled={submitting} size="small">
					<CloseIcon fontSize="small" />
				</IconButton>
			</DialogTitle>
			<DialogContent sx={{ pt: 0 }}>
				<Box sx={{ display: 'grid', gap: 2.5 }}>
					{validationError != null && <Alert severity="error">{validationError}</Alert>}
					{sellSharesDisabled ? (
						<Alert severity="warning" icon={<WarningAmberOutlinedIcon />}>
							{SELL_SHARES_DISABLED_MESSAGE}
						</Alert>
					) : null}

					<Box>
						<SectionHeader step={1} title="Investment" />
						<FormControl fullWidth size="small">
							<InputLabel id="sell-shares-fund-label">Investment</InputLabel>
							<Select
								labelId="sell-shares-fund-label"
								value={fundId}
								label="Investment"
								onChange={(e) => onFundIdChange(String(e.target.value))}
								sx={{ pt: 0.6, pb: 0.6 }}
							>
								{allocations.map((allocation) => (
									<MenuItem key={allocation.id} value={allocation.fundId}>
										{formatSellSharesInvestmentLabel(allocation)}
									</MenuItem>
								))}
							</Select>
						</FormControl>
						<Box sx={{ mt: 1.5 }}>
							<WithdrawBalanceSummary
								allocation={selectedAllocation}
								formatAmount={formatAmount}
								pendingShares={pendingShares}
								pendingAmount={pendingAmount}
							/>
						</Box>
					</Box>

					{!sellSharesDisabled && shareBasedFullyPending && sharePrice != null ? (
						<Alert severity="info">
							All of your shares in this investment are already pending withdrawal (
							{formatShareCount(pendingShares)} share{pendingShares === 1 ? '' : 's'}
							{', '}
							{formatAmount(pendingShares * sharePrice)}). Wait for the admin to process those
							requests or have one rejected before submitting another.
						</Alert>
					) : null}

					{!sellSharesDisabled && noPurchasedSharesToSell ? (
						<Alert severity="info">
							No purchased shares are available to sell in this investment. Dividend cash cannot
							be sold directly; it must convert to sellable shares at the current share price first.
						</Alert>
					) : null}

					{!sellSharesDisabled && usesShareWithdrawal && sharePrice != null ? (
						<Box>
							<SectionHeader step={2} title="Sale Details" />
							{pendingShares > 0 ? (
								<Alert severity="warning" sx={{ mb: 1.5 }}>
									You already have {formatShareCount(pendingShares)} share
									{pendingShares === 1 ? '' : 's'} pending withdrawal for this investment (
									{formatAmount(pendingShares * sharePrice)}). You can request up to{' '}
									{formatShareCount(remainingShares)} more share
									{remainingShares === 1 ? '' : 's'} ({formatAmount(remainingShareProceeds)}).
								</Alert>
							) : null}
							<TextField
								fullWidth
								type="number"
								label="Number of shares to sell"
								placeholder="Enter shares"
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
									max: remainingShares > 0 ? remainingShares : undefined,
									onWheel: preventNumberInputWheelScroll,
								}}
								slotProps={{
									formHelperText: {
										component: 'div',
										sx: { display: 'flex', justifyContent: 'space-between', mx: 0 },
									},
								}}
								helperText={
									<>
										<span>{sharesHelperLeft}</span>
										<span>
											Available: {formatShareCount(remainingShares)}
										</span>
									</>
								}
								sx={{ mb: 1.5 }}
							/>
							<Box
								sx={{
									display: 'grid',
									gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
									gap: 1.5,
									mb: 1.5,
								}}
							>
								<TextField
									fullWidth
									label="Share price (current)"
									value={formatAmount(sharePrice)}
									slotProps={{ input: { readOnly: true } }}
									sx={readonlyAmountFieldSx}
								/>
								<TextField
									fullWidth
									label="Estimated sale amount"
									value={calculatedTotal != null ? formatAmount(calculatedTotal) : '—'}
									slotProps={{ input: { readOnly: true } }}
									sx={readonlyAmountFieldSx}
								/>
							</Box>
							<TextField
								fullWidth
								label="Notes (optional)"
								placeholder="Add any notes for your request"
								multiline
								minRows={3}
								value={notes}
								onChange={(e) => setNotes(e.target.value)}
								sx={{ mb: 1.5 }}
							/>
							<FormControl fullWidth size="small" sx={{ mb: 0.5 }}>
								<InputLabel id="sell-shares-reason-label" sx={{ pt: 0.6 }}>Reason (optional)</InputLabel>
								<Select
									labelId="sell-shares-reason-label"
									value={reason}
									label="Reason (optional)"
									onChange={(e) => setReason(String(e.target.value))}
									sx={{ pt: 0.6, pb: 0.6 }}
								>
									<MenuItem value="">None</MenuItem>
									{WITHDRAW_REASONS.map((option) => (
										<MenuItem key={option} value={option}>
											{option}
										</MenuItem>
									))}
								</Select>
							</FormControl>
						</Box>
					) : !sellSharesDisabled && !shareBasedFullyPending && !isSharePricedFund ? (
						<Box>
							<SectionHeader step={2} title="Sale Details" />
							<TextField
								fullWidth
								type="number"
								label="Amount (USD)"
								value={amountInput}
								onChange={(e) => setAmountInput(e.target.value)}
								inputProps={{ min: 0, step: 100 }}
								helperText={
									legacyAvailable > 0
										? `Available: ${formatAmount(legacyAvailable)}`
										: undefined
								}
								sx={{ mb: 1.5 }}
							/>
							<TextField
								fullWidth
								label="Notes (optional)"
								placeholder="Add any notes for your request"
								multiline
								minRows={3}
								value={notes}
								onChange={(e) => setNotes(e.target.value)}
								sx={{ mb: 1.5 }}
							/>
							<FormControl fullWidth size="small">
								<InputLabel id="sell-shares-reason-legacy-label">Reason (optional)</InputLabel>
								<Select
									labelId="sell-shares-reason-legacy-label"
									value={reason}
									label="Reason (optional)"
									onChange={(e) => setReason(String(e.target.value))}
								>
									<MenuItem value="">None</MenuItem>
									{WITHDRAW_REASONS.map((option) => (
										<MenuItem key={option} value={option}>
											{option}
										</MenuItem>
									))}
								</Select>
							</FormControl>
						</Box>
					) : null}

					{!sellSharesDisabled ? (
					<Alert
						severity="warning"
						icon={<WarningAmberOutlinedIcon fontSize="inherit" />}
						sx={{
							bgcolor: NOTICE_BG,
							color: 'text.primary',
							border: '1px solid',
							borderColor: NOTICE_BORDER,
							alignItems: 'flex-start',
							'& .MuiAlert-icon': { color: '#ED6C02' },
						}}
					>
						Sales are subject to fund redemption terms. Processing typically takes 5–10 business
						days.
					</Alert>
					) : null}
				</Box>
			</DialogContent>
			<DialogActions sx={{ px: 3, pb: 2.5, pt: 0, justifyContent: 'space-between' }}>
				<Button onClick={handleClose} disabled={submitting} sx={{ color: 'text.secondary' }}>
					Cancel
				</Button>
				<Button
					variant="contained"
					disabled={submitting || !canSubmit || shareBasedFullyPending}
					onClick={() => void handleSubmit()}
					sx={{
						px: 2.5,
						bgcolor: SECTION_ACCENT,
						'&:hover': { bgcolor: SECTION_ACCENT },
					}}
				>
					Submit Sale Request
				</Button>
			</DialogActions>
		</Dialog>
	);
}
