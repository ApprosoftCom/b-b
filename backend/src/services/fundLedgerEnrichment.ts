import {
  inferPurchaseSharesFromAmount,
  parsePurchaseShares,
  parseSharePrice,
  parseWholeShares,
  formatSharesForStorage,
  roundPurchaseShares,
} from "../utils/fundShares";
import {
  sharePriceAsOf,
  type SharePriceHistoryPoint,
} from "../utils/fundDividendReinvestment";

export type { SharePriceHistoryPoint };

export type FundRequestShareResolution = {
  shares: string | null;
  purchaseSharePrice: string | null;
};

/** Share price locked at request time, or from price history on the request date (never today's price). */
export function resolvePurchaseSharePriceAtDate(
  storedRequestSharePrice: unknown,
  asOfDateIso: string,
  historyRows: SharePriceHistoryPoint[]
): number | null {
  const stored = parseSharePrice(storedRequestSharePrice);
  if (stored != null) {
    return stored;
  }
  const asOf = String(asOfDateIso ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    return null;
  }
  return sharePriceAsOf(historyRows, asOf, null);
}

/** Resolves display shares and per-share purchase price for a fund cashflow request row. */
export function resolveFundRequestShares(params: {
  row: {
    shares?: unknown;
    amount?: unknown;
    share_price?: unknown;
    created_at?: unknown;
  };
  historyRows: SharePriceHistoryPoint[];
}): FundRequestShareResolution {
  const amount = Number(params.row.amount ?? 0);
  const asOf = String(params.row.created_at ?? "");
  const purchasePrice = resolvePurchaseSharePriceAtDate(
    params.row.share_price,
    asOf,
    params.historyRows
  );
  const explicit = parsePurchaseShares(params.row.shares) ?? parseWholeShares(params.row.shares);
  if (explicit != null && explicit > 0) {
    if (purchasePrice != null && Number.isFinite(amount) && amount > 0) {
      const expectedAtPurchasePrice = inferPurchaseSharesFromAmount(amount, purchasePrice);
      if (
        expectedAtPurchasePrice != null &&
        Math.abs(expectedAtPurchasePrice - explicit) > 0.001
      ) {
        return {
          shares: formatSharesForStorage(expectedAtPurchasePrice),
          purchaseSharePrice: String(purchasePrice.toFixed(4)),
        };
      }
    }
    const storedPrice = parseSharePrice(params.row.share_price);
    const purchaseSharePrice =
      storedPrice ??
      purchasePrice ??
      (Number.isFinite(amount) && amount > 0 ? Number((amount / explicit).toFixed(4)) : null);
    return {
      shares: formatSharesForStorage(explicit),
      purchaseSharePrice:
        purchaseSharePrice == null ? null : String(purchaseSharePrice.toFixed(4)),
    };
  }

  if (purchasePrice != null && Number.isFinite(amount) && amount > 0) {
    const inferred = inferPurchaseSharesFromAmount(amount, purchasePrice);
    if (inferred != null) {
      return {
        shares: formatSharesForStorage(inferred),
        purchaseSharePrice: String(purchasePrice.toFixed(4)),
      };
    }
  }

  return {
    shares: null,
    purchaseSharePrice: purchasePrice == null ? null : String(purchasePrice.toFixed(4)),
  };
}

export type FundMeta = { fundName: string; fundType: string; sharePrice: number | null };

export type LedgerShareFields = {
  shares: string | null;
  currentSharePrice: string | null;
  purchasedSharePrice: string | null;
};

export function normalizeLedgerType(type: unknown): string {
  return String(type ?? "").trim().toLowerCase();
}

export function normalizeLedgerNote(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function isApprovedFundRequestNote(value: unknown): boolean {
  const note = normalizeLedgerNote(value);
  return note.startsWith("approved fund ") && note.endsWith(" request");
}

export function isSharePurchaseType(type: unknown): boolean {
  const normalized = normalizeLedgerType(type);
  return normalized === "deposit" || normalized === "adjustment";
}

export function isShareWithdrawalType(type: unknown): boolean {
  return normalizeLedgerType(type) === "withdrawal";
}

export function normalizeLedgerAmount(amount: unknown): string {
  const amountNum = Number(amount ?? 0);
  return Number.isFinite(amountNum) ? amountNum.toFixed(2) : String(amount ?? "0");
}

export function requestSharesLookupKey(fundId: number, amount: string, dateIso: string): string {
  return `${fundId}|${normalizeLedgerAmount(amount)}|${dateIso.slice(0, 10)}`;
}

export function requestSharesFundAmountKey(fundId: number, amount: string, userId?: number): string {
  const base = `${fundId}|${normalizeLedgerAmount(amount)}`;
  return userId != null && Number.isFinite(userId) ? `${userId}|${base}` : base;
}

export function requestSharesLookupKeyForUser(
  userId: number,
  fundId: number,
  amount: string,
  dateIso: string
): string {
  return `${userId}|${requestSharesLookupKey(fundId, amount, dateIso)}`;
}

export function ledgerDedupeKey(row: {
  fundId: number;
  amount: string;
  note: string | null;
  effectiveDate: string | null;
  createdAt: string | null;
}): string {
  return [
    Number(row.fundId),
    normalizeLedgerAmount(row.amount),
    String(row.effectiveDate ?? row.createdAt ?? "").slice(0, 10),
    normalizeLedgerNote(row.note),
  ].join("|");
}

export type RequestShareLookups = {
  byKey: Map<string, number>;
  byFundAmount: Map<string, number>;
  priceByKey: Map<string, number>;
  priceByFundAmount: Map<string, number>;
};

export function buildRequestSharesLookups(
  rows: Array<{
    user_id?: unknown;
    fund_id?: unknown;
    amount?: unknown;
    shares?: unknown;
    share_price?: unknown;
    status?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
  }>,
  sharePriceHistoryByFund?: Map<number, SharePriceHistoryPoint[]>
): RequestShareLookups {
  const byKey = new Map<string, number>();
  const byFundAmount = new Map<string, number>();
  const priceByKey = new Map<string, number>();
  const priceByFundAmount = new Map<string, number>();

  for (const row of rows) {
    const status = String(row.status ?? "").trim().toLowerCase();
    if (status !== "approved") continue;
    const userIdNum = Number(row.user_id);
    const fundIdNum = Number(row.fund_id);
    if (!Number.isFinite(fundIdNum)) continue;

    const historyRows = sharePriceHistoryByFund?.get(fundIdNum) ?? [];
    const resolved = resolveFundRequestShares({ row, historyRows });
    const shares = resolved.shares == null ? null : Number(resolved.shares);
    if (shares == null || !Number.isFinite(shares) || shares <= 0) continue;

    const amountKey = String(row.amount ?? "0");
    const dateIso = String(row.updated_at ?? row.created_at ?? "");
    const purchasePrice =
      resolved.purchaseSharePrice == null ? null : Number(resolved.purchaseSharePrice);

    if (Number.isFinite(userIdNum)) {
      byKey.set(requestSharesLookupKeyForUser(userIdNum, fundIdNum, amountKey, dateIso), shares);
      byFundAmount.set(requestSharesFundAmountKey(fundIdNum, amountKey, userIdNum), shares);
      if (purchasePrice != null && Number.isFinite(purchasePrice) && purchasePrice > 0) {
        priceByKey.set(requestSharesLookupKeyForUser(userIdNum, fundIdNum, amountKey, dateIso), purchasePrice);
        priceByFundAmount.set(requestSharesFundAmountKey(fundIdNum, amountKey, userIdNum), purchasePrice);
      }
    } else {
      byKey.set(requestSharesLookupKey(fundIdNum, amountKey, dateIso), shares);
      byFundAmount.set(requestSharesFundAmountKey(fundIdNum, amountKey), shares);
      if (purchasePrice != null && Number.isFinite(purchasePrice) && purchasePrice > 0) {
        priceByKey.set(requestSharesLookupKey(fundIdNum, amountKey, dateIso), purchasePrice);
        priceByFundAmount.set(requestSharesFundAmountKey(fundIdNum, amountKey), purchasePrice);
      }
    }
  }

  return { byKey, byFundAmount, priceByKey, priceByFundAmount };
}

export function resolveRequestShares(
  fundIdNum: number,
  amount: string,
  dateIso: string,
  lookups: Pick<RequestShareLookups, "byKey" | "byFundAmount">,
  userId?: number
): number | null {
  if (userId != null && Number.isFinite(userId)) {
    return (
      lookups.byKey.get(requestSharesLookupKeyForUser(userId, fundIdNum, amount, dateIso)) ??
      lookups.byFundAmount.get(requestSharesFundAmountKey(fundIdNum, amount, userId)) ??
      null
    );
  }
  return (
    lookups.byKey.get(requestSharesLookupKey(fundIdNum, amount, dateIso)) ??
    lookups.byFundAmount.get(requestSharesFundAmountKey(fundIdNum, amount)) ??
    null
  );
}

export function resolveRequestPurchasePrice(
  fundIdNum: number,
  amount: string,
  dateIso: string,
  lookups: Pick<RequestShareLookups, "priceByKey" | "priceByFundAmount">,
  userId?: number
): number | null {
  if (userId != null && Number.isFinite(userId)) {
    return (
      lookups.priceByKey.get(requestSharesLookupKeyForUser(userId, fundIdNum, amount, dateIso)) ??
      lookups.priceByFundAmount.get(requestSharesFundAmountKey(fundIdNum, amount, userId)) ??
      null
    );
  }
  return (
    lookups.priceByKey.get(requestSharesLookupKey(fundIdNum, amount, dateIso)) ??
    lookups.priceByFundAmount.get(requestSharesFundAmountKey(fundIdNum, amount)) ??
    null
  );
}

/** Share count when amount matches shares × price (within $0.01), up to two decimal places. */
export function inferWholeSharesFromAmount(amount: string, sharePrice: number | null): number | null {
  if (sharePrice == null || sharePrice <= 0) {
    return null;
  }
  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return null;
  }
  return inferPurchaseSharesFromAmount(amountNum, sharePrice);
}

export type LedgerShareResolution = {
  shares: number | null;
  purchaseSharePrice: number | null;
};

export function resolveLedgerShareResolution(
  sharesRaw: unknown,
  type: unknown,
  fundIdNum: number,
  amount: string,
  dateIso: string,
  lookups: RequestShareLookups,
  historyRows: SharePriceHistoryPoint[],
  userId?: number
): LedgerShareResolution {
  const amountNum = Number(amount);
  const requestShares = resolveRequestShares(fundIdNum, amount, dateIso, lookups, userId);
  const requestPurchasePrice = resolveRequestPurchasePrice(
    fundIdNum,
    amount,
    dateIso,
    lookups,
    userId
  );
  const purchasePriceAtDate =
    requestPurchasePrice ?? resolvePurchaseSharePriceAtDate(null, dateIso, historyRows);

  if (isShareWithdrawalType(type)) {
    let shares =
      parsePurchaseShares(sharesRaw) ??
      parseWholeShares(sharesRaw) ??
      (requestShares != null ? roundPurchaseShares(requestShares) : null);
    let purchaseSharePrice = requestPurchasePrice ?? null;

    if (shares == null) {
      const executionPrice = requestPurchasePrice ?? purchasePriceAtDate;
      if (executionPrice != null && Number.isFinite(amountNum) && amountNum > 0) {
        shares = inferPurchaseSharesFromAmount(amountNum, executionPrice);
        if (purchaseSharePrice == null) {
          purchaseSharePrice = executionPrice;
        }
      }
    }

    if (
      purchaseSharePrice == null &&
      shares != null &&
      Number.isFinite(amountNum) &&
      amountNum > 0 &&
      shares > 0
    ) {
      purchaseSharePrice = Number((amountNum / shares).toFixed(4));
    }

    return { shares, purchaseSharePrice };
  }

  const explicit = parsePurchaseShares(sharesRaw) ?? parseWholeShares(sharesRaw);
  if (explicit != null && explicit > 0) {
    if (purchasePriceAtDate != null && Number.isFinite(amountNum) && amountNum > 0) {
      const expectedAtPurchasePrice = inferPurchaseSharesFromAmount(amountNum, purchasePriceAtDate);
      if (
        expectedAtPurchasePrice != null &&
        Math.abs(expectedAtPurchasePrice - explicit) > 0.001
      ) {
        return { shares: expectedAtPurchasePrice, purchaseSharePrice: purchasePriceAtDate };
      }
    }
    const purchaseSharePrice =
      requestPurchasePrice ??
      purchasePriceAtDate ??
      (Number.isFinite(amountNum) && amountNum > 0 ? Number((amountNum / explicit).toFixed(4)) : null);
    return { shares: explicit, purchaseSharePrice };
  }

  if (requestShares != null && requestShares > 0) {
    const purchaseSharePrice =
      requestPurchasePrice ??
      purchasePriceAtDate ??
      (Number.isFinite(amountNum) && amountNum > 0
        ? Number((amountNum / requestShares).toFixed(4))
        : null);
    return { shares: requestShares, purchaseSharePrice };
  }

  if (purchasePriceAtDate != null && Number.isFinite(amountNum) && amountNum > 0) {
    const inferred = inferPurchaseSharesFromAmount(amountNum, purchasePriceAtDate);
    if (inferred != null) {
      return { shares: inferred, purchaseSharePrice: purchasePriceAtDate };
    }
  }

  return { shares: null, purchaseSharePrice: purchasePriceAtDate };
}

export function resolveLedgerWholeShares(
  sharesRaw: unknown,
  fundIdNum: number,
  amount: string,
  dateIso: string,
  lookups: RequestShareLookups,
  historyRows: SharePriceHistoryPoint[],
  userId?: number,
  type?: unknown
): number | null {
  return resolveLedgerShareResolution(
    sharesRaw,
    type ?? "deposit",
    fundIdNum,
    amount,
    dateIso,
    lookups,
    historyRows,
    userId
  ).shares;
}

export function attachShareFields(
  type: unknown,
  note: unknown,
  amount: string,
  fundMeta: FundMeta | undefined,
  sharesRaw: unknown,
  options?: { purchaseSharePrice?: number | null }
): LedgerShareFields {
  const empty: LedgerShareFields = {
    shares: null,
    currentSharePrice: null,
    purchasedSharePrice: null,
  };

  // Share fields apply to share-based ledger rows: purchases (deposit/adjustment),
  // approved fund-cashflow rows (matching the "Approved fund … request" note), and
  // withdrawals (so pending/approved/rejected withdrawal rows show share count and
  // the per-share price at which the withdrawal was/will be executed).
  const shareRelated =
    isSharePurchaseType(type) || isShareWithdrawalType(type) || isApprovedFundRequestNote(note);
  if (!shareRelated) {
    return empty;
  }

  const shareCount =
    isShareWithdrawalType(type)
      ? parsePurchaseShares(sharesRaw) ?? parseWholeShares(sharesRaw)
      : parsePurchaseShares(sharesRaw) ?? parseWholeShares(sharesRaw);
  if (shareCount == null || shareCount <= 0) {
    return empty;
  }

  const amountNum = Number(amount ?? 0);
  const currentPrice = fundMeta?.sharePrice ?? null;
  const executedPrice =
    options?.purchaseSharePrice != null && Number.isFinite(options.purchaseSharePrice)
      ? options.purchaseSharePrice
      : Number.isFinite(amountNum) && amountNum > 0
        ? Number((amountNum / shareCount).toFixed(4))
        : null;
  const hideCurrentPrice = isSharePurchaseType(type) || isApprovedFundRequestNote(note);

  return {
    shares: formatSharesForStorage(shareCount),
    currentSharePrice:
      hideCurrentPrice || currentPrice == null ? null : String(currentPrice.toFixed(4)),
    purchasedSharePrice: executedPrice == null ? null : String(executedPrice),
  };
}

export function resolveAndAttachShareFields(
  type: unknown,
  note: unknown,
  amount: string,
  fundMeta: FundMeta | undefined,
  sharesRaw: unknown,
  params: {
    fundIdNum: number;
    dateIso: string;
    lookups: RequestShareLookups;
    historyRows: SharePriceHistoryPoint[];
    userId?: number;
  }
): LedgerShareFields {
  const resolution = resolveLedgerShareResolution(
    sharesRaw,
    type,
    params.fundIdNum,
    amount,
    params.dateIso,
    params.lookups,
    params.historyRows,
    params.userId
  );
  return attachShareFields(type, note, amount, fundMeta, resolution.shares, {
    purchaseSharePrice: resolution.purchaseSharePrice,
  });
}

export function dedupeApprovedFundRequestAccountRows<
  T extends {
    fundId: number;
    amount: string;
    note: string | null;
    effectiveDate: string | null;
    createdAt: string | null;
  },
>(accountRows: T[], fundRows: Array<{ fundId: number; amount: string; note: string | null; effectiveDate: string | null; createdAt: string | null }>): T[] {
  const duplicateKeys = new Set<string>();
  for (const row of fundRows) {
    if (!isApprovedFundRequestNote(row.note)) continue;
    duplicateKeys.add(ledgerDedupeKey(row));
  }

  return accountRows.filter((row) => {
    if (!isApprovedFundRequestNote(row.note)) return true;
    return !duplicateKeys.has(ledgerDedupeKey(row));
  });
}

export function buildWireReferenceLookup(
  rows: Array<{
    user_id?: unknown;
    fund_id?: unknown;
    amount?: unknown;
    request_type?: unknown;
    status?: unknown;
    wire_reference?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
  }>
): Map<string, string> {
  const lookup = new Map<string, string>();

  for (const row of rows) {
    const wire = String(row.wire_reference ?? "").trim();
    if (wire === "") continue;

    const status = String(row.status ?? "").trim().toLowerCase();
    if (status === "rejected") continue;

    const userId = Number(row.user_id);
    const fundId = Number(row.fund_id);
    if (!Number.isFinite(userId) || !Number.isFinite(fundId) || fundId <= 0) continue;

    const amount = String(row.amount ?? "0");
    const normalizedAmount = normalizeLedgerAmount(amount);
    const requestType = String(row.request_type ?? "").trim().toLowerCase();
    const ledgerType =
      requestType === "add_funds" ? "deposit" : requestType === "withdrawal" ? "withdrawal" : requestType;
    const dateIso = txDateIso({
      effective_date: row.updated_at ?? row.created_at,
      created_at: row.created_at,
    });

    const keys = [
      `${userId}|${fundId}|${normalizedAmount}|${ledgerType}`,
      `${userId}|${fundId}|${normalizedAmount}|${ledgerType}|${dateIso}`,
      requestSharesLookupKeyForUser(userId, fundId, amount, dateIso),
      requestSharesFundAmountKey(fundId, amount, userId),
    ];

    for (const key of keys) {
      lookup.set(key, wire);
    }
  }

  return lookup;
}

export function resolveWireReferenceForLedgerRow(
  row: {
    fundId: number;
    amount: string;
    type: string;
    effectiveDate: string | null;
    createdAt: string | null;
    wireReference?: string | null;
  },
  userId: number,
  lookup: Map<string, string>
): string | null {
  const existing = String(row.wireReference ?? "").trim();
  if (existing !== "") return existing;

  const normalizedAmount = normalizeLedgerAmount(row.amount);
  const ledgerType = normalizeLedgerType(row.type);
  const dateIso = String(row.effectiveDate ?? row.createdAt ?? "").slice(0, 10);
  const amount = String(row.amount ?? "0");

  const candidates = [
    `${userId}|${row.fundId}|${normalizedAmount}|${ledgerType}`,
    `${userId}|${row.fundId}|${normalizedAmount}|${ledgerType}|${dateIso}`,
    requestSharesLookupKeyForUser(userId, row.fundId, amount, dateIso),
    requestSharesFundAmountKey(row.fundId, amount, userId),
  ];

  for (const key of candidates) {
    const wire = lookup.get(key);
    if (wire != null && wire.trim() !== "") {
      return wire;
    }
  }

  return null;
}

export function attachWireReferenceToLedgerRow<
  T extends {
    fundId: number;
    amount: string;
    type: string;
    effectiveDate: string | null;
    createdAt: string | null;
    wireReference?: string | null;
  },
>(row: T, userId: number, lookup: Map<string, string>): T {
  const wire = resolveWireReferenceForLedgerRow(row, userId, lookup);
  if (wire == null) return row;
  return { ...row, wireReference: wire };
}

export function ledgerRowMatchesApprovedCashflowRequest(
  row: {
    fundId: number;
    amount: string;
    type: string;
    status: string;
  },
  request: {
    fund_id?: unknown;
    amount?: unknown;
    request_type?: unknown;
  }
): boolean {
  const fundId = Number(request.fund_id);
  if (!Number.isFinite(fundId) || row.fundId !== fundId) return false;
  if (normalizeLedgerAmount(row.amount) !== normalizeLedgerAmount(String(request.amount ?? "0"))) return false;

  const requestType = String(request.request_type ?? "").trim().toLowerCase();
  const ledgerType =
    requestType === "add_funds" ? "deposit" : requestType === "withdrawal" ? "withdrawal" : requestType;
  if (normalizeLedgerType(row.type) !== ledgerType) return false;

  const rowStatus = normalizeLedgerType(row.status);
  return rowStatus === "completed" || rowStatus === "approved";
}

export function loadFundMetaById(
  fundRows: Array<{ id?: unknown; name?: unknown; type?: unknown; share_price?: unknown }>
): Map<number, FundMeta> {
  return new Map(
    fundRows.map((row) => [
      Number(row.id),
      {
        fundName: String(row.name ?? ""),
        fundType: String(row.type ?? ""),
        sharePrice: parseSharePrice(row.share_price),
      },
    ])
  );
}

export function txDateIso(row: { effective_date?: unknown; created_at?: unknown }): string {
  const raw = row.effective_date ?? row.created_at ?? "";
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return parsed.toISOString().slice(0, 10);
}
