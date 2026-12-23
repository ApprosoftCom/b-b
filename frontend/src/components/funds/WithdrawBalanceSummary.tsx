import type { ReactElement } from 'react';
import { Box, Divider, Typography } from '@mui/material';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import type { InvestorAllocation } from '../../services/fundsApi';
import {
	computeWithdrawableBalanceFromAllocation,
	computeWithdrawableSharesFromAllocation,
	isSharePricedAllocation,
	SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS,
} from '../../utils/fundWithdrawableBalance';
import { formatShareCount, formatShareCountFixed, roundPurchaseShares } from '../../utils/fundShares';

const SUMMARY_CARD_BG = '#eef6ff';
/** Dark blue labels / sub-values (mockup). */
const SUMMARY_LABEL_COLOR = '#1e4355';
/** Bright medium-blue info icon (mockup). */
const SUMMARY_INFO_ICON_COLOR = '#2b7fd4';

interface WithdrawBalanceSummaryProps {
	allocation: InvestorAllocation | undefined;
	formatAmount: (value: number) => string;
	/** Whole shares already pending sell for this fund (subtracted from max). */
	pendingShares?: number;
	/** Pending sell dollar total for this fund (subtracted from non-share funds). */
	pendingAmount?: number;
}

const SMALL_DETAIL_SX = {
	color: SUMMARY_LABEL_COLOR,
	fontWeight: 500,
	fontSize: '0.75rem',
	lineHeight: 1.35,
	mt: 0.5,
} as const;

function SummaryStat({
	label,
	sharesLabel,
	amountLabel,
	subDetails = [],
	pendingDetail,
	showInfoIcon = false,
}: {
	label: string;
	sharesLabel: string;
	amountLabel: string;
	/** Extra lines in small type (e.g. dividends). */
	subDetails?: string[];
	/** Shown below the main values in smaller type (e.g. pending sell). */
	pendingDetail?: string;
	showInfoIcon?: boolean;
}): ReactElement {
	return (
		<Box
			sx={{
				flex: 1,
				minWidth: 0,
				display: 'flex',
				alignItems: 'flex-start',
				gap: 1.25,
				px: { xs: 1.75, sm: 2.25 },
				py: { xs: 2.25, sm: 2.75 },
			}}
		>
			{showInfoIcon ? (
				<InfoOutlinedIcon
					sx={{
						fontSize: 24,
						color: SUMMARY_INFO_ICON_COLOR,
						mt: 0.15,
						flexShrink: 0,
					}}
				/>
			) : null}
			<Box sx={{ minWidth: 0 }}>
				<Typography
					sx={{
						color: SUMMARY_LABEL_COLOR,
						fontWeight: 500,
						fontSize: '1rem',
						lineHeight: 1.35,
						mb: 0.75,
					}}
				>
					{label}
				</Typography>
				<Typography
					sx={{
						color: 'text.primary',
						fontWeight: 700,
						fontSize: '1.3125rem',
						lineHeight: 1.25,
					}}
				>
					{sharesLabel}
				</Typography>
				{amountLabel !== '' ? (
					<Typography
						sx={{
							color: SUMMARY_LABEL_COLOR,
							fontWeight: 500,
							fontSize: '0.9375rem',
							lineHeight: 1.35,
							mt: 0.35,
						}}
					>
						{amountLabel}
					</Typography>
				) : null}
				{subDetails.map((line) => (
					<Typography key={line} sx={SMALL_DETAIL_SX}>
						{line}
					</Typography>
				))}
				{pendingDetail != null && pendingDetail !== '' ? (
					<Typography sx={SMALL_DETAIL_SX}>{pendingDetail}</Typography>
				) : null}
			</Box>
		</Box>
	);
}

function buildDividendSubDetails(
	shares: ReturnType<typeof computeWithdrawableSharesFromAllocation>,
	breakdown: ReturnType<typeof computeWithdrawableBalanceFromAllocation>,
	formatAmount: (value: number) => string
): string[] {
	const lines: string[] = [];
	const priceLabel =
		shares.sharePrice != null ? formatAmount(shares.sharePrice) : null;

	if (shares.dividendWholeShares > 0 && shares.sharePrice != null && priceLabel != null) {
		const dividendProceeds = Number((shares.dividendWholeShares * shares.sharePrice).toFixed(2));
		lines.push(
			`Dividends (converted shares): ${formatShareCount(shares.dividendWholeShares)} share${shares.dividendWholeShares === 1 ? '' : 's'} @ ${priceLabel} = ${formatAmount(dividendProceeds)}`
		);
	} else if (breakdown.dividends > 0.01) {
		lines.push(`Dividends: ${formatAmount(breakdown.dividends)}`);
	}

	if (shares.leftoverDividendCash > 0.01) {
		lines.push(`Dividend cash (not converted): ${formatAmount(shares.leftoverDividendCash)}`);
	}

	return lines;
}

export function WithdrawBalanceSummary({
	allocation,
	formatAmount,
	pendingShares = 0,
	pendingAmount = 0,
}: WithdrawBalanceSummaryProps): ReactElement | null {
	if (allocation == null) {
		return null;
	}

	const safePendingShares = Math.max(0, roundPurchaseShares(Number(pendingShares) || 0));
	const safePendingAmount = Math.max(0, Number(pendingAmount) || 0);
	const breakdown = computeWithdrawableBalanceFromAllocation(
		allocation,
		SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS
	);
	const shares = computeWithdrawableSharesFromAllocation(
		allocation,
		SELL_ONLY_WITHDRAWABLE_SHARES_OPTIONS
	);
	const isShareBased = isSharePricedAllocation(allocation);

	if (isShareBased && shares.sharePrice != null) {
		const ownedShares = shares.ownedShares;
		const ownedProceeds = Number((ownedShares * shares.sharePrice).toFixed(2));
		const remainingShares = Math.max(0, shares.maxWithdrawableShares - safePendingShares);
		const remainingProceeds = Number((remainingShares * shares.sharePrice).toFixed(2));
		const dividendSubDetails = buildDividendSubDetails(shares, breakdown, formatAmount);
		const pendingSellDetail =
			safePendingShares > 0
				? `Pending sell: ${formatShareCount(safePendingShares)} share${safePendingShares === 1 ? '' : 's'} (${formatAmount(safePendingShares * shares.sharePrice)})`
				: undefined;
		return (
			<Box
				sx={{
					display: 'flex',
					borderRadius: 2,
					bgcolor: SUMMARY_CARD_BG,
					border: '1px solid',
					borderColor: 'divider',
					overflow: 'hidden',
				}}
			>
				<SummaryStat
					label="Shares owned"
					sharesLabel={`${formatShareCountFixed(ownedShares)} shares`}
					amountLabel={`(${formatAmount(ownedProceeds)})`}
					subDetails={dividendSubDetails}
					showInfoIcon
				/>
				<Divider orientation="vertical" flexItem sx={{ borderColor: 'rgba(0,0,0,0.08)' }} />
				<SummaryStat
					label="Max available to sell"
					sharesLabel={`${formatShareCountFixed(remainingShares)} shares`}
					amountLabel={`(${formatAmount(remainingProceeds)})`}
					pendingDetail={pendingSellDetail}
				/>
			</Box>
		);
	}

	const remainingTotal = Math.max(0, Number((breakdown.total - safePendingAmount).toFixed(2)));
	const legacyPendingDetail =
		safePendingAmount > 0 ? `Pending sell: ${formatAmount(safePendingAmount)}` : undefined;
	const legacyDividendDetails: string[] = [];
	if (breakdown.dividends > 0.01) {
		legacyDividendDetails.push(`Dividends: ${formatAmount(breakdown.dividends)}`);
	}

	return (
		<Box
			sx={{
				display: 'flex',
				borderRadius: 2,
				bgcolor: SUMMARY_CARD_BG,
				border: '1px solid',
				borderColor: 'divider',
				overflow: 'hidden',
			}}
		>
			<SummaryStat
				label="Position value"
				sharesLabel={formatAmount(breakdown.positionValue)}
				amountLabel=""
				subDetails={legacyDividendDetails}
			/>
			<Divider orientation="vertical" flexItem sx={{ borderColor: 'rgba(0,0,0,0.08)' }} />
			<SummaryStat
				label="Max available to sell"
				sharesLabel={formatAmount(remainingTotal)}
				amountLabel=""
				pendingDetail={legacyPendingDetail}
			/>
		</Box>
	);
}

/** Menu / select label: "AU42 (Purchased Shares 1.56)" */
export function formatSellSharesInvestmentLabel(allocation: InvestorAllocation): string {
	const unitsRaw = Number(allocation.sharesOwned ?? allocation.units ?? 0);
	const sharesOwned =
		Number.isFinite(unitsRaw) && unitsRaw > 0 ? roundPurchaseShares(unitsRaw) : 0;
	if (sharesOwned > 0) {
		return `${allocation.fundName} (Purchased Shares ${formatShareCountFixed(sharesOwned)})`;
	}
	return allocation.fundName;
}
