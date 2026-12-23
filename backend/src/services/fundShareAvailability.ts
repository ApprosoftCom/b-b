import {
	inferPurchaseSharesFromAmount,
	parseSharePrice,
	parseStoredPurchaseShares,
	parseTotalShares,
	roundPurchaseShares,
	validateSharePurchaseCapacity,
} from "../utils/fundShares";
import { sharePriceAsOf } from "../utils/fundDividendReinvestment";
import {
	isExcludedOfferingCapNote,
	isOfferingCapPurchaseTxType,
	normalizeFundTxType,
} from "../utils/fundWithdrawableBalance";
import { loadSharePriceHistoryByFundIds } from "./fundSharePriceHistory";

export type FundShareAvailabilitySnapshot = {
	fundId: number;
	totalShares: number | null;
	sharePrice: number | null;
	/** Cumulative shares allocated from purchases and dividend reinvestment. */
	allocatedShares: number;
	pendingShares: number;
	availableShares: number | null;
};

type SharePriceHistoryRow = { effective_date: string; share_price: string; created_at?: string };

type OfferingPurchaseRow = {
	user_id?: unknown;
	type?: unknown;
	shares?: unknown;
	reinvested_shares?: unknown;
	amount?: unknown;
	status?: unknown;
	note?: unknown;
	effective_date?: unknown;
	created_at?: unknown;
};

type PendingPurchaseRow = {
	user_id?: unknown;
	shares?: unknown;
	amount?: unknown;
	created_at?: unknown;
};

export function isCompletedLedgerStatus(status: unknown): boolean {
	return String(status ?? "").trim().toLowerCase() === "completed";
}

function transactionTimestamp(row: OfferingPurchaseRow): number {
	const raw = row.created_at ?? row.effective_date ?? "";
	const parsed = Date.parse(String(raw));
	return Number.isFinite(parsed) ? parsed : 0;
}

function requestTimestamp(row: PendingPurchaseRow): number {
	const parsed = Date.parse(String(row.created_at ?? ""));
	return Number.isFinite(parsed) ? parsed : 0;
}

function isPendingAddFundsRequest(status: unknown): boolean {
	return String(status ?? "").trim().toLowerCase() === "pending";
}

export function sharesFromOfferingPurchaseRow(
	row: OfferingPurchaseRow,
	fallbackSharePrice: number | null,
	historyRows: SharePriceHistoryRow[] = []
): number {
	if (isExcludedOfferingCapNote(row.note)) {
		return 0;
	}

	if (!isOfferingCapPurchaseTxType(row.type)) {
		return 0;
	}

	const fromColumn = parseStoredPurchaseShares(row.shares);
	if (fromColumn != null && fromColumn > 0) {
		return fromColumn;
	}

	const txType = normalizeFundTxType(row.type);
	// Generic balance adjustments are not share purchases unless shares are explicit.
	if (txType === "adjustment") {
		return 0;
	}

	const amount = Number(row.amount ?? 0);
	if (!Number.isFinite(amount) || amount <= 0) {
		return 0;
	}

	const asOfRaw = row.effective_date ?? row.created_at ?? null;
	const asOf =
		asOfRaw == null
			? ""
			: String(asOfRaw).trim().slice(0, 10);
	const priceAtPurchase =
		asOf !== "" && /^\d{4}-\d{2}-\d{2}$/.test(asOf)
			? sharePriceAsOf(historyRows, asOf, fallbackSharePrice)
			: fallbackSharePrice;

	if (priceAtPurchase == null || priceAtPurchase <= 0) {
		return 0;
	}

	return inferPurchaseSharesFromAmount(amount, priceAtPurchase) ?? 0;
}

/** Shares minted from dividend reinvestment (consumes fund offering cap). */
export function sharesFromDividendReinvestmentRow(row: OfferingPurchaseRow): number {
	if (normalizeFundTxType(row.type) !== "dividend" || !isCompletedLedgerStatus(row.status)) {
		return 0;
	}
	const reinvested = parseStoredPurchaseShares(row.reinvested_shares);
	return reinvested != null && reinvested > 0 ? reinvested : 0;
}

/** Shares minted from admin gain (consumes fund offering cap, same as dividend reinvestment). */
export function sharesFromGainReinvestmentRow(row: OfferingPurchaseRow): number {
	if (normalizeFundTxType(row.type) !== "gain" || !isCompletedLedgerStatus(row.status)) {
		return 0;
	}
	const reinvested = parseStoredPurchaseShares(row.reinvested_shares);
	return reinvested != null && reinvested > 0 ? reinvested : 0;
}

/**
 * Shares returned to offering inventory from admin loss/fee (negative offering consumption).
 * Stored as positive reinvested_shares on the ledger row.
 */
export function sharesReturnedFromLossFeeRow(row: OfferingPurchaseRow): number {
	const txType = normalizeFundTxType(row.type);
	if ((txType !== "loss" && txType !== "fee") || !isCompletedLedgerStatus(row.status)) {
		return 0;
	}
	const removed = parseStoredPurchaseShares(row.reinvested_shares);
	return removed != null && removed > 0 ? -removed : 0;
}

/** Shares sold or minted from the fund offering (purchases plus dividend reinvestment). */
export function sharesConsumingOfferingCapFromRow(
	row: OfferingPurchaseRow,
	fallbackSharePrice: number | null,
	historyRows: SharePriceHistoryRow[] = []
): number {
	if (!isCompletedLedgerStatus(row.status)) {
		return 0;
	}
	if (isOfferingCapPurchaseTxType(row.type)) {
		return sharesFromOfferingPurchaseRow(row, fallbackSharePrice, historyRows);
	}
	const dividendShares = sharesFromDividendReinvestmentRow(row);
	if (dividendShares > 0) {
		return dividendShares;
	}
	const gainShares = sharesFromGainReinvestmentRow(row);
	if (gainShares > 0) {
		return gainShares;
	}
	return sharesReturnedFromLossFeeRow(row);
}

function pendingSharesFromRow(
	row: PendingPurchaseRow,
	sharePrice: number | null
): number {
	const fromColumn = parseStoredPurchaseShares(row.shares);
	if (fromColumn != null) {
		return fromColumn;
	}
	if (sharePrice != null && sharePrice > 0) {
		const amount = Number(row.amount ?? 0);
		if (Number.isFinite(amount) && amount > 0) {
			return inferPurchaseSharesFromAmount(amount, sharePrice) ?? 0;
		}
	}
	return 0;
}

/** Pending add_funds requests that still reserve offering capacity (excludes fulfilled duplicates). */
export function sumUnfulfilledPendingPurchaseShares(
	pendingRows: PendingPurchaseRow[],
	purchaseRows: OfferingPurchaseRow[],
	sharePrice: number | null,
	historyRows: SharePriceHistoryRow[] = []
): number {
	const completedPurchases = purchaseRows
		.filter(
			(row) => isOfferingCapPurchaseTxType(row.type) && isCompletedLedgerStatus(row.status)
		)
		.map((row) => ({
			userId: Number(row.user_id ?? 0),
			shares: sharesFromOfferingPurchaseRow(row, sharePrice, historyRows),
			timestamp: transactionTimestamp(row),
		}))
		.filter((entry) => entry.userId > 0 && entry.shares > 0)
		.sort((a, b) => a.timestamp - b.timestamp || a.shares - b.shares);

	const pendingSorted = pendingRows
		.map((row) => ({
			userId: Number(row.user_id ?? 0),
			shares: pendingSharesFromRow(row, sharePrice),
			timestamp: requestTimestamp(row),
		}))
		.filter((entry) => entry.userId > 0 && entry.shares > 0)
		.sort((a, b) => a.timestamp - b.timestamp || a.shares - b.shares);

	// Match pending requests to completed purchases FIFO per user (handles fulfilled requests left pending).
	const purchasePoolByUser = new Map<number, number[]>();
	for (const purchase of completedPurchases) {
		const pool = purchasePoolByUser.get(purchase.userId) ?? [];
		pool.push(purchase.shares);
		purchasePoolByUser.set(purchase.userId, pool);
	}

	let total = 0;
	for (const pending of pendingSorted) {
		const pool = purchasePoolByUser.get(pending.userId) ?? [];
		let matchIdx = -1;
		for (let i = 0; i < pool.length; i += 1) {
			if (pool[i] + 1e-9 >= pending.shares) {
				matchIdx = i;
				break;
			}
		}

		if (matchIdx >= 0) {
			const matchedShares = pool[matchIdx];
			const leftover = roundPurchaseShares(matchedShares - pending.shares);
			if (leftover <= 1e-9) {
				pool.splice(matchIdx, 1);
			} else {
				pool[matchIdx] = leftover;
			}
			purchasePoolByUser.set(pending.userId, pool);
			continue;
		}

		total += pending.shares;
	}

	return Math.max(0, roundPurchaseShares(total));
}

export function sumOfferingSharesSold(
	purchaseRows: OfferingPurchaseRow[],
	fallbackSharePrice: number | null,
	historyRows: SharePriceHistoryRow[] = []
): number {
	let sold = 0;
	for (const row of purchaseRows) {
		sold += sharesConsumingOfferingCapFromRow(row, fallbackSharePrice, historyRows);
	}
	return Math.max(0, roundPurchaseShares(sold));
}

export function computeOfferingRemainingShares(
	totalShares: number | null,
	soldShares: number,
	pendingShares: number
): number | null {
	if (totalShares == null) {
		return null;
	}
	return Math.max(0, roundPurchaseShares(totalShares - soldShares - pendingShares));
}

async function countOfferingSharesSold(
	db: any,
	fundId: number,
	sharePrice: number | null,
	historyRows: SharePriceHistoryRow[] = []
): Promise<number> {
	const txResult = await db
		.from("fund_transactions")
		.select("user_id,type,shares,reinvested_shares,amount,status,effective_date,created_at")
		.eq("fund_id", fundId);

	if (txResult.error) {
		return 0;
	}

	return sumOfferingSharesSold(txResult.data || [], sharePrice, historyRows);
}

export async function loadFundShareAvailability(
	db: any,
	fundId: number,
	options: { excludeRequestId?: string | number } = {}
): Promise<FundShareAvailabilitySnapshot | null> {
	const fundResult = await db
		.from("funds")
		.select("id,total_shares,share_price")
		.eq("id", fundId)
		.limit(1)
		.maybeSingle();

	if (fundResult.error || !fundResult.data) {
		return null;
	}

	const totalShares = parseTotalShares(fundResult.data.total_shares);
	const sharePrice = parseSharePrice(fundResult.data.share_price);
	const historyByFund = await loadSharePriceHistoryByFundIds(db, [fundId]);
	const historyRows = historyByFund.get(fundId) ?? [];

	const purchaseRowsResult = await db
		.from("fund_transactions")
		.select("user_id,type,shares,reinvested_shares,amount,status,note,effective_date,created_at")
		.eq("fund_id", fundId);

	const allocatedShares =
		purchaseRowsResult.error
			? 0
			: sumOfferingSharesSold(purchaseRowsResult.data || [], sharePrice, historyRows);

	const pendingResult = await db
		.from("fund_cashflow_requests")
		.select("id,user_id,shares,amount,request_type,status,created_at")
		.eq("fund_id", fundId)
		.eq("request_type", "add_funds");

	let pendingShares = 0;
	if (!pendingResult.error) {
		const excludeId =
			options.excludeRequestId == null ? null : String(options.excludeRequestId).trim();
		const pendingRows = (pendingResult.data || []).filter((row: { id?: unknown; status?: unknown }) => {
			if (!isPendingAddFundsRequest(row.status)) {
				return false;
			}
			if (excludeId == null) {
				return true;
			}
			return String(row.id ?? "") !== excludeId;
		});
		pendingShares = sumUnfulfilledPendingPurchaseShares(
			pendingRows,
			purchaseRowsResult.error ? [] : purchaseRowsResult.data || [],
			sharePrice,
			historyRows
		);
	}

	const availableShares = computeOfferingRemainingShares(
		totalShares,
		allocatedShares,
		pendingShares
	);

	return {
		fundId,
		totalShares,
		sharePrice,
		allocatedShares,
		pendingShares,
		availableShares,
	};
}

export function checkSharePurchaseCapacity(
	snapshot: FundShareAvailabilitySnapshot,
	purchaseShares: number
): string | null {
	return validateSharePurchaseCapacity(
		snapshot.allocatedShares,
		snapshot.pendingShares,
		purchaseShares,
		snapshot.totalShares
	);
}

export type AdminFundListShareMetrics = {
	sharePurchaserCount: number;
	soldShares: number;
	remainingShares: number | null;
};

/**
 * Batch metrics for the admin funds list: purchasers, sold shares, and remaining offering capacity.
 */
export async function loadAdminFundsListShareMetrics(
	db: any,
	fundRows: Array<{ id: unknown; total_shares?: unknown; share_price?: unknown }>
): Promise<Map<number, AdminFundListShareMetrics>> {
	const metricsByFundId = new Map<number, AdminFundListShareMetrics>();
	const fundIds: number[] = [];
	const sharePriceByFundId = new Map<number, number | null>();
	const totalSharesByFundId = new Map<number, number | null>();

	for (const row of fundRows) {
		const fundId = Number(row.id);
		if (!Number.isFinite(fundId) || fundId <= 0) {
			continue;
		}
		fundIds.push(fundId);
		sharePriceByFundId.set(fundId, parseSharePrice(row.share_price));
		const totalShares = parseTotalShares(row.total_shares);
		totalSharesByFundId.set(fundId, totalShares);
		metricsByFundId.set(fundId, {
			sharePurchaserCount: 0,
			soldShares: 0,
			remainingShares: totalShares,
		});
	}

	if (fundIds.length === 0) {
		return metricsByFundId;
	}

	const fundsRefresh = await db
		.from("funds")
		.select("id,total_shares,share_price")
		.in("id", fundIds);
	if (!fundsRefresh.error) {
		for (const row of fundsRefresh.data || []) {
			const fundId = Number(row.id);
			if (!metricsByFundId.has(fundId)) {
				continue;
			}
			totalSharesByFundId.set(fundId, parseTotalShares(row.total_shares));
			sharePriceByFundId.set(fundId, parseSharePrice(row.share_price));
		}
	}

	const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(db, fundIds);

	const txResult = await db
		.from("fund_transactions")
		.select("fund_id,user_id,type,shares,reinvested_shares,amount,status,note,effective_date,created_at")
		.in("fund_id", fundIds);

	const purchasesByFundId = new Map<number, OfferingPurchaseRow[]>();
	if (!txResult.error) {
		const purchasersByFundId = new Map<number, Set<number>>();
		for (const row of txResult.data || []) {
			const fundId = Number(row.fund_id);
			if (!metricsByFundId.has(fundId)) {
				continue;
			}
			if (!isCompletedLedgerStatus(row.status)) {
				continue;
			}

			const sharePrice = sharePriceByFundId.get(fundId) ?? null;
			const historyRows = sharePriceHistoryByFund.get(fundId) ?? [];
			const sold = sharesConsumingOfferingCapFromRow(row, sharePrice, historyRows);
			if (sold !== 0) {
				const metrics = metricsByFundId.get(fundId)!;
				metrics.soldShares += sold;
				if (sold > 0 && isOfferingCapPurchaseTxType(row.type)) {
					const userId = Number(row.user_id);
					if (Number.isFinite(userId) && userId > 0) {
						if (!purchasersByFundId.has(fundId)) {
							purchasersByFundId.set(fundId, new Set());
						}
						purchasersByFundId.get(fundId)!.add(userId);
					}
				}
			}

			if (isOfferingCapPurchaseTxType(row.type)) {
				const list = purchasesByFundId.get(fundId) ?? [];
				list.push(row);
				purchasesByFundId.set(fundId, list);
			}
		}
		for (const [fundId, purchasers] of purchasersByFundId) {
			const metrics = metricsByFundId.get(fundId);
			if (metrics != null) {
				metrics.sharePurchaserCount = purchasers.size;
			}
		}
	}

	const pendingResult = await db
		.from("fund_cashflow_requests")
		.select("fund_id,user_id,shares,amount,request_type,status,created_at")
		.in("fund_id", fundIds)
		.eq("request_type", "add_funds");

	const pendingByFundId = new Map<number, PendingPurchaseRow[]>();
	if (!pendingResult.error) {
		for (const row of pendingResult.data || []) {
			if (!isPendingAddFundsRequest(row.status)) {
				continue;
			}
			const fundId = Number(row.fund_id);
			const list = pendingByFundId.get(fundId) ?? [];
			list.push(row);
			pendingByFundId.set(fundId, list);
		}
	}

	for (const [fundId, metrics] of metricsByFundId) {
		metrics.soldShares = Math.max(0, roundPurchaseShares(metrics.soldShares));
		const totalShares = totalSharesByFundId.get(fundId) ?? null;
		const sharePrice = sharePriceByFundId.get(fundId) ?? null;
		const historyRows = sharePriceHistoryByFund.get(fundId) ?? [];
		const pendingRows = pendingByFundId.get(fundId) ?? [];
		const purchaseRows = purchasesByFundId.get(fundId) ?? [];
		const pendingShares = sumUnfulfilledPendingPurchaseShares(
			pendingRows,
			purchaseRows,
			sharePrice,
			historyRows
		);
		metrics.remainingShares = computeOfferingRemainingShares(
			totalShares,
			metrics.soldShares,
			pendingShares
		);
	}

	return metricsByFundId;
}
