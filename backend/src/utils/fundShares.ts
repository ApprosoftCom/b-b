export const PURCHASE_SHARE_DECIMALS = 2;

export interface FundShareTerms {
	sharePrice: number | null;
	totalShares: number | null;
}

export function roundPurchaseShares(value: number): number {
	if (!Number.isFinite(value)) {
		return 0;
	}
	return Number(value.toFixed(PURCHASE_SHARE_DECIMALS));
}

/** Converts dividend cash into shares at the payout price (up to 2 decimal places). */
export function convertDividendCashToShares(
	dividendCash: number,
	sharePrice: number
): { shares: number; convertedValue: number; leftoverCash: number } {
	const cash = Number(dividendCash);
	const price = Number(sharePrice);
	if (!Number.isFinite(cash) || cash <= 0) {
		return { shares: 0, convertedValue: 0, leftoverCash: 0 };
	}
	if (!Number.isFinite(price) || price <= 0) {
		return { shares: 0, convertedValue: 0, leftoverCash: Number(cash.toFixed(2)) };
	}
	const shares = roundPurchaseShares(cash / price);
	if (shares <= 0) {
		return { shares: 0, convertedValue: 0, leftoverCash: Number(cash.toFixed(2)) };
	}
	const convertedValue = Number((shares * price).toFixed(2));
	const leftoverCash = Math.max(0, Number((cash - convertedValue).toFixed(2)));
	return { shares, convertedValue, leftoverCash };
}

/**
 * Converts a dollar amount into shares for admin gain/loss/fee (share-only, no cash remainder).
 * Ledger amount keeps the entered dollars; share count is rounded for inventory only.
 */
export function convertAmountToShareOnlyAdjustment(
	amount: number,
	sharePrice: number
): { shares: number; ledgerAmount: number } {
	const payout = Math.abs(Number(amount));
	const price = Number(sharePrice);
	if (!Number.isFinite(payout) || payout <= 0 || !Number.isFinite(price) || price <= 0) {
		return { shares: 0, ledgerAmount: 0 };
	}
	const shares = roundPurchaseShares(payout / price);
	if (shares <= 0) {
		return { shares: 0, ledgerAmount: 0 };
	}
	const ledgerAmount = Number(payout.toFixed(2));
	return { shares, ledgerAmount };
}

export function formatSharesForStorage(value: number): string {
	return roundPurchaseShares(value).toFixed(PURCHASE_SHARE_DECIMALS);
}

export interface AllocationShareState {
	currentValue: number;
	units: number;
}

export function parseSharePrice(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === '') {
		return null;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : null;
}

export function parseTotalShares(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === '') {
		return null;
	}
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : null;
}

/** Purchase share count with up to two decimal places (e.g. 1.25). */
export function parsePurchaseShares(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === "") {
		return null;
	}
	const str = String(raw).trim();
	if (/^\d+(\.\d{1,2})?$/.test(str)) {
		const value = Number(str);
		if (Number.isFinite(value) && value > 0) {
			return roundPurchaseShares(value);
		}
		return null;
	}
	// PostgreSQL NUMERIC values may serialize with extra fractional digits (e.g. 25.2700).
	if (/^\d+(\.\d+)?$/.test(str)) {
		const value = Number(str);
		if (Number.isFinite(value) && value > 0) {
			return roundPurchaseShares(value);
		}
	}
	return null;
}

/** Parse share counts persisted on ledger / request rows (always numeric). */
export function parseStoredPurchaseShares(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === "") {
		return null;
	}
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		return null;
	}
	return roundPurchaseShares(value);
}

/** Whole shares only — no fractional units (withdrawals). */
export function parseWholeShares(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === '') {
		return null;
	}
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		return null;
	}
	const whole = Math.round(value);
	if (Math.abs(value - whole) > 1e-6) {
		return null;
	}
	return whole;
}

export function formatShares(value: number): string {
	if (!Number.isFinite(value)) {
		return "0";
	}
	const rounded = roundPurchaseShares(value);
	return rounded.toLocaleString("en-US", {
		minimumFractionDigits: 0,
		maximumFractionDigits: PURCHASE_SHARE_DECIMALS,
	});
}

/** Infer purchase shares from wire amount when shares column is missing. */
export function inferPurchaseSharesFromAmount(amount: number, sharePrice: number): number | null {
	if (sharePrice <= 0 || !Number.isFinite(amount) || amount <= 0) {
		return null;
	}
	const shares = roundPurchaseShares(amount / sharePrice);
	if (shares <= 0) {
		return null;
	}
	const expected = Number((shares * sharePrice).toFixed(2));
	if (Math.abs(expected - amount) > 0.01) {
		return null;
	}
	return shares;
}

export function resolveBalanceAdjustmentAmount(body: {
	amount?: unknown;
}): { amount: number; shares: number | null; error: string | null } {
	const amountRaw = body.amount != null ? Number(body.amount) : Number.NaN;
	if (!Number.isFinite(amountRaw) || amountRaw <= 0) {
		return { amount: 0, shares: null, error: 'Amount must be greater than zero' };
	}
	return { amount: amountRaw, shares: null, error: null };
}

/** Share count implied by portfolio value at the current share price (2 decimal places). */
export function sharesFromPortfolioValue(currentValue: number, sharePrice: number): number {
	if (!Number.isFinite(currentValue) || currentValue <= 0) {
		return 0;
	}
	if (!Number.isFinite(sharePrice) || sharePrice <= 0) {
		return 0;
	}
	return roundPurchaseShares(currentValue / sharePrice);
}

/**
 * Share-priced fund gain: mint shares at the payout price; portfolio value increases by the entered amount.
 */
export function applySharePricedGain(
	state: AllocationShareState,
	amount: number,
	sharePrice: number
): AllocationShareState & { sharesDelta: number | null; reinvestedShares: number; ledgerAmount: number } {
	const { shares: incrementalShares, ledgerAmount } = convertAmountToShareOnlyAdjustment(amount, sharePrice);
	const baseValue =
		sharePrice > 0
			? Math.max(
					state.currentValue,
					Number((roundPurchaseShares(state.units) * sharePrice).toFixed(2))
				)
			: state.currentValue;
	const nextValue = Number((baseValue + ledgerAmount).toFixed(2));
	const nextUnits = roundPurchaseShares(state.units + incrementalShares);

	return {
		currentValue: nextValue,
		units: nextUnits,
		sharesDelta: incrementalShares > 0 ? incrementalShares : null,
		reinvestedShares: incrementalShares,
		ledgerAmount,
	};
}

/**
 * Share-priced fund loss/fee: remove shares at the payout price; portfolio value decreases by the entered amount.
 */
export function applySharePricedLossFee(
	state: AllocationShareState,
	amount: number,
	sharePrice: number
): AllocationShareState & { sharesDelta: number | null; reinvestedShares: number; ledgerAmount: number; error: string | null } {
	const { shares: sharesRemoved, ledgerAmount } = convertAmountToShareOnlyAdjustment(amount, sharePrice);
	if (sharesRemoved <= 0) {
		return {
			...state,
			sharesDelta: null,
			reinvestedShares: 0,
			ledgerAmount: 0,
			error: "Amount is too small to convert to shares at the current share price",
		};
	}

	const currentUnits = roundPurchaseShares(state.units);
	if (currentUnits + 1e-9 < sharesRemoved) {
		return {
			...state,
			sharesDelta: null,
			reinvestedShares: 0,
			ledgerAmount: 0,
			error: `Insufficient shares: investor holds ${formatShares(currentUnits)} but ${formatShares(sharesRemoved)} would be deducted`,
		};
	}

	const baseValue =
		sharePrice > 0
			? Math.max(
					state.currentValue,
					Number((currentUnits * sharePrice).toFixed(2))
				)
			: state.currentValue;
	const nextValue = Math.max(0, Number((baseValue - ledgerAmount).toFixed(2)));
	const nextUnits = roundPurchaseShares(currentUnits - sharesRemoved);

	return {
		currentValue: nextValue,
		units: nextUnits,
		sharesDelta: -sharesRemoved,
		reinvestedShares: sharesRemoved,
		ledgerAmount,
		error: null,
	};
}

export function applyGainLossAllocationDelta(
	state: AllocationShareState,
	signedAmount: number,
	sharePrice: number | null,
): AllocationShareState & { sharesDelta: number | null } {
	const baseValue =
		sharePrice != null && sharePrice > 0
			? Math.max(
					state.currentValue,
					Number((roundPurchaseShares(state.units) * sharePrice).toFixed(2))
				)
			: state.currentValue;
	const nextValue = Math.max(0, Number((baseValue + signedAmount).toFixed(2)));
	if (sharePrice != null && sharePrice > 0) {
		const prevUnits = roundPurchaseShares(state.units);
		const nextUnits = sharesFromPortfolioValue(nextValue, sharePrice);
		const delta = roundPurchaseShares(nextUnits - prevUnits);
		return {
			currentValue: nextValue,
			units: nextUnits,
			sharesDelta: delta !== 0 ? delta : null,
		};
	}
	return {
		currentValue: nextValue,
		units: state.units,
		sharesDelta: null,
	};
}

/** Share withdrawal for share-priced funds (amount = shares × current price, up to 2 decimals). */
export function resolveWithdrawalInput(
	body: { amount?: unknown; shares?: unknown },
	sharePrice: number | null,
	maxWithdrawableShares: number
): { amount: number; shares: number | null; error: string | null } {
	if (sharePrice == null || sharePrice <= 0) {
		return resolveBalanceAdjustmentAmount(body);
	}

	const withdrawalShares = parsePurchaseShares(body.shares);
	if (withdrawalShares == null) {
		return {
			amount: 0,
			shares: null,
			error: 'Enter a valid number of shares to withdraw (up to 2 decimal places, e.g. 1.25)',
		};
	}

	const maxShares = roundPurchaseShares(maxWithdrawableShares);
	if (maxShares <= 0) {
		return { amount: 0, shares: null, error: 'No withdrawable shares in selected fund' };
	}

	if (withdrawalShares > maxShares + 1e-9) {
		return {
			amount: 0,
			shares: null,
			error: `You can withdraw at most ${maxShares} share${maxShares === 1 ? '' : 's'} from this investment`,
		};
	}

	return {
		amount: Number((withdrawalShares * sharePrice).toFixed(2)),
		shares: withdrawalShares,
		error: null,
	};
}

/**
 * Reduces holdings by a share count (up to 2 decimals) at the current share price.
 * Use when approving or posting share-based withdrawals (amount must equal shares × price).
 */
export function applyWithdrawalByWholeShares(
	state: AllocationShareState,
	sharesToWithdraw: number,
	sharePrice: number
): AllocationShareState & { sharesDelta: number | null } {
	const withdrawalShares = roundPurchaseShares(sharesToWithdraw);
	if (!Number.isFinite(withdrawalShares) || withdrawalShares <= 0 || !Number.isFinite(sharePrice) || sharePrice <= 0) {
		return { ...state, sharesDelta: null };
	}

	const amount = Number((withdrawalShares * sharePrice).toFixed(2));
	const nextUnits = Math.max(0, roundPurchaseShares(state.units - withdrawalShares));
	const nextValue = Math.max(0, Number((state.currentValue - amount).toFixed(2)));

	return {
		currentValue: nextValue,
		units: nextUnits,
		sharesDelta: nextUnits !== state.units ? nextUnits - state.units : null,
	};
}

export function resolveSharePurchaseInput(
	body: { amount?: unknown; shares?: unknown },
	sharePrice: number | null
): { amount: number; shares: number | null; error: string | null } {
	const amountRaw = body.amount != null ? Number(body.amount) : Number.NaN;
	const hasAmount = Number.isFinite(amountRaw) && amountRaw > 0;

	if (sharePrice != null) {
		const purchaseShares = parsePurchaseShares(body.shares);
		if (purchaseShares == null) {
			return {
				amount: 0,
				shares: null,
				error: "Enter a valid number of shares to purchase (up to 2 decimal places, e.g. 1.25)",
			};
		}
		return {
			amount: Number((purchaseShares * sharePrice).toFixed(2)),
			shares: purchaseShares,
			error: null,
		};
	}

	if (!hasAmount) {
		return { amount: 0, shares: null, error: 'Amount must be greater than zero' };
	}

	return { amount: amountRaw, shares: null, error: null };
}

export function applyAllocationDelta(
	state: AllocationShareState,
	signedAmount: number,
	sharePrice: number | null,
	sharesDelta: number | null = null
): AllocationShareState & { sharesDelta: number | null } {
	if (sharesDelta != null && sharePrice != null && sharePrice > 0) {
		const delta = roundPurchaseShares(sharesDelta);
		const nextUnits = Math.max(0, roundPurchaseShares(state.units + delta));
		const nextValue = Number((nextUnits * sharePrice).toFixed(2));
		return {
			currentValue: nextValue,
			units: nextUnits,
			sharesDelta: delta,
		};
	}

	if (sharePrice != null && sharePrice > 0) {
		const sharesDelta = signedAmount / sharePrice;
		const roundedShares = signedAmount >= 0 ? Math.round(sharesDelta) : -Math.round(Math.abs(sharesDelta));
		const nextUnits = Math.max(0, state.units + roundedShares);
		const nextValue = Number((nextUnits * sharePrice).toFixed(2));
		return {
			currentValue: nextValue,
			units: nextUnits,
			sharesDelta: roundedShares,
		};
	}

	return {
		currentValue: Math.max(0, state.currentValue + signedAmount),
		units: state.units,
		sharesDelta: null,
	};
}

/**
 * Applies a withdrawal against an allocation.
 * Share-priced funds: reduce total portfolio value by the withdrawal amount, then keep
 * as many whole shares as fit (remainder stays as cash inside current_value).
 */
export function applyWithdrawalFromAllocation(
	state: AllocationShareState,
	withdrawAmount: number,
	sharePrice: number | null
): AllocationShareState & { sharesDelta: number | null } {
	const amount = Number(withdrawAmount.toFixed(2));
	if (!Number.isFinite(amount) || amount <= 0) {
		return { ...state, sharesDelta: null };
	}

	if (sharePrice != null && sharePrice > 0) {
		const positionValue = Number((state.units * sharePrice).toFixed(2));
		const excessCash = Math.max(0, Number((state.currentValue - positionValue).toFixed(2)));
		const totalBefore = Math.max(state.currentValue, Number((positionValue + excessCash).toFixed(2)));
		const totalAfter = Math.max(0, Number((totalBefore - amount).toFixed(2)));

		const nextUnits = Math.min(state.units, Math.max(0, Math.floor(totalAfter / sharePrice + 1e-9)));
		const sharesDelta = nextUnits !== state.units ? nextUnits - state.units : null;

		return {
			currentValue: totalAfter,
			units: nextUnits,
			sharesDelta,
		};
	}

	return {
		currentValue: Math.max(0, Number((state.currentValue - amount).toFixed(2))),
		units: state.units,
		sharesDelta: null,
	};
}

/** @deprecated Use validateSharePurchaseCapacity with allocated + pending separately. */
export function validateOfferingCapacity(
	outstandingShares: number,
	purchaseShares: number,
	totalShares: number | null
): string | null {
	return validateSharePurchaseCapacity(outstandingShares, 0, purchaseShares, totalShares);
}

export function validateSharePurchaseCapacity(
	allocatedShares: number,
	pendingShares: number,
	purchaseShares: number,
	totalShares: number | null
): string | null {
	if (totalShares == null || !Number.isFinite(totalShares) || totalShares <= 0) {
		return null;
	}
	const allocated = Math.max(0, roundPurchaseShares(allocatedShares));
	const pending = Math.max(0, roundPurchaseShares(pendingShares));
	const purchase = Math.max(0, roundPurchaseShares(purchaseShares));
	const total = roundPurchaseShares(totalShares);
	const remaining = Math.max(0, roundPurchaseShares(total - allocated - pending));
	if (purchase > remaining + 1e-9) {
		if (remaining === 0) {
			return 'No shares remaining in this offering';
		}
		return `Only ${remaining} share${remaining === 1 ? '' : 's'} remaining in this offering`;
	}
	return null;
}

/** AUM = total shares × share price (when both are valid). */
export function calculateAumFromShares(totalSharesRaw: unknown, sharePriceRaw: unknown): string | null {
	const shares = Number(totalSharesRaw);
	const price = Number(sharePriceRaw);
	if (!Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) || price <= 0) {
		return null;
	}
	return Number((shares * price).toFixed(2)).toFixed(2);
}

/** Minimum shares required per purchase (`min_investment` when fund uses share price). */
export function parseMinPurchaseShares(raw: unknown): number | null {
	if (raw == null || String(raw).trim() === '') {
		return null;
	}
	const str = String(raw).trim();
	if (!/^\d+(\.\d{1,2})?$/.test(str)) {
		return null;
	}
	const value = Number(str);
	if (!Number.isFinite(value) || value <= 0) {
		return null;
	}
	return roundPurchaseShares(value);
}
