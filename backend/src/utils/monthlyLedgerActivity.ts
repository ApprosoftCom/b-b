export interface MonthlyLedgerTypeTotal {
  type: string;
  signedTotal: string;
}

export interface MonthlyLedgerActivityRow {
  month: string;
  netChange: string;
  byType: MonthlyLedgerTypeTotal[];
}

interface LedgerRowLike {
  type?: unknown;
  amount?: unknown;
  status?: unknown;
  effectiveDate?: unknown;
  createdAt?: unknown;
}

const INFLOW_TYPES = new Set([
  "deposit",
  "add_funds",
  "purchase_shares",
  "transfer_in",
  "interest",
  "loan_disbursement",
  "gain",
  "adjustment",
  "dividend",
]);

const OUTFLOW_TYPES = new Set([
  "withdrawal",
  "transfer_out",
  "fee",
  "loan_payment",
  "loss",
]);

/** Admin /admin/balances share adjustments — excluded from Monthly Performance. */
const EXCLUDED_PERFORMANCE_TYPES = new Set(["gain", "loss", "fee", "adjustment"]);

const TYPE_SORT_ORDER: Record<string, number> = {
  deposit: 10,
  add_funds: 10,
  purchase_shares: 10,
  withdrawal: 20,
  dividend: 30,
  gain: 40,
  loss: 50,
  fee: 60,
  adjustment: 70,
  transfer_in: 80,
  transfer_out: 90,
  interest: 100,
  loan_disbursement: 110,
  loan_payment: 120,
};

function normalizeType(type: unknown): string {
  return String(type ?? "").trim().toLowerCase();
}

function canonicalLedgerType(type: unknown): string {
  const normalized = normalizeType(type);
  if (normalized === "add_funds" || normalized === "purchase_shares") {
    return "deposit";
  }
  return normalized;
}

function isCountableStatus(status: unknown): boolean {
  const normalized = normalizeType(status);
  return normalized === "completed" || normalized === "approved";
}

function monthKey(isoDate: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    return "Unknown";
  }
  return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, "0")}`;
}

function txDateIso(row: LedgerRowLike): string {
  const raw = row.effectiveDate ?? row.createdAt ?? "";
  return String(raw).slice(0, 10);
}

export function signedLedgerAmount(type: unknown, amount: number): number {
  const normalized = canonicalLedgerType(type);
  const abs = Math.abs(amount);
  if (!Number.isFinite(abs) || abs === 0) {
    return 0;
  }
  if (OUTFLOW_TYPES.has(normalized)) {
    return -abs;
  }
  if (INFLOW_TYPES.has(normalized)) {
    return abs;
  }
  return abs;
}

function typeSortRank(type: string): number {
  return TYPE_SORT_ORDER[type] ?? 999;
}

export function buildMonthlyLedgerActivity(rows: LedgerRowLike[]): MonthlyLedgerActivityRow[] {
  const byMonth = new Map<string, Map<string, number>>();

  for (const row of rows) {
    if (!isCountableStatus(row.status)) {
      continue;
    }

    const amount = Number(row.amount ?? 0);
    if (!Number.isFinite(amount) || amount === 0) {
      continue;
    }

    const key = monthKey(txDateIso(row));
    if (key === "Unknown") {
      continue;
    }

    const type = canonicalLedgerType(row.type);
    // Gain/Loss/Fee/Adjustment from /admin/balances are share/inventory adjustments,
    // not operating cash activity for Monthly Performance.
    if (EXCLUDED_PERFORMANCE_TYPES.has(type)) {
      continue;
    }
    const signed = signedLedgerAmount(type, amount);
    const monthTypes = byMonth.get(key) ?? new Map<string, number>();
    monthTypes.set(type, Number(((monthTypes.get(type) ?? 0) + signed).toFixed(2)));
    byMonth.set(key, monthTypes);
  }

  return Array.from(byMonth.entries())
    .map(([month, typeTotals]) => {
      const byType = Array.from(typeTotals.entries())
        .map(([type, signedTotal]) => ({
          type,
          signedTotal: signedTotal.toFixed(2),
        }))
        .sort((a, b) => {
          const rankDiff = typeSortRank(a.type) - typeSortRank(b.type);
          if (rankDiff !== 0) return rankDiff;
          return a.type.localeCompare(b.type);
        });

      const netChange = byType.reduce((sum, entry) => sum + Number(entry.signedTotal), 0);

      return {
        month,
        netChange: netChange.toFixed(2),
        byType,
      };
    })
    .sort((a, b) => b.month.localeCompare(a.month));
}
