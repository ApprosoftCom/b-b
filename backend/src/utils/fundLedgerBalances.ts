import {
  resolveDividendPayoutSharePrice,
  splitDividendForReinvestment,
  type SharePriceHistoryPoint,
} from "./fundDividendReinvestment";
import {
  applyWithdrawalByWholeShares,
  applyWithdrawalFromAllocation,
  convertDividendCashToShares,
  inferPurchaseSharesFromAmount,
  parsePurchaseShares,
  parseStoredPurchaseShares,
  roundPurchaseShares,
  sharesFromPortfolioValue,
} from "./fundShares";
import { normalizeFundTxType } from "./fundWithdrawableBalance";

export interface FundLedgerBalances {
  /** Cost basis in shares (deposits minus principal portion of withdrawals). */
  costBasis: number;
  /** Undistributed dividend cash not yet converted to whole shares. */
  dividendsBalance: number;
}

export type LedgerTxRow = {
  fund_id?: unknown;
  type?: unknown;
  amount?: unknown;
  shares?: unknown;
  reinvested_shares?: unknown;
  dividend_share_price?: unknown;
  effective_date?: unknown;
  created_at?: unknown;
  note?: unknown;
};

export type ReplayShareAllocationOptions = {
  sharePriceHistory?: SharePriceHistoryPoint[];
  /** Current fund share price when a dividend row has no payout price stored. */
  fallbackSharePrice?: number | null;
};

export interface ReplayedShareAllocation {
  units: number;
  currentValue: number;
  /** Cost basis for shares currently held (includes reinvested dividend shares at payout price). */
  sharePositionCost: number;
  /** Average cost per whole share held. */
  averageShareCost: number | null;
}

function inferPurchaseSharesFromLedgerAmount(amount: number, sharePrice: number): number | null {
  return inferPurchaseSharesFromAmount(amount, sharePrice);
}

/** Applies a ledger withdrawal using explicit or inferred share counts (up to 2 decimals). */
function applyReplayShareWithdrawal(
  state: { units: number; currentValue: number },
  row: LedgerTxRow,
  remainingAmount: number,
  fullAmount: number,
  sharePrice: number
): { units: number; currentValue: number } {
  const explicitShares = parsePurchaseShares(row.shares);
  if (explicitShares != null && explicitShares > 0 && fullAmount > 0) {
    const sharesToWithdraw =
      remainingAmount < fullAmount - 0.01
        ? roundPurchaseShares(explicitShares * (remainingAmount / fullAmount))
        : explicitShares;
    if (sharesToWithdraw > 0) {
      const executionPrice = Number((remainingAmount / sharesToWithdraw).toFixed(4));
      const withdrawn = applyWithdrawalByWholeShares(state, sharesToWithdraw, executionPrice);
      return { units: withdrawn.units, currentValue: withdrawn.currentValue };
    }
  }

  const inferredShares = inferPurchaseSharesFromLedgerAmount(remainingAmount, sharePrice);
  if (inferredShares != null && inferredShares > 0) {
    const withdrawn = applyWithdrawalByWholeShares(state, inferredShares, sharePrice);
    return { units: withdrawn.units, currentValue: withdrawn.currentValue };
  }

  return applyWithdrawalFromAllocation(state, remainingAmount, sharePrice);
}

function ledgerSortKey(row: LedgerTxRow): string {
  const dateRaw = row.effective_date ?? row.created_at ?? "";
  const parsed = new Date(String(dateRaw));
  const iso = Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
  return iso;
}

function sanitizeMoney(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Number(value.toFixed(2)));
}

/** System-generated gain/loss rows keep share units fixed (value-only replay). */
function isSystemGeneratedGainLossNote(note: unknown): boolean {
  const normalized = String(note ?? "").trim().toLowerCase();
  return (
    normalized.startsWith("share price mark") ||
    normalized.startsWith("auto performance") ||
    normalized.startsWith("manual performance recalculation")
  );
}

function averageShareCostFromPosition(units: number, sharePositionCost: number): number | null {
  if (units <= 0 || sharePositionCost <= 0) {
    return null;
  }
  return Number((sharePositionCost / units).toFixed(4));
}

/** Converts pooled dividend cash into shares (up to 2 decimal places) at the payout price. */
function consolidateAccumulatedDividendCash(params: {
  dividendsBalance: number;
  sharePrice: number;
  state: { units: number; currentValue: number };
  sharePositionCost: number;
}): { dividendsBalance: number; sharePositionCost: number } {
  const balance = sanitizeMoney(params.dividendsBalance);
  const price = params.sharePrice;
  if (price <= 0 || balance <= 0) {
    return { dividendsBalance: balance, sharePositionCost: params.sharePositionCost };
  }

  const conversion = convertDividendCashToShares(balance, price);
  if (conversion.shares <= 0) {
    return { dividendsBalance: balance, sharePositionCost: params.sharePositionCost };
  }

  params.state.units = roundPurchaseShares(params.state.units + conversion.shares);
  return {
    dividendsBalance: sanitizeMoney(conversion.leftoverCash),
    sharePositionCost: sanitizeMoney(params.sharePositionCost + conversion.convertedValue),
  };
}

function applyDividendReinvestmentToState(params: {
  amount: number;
  row: LedgerTxRow;
  sharePrice: number | null;
  sharePriceHistory?: SharePriceHistoryPoint[];
  fallbackSharePrice?: number | null;
  state: { units: number; currentValue: number };
  sharePositionCost: number;
  dividendsBalance: number;
}): { sharePositionCost: number; dividendsBalance: number } {
  const payoutPrice = resolveDividendPayoutSharePrice({
    amount: params.amount,
    dividendSharePrice: params.row.dividend_share_price,
    reinvestedShares: params.row.reinvested_shares,
    effectiveDate: params.row.effective_date ?? params.row.created_at,
    historyRows: params.sharePriceHistory,
    fallbackSharePrice: params.fallbackSharePrice ?? params.sharePrice,
  });

  params.state.currentValue = sanitizeMoney(params.state.currentValue + params.amount);
  let dividendsBalance = sanitizeMoney(params.dividendsBalance + params.amount);
  let sharePositionCost = params.sharePositionCost;

  const priceForPool = payoutPrice ?? params.sharePrice ?? params.fallbackSharePrice ?? null;
  if (priceForPool != null && priceForPool > 0) {
    const consolidated = consolidateAccumulatedDividendCash({
      dividendsBalance,
      sharePrice: priceForPool,
      state: params.state,
      sharePositionCost,
    });
    dividendsBalance = consolidated.dividendsBalance;
    sharePositionCost = consolidated.sharePositionCost;
  }

  return {
    sharePositionCost,
    dividendsBalance,
  };
}

/**
 * Replays completed fund transactions to derive cost basis and remaining dividends.
 * Withdrawals reduce dividend cash first, then cost basis (never below zero).
 */
export function computeFundLedgerBalances(
  rows: LedgerTxRow[],
  options?: ReplayShareAllocationOptions
): FundLedgerBalances {
  const sorted = [...rows].sort((a, b) => ledgerSortKey(a).localeCompare(ledgerSortKey(b)));

  let costBasis = 0;
  let dividendsBalance = 0;

  for (const row of sorted) {
    const type = normalizeFundTxType(row.type);
    const amount = Math.abs(Number(row.amount ?? 0));
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    if (type === "deposit" || type === "adjustment") {
      costBasis = sanitizeMoney(costBasis + amount);
      continue;
    }

    if (type === "dividend") {
      const payoutPrice = resolveDividendPayoutSharePrice({
        amount,
        dividendSharePrice: row.dividend_share_price,
        reinvestedShares: row.reinvested_shares,
        effectiveDate: row.effective_date ?? row.created_at,
        historyRows: options?.sharePriceHistory,
        fallbackSharePrice: options?.fallbackSharePrice ?? null,
      });
      dividendsBalance = sanitizeMoney(dividendsBalance + amount);
      const priceForPool = payoutPrice ?? options?.fallbackSharePrice ?? null;
      if (priceForPool != null && priceForPool > 0) {
        const conversion = convertDividendCashToShares(dividendsBalance, priceForPool);
        dividendsBalance = sanitizeMoney(conversion.leftoverCash);
      }
      continue;
    }

    if (type === "withdrawal") {
      let remaining = amount;
      const fromDividends = Math.min(remaining, dividendsBalance);
      dividendsBalance = sanitizeMoney(dividendsBalance - fromDividends);
      remaining = Number((remaining - fromDividends).toFixed(2));
      costBasis = sanitizeMoney(costBasis - remaining);
    }
  }

  return {
    costBasis,
    dividendsBalance,
  };
}

/**
 * Rebuilds holdings from transactions for display and validation.
 * Dividends convert to shares at the payout share price (up to 2 decimal places); leftover stays as cash.
 */
export function replayShareAllocationFromTransactions(
  rows: LedgerTxRow[],
  sharePrice: number | null,
  options?: ReplayShareAllocationOptions
): ReplayedShareAllocation | null {
  if (sharePrice == null || sharePrice <= 0) {
    return null;
  }

  const sorted = [...rows].sort((a, b) => ledgerSortKey(a).localeCompare(ledgerSortKey(b)));
  let state = { units: 0, currentValue: 0 };
  let sharePositionCost = 0;
  let dividendsBalance = 0;

  for (const row of sorted) {
    const type = normalizeFundTxType(row.type);
    const amount = Math.abs(Number(row.amount ?? 0));
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }

    if (type === "deposit" || type === "adjustment") {
      const shareDelta =
        parsePurchaseShares(row.shares) ??
        inferPurchaseSharesFromLedgerAmount(amount, sharePrice);
      if (shareDelta != null && shareDelta > 0) {
        state.units += shareDelta;
        sharePositionCost = sanitizeMoney(sharePositionCost + amount);
      }
      state.currentValue = sanitizeMoney(state.currentValue + amount);
      continue;
    }

    if (type === "dividend") {
      const applied = applyDividendReinvestmentToState({
        amount,
        row,
        sharePrice,
        sharePriceHistory: options?.sharePriceHistory,
        fallbackSharePrice: options?.fallbackSharePrice ?? sharePrice,
        state,
        sharePositionCost,
        dividendsBalance,
      });
      sharePositionCost = applied.sharePositionCost;
      dividendsBalance = applied.dividendsBalance;
      continue;
    }

    if (type === "withdrawal") {
      let remaining = amount;
      const fromDividends = Math.min(remaining, dividendsBalance);
      dividendsBalance = sanitizeMoney(dividendsBalance - fromDividends);
      remaining = Number((remaining - fromDividends).toFixed(2));
      if (remaining <= 0) {
        state.currentValue = sanitizeMoney(Math.max(0, state.currentValue - amount));
        continue;
      }

      const unitsBefore = state.units;
      state = applyReplayShareWithdrawal(state, row, remaining, amount, sharePrice);
      if (unitsBefore > 0) {
        if (state.units <= 0) {
          sharePositionCost = 0;
        } else {
          sharePositionCost = sanitizeMoney(sharePositionCost * (state.units / unitsBefore));
        }
      }
      continue;
    }

    if (type === "gain" || type === "loss" || type === "fee") {
      if (!isSystemGeneratedGainLossNote(row.note)) {
        // Prefer stored conversion shares so Cap/inventory stay aligned with /admin/balances.
        const convertedShares = parseStoredPurchaseShares(row.reinvested_shares);
        if (convertedShares != null && convertedShares > 0) {
          const unitsBefore = state.units;
          const signedShares = type === "gain" ? convertedShares : -convertedShares;
          const nextUnits = roundPurchaseShares(Math.max(0, state.units + signedShares));
          const signedAmount = type === "gain" ? amount : -amount;
          state.currentValue = sanitizeMoney(Math.max(0, state.currentValue + signedAmount));
          state.units = nextUnits;
          if (type === "gain") {
            sharePositionCost = sanitizeMoney(sharePositionCost + amount);
          } else if (unitsBefore > 0) {
            if (nextUnits <= 0) {
              sharePositionCost = 0;
            } else {
              sharePositionCost = sanitizeMoney(sharePositionCost * (nextUnits / unitsBefore));
            }
          }
          continue;
        }
      }

      const signed = type === "gain" ? amount : -amount;
      const unitsBefore = state.units;
      const marketValue = Number((state.units * sharePrice).toFixed(2));
      state.currentValue = sanitizeMoney(Math.max(state.currentValue, marketValue));
      state.currentValue = sanitizeMoney(Math.max(0, state.currentValue + signed));
      if (!isSystemGeneratedGainLossNote(row.note)) {
        state.units = sharesFromPortfolioValue(state.currentValue, sharePrice);
        if (unitsBefore > 0 && state.units !== unitsBefore) {
          sharePositionCost = sanitizeMoney(sharePositionCost * (state.units / unitsBefore));
        }
      }
      continue;
    }
  }

  const units = Math.max(0, roundPurchaseShares(state.units));
  const finalShareCost = units > 0 ? sanitizeMoney(sharePositionCost) : 0;

  return {
    units,
    currentValue: sanitizeMoney(state.currentValue),
    sharePositionCost: finalShareCost,
    averageShareCost: averageShareCostFromPosition(units, finalShareCost),
  };
}

export function groupFundTransactionsByFundId<T extends LedgerTxRow>(
  rows: T[]
): Map<number, T[]> {
  const byFund = new Map<number, T[]>();
  for (const row of rows) {
    const fundId = Number(row.fund_id);
    if (!Number.isFinite(fundId)) {
      continue;
    }
    const list = byFund.get(fundId) ?? [];
    list.push(row);
    byFund.set(fundId, list);
  }
  return byFund;
}
