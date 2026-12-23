import {
  computeFundLedgerBalances,
  replayShareAllocationFromTransactions,
} from "../utils/fundLedgerBalances";
import {
  computeWithdrawableBalance,
  computeWithdrawableShares,
} from "../utils/fundWithdrawableBalance";
import { roundPurchaseShares } from "../utils/fundShares";
import { listFundSharePriceHistory } from "./fundSharePriceHistory";

const FUND_REQUEST_TABLE = "fund_cashflow_requests";

export interface WithdrawableShareCapacity {
  availableUnits: number;
  storedCurrentValue: number;
  dividendsTotal: number;
  maxWithdrawableShares: number;
  maxWithdrawableBalance: number;
  usesSharePricing: boolean;
}

export async function loadWithdrawableShareCapacity(
  db: {
    from: (table: string) => {
      select: (columns: string) => {
        eq: (column: string, value: unknown) => {
          eq: (column: string, value: unknown) => unknown;
        };
      };
    };
  },
  params: { userId: number; fundId: number; sharePrice: number | null }
): Promise<WithdrawableShareCapacity | null> {
  const allocationResult = await (db as any)
    .from("allocations")
    .select("current_value,units")
    .eq("user_id", params.userId)
    .eq("fund_id", params.fundId)
    .limit(1)
    .maybeSingle();

  if (allocationResult.error) {
    return null;
  }

  const sharePriceHistory = await listFundSharePriceHistory(db as any, params.fundId, 200);
  const replayOptions = {
    sharePriceHistory: sharePriceHistory.map((row) => ({
      effective_date: row.effectiveDate,
      share_price: row.sharePrice,
    })),
    fallbackSharePrice: params.sharePrice,
  };

  const fundTxResult = await (db as any)
    .from("fund_transactions")
    .select(
      "amount,type,shares,reinvested_shares,dividend_share_price,effective_date,created_at,status"
    )
    .eq("user_id", params.userId)
    .eq("fund_id", params.fundId);

  if (fundTxResult.error) {
    return null;
  }

  const fundTxRows = fundTxResult.data || [];
  const ledger = computeFundLedgerBalances(fundTxRows, replayOptions);
  const replayed = replayShareAllocationFromTransactions(
    fundTxRows,
    params.sharePrice,
    replayOptions
  );

  const storedCurrentValue = replayed?.currentValue ?? Number(allocationResult.data?.current_value ?? 0);
  const availableUnits = replayed?.units ?? Number(allocationResult.data?.units ?? 0);
  const dividendsTotal = ledger.dividendsBalance;
  const usesSharePricing = params.sharePrice != null;

  const withdrawableShares = computeWithdrawableShares({
    units: availableUnits,
    dividendsTotal,
    sharePrice: params.sharePrice,
    usesSharePricing,
  });

  const withdrawableBalance = computeWithdrawableBalance({
    currentValue: storedCurrentValue,
    dividendsTotal,
    units: availableUnits,
    sharePrice: params.sharePrice,
    usesSharePricing,
  });

  return {
    availableUnits,
    storedCurrentValue,
    dividendsTotal,
    maxWithdrawableShares: withdrawableShares.maxWithdrawableShares,
    maxWithdrawableBalance: withdrawableBalance.total,
    usesSharePricing,
  };
}

export async function sumPendingWithdrawalHolds(
  db: {
    from: (table: string) => {
      select: (columns: string) => {
        eq: (column: string, value: unknown) => {
          eq: (column: string, value: unknown) => unknown;
        };
      };
    };
  },
  params: {
    userId: number;
    fundId: number;
    sharePrice: number | null;
    excludeRequestId?: string;
  }
): Promise<{ pendingShares: number; pendingAmount: number }> {
  const pendingWithdrawals = await (db as any)
    .from(FUND_REQUEST_TABLE)
    .select("id,amount,shares,status,request_type")
    .eq("user_id", params.userId)
    .eq("fund_id", params.fundId)
    .eq("request_type", "withdrawal");

  if (pendingWithdrawals.error) {
    return { pendingShares: 0, pendingAmount: 0 };
  }

  let pendingShares = 0;
  let pendingAmount = 0;
  const excludeId = params.excludeRequestId?.trim() ?? "";

  for (const row of pendingWithdrawals.data || []) {
    if (excludeId && String(row?.id ?? "") === excludeId) {
      continue;
    }
    const rowStatus = String(row?.status ?? "").trim().toLowerCase();
    if (rowStatus !== "pending") {
      continue;
    }

    const sharesNum = Number(row?.shares ?? 0);
    const amt = Number(row?.amount ?? 0);
    if (Number.isFinite(sharesNum) && sharesNum > 0) {
      pendingShares = roundPurchaseShares(pendingShares + sharesNum);
    } else if (
      params.sharePrice != null &&
      params.sharePrice > 0 &&
      Number.isFinite(amt) &&
      amt > 0
    ) {
      pendingShares = roundPurchaseShares(pendingShares + amt / params.sharePrice);
    }
    if (Number.isFinite(amt) && amt > 0) {
      pendingAmount += amt;
    }
  }

  return { pendingShares, pendingAmount };
}
