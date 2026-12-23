import { parsePurchaseShares, parseSharePrice } from "../utils/fundShares";

export interface FundOfferingPeriod {
  id: string;
  effectiveDate: string;
  endDate: string | null;
  sharePrice: string;
  previousSharePrice: string | null;
  changePct: number | null;
  sharesSold: string;
  pendingShares: string;
  amountRaised: string;
}

interface PeriodBucket {
  id: string;
  effectiveDate: string;
  endDate: string | null;
  sharePrice: number;
  previousSharePrice: number | null;
  changePct: number | null;
  sharesSold: number;
  pendingShares: number;
  amountRaised: number;
}

function toDateIso(raw: unknown): string | null {
  if (raw == null || String(raw).trim() === "") {
    return null;
  }
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString().slice(0, 10);
}

function txDateIso(row: { effective_date?: unknown; created_at?: unknown }): string {
  return toDateIso(row.effective_date) ?? toDateIso(row.created_at) ?? new Date().toISOString().slice(0, 10);
}

function normalizeTxType(type: unknown): string {
  return String(type ?? "").trim().toLowerCase();
}

function isExcludedPurchaseNote(note: unknown): boolean {
  const normalized = String(note ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "") {
    return false;
  }
  return (
    normalized.includes("auto performance") ||
    normalized.includes("share price mark") ||
    normalized.startsWith("share price updated")
  );
}

function findPeriodIndex(periods: PeriodBucket[], dateIso: string): number {
  for (let i = periods.length - 1; i >= 0; i -= 1) {
    if (dateIso >= periods[i].effectiveDate) {
      return i;
    }
  }
  return -1;
}

function isInPeriod(dateIso: string, period: PeriodBucket): boolean {
  if (dateIso < period.effectiveDate) {
    return false;
  }
  if (period.endDate != null && dateIso >= period.endDate) {
    return false;
  }
  return true;
}

/** Purchases with an explicit shares column (no amount ÷ price estimates). */
function explicitTxShares(row: { shares?: unknown }): number | null {
  return parsePurchaseShares(row.shares);
}

export async function buildFundOfferingPeriods(
  db: { from: (table: string) => any },
  fundId: number,
  currentSharePrice: number | null
): Promise<FundOfferingPeriod[]> {
  const historyResult = await db
    .from("fund_share_price_history")
    .select("id,effective_date,previous_share_price,share_price,change_pct,created_at")
    .eq("fund_id", fundId)
    .order("effective_date", { ascending: true })
    .order("created_at", { ascending: true });

  if (historyResult.error) {
    throw new Error(historyResult.error.message || "Failed to load share price history");
  }

  const historyRows = historyResult.data || [];
  const periods: PeriodBucket[] = [];

  for (let i = 0; i < historyRows.length; i += 1) {
    const row = historyRows[i];
    const sharePrice = parseSharePrice(row.share_price);
    if (sharePrice == null) {
      continue;
    }
    const effectiveDate = toDateIso(row.effective_date) ?? toDateIso(row.created_at);
    if (effectiveDate == null) {
      continue;
    }
    const nextRow = historyRows[i + 1];
    const nextStart = nextRow ? toDateIso(nextRow.effective_date) ?? toDateIso(nextRow.created_at) : null;
    const endDate = nextStart != null && nextStart > effectiveDate ? nextStart : null;

    periods.push({
      id: String(row.id ?? i + 1),
      effectiveDate,
      endDate,
      sharePrice,
      previousSharePrice: parseSharePrice(row.previous_share_price),
      changePct: row.change_pct == null ? null : Number(row.change_pct),
      sharesSold: 0,
      pendingShares: 0,
      amountRaised: 0,
    });
  }

  const txResult = await db
    .from("fund_transactions")
    .select("type,amount,shares,status,note,effective_date,created_at")
    .eq("fund_id", fundId)
    .in("status", ["Completed", "completed"]);

  if (txResult.error) {
    throw new Error(txResult.error.message || "Failed to load fund transactions");
  }

  const sharePurchaseRows: Array<{
    type: string;
    shares: number;
    amount: number;
    date: string;
    note: unknown;
  }> = [];

  for (const row of txResult.data || []) {
    const type = normalizeTxType(row.type);
    if (type !== "deposit" && type !== "adjustment" && type !== "withdrawal") {
      continue;
    }
    if (isExcludedPurchaseNote(row.note)) {
      continue;
    }

    const shares = explicitTxShares(row);
    if (shares == null || shares <= 0) {
      continue;
    }

    sharePurchaseRows.push({
      type,
      shares,
      amount: Number(row.amount ?? 0),
      date: txDateIso(row),
      note: row.note,
    });
  }

  if (periods.length > 0 && sharePurchaseRows.length > 0) {
    const earliestPurchase = [...sharePurchaseRows]
      .map((row) => row.date)
      .sort((a, b) => a.localeCompare(b))[0];
    if (earliestPurchase < periods[0].effectiveDate) {
      periods[0].effectiveDate = earliestPurchase;
    }
  }

  for (const purchase of sharePurchaseRows) {
    if (periods.length === 0) {
      continue;
    }

    let periodIndex = findPeriodIndex(periods, purchase.date);
    if (periodIndex < 0) {
      periodIndex = 0;
    }

    const period = periods[periodIndex];
    if (!isInPeriod(purchase.date, period)) {
      continue;
    }

    const signedShares = purchase.type === "withdrawal" ? -purchase.shares : purchase.shares;
    const signedAmount =
      purchase.type === "withdrawal"
        ? -Math.abs(
            Number.isFinite(purchase.amount) ? purchase.amount : purchase.shares * period.sharePrice
          )
        : Math.abs(
            Number.isFinite(purchase.amount) ? purchase.amount : purchase.shares * period.sharePrice
          );

    period.sharesSold += signedShares;
    period.amountRaised += signedAmount;
  }

  if (periods.length === 0 && currentSharePrice != null && currentSharePrice > 0) {
    const firstSaleDate =
      sharePurchaseRows.length > 0
        ? [...sharePurchaseRows].map((row) => row.date).sort((a, b) => a.localeCompare(b))[0]
        : new Date().toISOString().slice(0, 10);

    periods.push({
      id: "current",
      effectiveDate: firstSaleDate,
      endDate: null,
      sharePrice: currentSharePrice,
      previousSharePrice: null,
      changePct: null,
      sharesSold: 0,
      pendingShares: 0,
      amountRaised: 0,
    });

    for (const purchase of sharePurchaseRows) {
      const period = periods[0];
      const signedShares = purchase.type === "withdrawal" ? -purchase.shares : purchase.shares;
      const signedAmount =
        purchase.type === "withdrawal"
          ? -Math.abs(
              Number.isFinite(purchase.amount) ? purchase.amount : purchase.shares * period.sharePrice
            )
          : Math.abs(
              Number.isFinite(purchase.amount) ? purchase.amount : purchase.shares * period.sharePrice
            );
      period.sharesSold += signedShares;
      period.amountRaised += signedAmount;
    }
  }

  if (periods.length === 0) {
    return [];
  }

  const pendingResult = await db
    .from("fund_cashflow_requests")
    .select("shares,status,created_at,updated_at")
    .eq("fund_id", fundId)
    .eq("request_type", "add_funds")
    .eq("status", "pending");

  if (!pendingResult.error) {
    const lastPeriod = periods[periods.length - 1];
    for (const row of pendingResult.data || []) {
      const shares = parsePurchaseShares(row.shares);
      if (shares == null || shares <= 0) {
        continue;
      }
      lastPeriod.pendingShares += shares;
    }
  }

  return periods
    .map((period) => ({
      id: period.id,
      effectiveDate: period.effectiveDate,
      endDate: period.endDate,
      sharePrice: period.sharePrice.toFixed(4),
      previousSharePrice:
        period.previousSharePrice == null ? null : period.previousSharePrice.toFixed(4),
      changePct: period.changePct,
      sharesSold: String(Math.max(0, Math.trunc(period.sharesSold))),
      pendingShares: String(Math.max(0, Math.trunc(period.pendingShares))),
      amountRaised: Math.max(0, period.amountRaised).toFixed(2),
    }))
    .reverse();
}
