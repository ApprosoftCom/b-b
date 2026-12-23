import { Router } from "express";
import jwt from "jsonwebtoken";
import { getReactiveClient } from "../../reactive";
import {
  attachShareFields,
  attachWireReferenceToLedgerRow,
  buildRequestSharesLookups,
  buildWireReferenceLookup,
  dedupeApprovedFundRequestAccountRows,
  ledgerRowMatchesApprovedCashflowRequest,
  loadFundMetaById,
  resolveAndAttachShareFields,
  resolveFundRequestShares,
  txDateIso,
  type RequestShareLookups,
} from "../../services/fundLedgerEnrichment";
import { loadSharePriceHistoryByFundIds } from "../../services/fundSharePriceHistory";
import { formatDateOnlyForApi } from "../../utils/dateOnly";
import { buildMonthlyLedgerActivity } from "../../utils/monthlyLedgerActivity";
import { isCompletedLedgerStatus } from "../../services/fundShareAvailability";
import { normalizeFundTxType } from "../../utils/fundWithdrawableBalance";
type TransactionType =
  | "deposit"
  | "withdrawal"
  | "transfer_in"
  | "transfer_out"
  | "interest"
  | "fee"
  | "loan_disbursement"
  | "loan_payment";

type TransactionData = {
  transactionId: number;
  accountId: number;
  transactionType: TransactionType;
  amount: string;
  balanceAfter: string;
  note: string | null;
  referenceNumber: string | null;
  createdAt: string;
  status: string;
};

const MAX_TX_LIMIT = 100;
const VALID_TRANSACTION_TYPES: TransactionType[] = [
  "deposit",
  "withdrawal",
  "transfer_in",
  "transfer_out",
  "interest",
  "fee",
  "loan_disbursement",
  "loan_payment",
];

function mapTransactionRowToData(row: any): TransactionData {
  return {
    transactionId: Number(row.id),
    accountId: Number(row.user_id),
    transactionType: String(row.type) as TransactionType,
    amount: String(row.amount ?? "0"),
    balanceAfter: "0",
    note: row.note ?? null,
    referenceNumber: null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    status: String(row.status ?? "completed"),
  };
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

async function accountExists(accountId: number): Promise<boolean> {
  const db = getReactiveClient() as any;
  const { data, error } = await db.from("accounts").select("account_id").eq("account_id", accountId).limit(1);
  if (error) throw new Error(error.message || "Failed to check account");
  return Array.isArray(data) && data.length > 0;
}

async function getAccountInvestorId(accountId: number): Promise<number> {
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("accounts")
    .select("account_id,investor_id")
    .eq("account_id", accountId)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to load account");
  const investorId = Number(data?.investor_id);
  if (!Number.isFinite(investorId)) throw new Error(`NOT_FOUND: Account with ID ${accountId} not found`);
  return investorId;
}

async function getAccountStatus(accountId: number): Promise<string | null> {
  const db = getReactiveClient() as any;
  const { data, error } = await db.from("accounts").select("status").eq("account_id", accountId).limit(1).maybeSingle();
  if (error) throw new Error(error.message || "Failed to read account status");
  return data?.status ? String(data.status) : null;
}

async function getAccountAvailableBalance(accountId: number): Promise<string> {
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("accounts")
    .select("available_balance")
    .eq("account_id", accountId)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message || "Failed to read account balance");
  return String(data?.available_balance ?? "0.00");
}

async function findTransactionsByAccountId(params: {
  accountId: number;
  page?: number;
  limit?: number;
  type?: string;
  startDate?: string;
  endDate?: string;
}): Promise<{ transactions: TransactionData[]; total: number; page: number; limit: number }> {
  const accountId = params.accountId;
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.min(MAX_TX_LIMIT, Math.max(1, Number(params.limit ?? 10)));
  const type = params.type?.trim() ? params.type.trim() : undefined;
  const startDate = params.startDate?.trim() ? params.startDate.trim() : undefined;
  const endDate = params.endDate?.trim() ? params.endDate.trim() : undefined;

  if (!(await accountExists(accountId))) throw new Error(`NOT_FOUND: Account with ID ${accountId} not found`);
  if (type && !VALID_TRANSACTION_TYPES.includes(type as TransactionType)) throw new Error("VALIDATION: Invalid transaction type");
  if (startDate && !isValidDate(startDate)) throw new Error("VALIDATION: Invalid startDate format. Use YYYY-MM-DD");
  if (endDate && !isValidDate(endDate)) throw new Error("VALIDATION: Invalid endDate format. Use YYYY-MM-DD");
  if (startDate && endDate && startDate > endDate) throw new Error("VALIDATION: startDate cannot be after endDate");

  const userId = await getAccountInvestorId(accountId);
  const from = (page - 1) * limit;
  const to = from + limit - 1;
  const db = getReactiveClient() as any;
  let query = db
    .from("transactions")
    .select("*", { count: "exact" })
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .range(from, to);
  if (type) query = query.eq("type", type);
  if (startDate) query = query.gte("created_at", `${startDate}T00:00:00`);
  if (endDate) query = query.lte("created_at", `${endDate}T23:59:59`);

  const { data, error, count } = await query;
  if (error) throw new Error(error.message || "Failed to fetch transactions");

  return {
    transactions: (data || []).map((row: any) => mapTransactionRowToData(row)),
    total: Number(count || 0),
    page,
    limit,
  };
}

async function findTransactionById(transactionId: number): Promise<TransactionData | null> {
  const db = getReactiveClient() as any;
  const { data, error } = await db.from("transactions").select("*").eq("id", transactionId).limit(1).maybeSingle();
  if (error) throw new Error(error.message || "Failed to fetch transaction");
  return data ? mapTransactionRowToData(data) : null;
}

async function createTransaction(input: {
  accountId: number;
  transactionType: string;
  amount: string;
  note?: string | null;
}): Promise<TransactionData> {
  const accountId = Number(input.accountId);
  const transactionType = String(input.transactionType) as TransactionType;
  const amount = String(input.amount);
  const amountFloat = Number(amount);

  if (!VALID_TRANSACTION_TYPES.includes(transactionType)) throw new Error("VALIDATION: Invalid transaction type");
  if (!Number.isFinite(amountFloat) || amountFloat <= 0) throw new Error("VALIDATION: Amount must be greater than zero");
  if (!(await accountExists(accountId))) throw new Error(`NOT_FOUND: Account with ID ${accountId} not found`);

  const accountStatus = await getAccountStatus(accountId);
  if (accountStatus === "closed") throw new Error("DOMAIN: Cannot create transaction on a closed account");
  if (accountStatus === "frozen" && transactionType !== "interest") throw new Error("DOMAIN: Cannot create transaction on a frozen account");

  if (["withdrawal", "transfer_out", "fee", "loan_payment"].includes(transactionType)) {
    const availableBalance = Number(await getAccountAvailableBalance(accountId));
    if (amountFloat > availableBalance) throw new Error("DOMAIN: Insufficient available balance for this transaction");
  }

  const userId = await getAccountInvestorId(accountId);
  const db = getReactiveClient() as any;
  const { data, error } = await db
    .from("transactions")
    .insert([
      {
        user_id: userId,
        fund_id: accountId,
        type: transactionType,
        amount,
        note: input.note ?? null,
        status: "completed",
      },
    ])
    .select("*")
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to create transaction");
  if (!data) throw new Error("Failed to retrieve created transaction");
  return mapTransactionRowToData(data);
}

export const transactionRoutes = Router();

type AccessJwtPayload = { sub: string; type?: string };

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function getAccessToken(req: any): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const cookieToken = req.cookies?.access_token;
  return typeof cookieToken === "string" && cookieToken ? cookieToken : null;
}

function getAuthenticatedUserId(req: any): number | null {
  try {
    const token = getAccessToken(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    const userId = Number(payload.sub);
    return Number.isFinite(userId) ? userId : null;
  } catch {
    return null;
  }
}

type ResolveLedgerUserResult =
  | { ok: true; userId: number }
  | { ok: false; status: number; message: string };

/** Investors see only their ledger; admins may pass ?userId= to view another user's transactions. */
async function resolveLedgerUserId(req: any, db: any): Promise<ResolveLedgerUserResult> {
  const authenticatedUserId = getAuthenticatedUserId(req);
  if (authenticatedUserId == null) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }

  const requestedRaw = String(req.query.userId ?? "").trim();
  if (requestedRaw === "") {
    return { ok: true, userId: authenticatedUserId };
  }

  const callerResult = await db.from("users").select("id,role").eq("id", authenticatedUserId).limit(1).maybeSingle();
  if (callerResult.error) {
    return { ok: false, status: 500, message: "Failed to resolve user" };
  }
  const role = String(callerResult.data?.role ?? "").trim().toLowerCase();
  if (role !== "admin" && role !== "super_admin") {
    return { ok: true, userId: authenticatedUserId };
  }

  const targetUserId = Number(requestedRaw);
  if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
    return { ok: false, status: 400, message: "Invalid userId" };
  }

  const targetResult = await db.from("users").select("id").eq("id", targetUserId).limit(1).maybeSingle();
  if (targetResult.error) {
    return { ok: false, status: 500, message: "Failed to resolve target user" };
  }
  if (!targetResult.data) {
    return { ok: false, status: 404, message: "User not found" };
  }

  return { ok: true, userId: targetUserId };
}

function monthKey(isoDate: string): string {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function normalizeLedgerType(type: unknown): string {
  return String(type ?? "").trim().toLowerCase();
}

function toSignedAmount(type: string, amount: number): number {
  const outflowTypes = new Set(["withdrawal", "transfer_out", "loan_payment", "loss", "fee"]);
  return outflowTypes.has(type) ? -amount : amount;
}

function toTimestamp(value: unknown): number {
  const parsed = new Date(String(value ?? "")).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Calendar date (`YYYY-MM-DD`) a ledger row belongs to.
 *
 * The driver returns `DATE`/`TIMESTAMPTZ` columns as JS `Date` objects, so
 * `String(value).slice(0, 10)` yields `"Thu Jul 02"` and breaks every
 * `YYYY-MM-DD` comparison. Everything that buckets or filters by day must go
 * through here.
 */
function ledgerRowCalendarDate(row: { effectiveDate?: unknown; createdAt?: unknown }): string {
  return formatDateOnlyForApi(row.effectiveDate) || formatDateOnlyForApi(row.createdAt);
}

type LedgerRowBase = {
  id: string;
  type: string;
  fundId: number;
  fundName: string;
  fundType?: string;
  amount: string;
  note: string | null;
  status: string;
  wireReference: string | null;
  effectiveDate: string | null;
  createdAt: string | null;
  shares?: string | null;
  currentSharePrice?: string | null;
  purchasedSharePrice?: string | null;
  reinvestedShares?: string | null;
  dividendSharePrice?: string | null;
};

function attachDividendLedgerFields(
  row: LedgerRowBase,
  sourceRow: { reinvested_shares?: unknown; dividend_share_price?: unknown },
): LedgerRowBase {
  const type = String(row.type ?? "").trim().toLowerCase();
  // Dividend + share-priced gain/loss/fee store converted shares in reinvested_shares
  // (and the conversion price in dividend_share_price). Expose those for the Shares column.
  if (type !== "dividend" && type !== "gain" && type !== "loss" && type !== "fee") {
    return row;
  }
  const reinvestedShares =
    sourceRow.reinvested_shares == null || String(sourceRow.reinvested_shares).trim() === ""
      ? null
      : String(sourceRow.reinvested_shares);
  const dividendSharePrice =
    sourceRow.dividend_share_price == null || String(sourceRow.dividend_share_price).trim() === ""
      ? null
      : String(sourceRow.dividend_share_price);
  return { ...row, reinvestedShares, dividendSharePrice };
}

function withShareFields(
  row: LedgerRowBase,
  fundMeta: { sharePrice: number | null; fundName: string; fundType: string } | undefined,
  sharesRaw: unknown,
  shareContext: {
    lookups: RequestShareLookups;
    historyRows: Array<{ effective_date: string; share_price: string }>;
    userId: number;
  }
): LedgerRowBase {
  const shareFields = resolveAndAttachShareFields(
    row.type,
    row.note,
    row.amount,
    fundMeta,
    sharesRaw,
    {
      fundIdNum: row.fundId,
      dateIso: txDateIso({ effective_date: row.effectiveDate, created_at: row.createdAt }),
      lookups: shareContext.lookups,
      historyRows: shareContext.historyRows,
      userId: shareContext.userId,
    }
  );
  return { ...row, ...shareFields };
}

function normalizeCashflowRequestType(requestType: unknown): string {
  const normalized = String(requestType ?? "").trim().toLowerCase();
  if (normalized === "add_funds") return "deposit";
  if (normalized === "withdrawal") return "withdrawal";
  return normalized || "adjustment";
}

function buildCashflowRequestNote(row: { status?: unknown; reason?: unknown; notes?: unknown }): string | null {
  const status = String(row.status ?? "").trim().toLowerCase();
  const adminReason = row.reason == null ? null : String(row.reason).trim() || null;
  const userNotes = row.notes == null ? null : String(row.notes).trim() || null;
  if (status === "rejected") {
    return adminReason ? `Rejected: ${adminReason}` : "Request rejected";
  }
  if (status === "pending") {
    return userNotes ?? adminReason ?? "Pending admin approval";
  }
  return userNotes ?? adminReason;
}

function mapCashflowRequestToLedgerRow(
  row: {
    id?: unknown;
    fund_id?: unknown;
    request_type?: unknown;
    amount?: unknown;
    shares?: unknown;
    share_price?: unknown;
    status?: unknown;
    wire_reference?: unknown;
    reason?: unknown;
    notes?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
  },
  fundMetaById: Map<number, { sharePrice: number | null; fundName: string; fundType: string }>,
  sharePriceHistoryByFund: Map<number, Array<{ effective_date: string; share_price: string }>>,
  userId: number
): LedgerRowBase | null {
  const status = String(row.status ?? "").trim().toLowerCase();
  if (status !== "pending" && status !== "rejected") return null;

  const fundIdNum = Number(row.fund_id ?? 0);
  if (!Number.isFinite(fundIdNum) || fundIdNum <= 0) return null;

  const type = normalizeCashflowRequestType(row.request_type);
  const dateIso = txDateIso({ effective_date: row.updated_at ?? row.created_at, created_at: row.created_at });
  const wireReference =
    row.wire_reference == null || String(row.wire_reference).trim() === ""
      ? null
      : String(row.wire_reference);
  const base: LedgerRowBase = {
    id: `request-${String(row.id ?? "")}`,
    type,
    fundId: fundIdNum,
    fundName: fundMetaById.get(fundIdNum)?.fundName ?? "",
    fundType: fundMetaById.get(fundIdNum)?.fundType ?? "",
    amount: String(row.amount ?? "0"),
    note: buildCashflowRequestNote(row),
    status,
    wireReference,
    effectiveDate: String(row.updated_at ?? row.created_at ?? null),
    createdAt: row.created_at == null ? null : String(row.created_at),
  };
  const fundMeta = fundMetaById.get(fundIdNum);
  const historyRows = sharePriceHistoryByFund.get(fundIdNum) ?? [];
  const resolved = resolveFundRequestShares({ row, historyRows });
  const shareFields = attachShareFields(base.type, base.note, base.amount, fundMeta, resolved.shares, {
    purchaseSharePrice:
      resolved.purchaseSharePrice == null ? null : Number(resolved.purchaseSharePrice),
  });
  return { ...base, ...shareFields };
}

transactionRoutes.get("/api/transactions", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const resolvedUser = await resolveLedgerUserId(req, db);
    if (!resolvedUser.ok) {
      return res.status(resolvedUser.status).json({ success: false, message: resolvedUser.message });
    }
    const userId = resolvedUser.userId;

    const type = String(req.query.type || "").trim();
    const fundId = String(req.query.fundId || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));

    const userResult = await db.from("users").select("id,investor_id").eq("id", userId).limit(1).maybeSingle();
    if (userResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: userResult.error.message });
    }
    const investorId = Number(userResult.data?.investor_id ?? userId);

    const accountsResult = await db
      .from("accounts")
      .select("account_id,account_number")
      .eq("investor_id", investorId);
    if (accountsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: accountsResult.error.message });
    }

    const accountRows = accountsResult.data || [];
    const accountIds = accountRows
      .map((row: any) => Number(row.account_id))
      .filter((id: number) => Number.isFinite(id));
    const accountById = new Map<number, string>(
      accountRows.map((row: any) => [Number(row.account_id), String(row.account_number || "")]),
    );

    const filterFundsEmptyResult = await db.from("funds").select("id,name").order("name", { ascending: true });
    const filterFundsEmpty = (filterFundsEmptyResult.data || [])
      .map((row: { id?: unknown; name?: unknown }) => ({
        id: Number(row.id),
        name: String(row.name ?? ""),
      }))
      .filter((row: { id: number; name: string }) => Number.isFinite(row.id) && row.id > 0);

    if (accountIds.length === 0) {
      return res.json({
        success: true,
        data: {
          summary: {
            totalInflows: "0.00",
            totalOutflows: "0.00",
            totalGains: "0.00",
            totalLosses: "0.00",
            totalFees: "0.00",
            totalAdjustments: "0.00",
            netChange: "0.00",
          },
          transactions: [],
          monthlyGainLoss: [],
          monthlyActivity: [],
          filterFunds: filterFundsEmpty,
          pagination: { total: 0, page: 1, limit, totalPages: 1 },
          ytd: { baselineType: "none", baselineValue: "0.00", performancePnl: "0.00", ytdPercent: null },
        },
      });
    }

    let query = db
      .from("transactions")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (type && type.toLowerCase() !== "all") query = query.eq("type", type.toLowerCase());
    if (fundId && fundId.toLowerCase() !== "all") query = query.eq("fund_id", Number(fundId));
    // Date filtering happens in memory against the effective date, so no created_at
    // pre-filter here: it would drop rows that are backdated into the selected range.

    const txResult = await query;
    if (txResult.error) return res.status(500).json({ success: false, message: "Failed to load transactions", error: txResult.error.message });
    const txRows = txResult.data || [];

    const fundTxResult = await db
      .from("fund_transactions")
      .select("id,user_id,fund_id,type,amount,shares,reinvested_shares,dividend_share_price,status,note,effective_date,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (fundTxResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: fundTxResult.error.message });
    }
    const fundTxRows = fundTxResult.data || [];

    const cashflowRequestsResult = await db
      .from("fund_cashflow_requests")
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at,updated_at")
      .eq("user_id", userId);
    if (cashflowRequestsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load transactions",
        error: cashflowRequestsResult.error.message,
      });
    }
    const fundIdList = fundTxRows
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const txFundIds = txRows
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const requestFundIds = (cashflowRequestsResult.data || [])
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const fundIds = [...new Set<number>([...fundIdList, ...txFundIds, ...requestFundIds])];
    const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(db, fundIds);
    const requestShareLookups = buildRequestSharesLookups(
      cashflowRequestsResult.data || [],
      sharePriceHistoryByFund
    );
    const wireReferenceLookup = buildWireReferenceLookup(cashflowRequestsResult.data || []);
    const attachWireReference = (row: LedgerRowBase): LedgerRowBase =>
      attachWireReferenceToLedgerRow(row, userId, wireReferenceLookup);
    const shareContext = { lookups: requestShareLookups, userId };

    const [fundsResult, filterFundsResult] = await Promise.all([
      fundIds.length > 0
        ? db.from("funds").select("id,type,name,share_price").in("id", fundIds)
        : Promise.resolve({ data: [], error: null }),
      db.from("funds").select("id,name").order("name", { ascending: true }),
    ]);
    if (fundsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: fundsResult.error.message });
    }
    if (filterFundsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load transactions",
        error: filterFundsResult.error.message,
      });
    }
    const fundMetaById = loadFundMetaById(fundsResult.data || []);
    const filterFunds = (filterFundsResult.data || [])
      .map((row: { id?: unknown; name?: unknown }) => ({
        id: Number(row.id),
        name: String(row.name ?? ""),
      }))
      .filter((row: { id: number; name: string }) => Number.isFinite(row.id) && row.id > 0);

    const mappedTransactionsRaw = txRows.map((row: any) => {
      const fundIdNum = Number(row.fund_id ?? 0);
      const dateIso = txDateIso(row);
      const base: LedgerRowBase = {
        id: String(row.id ?? ""),
        type: String(row.type ?? ""),
        fundId: fundIdNum,
        fundName: fundMetaById.get(fundIdNum)?.fundName ?? accountById.get(fundIdNum) ?? "",
        fundType: fundMetaById.get(fundIdNum)?.fundType ?? "",
        amount: String(row.amount ?? "0"),
        note: row.note ?? null,
        status: String(row.status ?? "completed"),
        wireReference: null,
        effectiveDate: row.effective_date ?? row.created_at ?? null,
        createdAt: row.created_at ?? null,
      };
      const fundMeta = fundMetaById.get(fundIdNum);
      if (!Number.isFinite(fundIdNum) || fundIdNum <= 0) {
        return base;
      }
      return withShareFields(base, fundMeta, null, {
        ...shareContext,
        historyRows: sharePriceHistoryByFund.get(fundIdNum) ?? [],
      });
    });

    const fundRowsForDedupe = fundTxRows.map((row: any) => ({
      fundId: Number(row.fund_id ?? 0),
      amount: String(row.amount ?? "0"),
      note: row.note ?? null,
      effectiveDate: row.effective_date ?? row.created_at ?? null,
      createdAt: row.created_at ?? null,
    }));

    const mappedFundTransactions = fundTxRows.map((row: any) => {
      const fundIdNum = Number(row.fund_id ?? 0);
      const dateIso = txDateIso(row);
      const base: LedgerRowBase = {
        id: `fund-${String(row.id ?? "")}`,
        type: String(row.type ?? ""),
        fundId: fundIdNum,
        fundName: fundMetaById.get(fundIdNum)?.fundName ?? "",
        fundType: fundMetaById.get(fundIdNum)?.fundType ?? "",
        amount: String(row.amount ?? "0"),
        note: row.note ?? null,
        status: String(row.status ?? "completed"),
        wireReference: null,
        effectiveDate: row.effective_date ?? row.created_at ?? null,
        createdAt: row.created_at ?? null,
      };
      const fundMeta = fundMetaById.get(fundIdNum);
      if (!Number.isFinite(fundIdNum) || fundIdNum <= 0) {
        return attachDividendLedgerFields(base, row);
      }
      return attachDividendLedgerFields(
        withShareFields(base, fundMeta, row.shares, {
          ...shareContext,
          historyRows: sharePriceHistoryByFund.get(fundIdNum) ?? [],
        }),
        row
      );
    });

    const mappedTransactions = dedupeApprovedFundRequestAccountRows(
      mappedTransactionsRaw,
      fundRowsForDedupe
    ).map((row) => attachWireReference(row as LedgerRowBase));

    const mappedFundTransactionsWithWire = mappedFundTransactions.map(attachWireReference);

    const mappedCashflowRequests = (cashflowRequestsResult.data || [])
      .map((row: {
        id?: unknown;
        fund_id?: unknown;
        request_type?: unknown;
        amount?: unknown;
        shares?: unknown;
        status?: unknown;
        wire_reference?: unknown;
        reason?: unknown;
        notes?: unknown;
        created_at?: unknown;
        updated_at?: unknown;
      }) => mapCashflowRequestToLedgerRow(row, fundMetaById, sharePriceHistoryByFund, userId))
      .filter((row: LedgerRowBase | null): row is LedgerRowBase => row != null);

    const supplementalApprovedPurchases = (cashflowRequestsResult.data || [])
      .map((row: {
        id?: unknown;
        fund_id?: unknown;
        request_type?: unknown;
        amount?: unknown;
        shares?: unknown;
        share_price?: unknown;
        status?: unknown;
        wire_reference?: unknown;
        reason?: unknown;
        notes?: unknown;
        created_at?: unknown;
        updated_at?: unknown;
      }) => {
        const status = String(row.status ?? "").trim().toLowerCase();
        if (status !== "approved") return null;
        if (String(row.wire_reference ?? "").trim() === "") return null;
        const ledgerSoFar = [...mappedTransactions, ...mappedFundTransactionsWithWire, ...mappedCashflowRequests];
        if (ledgerSoFar.some((existing) => ledgerRowMatchesApprovedCashflowRequest(existing, row))) {
          return null;
        }
        const mapped = mapCashflowRequestToLedgerRow(
          { ...row, status: "pending" },
          fundMetaById,
          sharePriceHistoryByFund,
          userId
        );
        if (mapped == null) return null;
        return attachWireReference({
          ...mapped,
          status: "completed",
        });
      })
      .filter((row: LedgerRowBase | null): row is LedgerRowBase => row != null);

    let mapped = [
      ...mappedTransactions,
      ...mappedFundTransactionsWithWire,
      ...mappedCashflowRequests,
      ...supplementalApprovedPurchases,
    ].map((row) => ({
      ...row,
      // Emit a plain calendar date so filtering, month bucketing and the date the
      // client renders all agree on the same day.
      effectiveDate: ledgerRowCalendarDate(row) || null,
    }));
	
    if (type && type.toLowerCase() !== "all") {
      const normalizedType = type.toLowerCase();
      mapped = mapped.filter((row) => String(row.type || "").trim().toLowerCase() === normalizedType);
    }
    if (fundId && fundId.toLowerCase() !== "all") {
      const numericFundId = Number(fundId);
      if (Number.isFinite(numericFundId)) {
        mapped = mapped.filter((row) => Number(row.fundId) === numericFundId);
      }
    }
    if (isValidDate(startDate)) {
      mapped = mapped.filter((row) => {
        const dateValue = ledgerRowCalendarDate(row);
        return dateValue !== "" && dateValue >= startDate;
      });
    }
    if (isValidDate(endDate)) {
      mapped = mapped.filter((row) => {
        const dateValue = ledgerRowCalendarDate(row);
        return dateValue !== "" && dateValue <= endDate;
      });
    }
	
    mapped.sort((a, b) => toTimestamp(b.createdAt) - toTimestamp(a.createdAt));

    // Cash movement (inflows/outflows) is distinct from accounting gains/losses.
    // Gains/losses change asset value without representing cash into/out of the account.
    const inflowTypes = new Set([
      "deposit",
      "transfer_in",
      "interest",
      "loan_disbursement",
      "adjustment",
      "dividend",
    ]);
    const outflowTypes = new Set(["withdrawal", "transfer_out", "fee", "loan_payment"]);
    let totalInflows = 0;
    let totalOutflows = 0;
    let totalGains = 0;
    let totalLosses = 0;
    let totalFees = 0;
    let totalAdjustments = 0;
    for (const row of mapped) {
      if (!isCompletedLedgerStatus(row.status)) continue;
      const amount = Number(row.amount || 0);
      if (!Number.isFinite(amount) || amount === 0) continue;
      const normalizedType = normalizeFundTxType(row.type);
      if (inflowTypes.has(normalizedType)) totalInflows += amount;
      if (outflowTypes.has(normalizedType)) totalOutflows += amount;
      if (normalizedType === "gain") totalGains += amount;
      if (normalizedType === "loss") totalLosses += amount;
      if (normalizedType === "fee") totalFees += amount;
      if (normalizedType === "adjustment") totalAdjustments += amount;
    }

    const byMonth = new Map<string, { net: number; fundIds: Set<number> }>();
    const byMonthFund = new Map<string, Map<number, { fundName: string; fundType: string; net: number }>>();
    const gainLossTypes = new Set(["gain", "loss"]);
    for (const row of mapped) {
      if (String(row.status || "").trim().toLowerCase() !== "completed") continue;
      const key = monthKey(ledgerRowCalendarDate(row));
      const amount = Number(row.amount || 0);
      const normalizedType = String(row.type || "").trim().toLowerCase();
      if (!gainLossTypes.has(normalizedType)) {
        continue;
      }
      const signedAmount = normalizedType === "loss" ? -amount : amount;
      const existing = byMonth.get(key) || { net: 0, fundIds: new Set<number>() };
      existing.net += signedAmount;
      if (Number.isFinite(row.fundId)) {
        existing.fundIds.add(Number(row.fundId));
      }
      byMonth.set(key, existing);
    }
    for (const row of mappedFundTransactions) {
      const rowDate = ledgerRowCalendarDate(row);
      // Keep the per-fund breakdown aligned with the range applied to the ledger above.
      if (isValidDate(startDate) && (rowDate === "" || rowDate < startDate)) continue;
      if (isValidDate(endDate) && (rowDate === "" || rowDate > endDate)) continue;
      const key = monthKey(rowDate);
      const amount = Number(row.amount || 0);
      const normalizedType = String(row.type || "").trim().toLowerCase();
      if (!gainLossTypes.has(normalizedType)) {
        continue;
      }
      const signedAmount = normalizedType === "loss" ? -amount : amount;
      const numericFundId = Number(row.fundId);
      if (!Number.isFinite(numericFundId)) {
        continue;
      }

      const monthFunds = byMonthFund.get(key) || new Map<number, { fundName: string; fundType: string; net: number }>();
      const currentFund = monthFunds.get(numericFundId) || {
        fundName: String(row.fundName || `Fund ${numericFundId}`),
        fundType: String(row.fundType || ""),
        net: 0,
      };
      if (!currentFund.fundName && row.fundName) {
        currentFund.fundName = String(row.fundName);
      }
      if (!currentFund.fundType && row.fundType) {
        currentFund.fundType = String(row.fundType);
      }
      currentFund.net += signedAmount;
      monthFunds.set(numericFundId, currentFund);
      byMonthFund.set(key, monthFunds);
    }
    const monthlyGainLoss = Array.from(byMonth.entries())
      .map(([month, agg]) => ({
        month,
        net: String(agg.net.toFixed(2)),
        fundCount: agg.fundIds.size,
        funds: Array.from((byMonthFund.get(month) || new Map()).entries())
          .map(([id, fundAgg]) => ({
            fundId: id,
            fundName: fundAgg.fundName,
            fundType: fundAgg.fundType,
            net: String(fundAgg.net.toFixed(2)),
          }))
          .sort((a, b) => b.fundName.localeCompare(a.fundName)),
      }))
      .sort((a, b) => b.month.localeCompare(a.month));

    const monthlyActivity = buildMonthlyLedgerActivity(mapped);

    const currentYear = new Date().getUTCFullYear();
    const yearStart = `${currentYear}-01-01`;
    const priorYearEnd = `${currentYear - 1}-12-31`;
    const today = new Date().toISOString().slice(0, 10);

    let ytdScopeQuery = db
      .from("transactions")
      .select("type,amount,effective_date,created_at,status,user_id,fund_id")
      .eq("user_id", userId)
      .eq("status", "completed");
    if (fundId && fundId.toLowerCase() !== "all") {
      ytdScopeQuery = ytdScopeQuery.eq("fund_id", Number(fundId));
    }
    const ytdScopeResult = await ytdScopeQuery;
    if (ytdScopeResult.error) {
      return res.status(500).json({ success: false, message: "Failed to calculate YTD", error: ytdScopeResult.error.message });
    }
    const ytdScopeRows = ytdScopeResult.data || [];

    const preYearRows = ytdScopeRows.filter((row: any) => {
      const date = formatDateOnlyForApi(row.effective_date) || formatDateOnlyForApi(row.created_at);
      return date !== "" && date <= priorYearEnd;
    });
    const startOfYearBalance = preYearRows.reduce((sum: number, row: any) => {
      const amount = Number(row.amount ?? 0);
      const type = normalizeLedgerType(row.type);
      if (!Number.isFinite(amount)) return sum;
      return sum + toSignedAmount(type, amount);
    }, 0);

    const ytdRows = ytdScopeRows.filter((row: any) => {
      const date = formatDateOnlyForApi(row.effective_date) || formatDateOnlyForApi(row.created_at);
      return date !== "" && date >= yearStart && date <= today;
    });
    const ytdPerformancePnl = ytdRows.reduce((sum: number, row: any) => {
      const amount = Number(row.amount ?? 0);
      const type = normalizeLedgerType(row.type);
      if (!Number.isFinite(amount) || amount === 0) return sum;
      if (["interest", "deposit", "transfer_in", "loan_disbursement", "gain", "adjustment"].includes(type)) return sum + amount;
      if (["withdrawal", "transfer_out", "loan_payment", "fee", "loss"].includes(type)) return sum - amount;
      return sum;
    }, 0);

    const firstFundingRow = [...ytdScopeRows]
      .sort((a: any, b: any) => {
        const aDate = formatDateOnlyForApi(a.effective_date) || formatDateOnlyForApi(a.created_at);
        const bDate = formatDateOnlyForApi(b.effective_date) || formatDateOnlyForApi(b.created_at);
        return aDate.localeCompare(bDate);
      })
      .find((row: any) => {
        const type = normalizeLedgerType(row.type);
        const amount = Number(row.amount ?? 0);
        return type === "deposit" && Number.isFinite(amount) && amount > 0;
      });

    const firstFundingAmount = Math.max(0, Number(firstFundingRow?.amount ?? 0));
    const baselineValue =
      startOfYearBalance > 0 ? startOfYearBalance : firstFundingAmount > 0 ? firstFundingAmount : 0;
    const baselineType =
      startOfYearBalance > 0 ? "start_of_year" : firstFundingAmount > 0 ? "first_funding" : "none";
    const ytdPercent = baselineValue > 0 ? (ytdPerformancePnl / baselineValue) * 100 : null;

    const total = mapped.length;
    const from = (page - 1) * limit;
    const paginatedTransactions = mapped.slice(from, from + limit);

    return res.json({
      success: true,
      data: {
        summary: {
          totalInflows: totalInflows.toFixed(2),
          totalOutflows: totalOutflows.toFixed(2),
          totalGains: totalGains.toFixed(2),
          totalLosses: totalLosses.toFixed(2),
          totalFees: totalFees.toFixed(2),
          totalAdjustments: totalAdjustments.toFixed(2),
          // Overall ledger change: cash net + accounting gains − losses
          // (fees/adjustments are already inside outflows/inflows)
          netChange: (totalInflows - totalOutflows + totalGains - totalLosses).toFixed(2),
        },
        transactions: paginatedTransactions,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
        monthlyGainLoss,
        monthlyActivity,
        filterFunds,
        ytd: {
          baselineType,
          baselineValue: baselineValue.toFixed(2),
          performancePnl: ytdPerformancePnl.toFixed(2),
          ytdPercent: ytdPercent == null || !Number.isFinite(ytdPercent) ? null : Number(ytdPercent.toFixed(4)),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load transactions", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

transactionRoutes.get("/api/accounts/:accountId/transactions", async (req, res) => {
  try {
    const result = await findTransactionsByAccountId({
      accountId: Number(req.params.accountId),
      page: Number(req.query.page ?? 1),
      limit: Number(req.query.limit ?? 10),
      type: req.query.type != null ? String(req.query.type) : undefined,
      startDate: req.query.startDate != null ? String(req.query.startDate) : undefined,
      endDate: req.query.endDate != null ? String(req.query.endDate) : undefined,
    });

    return res.json({
      success: true,
      data: {
        transactions: result.transactions,
        total: result.total,
        page: result.page,
        limit: result.limit,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load transactions";
    if (message.startsWith("NOT_FOUND:")) return res.status(404).json({ success: false, message: message.replace("NOT_FOUND: ", "") });
    if (message.startsWith("VALIDATION:")) return res.status(400).json({ success: false, message: message.replace("VALIDATION: ", "") });
    return res.status(500).json({ success: false, message: "Failed to load transactions" });
  }
});

transactionRoutes.get("/api/transactions/:transactionId", async (req, res) => {
  try {
    const transaction = await findTransactionById(Number(req.params.transactionId));
    if (!transaction) return res.status(404).json({ success: false, message: "Transaction not found" });
    return res.json({ success: true, data: transaction });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load transaction" });
  }
});

transactionRoutes.post("/api/transactions", async (req, res) => {
  try {
    const transaction = await createTransaction({
      accountId: Number(req.body?.accountId),
      transactionType: String(req.body?.transactionType || ""),
      amount: String(req.body?.amount || ""),
      note: req.body?.note ?? req.body?.description ?? null,
    });
    return res.status(201).json({ success: true, data: transaction });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create transaction";
    if (message.startsWith("NOT_FOUND:")) return res.status(404).json({ success: false, message: message.replace("NOT_FOUND: ", "") });
    if (message.startsWith("VALIDATION:")) return res.status(400).json({ success: false, message: message.replace("VALIDATION: ", "") });
    if (message.startsWith("DOMAIN:")) return res.status(422).json({ success: false, message: message.replace("DOMAIN: ", "") });
    return res.status(500).json({ success: false, message: "Failed to create transaction" });
  }
});
