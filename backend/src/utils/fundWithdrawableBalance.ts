import { convertDividendCashToShares, parseWholeShares, roundPurchaseShares } from "./fundShares";

export interface WithdrawableBalanceInput {
  currentValue: number;
  dividendsTotal: number;
  units: number;
  sharePrice: number | null;
  usesSharePricing: boolean;
}

export interface WithdrawableBalanceBreakdown {
  /** Mark-to-market value of whole shares (units × share price). */
  positionValue: number;
  /** Undistributed dividend cash from the ledger. */
  dividends: number;
  /** Total amount available to withdraw (stored allocation value). */
  total: number;
}

export interface WithdrawableSharesBreakdown {
  ownedShares: number;
  /** Whole shares implied by dividend cash at the current share price (floor). */
  dividendWholeShares: number;
  maxWithdrawableShares: number;
  sharePrice: number | null;
  /** Dividend cash that does not form a whole share at the current price. */
  leftoverDividendCash: number;
  /** Proceeds if withdrawing the maximum whole shares. */
  maxWithdrawalProceeds: number;
}

function sanitizeMoney(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Number(value.toFixed(2)));
}

/**
 * Share withdrawal capacity per fund (Request to Sell, up to 2 decimal places).
 * Only purchased shares (units) are sellable; dividend cash is not directly sellable.
 */
export function computeWithdrawableShares(input: {
  units: number;
  dividendsTotal: number;
  sharePrice: number | null;
  usesSharePricing: boolean;
}): WithdrawableSharesBreakdown {
  const units = Number.isFinite(input.units) ? Math.max(0, roundPurchaseShares(input.units)) : 0;
  const dividends = sanitizeMoney(input.dividendsTotal);
  const sharePrice =
    input.sharePrice != null && Number.isFinite(input.sharePrice) && input.sharePrice > 0
      ? input.sharePrice
      : null;

  if (!input.usesSharePricing || sharePrice == null) {
    return {
      ownedShares: units,
      dividendWholeShares: 0,
      maxWithdrawableShares: 0,
      sharePrice: null,
      leftoverDividendCash: dividends,
      maxWithdrawalProceeds: 0,
    };
  }

  const dividendConversion = convertDividendCashToShares(dividends, sharePrice);
  const dividendWholeShares = dividendConversion.shares;
  const leftoverDividendCash = sanitizeMoney(dividendConversion.leftoverCash);
  const sellablePurchasedShares = units;
  const maxWithdrawableShares = sellablePurchasedShares;
  const maxWithdrawalProceeds = sanitizeMoney(maxWithdrawableShares * sharePrice);

  return {
    ownedShares: units,
    dividendWholeShares,
    maxWithdrawableShares,
    sharePrice,
    leftoverDividendCash,
    maxWithdrawalProceeds,
  };
}

/**
 * Derives withdrawable totals for an allocation.
 * For share-priced funds, withdrawal is by purchased shares only (up to 2 decimals).
 */
export function computeWithdrawableBalance(input: WithdrawableBalanceInput): WithdrawableBalanceBreakdown {
  const storedValue = sanitizeMoney(input.currentValue);
  const dividends = sanitizeMoney(input.dividendsTotal);
  const units = Number.isFinite(input.units) ? Math.max(0, input.units) : 0;
  const sharePrice =
    input.sharePrice != null && Number.isFinite(input.sharePrice) && input.sharePrice > 0 ? input.sharePrice : null;

  if (sharePrice != null && (input.usesSharePricing || units > 0 || dividends > 0)) {
    const shares = computeWithdrawableShares({
      units,
      dividendsTotal: dividends,
      sharePrice,
      usesSharePricing: input.usesSharePricing,
    });
    const positionValue = sanitizeMoney(shares.ownedShares * sharePrice);
    const total = sanitizeMoney(shares.maxWithdrawalProceeds);
    return { positionValue, dividends: shares.leftoverDividendCash, total };
  }

  if (dividends > 0 && storedValue + 0.01 >= dividends) {
    const positionValue = sanitizeMoney(storedValue - dividends);
    return {
      positionValue,
      dividends,
      total: positionValue,
    };
  }

  return {
    positionValue: storedValue,
    dividends: 0,
    total: storedValue,
  };
}

export function normalizeFundTxType(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

/** Ledger types that permanently consume shares from the fund offering cap. */
export function isOfferingCapPurchaseTxType(value: unknown): boolean {
  const normalized = normalizeFundTxType(value);
  return (
    normalized === "deposit" ||
    normalized === "adjustment" ||
    normalized === "purchase_shares" ||
    normalized === "add_funds"
  );
}

/** Ledger rows that must not consume offering cap (revaluation / performance noise). */
export function isExcludedOfferingCapNote(note: unknown): boolean {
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

/** Parses admin dividend notes such as "Dividend distribution at $3.0000 per share". */
export function parseDividendPerShareFromNote(note: unknown): number | null {
  const text = String(note ?? "").trim();
  if (text === "") {
    return null;
  }
  const match = text.match(/\$([0-9]+(?:\.[0-9]+)?)\s*per\s*share/i);
  if (match == null) {
    return null;
  }
  const perShare = Number(match[1]);
  return Number.isFinite(perShare) && perShare > 0 ? perShare : null;
}

/**
 * Cash dividend credited on a fund transaction row (eligible shares × dividend per share).
 * Uses the per-share rate from the note when present so totals are not inflated by share price.
 */
export function dividendCashPayoutFromRow(row: {
  type?: unknown;
  amount?: unknown;
  shares?: unknown;
  note?: unknown;
}): number {
  if (normalizeFundTxType(row.type) !== "dividend") {
    return 0;
  }

  const eligibleShares = parseWholeShares(row.shares);
  const hasEligibleShares = eligibleShares != null && eligibleShares > 0;
  const perShareFromNote = parseDividendPerShareFromNote(row.note);

  if (hasEligibleShares && perShareFromNote != null && eligibleShares != null) {
    return sanitizeMoney(eligibleShares * perShareFromNote);
  }

  const storedAmount = Math.abs(Number(row.amount ?? 0));
  if (!Number.isFinite(storedAmount) || storedAmount <= 0) {
    return 0;
  }

  if (hasEligibleShares && eligibleShares != null) {
    const impliedPerShare = Number((storedAmount / eligibleShares).toFixed(4));
    if (Number.isFinite(impliedPerShare) && impliedPerShare > 0) {
      return sanitizeMoney(eligibleShares * impliedPerShare);
    }
  }

  return sanitizeMoney(storedAmount);
}

export function sumFundDividendsFromRows(
  rows: Array<{ type?: unknown; amount?: unknown; shares?: unknown; note?: unknown }>
): number {
  let total = 0;
  for (const row of rows) {
    total += dividendCashPayoutFromRow(row);
  }
  return sanitizeMoney(total);
}
