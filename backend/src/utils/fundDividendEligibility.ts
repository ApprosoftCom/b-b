import type { Pool } from "pg";
import { replayShareAllocationFromTransactions, type LedgerTxRow } from "./fundLedgerBalances";
import { sharePriceAsOf } from "./fundDividendReinvestment";
import { parseSharePrice, roundPurchaseShares } from "./fundShares";

export interface DividendEligibleHolder {
  allocationId: number;
  userId: number;
  currentValue: number;
  eligibleShares: number;
}

function normalizeToDateParam(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return null;
  }
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return raw;
}

/** Admin dividend per share must be a positive whole number (no fractional cents). */
export function parseWholeDividendPerShare(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  const whole = Math.trunc(num);
  if (Math.abs(num - whole) > 1e-9) {
    return null;
  }
  return whole;
}

export function parseDividendToDate(value: unknown, fallbackToToday = true): string | null {
  const normalized = normalizeToDateParam(value);
  if (normalized != null) {
    return normalized;
  }
  if (!fallbackToToday) {
    return null;
  }
  return new Date().toISOString().slice(0, 10);
}

function ledgerSortKey(row: LedgerTxRow): string {
  const dateRaw = row.effective_date ?? row.created_at ?? "";
  const parsed = new Date(String(dateRaw));
  const iso = Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
  return iso;
}

function isCompletedOnOrBefore(row: LedgerTxRow, toDate: string): boolean {
  const raw = row.effective_date ?? row.created_at ?? "";
  const date = String(raw).trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return date <= toDate;
  }
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) <= toDate;
}

export async function loadDividendEligibleHolders(
  pool: Pool,
  fundId: number,
  toDate: string
): Promise<DividendEligibleHolder[]> {
  const parsedToDate = parseDividendToDate(toDate, false);
  if (parsedToDate == null) {
    throw new Error("toDate must be a valid YYYY-MM-DD date");
  }

  const [allocationsResult, txResult, fundResult, historyResult] = await Promise.all([
    pool.query<{ allocation_id: number; user_id: number; current_value: string }>(
      `
        SELECT a.id AS allocation_id, a.user_id, a.current_value::text
        FROM allocations a
        WHERE a.fund_id = $1
        ORDER BY a.user_id ASC
      `,
      [fundId]
    ),
    pool.query<LedgerTxRow & { user_id: number; status: string }>(
      `
        SELECT
          ft.user_id,
          ft.fund_id,
          ft.type,
          ft.amount,
          ft.shares,
          ft.reinvested_shares,
          ft.dividend_share_price,
          ft.status,
          ft.effective_date,
          ft.created_at
        FROM fund_transactions ft
        WHERE ft.fund_id = $1
          AND LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
      `,
      [fundId]
    ),
    pool.query<{ share_price: string | null }>(`SELECT share_price FROM funds WHERE id = $1 LIMIT 1`, [fundId]),
    pool.query<{ effective_date: string; share_price: string }>(
      `
        SELECT effective_date::text, share_price::text
        FROM fund_share_price_history
        WHERE fund_id = $1
        ORDER BY effective_date ASC
      `,
      [fundId]
    ),
  ]);

  const fundSharePrice = parseSharePrice(fundResult.rows[0]?.share_price);
  const sharePriceHistory = historyResult.rows ?? [];
  const payoutSharePrice = sharePriceAsOf(sharePriceHistory, parsedToDate, fundSharePrice);

  const txsByUser = new Map<number, LedgerTxRow[]>();
  for (const row of txResult.rows) {
    if (!isCompletedOnOrBefore(row, parsedToDate)) {
      continue;
    }
    const userId = Number(row.user_id);
    if (!Number.isFinite(userId)) {
      continue;
    }
    const list = txsByUser.get(userId) ?? [];
    list.push(row);
    txsByUser.set(userId, list);
  }

  const holders: DividendEligibleHolder[] = [];
  for (const row of allocationsResult.rows) {
    const userId = Number(row.user_id);
    const userTxs = (txsByUser.get(userId) ?? []).sort((a, b) =>
      ledgerSortKey(a).localeCompare(ledgerSortKey(b))
    );
    const replayed =
      payoutSharePrice != null
        ? replayShareAllocationFromTransactions(userTxs, payoutSharePrice, { sharePriceHistory })
        : null;
    const eligibleShares = Math.max(0, roundPurchaseShares(replayed?.units ?? 0));
    if (eligibleShares <= 0) {
      continue;
    }

    holders.push({
      allocationId: Number(row.allocation_id),
      userId,
      currentValue: Number(row.current_value ?? 0),
      eligibleShares,
    });
  }

  return holders;
}
