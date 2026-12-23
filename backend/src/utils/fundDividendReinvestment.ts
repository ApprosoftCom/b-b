import { convertDividendCashToShares, roundPurchaseShares, parseSharePrice } from "./fundShares";

export interface DividendReinvestmentSplit {
  reinvestedShares: number;
  reinvestedValue: number;
  leftoverCash: number;
}

export type SharePriceHistoryPoint = {
  effective_date?: unknown;
  effectiveDate?: unknown;
  share_price?: unknown;
  sharePrice?: unknown;
};

function sanitizeMoney(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Number(value.toFixed(2)));
}

/** Splits dividend cash into shares at the payout price (up to 2 decimal places) and leftover cash. */
export function splitDividendForReinvestment(amount: number, sharePrice: number): DividendReinvestmentSplit {
  const payout = Math.abs(Number(amount));
  const price = Number(sharePrice);
  if (!Number.isFinite(payout) || payout <= 0 || !Number.isFinite(price) || price <= 0) {
    return { reinvestedShares: 0, reinvestedValue: 0, leftoverCash: sanitizeMoney(payout) };
  }

  const conversion = convertDividendCashToShares(payout, price);
  return {
    reinvestedShares: conversion.shares,
    reinvestedValue: sanitizeMoney(conversion.convertedValue),
    leftoverCash: sanitizeMoney(conversion.leftoverCash),
  };
}

export interface PooledDividendReinvestmentSplit extends DividendReinvestmentSplit {
  /** Shares added to the position from this payout after pooling prior held cash. */
  incrementalShares: number;
}

/**
 * Pools existing undistributed dividend cash with a new payout, then converts to shares (2 decimals).
 * Example: $4 held + $6 new at $10/share → 1 incremental share, $0 leftover.
 */
export function splitPooledDividendForReinvestment(
  existingDividendCash: number,
  newDividendAmount: number,
  sharePrice: number
): PooledDividendReinvestmentSplit {
  const existing = sanitizeMoney(existingDividendCash);
  const newAmount = sanitizeMoney(newDividendAmount);
  const price = Number(sharePrice);
  const pooledAmount = sanitizeMoney(existing + newAmount);

  if (!Number.isFinite(price) || price <= 0) {
    return {
      reinvestedShares: 0,
      reinvestedValue: 0,
      leftoverCash: pooledAmount,
      incrementalShares: 0,
    };
  }

  const priorShares = convertDividendCashToShares(existing, price).shares;
  const pooled = splitDividendForReinvestment(pooledAmount, price);
  const incrementalShares = Math.max(0, roundPurchaseShares(pooled.reinvestedShares - priorShares));

  return {
    reinvestedShares: pooled.reinvestedShares,
    reinvestedValue: pooled.reinvestedValue,
    leftoverCash: pooled.leftoverCash,
    incrementalShares,
  };
}

/** Latest fund share price on or before asOfDate (YYYY-MM-DD). */
export function sharePriceAsOf(
  historyRows: SharePriceHistoryPoint[],
  asOfDate: string,
  fallback: number | null
): number | null {
  const target = String(asOfDate ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) {
    return fallback;
  }

  let bestDate = "";
  let bestPrice: number | null = null;

  for (const row of historyRows) {
    const date = String(row.effective_date ?? row.effectiveDate ?? "").trim().slice(0, 10);
    const price = parseSharePrice(row.share_price ?? row.sharePrice);
    if (date === "" || price == null || date > target) {
      continue;
    }
    if (date >= bestDate) {
      bestDate = date;
      bestPrice = price;
    }
  }

  return bestPrice ?? fallback;
}

export function resolveDividendPayoutSharePrice(params: {
  amount: number;
  dividendSharePrice?: unknown;
  reinvestedShares?: unknown;
  effectiveDate?: unknown;
  historyRows?: SharePriceHistoryPoint[];
  fallbackSharePrice: number | null;
}): number | null {
  const stored = parseSharePrice(params.dividendSharePrice);
  if (stored != null) {
    return stored;
  }

  const reinvested = Number(params.reinvestedShares ?? 0);
  if (Number.isFinite(reinvested) && reinvested > 0) {
    const amount = Math.abs(Number(params.amount));
    const implied = Number((amount / reinvested).toFixed(4));
    if (Number.isFinite(implied) && implied > 0) {
      return implied;
    }
  }

  const asOf = String(params.effectiveDate ?? "").trim().slice(0, 10);
  if (asOf !== "" && params.historyRows != null) {
    const fromHistory = sharePriceAsOf(params.historyRows, asOf, params.fallbackSharePrice);
    if (fromHistory != null) {
      return fromHistory;
    }
  }

  return params.fallbackSharePrice;
}
