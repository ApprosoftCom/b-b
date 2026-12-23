import { loadSharePriceHistoryByFundIds } from "./fundSharePriceHistory";
import {
  buildRequestSharesLookups,
  loadFundMetaById,
  normalizeLedgerAmount,
  resolveLedgerShareResolution,
  txDateIso,
  type RequestShareLookups,
} from "./fundLedgerEnrichment";
import { resolveDividendPayoutSharePrice, sharePriceAsOf } from "../utils/fundDividendReinvestment";
import {
  convertDividendCashToShares,
  formatShares,
  parseSharePrice,
  roundPurchaseShares,
} from "../utils/fundShares";

export interface PortfolioHistoryPoint {
  /** ISO timestamp for ordering (created_at / effective_date). */
  date: string;
  /** Total purchased shares (position), cumulative dividend cash (dividend), or market value dollars (market_value). */
  value: number;
  /** Share delta, dividend cash paid, or share price change for market_value points. */
  signedValue: number;
  type: string;
  label: string;
  /** Share price at this event (purchase, dividend conversion, or mark). */
  sharePrice?: number;
}

export interface PortfolioHistorySeries {
  fundId: string;
  fundName: string;
  points: PortfolioHistoryPoint[];
  dividendPoints: PortfolioHistoryPoint[];
  marketValuePoints: PortfolioHistoryPoint[];
}

export interface PortfolioHistoryResult {
  series: PortfolioHistorySeries[];
  total: PortfolioHistoryPoint[];
}

function normalizeTxType(type: unknown): string {
  return String(type ?? "").trim().toLowerCase();
}

function txSortKey(row: { effective_date?: unknown; created_at?: unknown }): string {
  const raw = row.created_at ?? row.effective_date ?? "";
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString();
  }
  return parsed.toISOString();
}

function compareFundTxRows(
  a: { effective_date?: unknown; created_at?: unknown; id?: unknown },
  b: { effective_date?: unknown; created_at?: unknown; id?: unknown }
): number {
  const keyCmp = txSortKey(a).localeCompare(txSortKey(b));
  if (keyCmp !== 0) {
    return keyCmp;
  }
  return Number(a.id ?? 0) - Number(b.id ?? 0);
}

const POSITION_OUTFLOW_TYPES = new Set([
  "withdrawal",
  "loss",
  "fee",
  "transfer_out",
  "loan_payment",
]);

const POSITION_INFLOW_TYPES = new Set([
  "deposit",
  "adjustment",
  "gain",
  "add_funds",
  "purchase_shares",
  "transfer_in",
  "interest",
  "loan_disbursement",
]);

function canonicalPositionTxType(type: string): string {
  const normalized = normalizeTxType(type);
  if (normalized === "add_funds" || normalized === "purchase_shares") {
    return "deposit";
  }
  return normalized;
}

function isDividendTxType(type: string): boolean {
  return canonicalPositionTxType(type) === "dividend";
}

function isSharePositionInflowType(type: string): boolean {
  const canonical = canonicalPositionTxType(type);
  return canonical === "deposit" || canonical === "adjustment";
}

function isSharePositionOutflowType(type: string): boolean {
  return canonicalPositionTxType(type) === "withdrawal";
}

function isCompletedLedgerStatus(status: unknown): boolean {
  const normalized = normalizeTxType(status);
  return normalized === "completed" || normalized === "approved";
}

function formatShareCountLabel(value: number): string {
  const abs = Math.abs(value);
  const formatted = formatShares(abs);
  return `${formatted} ${abs === 1 ? "share" : "shares"}`;
}

function formatSharePositionLabel(
  deltaShares: number,
  totalShares: number,
  previousPurchasedTotal: number,
  sellSinceLastChartPoint: boolean
): string {
  const absDelta = Math.abs(deltaShares);
  if (previousPurchasedTotal > 0 && deltaShares > 0) {
    const previousLabel = sellSinceLastChartPoint
      ? `${formatShares(previousPurchasedTotal)} previous without sell`
      : `${formatShares(previousPurchasedTotal)} prior`;
    return `Purchased ${formatShareCountLabel(absDelta)} (${previousLabel} + ${formatShares(absDelta)} purchased = ${formatShares(totalShares)} shares)`;
  }
  return `Purchased ${formatShareCountLabel(absDelta)}`;
}

function formatDividendCashAmount(value: number): string {
  return `$${sanitizeMoney(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDividendCashLabel(
  deltaCash: number,
  totalCash: number,
  previousTotal: number,
  sellSinceLastChartPoint: boolean
): string {
  const payout = formatDividendCashAmount(deltaCash);
  if (previousTotal > 0 && deltaCash > 0) {
    const previousLabel = sellSinceLastChartPoint
      ? `${formatDividendCashAmount(previousTotal)} previous without sell`
      : formatDividendCashAmount(previousTotal);
    return `Dividend ${payout} (${previousLabel} + ${payout} = ${formatDividendCashAmount(totalCash)})`;
  }
  return `Dividend ${payout}`;
}

function sanitizeMoney(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Number(value.toFixed(2)));
}

function formatDividendShareLabel(
  deltaShares: number,
  totalShares: number,
  previousPurchasedTotal: number,
  sellSinceLastChartPoint: boolean
): string {
  const absDelta = Math.abs(deltaShares);
  if (previousPurchasedTotal > 0 && deltaShares > 0) {
    const previousLabel = sellSinceLastChartPoint
      ? `${formatShares(previousPurchasedTotal)} previous without sell`
      : `${formatShares(previousPurchasedTotal)} prior`;
    return `Converted ${formatShareCountLabel(absDelta)} from dividend (${previousLabel} + ${formatShares(absDelta)} from dividend = ${formatShares(totalShares)} shares)`;
  }
  return `Converted ${formatShareCountLabel(absDelta)} from dividend`;
}

/** Signed cash delta for a ledger row (matches /transactions inflows and outflows, excluding dividends). */
export function signedPositionTxDelta(type: string, amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const normalized = canonicalPositionTxType(type);
  const abs = Math.abs(amount);
  if (abs <= 0) return 0;
  if (POSITION_OUTFLOW_TYPES.has(normalized)) {
    return -abs;
  }
  if (POSITION_INFLOW_TYPES.has(normalized)) {
    return abs;
  }
  return 0;
}

function buildSharePositionPoints(
  fundTxs: Array<{
    id?: unknown;
    type?: unknown;
    amount?: unknown;
    shares?: unknown;
    reinvested_shares?: unknown;
    dividend_share_price?: unknown;
    note?: unknown;
    status?: unknown;
    effective_date?: unknown;
    created_at?: unknown;
  }>,
  fundId: number,
  userId: number,
  lookups: RequestShareLookups,
  historyRows: Array<{ effective_date: string; share_price: string }>,
  fallbackSharePrice: number | null
): PortfolioHistoryPoint[] {
  const points: PortfolioHistoryPoint[] = [];

  const sorted = fundTxs
    .filter((row) => isCompletedLedgerStatus(row.status))
    .filter((row) => {
      const txType = String(row.type ?? "");
      return (
        isSharePositionInflowType(txType) ||
        isSharePositionOutflowType(txType) ||
        isDividendTxType(txType)
      );
    })
    .sort(compareFundTxRows);

  let totalPurchasedShares = 0;
  let dividendsBalance = 0;
  let sellSinceLastChartPoint = false;

  for (const row of sorted) {
    const type = String(row.type ?? "");

    if (isDividendTxType(type)) {
      const amount = Math.abs(Number(row.amount ?? 0));
      if (!Number.isFinite(amount) || amount <= 0) {
        continue;
      }

      const previousPurchasedTotal = totalPurchasedShares;
      const payoutPrice = resolveDividendPayoutSharePrice({
        amount,
        dividendSharePrice: row.dividend_share_price,
        reinvestedShares: row.reinvested_shares,
        effectiveDate: row.effective_date ?? row.created_at,
        historyRows,
        fallbackSharePrice,
      });

      dividendsBalance = sanitizeMoney(dividendsBalance + amount);
      const priceForPool = payoutPrice ?? fallbackSharePrice;
      let incrementalShares = 0;

      if (priceForPool != null && priceForPool > 0) {
        const conversion = convertDividendCashToShares(dividendsBalance, priceForPool);
        incrementalShares = conversion.shares;
        if (incrementalShares > 0) {
          totalPurchasedShares = roundPurchaseShares(totalPurchasedShares + incrementalShares);
        }
        dividendsBalance = sanitizeMoney(conversion.leftoverCash);
      }

      if (incrementalShares > 0) {
        const eventSharePrice =
          payoutPrice ??
          (priceForPool != null && priceForPool > 0 ? priceForPool : null);
        points.push({
          date: txSortKey(row),
          value: totalPurchasedShares,
          signedValue: incrementalShares,
          type: "dividend_reinvest",
          label: formatDividendShareLabel(
            incrementalShares,
            totalPurchasedShares,
            previousPurchasedTotal,
            sellSinceLastChartPoint
          ),
          ...(eventSharePrice != null && eventSharePrice > 0
            ? { sharePrice: eventSharePrice }
            : {}),
        });
        sellSinceLastChartPoint = false;
      }
      continue;
    }

    const amount = normalizeLedgerAmount(row.amount);
    const dateIso = txDateIso(row);
    const resolution = resolveLedgerShareResolution(
      row.shares,
      type,
      fundId,
      amount,
      dateIso,
      lookups,
      historyRows,
      userId
    );
    const shareCount = resolution.shares;
    if (shareCount == null || !Number.isFinite(shareCount) || shareCount <= 0) {
      continue;
    }

    const roundedShares = roundPurchaseShares(shareCount);

    if (isSharePositionOutflowType(type)) {
      sellSinceLastChartPoint = true;
      continue;
    }

    const previousPurchasedTotal = totalPurchasedShares;
    totalPurchasedShares = roundPurchaseShares(totalPurchasedShares + roundedShares);

    const purchaseSharePrice = resolution.purchaseSharePrice;
    points.push({
      date: txSortKey(row),
      value: totalPurchasedShares,
      signedValue: roundedShares,
      type: canonicalPositionTxType(type),
      label: formatSharePositionLabel(
        roundedShares,
        totalPurchasedShares,
        previousPurchasedTotal,
        sellSinceLastChartPoint
      ),
      ...(purchaseSharePrice != null && purchaseSharePrice > 0
        ? { sharePrice: purchaseSharePrice }
        : {}),
    });
    sellSinceLastChartPoint = false;
  }

  return points;
}

function buildDividendPoints(
  fundTxs: Array<{
    id?: unknown;
    type?: unknown;
    amount?: unknown;
    status?: unknown;
    effective_date?: unknown;
    created_at?: unknown;
  }>
): PortfolioHistoryPoint[] {
  const points: PortfolioHistoryPoint[] = [];

  const sorted = fundTxs
    .filter((row) => isCompletedLedgerStatus(row.status))
    .filter((row) => {
      const txType = String(row.type ?? "");
      return isDividendTxType(txType) || isSharePositionOutflowType(txType);
    })
    .sort(compareFundTxRows);

  let totalDividendCash = 0;
  let sellSinceLastChartPoint = false;

  for (const row of sorted) {
    const type = String(row.type ?? "");

    if (isSharePositionOutflowType(type)) {
      sellSinceLastChartPoint = true;
      continue;
    }

    const amount = Math.abs(Number(row.amount ?? 0));
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    const previousTotal = totalDividendCash;
    totalDividendCash = sanitizeMoney(totalDividendCash + amount);

    points.push({
      date: txSortKey(row),
      value: totalDividendCash,
      signedValue: Number(amount.toFixed(2)),
      type: "dividend",
      label: formatDividendCashLabel(amount, totalDividendCash, previousTotal, sellSinceLastChartPoint),
    });
    sellSinceLastChartPoint = false;
  }

  return points;
}

function chartSortKeyForDaySlot(dayKey: string, slotIndex: number): string {
  const minuteOffset = Math.min(slotIndex, 11 * 60);
  const hours = 8 + Math.floor(minuteOffset / 60);
  const minutes = minuteOffset % 60;
  return `${dayKey}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00.000Z`;
}

function formatMarketValueLabel(
  marketValue: number,
  shares: number,
  sharePrice: number,
  priceDelta: number
): string {
  const valueLabel = formatDividendCashAmount(marketValue);
  const priceLabel = formatDividendCashAmount(sharePrice);
  const sharesLabel = formatShares(shares);
  if (Math.abs(priceDelta) > 0.0001) {
    const direction = priceDelta > 0 ? "up" : "down";
    return `Market value ${valueLabel} (${sharesLabel} shares × ${priceLabel}/share, share price ${direction})`;
  }
  return `Market value ${valueLabel} (${sharesLabel} shares × ${priceLabel}/share)`;
}

function priceHistorySortKey(
  dayKey: string,
  createdAt: string | undefined,
  slotIndex: number
): string {
  if (createdAt) {
    const parsed = new Date(createdAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return chartSortKeyForDaySlot(dayKey, slotIndex);
}

function buildSharePriceChangeTimeline(
  historyRows: Array<{ effective_date: string; share_price: string; created_at?: string }>,
  fallbackSharePrice: number | null
): Array<{ sortKey: string; sharePrice: number; priceDelta: number }> {
  const sortedHistory = [...historyRows]
    .map((row) => {
      const dayKey = String(row.effective_date ?? "").trim().slice(0, 10);
      const sharePrice = parseSharePrice(row.share_price);
      return {
        dayKey,
        sharePrice,
        createdAt: row.created_at,
      };
    })
    .filter(
      (row): row is { dayKey: string; sharePrice: number; createdAt: string | undefined } =>
        /^\d{4}-\d{2}-\d{2}$/.test(row.dayKey) && row.sharePrice != null && row.sharePrice > 0
    )
    .sort((a, b) => {
      const dayCmp = a.dayKey.localeCompare(b.dayKey);
      if (dayCmp !== 0) {
        return dayCmp;
      }
      return String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
    });

  const timeline: Array<{ sortKey: string; sharePrice: number; priceDelta: number }> = [];
  const slotsByDay = new Map<string, number>();
  let previousPrice: number | null = null;

  for (const row of sortedHistory) {
    if (previousPrice != null && Math.abs(row.sharePrice - previousPrice) < 0.0001) {
      continue;
    }
    const priceDelta =
      previousPrice != null ? Number((row.sharePrice - previousPrice).toFixed(4)) : 0;
    const slot = slotsByDay.get(row.dayKey) ?? 0;
    slotsByDay.set(row.dayKey, slot + 1);
    timeline.push({
      sortKey: priceHistorySortKey(row.dayKey, row.createdAt, slot),
      sharePrice: row.sharePrice,
      priceDelta,
    });
    previousPrice = row.sharePrice;
  }

  if (fallbackSharePrice != null && fallbackSharePrice > 0) {
    const last = timeline.length > 0 ? timeline[timeline.length - 1] : null;
    if (last == null || Math.abs(fallbackSharePrice - last.sharePrice) > 0.0001) {
      timeline.push({
        sortKey: new Date().toISOString(),
        sharePrice: fallbackSharePrice,
        priceDelta:
          last != null ? Number((fallbackSharePrice - last.sharePrice).toFixed(4)) : 0,
      });
    }
  }

  return timeline;
}

type MarketValueTimelineEvent =
  | {
      kind: "price";
      sortKey: string;
      sharePrice: number;
      priceDelta: number;
    }
  | {
      kind: "shares";
      sortKey: string;
      shares: number;
      sharePrice: number | null;
    };

function resolveShareEventPrice(
  sortKey: string,
  eventSharePrice: number | null | undefined,
  historyForAsOf: Array<{ effective_date: string; share_price: string }>,
  runningSharePrice: number | null
): number | null {
  if (eventSharePrice != null && eventSharePrice > 0) {
    return eventSharePrice;
  }

  const dayKey = sortKey.slice(0, 10);
  const asOfPrice = sharePriceAsOf(historyForAsOf, dayKey, null);
  if (asOfPrice != null && asOfPrice > 0) {
    return asOfPrice;
  }

  return runningSharePrice;
}

function compareMarketValueEvents(a: MarketValueTimelineEvent, b: MarketValueTimelineEvent): number {
  const keyCmp = a.sortKey.localeCompare(b.sortKey);
  if (keyCmp !== 0) {
    return keyCmp;
  }
  if (a.kind === "shares" && b.kind === "price") {
    return -1;
  }
  if (a.kind === "price" && b.kind === "shares") {
    return 1;
  }
  return 0;
}

function buildMarketValuePoints(
  positionPoints: PortfolioHistoryPoint[],
  historyRows: Array<{ effective_date: string; share_price: string; created_at?: string }>,
  fallbackSharePrice: number | null
): PortfolioHistoryPoint[] {
  if (positionPoints.length === 0) {
    return [];
  }

  const historyForAsOf = historyRows.map((row) => ({
    effective_date: row.effective_date,
    share_price: row.share_price,
  }));

  const events: MarketValueTimelineEvent[] = [];

  for (const entry of buildSharePriceChangeTimeline(historyRows, fallbackSharePrice)) {
    events.push({
      kind: "price",
      sortKey: entry.sortKey,
      sharePrice: entry.sharePrice,
      priceDelta: entry.priceDelta,
    });
  }

  for (const point of positionPoints) {
    if (point.signedValue <= 0) {
      continue;
    }
    events.push({
      kind: "shares",
      sortKey: point.date,
      shares: point.value,
      sharePrice: point.sharePrice ?? null,
    });
  }

  if (events.length === 0) {
    return [];
  }

  events.sort(compareMarketValueEvents);

  const points: PortfolioHistoryPoint[] = [];
  let shares = 0;
  let sharePrice: number | null = null;

  for (const event of events) {
    if (event.kind === "price") {
      sharePrice = event.sharePrice;
      if (shares <= 0) {
        continue;
      }

      const marketValue = sanitizeMoney(shares * sharePrice);
      points.push({
        date: event.sortKey,
        value: marketValue,
        signedValue: event.priceDelta,
        type: "market_value",
        label: formatMarketValueLabel(marketValue, shares, sharePrice, event.priceDelta),
        sharePrice,
      });
      continue;
    }

    shares = event.shares;
    const priceForEvent = resolveShareEventPrice(
      event.sortKey,
      event.sharePrice,
      historyForAsOf,
      sharePrice
    );
    if (priceForEvent == null || priceForEvent <= 0) {
      continue;
    }

    const priceDelta =
      sharePrice != null
        ? Number((priceForEvent - sharePrice).toFixed(4))
        : 0;
    sharePrice = priceForEvent;

    const marketValue = sanitizeMoney(shares * priceForEvent);
    points.push({
      date: event.sortKey,
      value: marketValue,
      signedValue: priceDelta,
      type: "market_value",
      label: formatMarketValueLabel(marketValue, shares, priceForEvent, priceDelta),
      sharePrice: priceForEvent,
    });
  }

  return points;
}

export async function buildInvestorPortfolioHistory(
  db: { from: (table: string) => any },
  userId: number
): Promise<PortfolioHistoryResult> {
  const txResult = await db
    .from("fund_transactions")
    .select("id,fund_id,type,amount,shares,reinvested_shares,dividend_share_price,note,status,effective_date,created_at")
    .eq("user_id", userId)
    .order("effective_date", { ascending: true })
    .order("created_at", { ascending: true });

  if (txResult.error) {
    throw new Error(txResult.error.message || "Failed to load fund transactions");
  }

  const txs = (txResult.data || []).filter((row: { status?: unknown }) =>
    isCompletedLedgerStatus(row.status)
  );
  const fundIdList = txs
    .map((row: { fund_id?: unknown }) => Number(row.fund_id))
    .filter((id: number): id is number => Number.isFinite(id) && id > 0);
  const fundIds = [...new Set<number>(fundIdList)];

  if (fundIds.length === 0) {
    return { series: [], total: [] };
  }

  const [fundsResult, cashflowRequestsResult] = await Promise.all([
    db.from("funds").select("id,name,type,share_price").in("id", fundIds),
    db
      .from("fund_cashflow_requests")
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,created_at,updated_at")
      .eq("user_id", userId),
  ]);

  if (fundsResult.error) {
    throw new Error(fundsResult.error.message || "Failed to load funds");
  }
  if (cashflowRequestsResult.error) {
    throw new Error(cashflowRequestsResult.error.message || "Failed to load fund cashflow requests");
  }

  const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(db, fundIds);
  const requestShareLookups = buildRequestSharesLookups(
    cashflowRequestsResult.data || [],
    sharePriceHistoryByFund
  );

  const fundMeta = loadFundMetaById(fundsResult.data || []);

  const txsByFund = new Map<number, Array<(typeof txs)[number]>>();
  for (const row of txs) {
    const fundId = Number(row.fund_id);
    if (!Number.isFinite(fundId)) continue;
    const list = txsByFund.get(fundId) ?? [];
    list.push(row);
    txsByFund.set(fundId, list);
  }

  const series: PortfolioHistorySeries[] = [];

  for (const fundId of fundIds) {
    const fundTxs = txsByFund.get(fundId) ?? [];
    const historyRows = sharePriceHistoryByFund.get(fundId) ?? [];
    const points = buildSharePositionPoints(
      fundTxs,
      fundId,
      userId,
      requestShareLookups,
      historyRows,
      fundMeta.get(fundId)?.sharePrice ?? null
    );
    const dividendPoints = buildDividendPoints(fundTxs);
    const fallbackSharePrice = fundMeta.get(fundId)?.sharePrice ?? null;
    const marketValuePoints = buildMarketValuePoints(points, historyRows, fallbackSharePrice);

    if (points.length > 0 || dividendPoints.length > 0 || marketValuePoints.length > 0) {
      series.push({
        fundId: String(fundId),
        fundName: fundMeta.get(fundId)?.fundName || `Fund ${fundId}`,
        points,
        dividendPoints,
        marketValuePoints,
      });
    }
  }

  return { series, total: [] };
}
