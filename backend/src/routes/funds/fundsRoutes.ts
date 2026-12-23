import { Router } from "express";
import jwt from "jsonwebtoken";
import { getReactiveClient } from "../../reactive";
import {
  createFundRequestPandaDoc,
  createFundRequestSecondPandaDoc,
  formatPandaDocClientAddress,
} from "../../services/pandaDocSignup";
import { notifyDocumentChange } from "../../services/documentNotificationEmail";
import {
  notifyFundRequestStatusEmail,
  notifySharePurchaseAdmins,
  notifyWithdrawalAdmins,
} from "../../services/fundRequestStatusEmail";
import {
  applyAllocationDelta,
  applyWithdrawalFromAllocation,
  formatSharesForStorage,
  parseMinPurchaseShares,
  parseSharePrice,
  parseTotalShares,
  resolveBalanceAdjustmentAmount,
  resolveSharePurchaseInput,
  resolveWithdrawalInput,
  roundPurchaseShares,
} from "../../utils/fundShares";
import {
  computeFundLedgerBalances,
  groupFundTransactionsByFundId,
  replayShareAllocationFromTransactions,
} from "../../utils/fundLedgerBalances";
import {
  checkSharePurchaseCapacity,
  loadAdminFundsListShareMetrics,
  loadFundShareAvailability,
} from "../../services/fundShareAvailability";
import {
  computeSharePriceYtdPct,
  listFundSharePriceHistory,
  markToMarketAllocation,
} from "../../services/fundSharePriceHistory";
import { buildInvestorPortfolioHistory } from "../../services/portfolioHistory";
import {
  computeWithdrawableBalance,
  computeWithdrawableShares,
  sumFundDividendsFromRows,
} from "../../utils/fundWithdrawableBalance";

export const fundsRoutes = Router();
type AccessJwtPayload = { sub: string; type?: string };
const REQUEST_TABLE_NAME = "fund_cashflow_requests";
const PANDADOC_FALLBACK_STATUS = "document.draft";

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) {
    throw new Error("Missing JWT_ACCESS_SECRET");
  }
  return value;
}

function getAccessToken(req: any): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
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

type ResolveAllocationsUserResult =
  | { ok: true; userId: number }
  | { ok: false; status: number; message: string };

/** Investors see only their allocations; admins may pass ?userId= for another user. */
async function resolveAllocationsUserId(req: any, db: any): Promise<ResolveAllocationsUserResult> {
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

function mapFundRequestRow(row: any) {
  return {
    id: String(row.id ?? ""),
    userId: Number(row.user_id ?? 0),
    fundId: String(row.fund_id ?? ""),
    requestType: String(row.request_type ?? ""),
    amount: String(row.amount ?? "0"),
    shares: row.shares == null ? null : String(row.shares),
    status: String(row.status ?? "pending"),
    wireReference: row.wire_reference == null ? null : String(row.wire_reference),
    reason: row.reason == null ? null : String(row.reason),
    notes: row.notes == null ? null : String(row.notes),
    createdAt: String(row.created_at ?? new Date().toISOString()),
  };
}

async function hasPendingSignupSignature(db: any, userId: number): Promise<boolean> {
  const result = await db
    .from("document_signatures")
    .select("id,category,name,status,requires_signature")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (result.error) return false;
  const rows = result.data || [];
  return rows.some((row: any) => {
    const category = String(row.category ?? "").trim().toLowerCase();
    const name = String(row.name ?? "").trim().toLowerCase();
    const isRegistration = category === "registration" || name.includes("signup agreement");
    return isRegistration && Boolean(row.requires_signature ?? false) && String(row.status ?? "") !== "document.completed";
  });
}

function mapFundRow(row: any) {
  return {
    id: row.id,
    name: row.name ?? "",
    type: row.type ?? "",
    status: row.status ?? "Active",
    descriptionShort: row.description_short ?? null,
    descriptionFull: row.description_full ?? null,
    heroImageUrl: row.hero_image_url ?? null,
    aum: row.aum ?? null,
    targetReturn: row.target_return ?? null,
    minInvestment: row.min_investment ?? null,
    managerName: row.manager_name ?? null,
    irEmail: row.ir_email ?? null,
    published: Boolean(row.published ?? true),
    vintageYear: row.vintage_year ?? null,
    fundLife: row.fund_life ?? null,
    geographicFocus: row.geographic_focus ?? null,
    targetIrr: row.target_irr ?? null,
    managementFeePct: row.management_fee_pct ?? null,
    carriedInterestPct: row.carried_interest_pct ?? null,
    investmentHighlights: row.investment_highlights ?? null,
    riskFactors: row.risk_factors ?? null,
    managerBio: row.manager_bio ?? null,
    managerPhotoUrl: row.manager_photo_url ?? null,
    irContactName: row.ir_contact_name ?? null,
    irContactPhone: row.ir_contact_phone ?? null,
    nextDistributionDate: row.next_distribution_date ?? null,
    liquidity: row.liquidity ?? null,
    heroImageAlt: row.hero_image_alt ?? null,
    investorCount: Number(row.investor_count ?? 0),
    totalShares: row.total_shares == null ? null : String(row.total_shares),
    sharePrice: row.share_price == null ? null : String(row.share_price),
    wireAccountTitle: row.wire_account_title ?? null,
    wireAccountDetails: row.wire_account_details ?? null,
    sellSharesEnabled: row.sell_shares_enabled !== false,
    lastUpdated: row.updated_at ?? row.created_at ?? null,
  };
}

function normalizeFundTxType(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function toIsoDate(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === "number") {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
  }
  const raw = String(value);
  if (!raw) return null;
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  const datePart = raw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return null;
  return datePart;
}

function toMonthKeyFromDateOrParts(row: { date?: unknown; created_at?: unknown; year?: unknown; month?: unknown }): string | null {
  const isoDate = toIsoDate(row.date) ?? toIsoDate(row.created_at);
  if (isoDate) {
    return isoDate.slice(0, 7);
  }
  const year = Number(row.year);
  const month = Number(row.month);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  return `${String(year)}-${String(month).padStart(2, "0")}`;
}

function compoundFundPerformanceYtdPct(
  rows: Array<{ date: string; returnPct: number | null }>
): number | null {
  const currentYear = new Date().getUTCFullYear();
  const yearMonthStart = `${String(currentYear)}-01`;
  const currentMonthKey = new Date().toISOString().slice(0, 7);
  let factor = 1;
  let hasPoints = false;

  for (const row of rows) {
    const monthKey = String(row.date ?? "").slice(0, 7);
    if (monthKey === "" || monthKey < yearMonthStart || monthKey > currentMonthKey) {
      continue;
    }
    const returnPct = Number(row.returnPct ?? 0);
    if (!Number.isFinite(returnPct)) {
      continue;
    }
    const monthlyFactor = 1 + returnPct / 100;
    if (!Number.isFinite(monthlyFactor) || monthlyFactor < 0) {
      continue;
    }
    factor *= monthlyFactor;
    hasPoints = true;
  }

  return hasPoints ? Number(((factor - 1) * 100).toFixed(4)) : null;
}

fundsRoutes.get("/api/funds", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 12)));
    const search = String(req.query.search || "").trim();
    const type = String(req.query.type || "").trim();
    const from = (page - 1) * limit;
    const to = from + limit - 1;

    let query = db.from("funds").select("*", { count: "exact" }).range(from, to).order("created_at", { ascending: false });
    if (search) query = query.or(`name.ilike.%${search}%,manager_name.ilike.%${search}%`);
    if (type) query = query.eq("type", type);

    const { data, error, count } = await query;
    if (error) return res.status(500).json({ success: false, message: "Failed to fetch funds", error: error.message });

    const rows = data || [];
    const shareMetricsByFundId = await loadAdminFundsListShareMetrics(db, rows);
    const funds = rows.map((row: any) => {
      const fund = mapFundRow(row);
      const fundId = Number(row.id);
      const shareMetrics =
        Number.isFinite(fundId) && fundId > 0 ? shareMetricsByFundId.get(fundId) : undefined;
      return {
        ...fund,
        remainingShares: shareMetrics?.remainingShares ?? null,
      };
    });

    const total = Number(count || 0);
    return res.json({
      success: true,
      data: { funds, pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) } },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to fetch funds", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

fundsRoutes.get("/api/funds/allocations", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const resolved = await resolveAllocationsUserId(req, db);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ success: false, message: resolved.message });
    }
    const userId = resolved.userId;

    const allocationResult = await db
      .from("allocations")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (allocationResult.error) return res.status(500).json({ success: false, message: "Failed to load allocations", error: allocationResult.error.message });

    const rows = allocationResult.data || [];
    const fundIdList = rows
      .map((r: { fund_id?: unknown }) => Number(r.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const fundIds = [...new Set<number>(fundIdList)];
    const fundsResult =
      fundIds.length > 0
        ? await db.from("funds").select("id,name,share_price,sell_shares_enabled").in("id", fundIds)
        : { data: [], error: null };
    if (fundsResult.error) return res.status(500).json({ success: false, message: "Failed to load allocations", error: fundsResult.error.message });
    const fundById = new Map<number, { name: string; sharePrice: number | null; sellSharesEnabled: boolean }>(
      (fundsResult.data || []).map((f: any) => [
        Number(f.id),
        {
          name: String(f.name ?? ""),
          sharePrice: parseSharePrice(f.share_price),
          sellSharesEnabled: f.sell_shares_enabled !== false,
        },
      ])
    );
    const sharePriceYtdByFund = new Map<number, number | null>();
    for (const fundId of fundIds) {
      const meta = fundById.get(fundId);
      if (meta?.sharePrice != null) {
        sharePriceYtdByFund.set(
          fundId,
          await computeSharePriceYtdPct(db, fundId, meta.sharePrice)
        );
      }
    }

    const sharePriceHistoryByFund = new Map<number, Array<{ effective_date: string; share_price: string }>>();
    if (fundIds.length > 0) {
      const historyResult = await db
        .from("fund_share_price_history")
        .select("fund_id,effective_date,share_price")
        .in("fund_id", fundIds);
      if (!historyResult.error) {
        for (const row of historyResult.data || []) {
          const fundId = Number(row.fund_id);
          if (!Number.isFinite(fundId)) continue;
          const list = sharePriceHistoryByFund.get(fundId) ?? [];
          list.push({
            effective_date: String(row.effective_date ?? ""),
            share_price: String(row.share_price ?? ""),
          });
          sharePriceHistoryByFund.set(fundId, list);
        }
      }
    }

    const fundTxResult = await db
      .from("fund_transactions")
      .select(
        "fund_id,type,amount,shares,reinvested_shares,dividend_share_price,status,effective_date,created_at,note"
      )
      .eq("user_id", userId)
      .in("status", ["Completed", "completed"]);
    if (fundTxResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load allocations", error: fundTxResult.error.message });
    }
    const fundTxByFundId = groupFundTransactionsByFundId(fundTxResult.data || []);
    const ledgerByFund = new Map<number, ReturnType<typeof computeFundLedgerBalances>>();
    const gainLossByFund = new Map<number, number>();
    for (const [fundId, fundTxs] of fundTxByFundId) {
      const replayOptions = {
        sharePriceHistory: sharePriceHistoryByFund.get(fundId) ?? [],
        fallbackSharePrice: fundById.get(fundId)?.sharePrice ?? null,
      };
      ledgerByFund.set(fundId, computeFundLedgerBalances(fundTxs, replayOptions));
    }
    for (const tx of fundTxResult.data || []) {
      const fundId = Number(tx.fund_id);
      if (!Number.isFinite(fundId)) continue;
      const type = normalizeFundTxType(tx.type);
      const amount = Number(tx.amount ?? 0);
      if (type === "gain" || type === "loss") {
        const signed = type === "loss" ? -Math.abs(amount) : Math.abs(amount);
        gainLossByFund.set(fundId, (gainLossByFund.get(fundId) ?? 0) + signed);
      }
    }

    const currentYear = new Date().getUTCFullYear();
    const yearMonthStart = `${currentYear}-01`;
    const currentMonthKey = new Date().toISOString().slice(0, 7);
    const ytdFactorByFund = new Map<number, number>();

    if (fundIds.length > 0) {
      const perfResultWithParts = await db
        .from("fund_performance")
        .select("fund_id,return_pct,date,created_at,year,month")
        .in("fund_id", fundIds);
      const perfResult =
        perfResultWithParts.error &&
        (String(perfResultWithParts.error.message || "").toLowerCase().includes('column "year" does not exist') ||
          String(perfResultWithParts.error.message || "").toLowerCase().includes('column "month" does not exist'))
          ? await db.from("fund_performance").select("fund_id,return_pct,date,created_at").in("fund_id", fundIds)
          : perfResultWithParts;

      if (perfResult.error) {
        return res.status(500).json({ success: false, message: "Failed to load allocations", error: perfResult.error.message });
      }

      for (const row of perfResult.data || []) {
        const fundId = Number(row.fund_id);
        if (!Number.isFinite(fundId)) continue;
        const returnPct = Number(row.return_pct ?? 0);
        if (!Number.isFinite(returnPct)) continue;
        const monthKey = toMonthKeyFromDateOrParts(row);
        if (!monthKey || monthKey < yearMonthStart || monthKey > currentMonthKey) continue;

        const monthlyFactor = 1 + returnPct / 100;
        if (!Number.isFinite(monthlyFactor) || monthlyFactor < 0) continue;
        ytdFactorByFund.set(fundId, (ytdFactorByFund.get(fundId) ?? 1) * monthlyFactor);
      }
    }

    const allocations = rows.map((row: any) => {
      const fundIdNum = Number(row.fund_id);
      const fundMeta = fundById.get(fundIdNum);
      const fundTxs = fundTxByFundId.get(fundIdNum) ?? [];
      const replayOptions = {
        sharePriceHistory: sharePriceHistoryByFund.get(fundIdNum) ?? [],
        fallbackSharePrice: fundMeta?.sharePrice ?? null,
      };
      const ledger = ledgerByFund.get(fundIdNum) ?? computeFundLedgerBalances(fundTxs, replayOptions);
      const investedAmount = Number(
        ledger.costBasis > 0
          ? ledger.costBasis
          : row.invested_amount ?? row.amount ?? row.current_value ?? 0
      );
      const replayed = replayShareAllocationFromTransactions(
        fundTxs,
        fundMeta?.sharePrice ?? null,
        replayOptions
      );
      const units = replayed?.units ?? Number(row.units ?? 0);
      const storedCurrentValue = replayed?.currentValue ?? Number(row.current_value ?? 0);
      const sharePositionCost = replayed?.sharePositionCost ?? 0;
      const averageShareCost = replayed?.averageShareCost ?? null;
      const performanceYtdPct = ytdFactorByFund.has(fundIdNum)
        ? Number((((ytdFactorByFund.get(fundIdNum) ?? 1) - 1) * 100).toFixed(4))
        : null;
      const mtm = markToMarketAllocation({
        units: Number.isFinite(units) ? units : 0,
        sharePrice: fundMeta?.sharePrice ?? null,
        investedAmount: Number.isFinite(sharePositionCost) ? sharePositionCost : 0,
        storedCurrentValue: Number.isFinite(storedCurrentValue) ? storedCurrentValue : 0,
        txGainLoss: gainLossByFund.get(fundIdNum) ?? 0,
        performanceYtdPct,
        sharePriceYtdPct: sharePriceYtdByFund.get(fundIdNum) ?? null,
      });
      const sharePriceNum = fundMeta?.sharePrice ?? null;
      const positionMarketValue =
        sharePriceNum != null && units > 0 ? Number((units * sharePriceNum).toFixed(2)) : 0;
      const shareCostForGain =
        units > 0 && positionMarketValue > 0
          ? Math.min(sharePositionCost, positionMarketValue)
          : 0;
      const shareGainLoss =
        mtm.usesSharePricing && units > 0
          ? Number((mtm.currentValue - shareCostForGain).toFixed(2))
          : mtm.gainLoss;

      return {
        id: String(row.id ?? ""),
        fundId: String(row.fund_id ?? ""),
        fundName: fundMeta?.name ?? "",
        investedAmount: String(Number.isFinite(investedAmount) ? investedAmount.toFixed(2) : "0"),
        sharePositionCost: String(Number.isFinite(sharePositionCost) ? sharePositionCost.toFixed(2) : "0"),
        averageShareCost: averageShareCost == null ? null : String(averageShareCost.toFixed(4)),
        currentValue: String(mtm.currentValue.toFixed(2)),
        fundYtdPct: mtm.fundYtdPct,
        units: units > 0 ? String(units) : null,
        sharesOwned: units > 0 ? String(units) : null,
        sharePrice: fundMeta?.sharePrice == null ? null : String(fundMeta.sharePrice.toFixed(4)),
        usesSharePricing: mtm.usesSharePricing,
        sellSharesEnabled: fundMeta?.sellSharesEnabled ?? true,
        gainLoss: String(shareGainLoss.toFixed(2)),
        dividendsReceivedTotal: String(sumFundDividendsFromRows(fundTxs).toFixed(2)),
        dividendsTotal: String(ledger.dividendsBalance.toFixed(2)),
        createdAt: row.created_at ?? new Date().toISOString(),
      };
    });

    return res.json({ success: true, data: { allocations } });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load allocations" });
  }
});

fundsRoutes.get("/api/funds/portfolio-history", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const history = await buildInvestorPortfolioHistory(db, userId);
    return res.json({ success: true, data: history });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load portfolio history",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

fundsRoutes.get("/api/funds/requests", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const result = await db
      .from(REQUEST_TABLE_NAME)
      .select("id,user_id,fund_id,request_type,amount,shares,status,wire_reference,reason,notes,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (result.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund requests", error: result.error.message });
    }

    return res.json({
      success: true,
      data: {
        requests: (result.data || []).map((row: any) => mapFundRequestRow(row)),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load fund requests",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

fundsRoutes.get("/api/funds/:fund/share-price-history", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const fundParam = String(req.params.fund || "").trim();
    const fundId = Number(fundParam);
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const allocationCheck = await db
      .from("allocations")
      .select("id")
      .eq("user_id", userId)
      .eq("fund_id", fundId)
      .limit(1);
    if (allocationCheck.error) {
      return res.status(500).json({ success: false, message: "Failed to verify fund access", error: allocationCheck.error.message });
    }
    if ((allocationCheck.data || []).length === 0) {
      return res.status(403).json({ success: false, message: "You do not have access to this fund's share price history" });
    }

    const history = await listFundSharePriceHistory(db, fundId, 100);
    const userImpacts = await db
      .from("fund_share_price_user_impacts")
      .select("*")
      .eq("user_id", userId)
      .eq("fund_id", fundId)
      .order("created_at", { ascending: false })
      .limit(200);
    if (userImpacts.error) {
      return res.status(500).json({ success: false, message: "Failed to load user impacts", error: userImpacts.error.message });
    }

    return res.json({
      success: true,
      data: {
        history,
        yourImpacts: (userImpacts.data || []).map((row: Record<string, unknown>) => ({
          id: String(row.id ?? ""),
          priceHistoryId: String(row.price_history_id ?? ""),
          effectiveDate: history.find((h) => h.id === String(row.price_history_id))?.effectiveDate ?? null,
          units: String(row.units ?? "0"),
          priorValue: String(row.prior_value ?? "0"),
          newValue: String(row.new_value ?? "0"),
          valueDelta: String(row.value_delta ?? "0"),
          createdAt: String(row.created_at ?? ""),
        })),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load share price history",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

fundsRoutes.get("/api/funds/:fund/purchase-availability", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const fundParam = String(req.params.fund || "").trim();
    const fundId = Number(fundParam);
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const snapshot = await loadFundShareAvailability(db, fundId);
    if (snapshot == null) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    return res.json({
      success: true,
      data: {
        fundId: String(snapshot.fundId),
        totalShares: snapshot.totalShares,
        sharePrice: snapshot.sharePrice == null ? null : String(snapshot.sharePrice),
        allocatedShares: snapshot.allocatedShares,
        pendingShares: snapshot.pendingShares,
        availableShares: snapshot.availableShares,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load share availability",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

fundsRoutes.get("/api/funds/:fund", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const fundParam = String(req.params.fund || "").trim();
    if (!fundParam) return res.status(400).json({ success: false, message: "Fund id is required" });

    let fundQuery = await db.from("funds").select("*").eq("id", fundParam).limit(1).maybeSingle();

    // Keep backward compatibility when client sends a slug/text id.
    if ((!fundQuery.data || fundQuery.error) && isNaN(Number(fundParam))) {
      fundQuery = await db.from("funds").select("*").or(`slug.eq.${fundParam},name.ilike.${fundParam}`).limit(1).maybeSingle();
    }

    if (fundQuery.error) {
      return res.status(500).json({ success: false, message: "Failed to fetch fund detail", error: fundQuery.error.message });
    }
    if (!fundQuery.data) return res.status(404).json({ success: false, message: "Fund not found" });

    const fundBase = mapFundRow(fundQuery.data);
    const fundIdForMetrics = Number(fundBase.id);
    const shareMetricsByFundId = await loadAdminFundsListShareMetrics(db, [fundQuery.data]);
    const shareMetrics =
      Number.isFinite(fundIdForMetrics) && fundIdForMetrics > 0
        ? shareMetricsByFundId.get(fundIdForMetrics)
        : undefined;
    const fund = {
      ...fundBase,
      investorCount: shareMetrics?.sharePurchaserCount ?? fundBase.investorCount,
    };
    const userId = getAuthenticatedUserId(req);
    let investedAmount: string | null = null;
    let currentValue: string | null = null;

    if (userId != null) {
      const fundIdNum = Number(fund.id);
      const allocationResult = await db
        .from("allocations")
        .select("*")
        .eq("user_id", userId)
        .eq("fund_id", fundIdNum)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!allocationResult.error && allocationResult.data) {
        const sharePriceForReplay = parseSharePrice(fundQuery.data.share_price);
        const sharePriceHistory = await listFundSharePriceHistory(db, fundIdNum, 200);
        const replayOptions = {
          sharePriceHistory: sharePriceHistory.map((row) => ({
            effective_date: row.effectiveDate,
            share_price: row.sharePrice,
          })),
          fallbackSharePrice: sharePriceForReplay,
        };
        const fundTxResult = await db
          .from("fund_transactions")
          .select(
            "type,amount,shares,reinvested_shares,dividend_share_price,status,effective_date,created_at"
          )
          .eq("user_id", userId)
          .eq("fund_id", fundIdNum)
          .in("status", ["Completed", "completed"]);
        if (!fundTxResult.error && Array.isArray(fundTxResult.data)) {
          const ledger = computeFundLedgerBalances(fundTxResult.data, replayOptions);
          investedAmount = String(ledger.costBasis.toFixed(2));
          const replayed = replayShareAllocationFromTransactions(
            fundTxResult.data,
            sharePriceForReplay,
            replayOptions
          );
          if (replayed) {
            currentValue = String(replayed.currentValue.toFixed(2));
          } else {
            currentValue = String(allocationResult.data.current_value ?? "0");
          }
        } else {
          investedAmount = String(allocationResult.data.invested_amount ?? allocationResult.data.amount ?? allocationResult.data.current_value ?? "0");
          currentValue = String(allocationResult.data.current_value ?? "0");
        }
      }
    }

    let sharesOwned: string | null = null;
    if (userId != null) {
      const fundIdNum = Number(fund.id);
      const sharePriceForPosition = parseSharePrice(fundQuery.data.share_price);
      const sharePriceHistoryForPosition = await listFundSharePriceHistory(db, fundIdNum, 200);
      const replayOptionsForPosition = {
        sharePriceHistory: sharePriceHistoryForPosition.map((row) => ({
          effective_date: row.effectiveDate,
          share_price: row.sharePrice,
        })),
        fallbackSharePrice: sharePriceForPosition,
      };
      const fundTxForShares = await db
        .from("fund_transactions")
        .select(
          "type,amount,shares,reinvested_shares,dividend_share_price,status,effective_date,created_at"
        )
        .eq("user_id", userId)
        .eq("fund_id", fundIdNum)
        .in("status", ["Completed", "completed"]);
      if (!fundTxForShares.error && Array.isArray(fundTxForShares.data)) {
        const replayed = replayShareAllocationFromTransactions(
          fundTxForShares.data,
          sharePriceForPosition,
          replayOptionsForPosition
        );
        if (replayed && replayed.units > 0) {
          sharesOwned = String(replayed.units);
          if (currentValue == null) {
            currentValue = String(replayed.currentValue.toFixed(2));
          }
        }
      }
    }

    if (investedAmount == null) {
      investedAmount = fundQuery.data.your_invested_amount == null ? null : String(fundQuery.data.your_invested_amount);
    }
    if (currentValue == null) {
      currentValue = fundQuery.data.your_current_value == null ? null : String(fundQuery.data.your_current_value);
    }

    let gainLoss: string | null = null;
    let returnPct: number | null = null;
    let todayGainLoss: string | null = null;
    let todayGainLossPct: number | null = null;
    let todayGainLossDate: string | null = null;
    let dailyGainLossHistory: Array<{ date: string; gainLoss: string; gainLossPct: number | null }> = [];
    if (investedAmount !== null && currentValue !== null) {
      const investedNum = Number(investedAmount);
      const currentNum = Number(currentValue);
      if (!Number.isNaN(investedNum) && !Number.isNaN(currentNum) && investedNum > 0) {
        returnPct = ((currentNum - investedNum) / investedNum) * 100;
      }
    }

    if (userId != null) {
      const fundIdNum = Number(fund.id);
      const txForDailyResult = await db
        .from("fund_transactions")
        .select("type,amount,effective_date,created_at,status")
        .eq("user_id", userId)
        .eq("fund_id", fundIdNum)
        .in("status", ["Completed", "completed"]);

      if (!txForDailyResult.error && Array.isArray(txForDailyResult.data)) {
        const dayDelta = new Map<string, number>();
        let cumulativeGainLoss = 0;
        for (const tx of txForDailyResult.data) {
          const type = normalizeFundTxType(tx.type);
          if (type !== "gain" && type !== "loss") continue;
          const amount = Number(tx.amount ?? 0);
          if (!Number.isFinite(amount)) continue;
          const isoDate = toIsoDate(tx.effective_date) ?? toIsoDate(tx.created_at);
          if (!isoDate) continue;
          const signed = type === "loss" ? -Math.abs(amount) : Math.abs(amount);
          cumulativeGainLoss += signed;
          dayDelta.set(isoDate, (dayDelta.get(isoDate) ?? 0) + signed);
        }
        gainLoss = String(cumulativeGainLoss);

        const dates = [...dayDelta.keys()].sort((a, b) => a.localeCompare(b));
        if (dates.length > 0) {
          const todayIso = new Date().toISOString().slice(0, 10);
          const selectedDate = dayDelta.has(todayIso) ? todayIso : dates[dates.length - 1];
          const selectedDelta = dayDelta.get(selectedDate) ?? 0;
          todayGainLossDate = selectedDate;
          todayGainLoss = String(selectedDelta);

          const currentNum = Number(currentValue ?? 0);
          const previousValue = currentNum - selectedDelta;
          if (Number.isFinite(previousValue) && previousValue > 0) {
            todayGainLossPct = (selectedDelta / previousValue) * 100;
          }
        }

        const currentNum = Number(currentValue ?? 0);
        if (Number.isFinite(currentNum)) {
          const last30DatesAsc: string[] = [];
          for (let i = 29; i >= 0; i -= 1) {
            const date = new Date();
            date.setUTCDate(date.getUTCDate() - i);
            last30DatesAsc.push(date.toISOString().slice(0, 10));
          }

          let runningEndValue = currentNum;
          const historyDesc: Array<{ date: string; gainLoss: string; gainLossPct: number | null }> = [];

          for (let i = last30DatesAsc.length - 1; i >= 0; i -= 1) {
            const date = last30DatesAsc[i];
            const delta = dayDelta.get(date) ?? 0;
            const startValue = runningEndValue - delta;
            const pct = Number.isFinite(startValue) && startValue > 0 ? (delta / startValue) * 100 : null;
            historyDesc.push({
              date,
              gainLoss: String(delta),
              gainLossPct: pct,
            });
            runningEndValue = startValue;
          }

          dailyGainLossHistory = historyDesc;
        }
      }
    }

    // Table may not be present in all environments; fail-soft to keep endpoint stable.
    let performance: Array<{ date: string; returnPct: number | null; benchmarkPct: number | null; commentary: string | null }> = [];
    const perfResult = await db
      .from("fund_performance")
      .select("*")
      .eq("fund_id", fund.id)
      .order("date", { ascending: true });
    if (!perfResult.error && perfResult.data) {
      performance = perfResult.data.map((row: any) => ({
        date: row.date ?? String(row.created_at ?? "").slice(0, 10),
        returnPct: row.return_pct == null ? null : Number(row.return_pct),
        benchmarkPct: row.benchmark_pct == null ? null : Number(row.benchmark_pct),
        commentary: row.commentary ?? null,
      }));
    }

    let distributions: Array<{ paymentDate: string; amount: string; type: string; description: string | null }> = [];
    const distResult = await db
      .from("fund_distributions")
      .select("*")
      .eq("fund_id", fund.id)
      .order("payment_date", { ascending: false });
    if (!distResult.error && distResult.data) {
      distributions = distResult.data.map((row: any) => ({
        paymentDate: row.payment_date ?? String(row.created_at ?? "").slice(0, 10),
        amount: String(row.amount ?? "0"),
        type: row.type ?? "distribution",
        description: row.description ?? null,
      }));
    }

    const sharePriceNum = parseSharePrice(fundQuery.data.share_price);
    const performanceYtdPct = compoundFundPerformanceYtdPct(performance);
    const sharePriceYtdPct =
      Number.isFinite(fundIdForMetrics) && fundIdForMetrics > 0 && sharePriceNum != null
        ? await computeSharePriceYtdPct(db, fundIdForMetrics, sharePriceNum)
        : null;
    const totalSharesNum = parseTotalShares(fundQuery.data.total_shares);
    const perfectedEquityPct =
      totalSharesNum != null && totalSharesNum > 0 && shareMetrics != null
        ? Number(((shareMetrics.soldShares / totalSharesNum) * 100).toFixed(2))
        : null;
    const fundForResponse = {
      ...fund,
      perfectedEquityPct,
      fundYtdPct: sharePriceYtdPct ?? performanceYtdPct,
    };

    return res.json({
      success: true,
      data: {
        fund: fundForResponse,
        performance,
        yourPosition: {
          investedAmount,
          currentValue,
          sharesOwned,
          gainLoss,
          returnPct,
          todayGainLoss,
          todayGainLossPct,
          todayGainLossDate,
          dailyGainLossHistory,
        },
        distributions,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch fund detail",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

fundsRoutes.post("/api/funds/requests", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (await hasPendingSignupSignature(db, userId)) {
      return res.status(403).json({
        success: false,
        message: "Complete your required signup document signing before submitting fund requests.",
      });
    }

    const requestType = String(req.body?.requestType || "");
    const fundId = String(req.body?.fundId || "");
    const reason = req.body?.reason ?? null;
    const notes = req.body?.notes ?? null;
    if (!["add_funds", "withdrawal"].includes(requestType)) {
      return res.status(400).json({ success: false, message: "Invalid request type" });
    }
    if (!fundId) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const fundResult = await db
      .from("funds")
      .select("id,name,min_investment,published,share_price,total_shares,sell_shares_enabled")
      .eq("id", fundId)
      .limit(1)
      .maybeSingle();
    if (fundResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund" });
    }
    if (!fundResult.data) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }
    if (requestType === "withdrawal" && fundResult.data.sell_shares_enabled === false) {
      return res.status(422).json({
        success: false,
        message: "Share sales are not currently enabled for this investment. Please contact your administrator.",
      });
    }
    const fundName = String(fundResult.data.name || "Fund").trim();
    const sharePrice = parseSharePrice(fundResult.data.share_price);
    const totalShares = parseTotalShares(fundResult.data.total_shares);
    let resolved =
      requestType === "add_funds"
        ? resolveSharePurchaseInput(req.body, sharePrice)
        : { amount: 0, shares: null as number | null, error: null as string | null };
    if (requestType === "add_funds" && resolved.error != null) {
      return res.status(400).json({ success: false, message: resolved.error });
    }
    let amountNum = resolved.amount;
    let requestedShares = resolved.shares;

    if (requestType === "add_funds") {
      const existingPurchaseRequests = await db
        .from(REQUEST_TABLE_NAME)
        .select("id,status")
        .eq("user_id", userId)
        .eq("fund_id", fundId)
        .eq("request_type", "add_funds");
      if (existingPurchaseRequests.error) {
        return res.status(500).json({ success: false, message: "Failed to validate existing fund requests" });
      }
      const hasPendingPurchase = (existingPurchaseRequests.data || []).some(
        (row: { status?: unknown }) => String(row?.status ?? "").trim().toLowerCase() === "pending"
      );
      if (hasPendingPurchase) {
        return res.status(422).json({
          success: false,
          message:
            "You already have a pending share purchase request for this investment. Please wait for administrator approval or decline before submitting another purchase.",
        });
      }

      if (sharePrice != null) {
        const minPurchaseShares = parseMinPurchaseShares(fundResult.data.min_investment);
        if (
          minPurchaseShares != null &&
          requestedShares != null &&
          requestedShares < minPurchaseShares
        ) {
          return res.status(422).json({
            success: false,
            message: `Minimum purchase is ${minPurchaseShares} share${minPurchaseShares === 1 ? "" : "s"} for this fund`,
          });
        }
      } else {
        const minInvestment = Number(fundResult.data.min_investment ?? 0);
        if (Number.isFinite(minInvestment) && minInvestment > 0 && amountNum < minInvestment) {
          return res.status(422).json({ success: false, message: "Purchase amount is below the minimum for this fund" });
        }
      }
      if (requestedShares != null) {
        const availability = await loadFundShareAvailability(db, Number(fundId));
        if (availability != null) {
          const capacityError = checkSharePurchaseCapacity(availability, requestedShares);
          if (capacityError != null) {
            return res.status(422).json({ success: false, message: capacityError });
          }
        }
      }
    }

    if (requestType === "withdrawal") {
      const allocationResult = await db
        .from("allocations")
        .select("current_value,units")
        .eq("user_id", userId)
        .eq("fund_id", fundId)
        .limit(1)
        .maybeSingle();

      if (allocationResult.error || !allocationResult.data) {
        return res.status(422).json({ success: false, message: "No withdrawable balance in selected fund" });
      }

      const sharePriceHistoryForWithdraw = await listFundSharePriceHistory(db, Number(fundId), 200);
      const replayOptionsForWithdraw = {
        sharePriceHistory: sharePriceHistoryForWithdraw.map((row) => ({
          effective_date: row.effectiveDate,
          share_price: row.sharePrice,
        })),
        fallbackSharePrice: sharePrice,
      };
      const fundTxForWithdraw = await db
        .from("fund_transactions")
        .select(
          "amount,type,shares,reinvested_shares,dividend_share_price,effective_date,created_at,status"
        )
        .eq("user_id", userId)
        .eq("fund_id", fundId);
      if (fundTxForWithdraw.error) {
        return res.status(500).json({ success: false, message: "Failed to validate withdrawal balance" });
      }
      const fundTxRows = fundTxForWithdraw.data || [];
      const ledger = computeFundLedgerBalances(fundTxRows, replayOptionsForWithdraw);
      const replayed = replayShareAllocationFromTransactions(
        fundTxRows,
        sharePrice,
        replayOptionsForWithdraw
      );
      const storedCurrentValue = replayed?.currentValue ?? Number(allocationResult.data.current_value ?? 0);
      const availableShares = replayed?.units ?? Number(allocationResult.data.units ?? 0);
      const dividendsTotal = ledger.dividendsBalance;
      const usesSharePricing = sharePrice != null;
      const withdrawableShares = computeWithdrawableShares({
        units: availableShares,
        dividendsTotal,
        sharePrice,
        usesSharePricing,
      });

      // Subtract any pending withdrawal requests for this user+fund so an investor
      // cannot stack duplicate requests that, together, exceed their position.
      // Approved/rejected/cancelled requests are intentionally excluded — only
      // 'pending' rows count. Status comparison is case-insensitive to tolerate
      // any historical capitalization (e.g. "Pending").
      const pendingWithdrawals = await db
        .from(REQUEST_TABLE_NAME)
        .select("amount,shares,status,request_type")
        .eq("user_id", userId)
        .eq("fund_id", fundId)
        .eq("request_type", "withdrawal");
      if (pendingWithdrawals.error) {
        return res.status(500).json({ success: false, message: "Failed to validate withdrawal balance" });
      }
      let pendingShares = 0;
      let pendingAmount = 0;
      for (const row of pendingWithdrawals.data || []) {
        const rowStatus = String(row?.status ?? "").trim().toLowerCase();
        if (rowStatus !== "pending") continue;

        const sharesNum = Number(row?.shares ?? 0);
        const amt = Number(row?.amount ?? 0);
        if (Number.isFinite(sharesNum) && sharesNum > 0) {
          pendingShares = roundPurchaseShares(pendingShares + sharesNum);
        } else if (
          sharePrice != null &&
          sharePrice > 0 &&
          Number.isFinite(amt) &&
          amt > 0
        ) {
          // Legacy row without an explicit shares column — infer from amount.
          pendingShares = roundPurchaseShares(pendingShares + amt / sharePrice);
        }
        if (Number.isFinite(amt) && amt > 0) {
          pendingAmount += amt;
        }
      }

      resolved =
        usesSharePricing && sharePrice != null
          ? resolveWithdrawalInput(
              req.body,
              sharePrice,
              Math.max(0, withdrawableShares.maxWithdrawableShares - pendingShares)
            )
          : resolveBalanceAdjustmentAmount(req.body);
      if (resolved.error != null) {
        return res.status(400).json({ success: false, message: resolved.error });
      }
      amountNum = resolved.amount;
      requestedShares = resolved.shares;

      if (usesSharePricing && sharePrice != null) {
        if (withdrawableShares.maxWithdrawableShares <= 0) {
          return res.status(422).json({ success: false, message: "No withdrawable shares in selected fund" });
        }
        const remainingShares = withdrawableShares.maxWithdrawableShares - pendingShares;
        if (remainingShares <= 0) {
          return res.status(422).json({
            success: false,
            message: `You already have ${pendingShares} share${pendingShares === 1 ? "" : "s"} pending withdrawal for this investment`,
          });
        }
        if (requestedShares != null && requestedShares > remainingShares + 1e-9) {
          return res.status(422).json({
            success: false,
            message: `Only ${remainingShares} share${remainingShares === 1 ? "" : "s"} can still be requested (you have ${pendingShares} pending)`,
          });
        }
      } else {
        const withdrawable = computeWithdrawableBalance({
          currentValue: storedCurrentValue,
          dividendsTotal,
          units: availableShares,
          sharePrice,
          usesSharePricing,
        });
        if (!Number.isFinite(withdrawable.total) || withdrawable.total <= 0) {
          return res.status(422).json({ success: false, message: "No withdrawable balance in selected fund" });
        }
        const remainingAmount = Math.max(0, withdrawable.total - pendingAmount);
        if (amountNum > remainingAmount + 0.01) {
          return res.status(422).json({
            success: false,
            message:
              pendingAmount > 0
                ? "Amount exceeds your remaining balance after pending withdrawal requests"
                : "Amount exceeds your available balance",
          });
        }
      }
    }

    const wireReference =
      requestType === "add_funds" ? `WIRE-${String(fundId).replace(/-/g, "").slice(0, 6).toUpperCase()}-${String(userId).padStart(4, "0")}-${Date.now()}` : null;
    const amount = amountNum.toFixed(2);

    const payload = {
      user_id: userId,
      request_type: requestType,
      fund_id: fundId,
      amount,
      shares: requestedShares == null ? null : formatSharesForStorage(requestedShares),
      share_price: sharePrice != null ? sharePrice.toFixed(4) : null,
      reason,
      notes,
      status: "pending",
      wire_reference: wireReference,
    };

    const inserted = await db.from(REQUEST_TABLE_NAME).insert([payload]).select("*").limit(1).maybeSingle();
    if (inserted.error) {
      return res.status(500).json({ success: false, message: "Failed to create fund request", error: inserted.error.message });
    }
 
    const data = inserted.data ?? {
      id: wireReference,
      user_id: userId,
      request_type: requestType,
      status: "pending",
      wire_reference: wireReference,
      amount,
      fund_id: fundId,
    };

    const requestId = String(data.id);
    const userResult = await db
      .from("users")
      .select("id,email,username,first_name,last_name,address_one,address_two,city,state,zip_code,country")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    const investorResult = await db
      .from("investors")
      .select("address_line1,address_line2,city,state,zip_code,country")
      .eq("investor_id", userId)
      .limit(1)
      .maybeSingle();

    const email = String(userResult.data?.email || "").trim().toLowerCase();
    const username = String(userResult.data?.username || "").trim();
    const firstName = String(userResult.data?.first_name || "").trim();
    const lastName = String(userResult.data?.last_name || "").trim();
    const investorAddress = investorResult.data;
    const userAddress = userResult.data;
    const clientAddress = formatPandaDocClientAddress({
      addressLine1:
        String(investorAddress?.address_line1 || userAddress?.address_one || "").trim() || null,
      addressLine2:
        String(investorAddress?.address_line2 || userAddress?.address_two || "").trim() || null,
      city: String(investorAddress?.city || userAddress?.city || "").trim() || null,
      state: String(investorAddress?.state || userAddress?.state || "").trim() || null,
      zipCode: String(investorAddress?.zip_code || userAddress?.zip_code || "").trim() || null,
      country: String(investorAddress?.country || userAddress?.country || "").trim() || null,
    });

    if (email !== "" && requestType === "add_funds") {
      notifyFundRequestStatusEmail(db, {
        status: "submitted",
        toEmail: email,
        firstName,
        lastName,
        fundName,
        requestType,
        amount,
        shares: requestedShares == null ? null : String(requestedShares),
        rejectionReason: null,
        requestId,
      });

      notifySharePurchaseAdmins(db, {
        investorEmail: email,
        investorFirstName: firstName,
        investorLastName: lastName,
        fundName,
        requestType,
        amount,
        shares: requestedShares == null ? null : String(requestedShares),
        requestId,
      });
    }

    if (email !== "" && requestType === "withdrawal") {
      notifyFundRequestStatusEmail(db, {
        status: "submitted",
        toEmail: email,
        firstName,
        lastName,
        fundName,
        requestType,
        amount,
        shares: requestedShares == null ? null : String(requestedShares),
        rejectionReason: null,
        requestId,
      });

      notifyWithdrawalAdmins(db, {
        investorEmail: email,
        investorFirstName: firstName,
        investorLastName: lastName,
        fundName,
        requestType,
        amount,
        shares: requestedShares == null ? null : String(requestedShares),
        requestId,
      });
    }

    if (email !== "") {
      try {
        const pandaDoc = await createFundRequestPandaDoc({
          userId,
          fundId,
          fundName,
          requestId,
          requestType: requestType as "add_funds" | "withdrawal",
          amount,
          shares: requestedShares == null ? null : formatSharesForStorage(requestedShares),
          clientAddress,
          email,
          firstName,
          lastName,
          username,
        });
        const signatureInsert = await db
          .from("document_signatures")
          .insert([
            {
              user_id: userId,
              fund_id: Number.isFinite(Number(fundId)) ? Number(fundId) : null,
              name: pandaDoc.name,
              category: "Fund Request",
              file_url: "",
              requires_signature: true,
              status: pandaDoc.status,
              pandadoc_document_id: pandaDoc.documentId,
              pandadoc_recipient_email: pandaDoc.recipientEmail,
            },
          ])
          .select("id")
          .maybeSingle();
        if (!signatureInsert.error && signatureInsert.data?.id != null) {
          notifyDocumentChange(db, {
            userId,
            documentId: signatureInsert.data.id,
            name: pandaDoc.name,
            status: pandaDoc.status,
            category: "Fund Request",
            eventType: "created",
          });
        }

        // Purchase shares only: also provision the optional step-2 template so it
        // can open immediately after the investor finishes the primary agreement.
        if (requestType === "add_funds") {
          try {
            const secondPandaDoc = await createFundRequestSecondPandaDoc({
              userId,
              fundId,
              fundName,
              requestId,
              amount,
              shares: requestedShares == null ? null : formatSharesForStorage(requestedShares),
              clientAddress,
              email,
              firstName,
              lastName,
              username,
            });
            if (secondPandaDoc != null) {
              const secondInsert = await db
                .from("document_signatures")
                .insert([
                  {
                    user_id: userId,
                    fund_id: Number.isFinite(Number(fundId)) ? Number(fundId) : null,
                    name: secondPandaDoc.name,
                    category: "Fund Request",
                    file_url: "",
                    requires_signature: true,
                    status: secondPandaDoc.status,
                    pandadoc_document_id: secondPandaDoc.documentId,
                    pandadoc_recipient_email: secondPandaDoc.recipientEmail,
                  },
                ])
                .select("id")
                .maybeSingle();
              if (!secondInsert.error && secondInsert.data?.id != null) {
                notifyDocumentChange(db, {
                  userId,
                  documentId: secondInsert.data.id,
                  name: secondPandaDoc.name,
                  status: secondPandaDoc.status,
                  category: "Fund Request",
                  eventType: "created",
                });
              }
            }
          } catch (secondPandaError) {
            console.warn(
              "PandaDoc step-2 provisioning failed during purchase request; primary document kept.",
              secondPandaError,
            );
          }
        }
      } catch (pandaError) {
        const fallbackName = `Fund Request Agreement - ${requestType === "add_funds" ? "Add Funds" : "Withdrawal"} - ${fundName} #${requestId}`;
        const fallbackInsert = await db
          .from("document_signatures")
          .insert([
            {
              user_id: userId,
              fund_id: Number.isFinite(Number(fundId)) ? Number(fundId) : null,
              name: fallbackName,
              category: "Fund Request",
              file_url: "",
              requires_signature: true,
              status: PANDADOC_FALLBACK_STATUS,
              pandadoc_recipient_email: email,
            },
          ])
          .select("id")
          .maybeSingle();
        if (!fallbackInsert.error && fallbackInsert.data?.id != null) {
          notifyDocumentChange(db, {
            userId,
            documentId: fallbackInsert.data.id,
            name: fallbackName,
            status: PANDADOC_FALLBACK_STATUS,
            category: "Fund Request",
            eventType: "created",
          });
        }
        console.warn("PandaDoc provisioning failed during fund request creation, fallback used.", pandaError);
      }
    }

    return res.status(201).json({
      success: true,
      data: {
        id: String(data.id),
        requestType: data.request_type ?? requestType,
        status: data.status ?? "pending",
        wireReference: data.wire_reference ?? wireReference,
        amount: String(data.amount ?? amount),
        fundId: String(data.fund_id ?? fundId),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to create fund request",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});
