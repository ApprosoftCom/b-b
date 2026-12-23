import { parseSharePrice } from "../utils/fundShares";

export interface SharePriceHistoryRow {
  id: string;
  fundId: string;
  effectiveDate: string;
  previousSharePrice: string | null;
  sharePrice: string;
  changePct: number | null;
  note: string | null;
  createdBy: number | null;
  createdAt: string;
  impactedUsers?: number;
}

export interface SharePriceUserImpactRow {
  id: string;
  priceHistoryId: string;
  userId: number;
  fundId: string;
  allocationId: string | null;
  units: string;
  priorValue: string;
  newValue: string;
  valueDelta: string;
  userEmail?: string;
  userFirstName?: string;
  userLastName?: string;
  createdAt: string;
}

function mapHistoryRow(row: Record<string, unknown>): SharePriceHistoryRow {
  return {
    id: String(row.id ?? ""),
    fundId: String(row.fund_id ?? ""),
    effectiveDate: String(row.effective_date ?? "").slice(0, 10),
    previousSharePrice: row.previous_share_price == null ? null : String(row.previous_share_price),
    sharePrice: String(row.share_price ?? "0"),
    changePct: row.change_pct == null ? null : Number(row.change_pct),
    note: row.note == null ? null : String(row.note),
    createdBy: row.created_by == null ? null : Number(row.created_by),
    createdAt: String(row.created_at ?? new Date().toISOString()),
  };
}

export async function listFundSharePriceHistory(
  db: { from: (table: string) => any },
  fundId: number,
  limit = 50
): Promise<SharePriceHistoryRow[]> {
  const result = await db
    .from("fund_share_price_history")
    .select("*")
    .eq("fund_id", fundId)
    .order("effective_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (result.error) {
    throw new Error(result.error.message || "Failed to load share price history");
  }
  return (result.data || []).map((row: Record<string, unknown>) => mapHistoryRow(row));
}

export async function loadSharePriceHistoryByFundIds(
  db: { from: (table: string) => any },
  fundIds: number[]
): Promise<Map<number, Array<{ effective_date: string; share_price: string; created_at?: string }>>> {
  const byFund = new Map<number, Array<{ effective_date: string; share_price: string; created_at?: string }>>();
  if (fundIds.length === 0) {
    return byFund;
  }
  const result = await db
    .from("fund_share_price_history")
    .select("fund_id,effective_date,share_price,created_at")
    .in("fund_id", fundIds);
  if (result.error) {
    return byFund;
  }
  for (const row of result.data || []) {
    const fundId = Number(row.fund_id);
    if (!Number.isFinite(fundId)) {
      continue;
    }
    const list = byFund.get(fundId) ?? [];
    list.push({
      effective_date: String(row.effective_date ?? ""),
      share_price: String(row.share_price ?? ""),
      created_at: row.created_at == null ? undefined : String(row.created_at),
    });
    byFund.set(fundId, list);
  }
  return byFund;
}

export async function listSharePriceUserImpacts(
  db: { from: (table: string) => any },
  priceHistoryId: number
): Promise<SharePriceUserImpactRow[]> {
  const result = await db
    .from("fund_share_price_user_impacts")
    .select("*")
    .eq("price_history_id", priceHistoryId)
    .order("created_at", { ascending: false });
  if (result.error) {
    throw new Error(result.error.message || "Failed to load user impacts");
  }
  return (result.data || []).map((row: Record<string, unknown>) => ({
    id: String(row.id ?? ""),
    priceHistoryId: String(row.price_history_id ?? ""),
    userId: Number(row.user_id ?? 0),
    fundId: String(row.fund_id ?? ""),
    allocationId: row.allocation_id == null ? null : String(row.allocation_id),
    units: String(row.units ?? "0"),
    priorValue: String(row.prior_value ?? "0"),
    newValue: String(row.new_value ?? "0"),
    valueDelta: String(row.value_delta ?? "0"),
    createdAt: String(row.created_at ?? new Date().toISOString()),
  }));
}

export async function seedInitialSharePriceHistory(
  db: { from: (table: string) => any },
  fundId: number,
  sharePrice: number,
  createdBy: number | null = null
): Promise<void> {
  const existing = await db
    .from("fund_share_price_history")
    .select("id")
    .eq("fund_id", fundId)
    .limit(1);
  if (existing.error) {
    throw new Error(existing.error.message || "Failed to check share price history");
  }
  if ((existing.data || []).length > 0) {
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const insert = await db.from("fund_share_price_history").insert([
    {
      fund_id: fundId,
      effective_date: today,
      previous_share_price: null,
      share_price: sharePrice.toFixed(4),
      change_pct: null,
      note: "Initial share price",
      created_by: createdBy,
    },
  ]);
  if (insert.error) {
    throw new Error(insert.error.message || "Failed to seed share price history");
  }
}

export async function applySharePriceMark(
  db: { from: (table: string) => any },
  params: {
    fundId: number;
    newSharePrice: number;
    previousSharePrice?: number | null;
    effectiveDate?: string;
    note?: string | null;
    createdBy?: number | null;
    skipIfUnchanged?: boolean;
    updateFundRow?: boolean;
  }
): Promise<{ applied: boolean; historyId: string | null; impactedCount: number }> {
  const {
    fundId,
    newSharePrice,
    createdBy = null,
    skipIfUnchanged = true,
    updateFundRow = true,
    previousSharePrice: previousSharePriceOverride,
  } = params;
  if (!Number.isFinite(newSharePrice) || newSharePrice <= 0) {
    throw new Error("Share price must be greater than zero");
  }

  const fundResult = await db.from("funds").select("share_price").eq("id", fundId).limit(1).maybeSingle();
  if (fundResult.error) {
    throw new Error(fundResult.error.message || "Failed to load fund");
  }
  if (!fundResult.data) {
    throw new Error("Fund not found");
  }

  const previousPrice =
    previousSharePriceOverride !== undefined
      ? previousSharePriceOverride
      : parseSharePrice(fundResult.data.share_price);
  if (skipIfUnchanged && previousPrice != null && Math.abs(previousPrice - newSharePrice) < 0.0001) {
    return { applied: false, historyId: null, impactedCount: 0 };
  }

  const effectiveDate = (params.effectiveDate ?? new Date().toISOString().slice(0, 10)).slice(0, 10);
  const changePct =
    previousPrice != null && previousPrice > 0
      ? Number((((newSharePrice - previousPrice) / previousPrice) * 100).toFixed(4))
      : null;
  const autoNote = `Share price mark ${effectiveDate}`;
  const note = params.note?.trim() ? params.note.trim() : autoNote;

  const historyInsert = await db
    .from("fund_share_price_history")
    .insert([
      {
        fund_id: fundId,
        effective_date: effectiveDate,
        previous_share_price: previousPrice == null ? null : previousPrice.toFixed(4),
        share_price: newSharePrice.toFixed(4),
        change_pct: changePct,
        note,
        created_by: createdBy,
      },
    ])
    .select("id")
    .limit(1)
    .maybeSingle();
  if (historyInsert.error || !historyInsert.data) {
    throw new Error(historyInsert.error?.message || "Failed to record share price history");
  }
  const historyId = Number(historyInsert.data.id);

  if (updateFundRow) {
    const fundUpdate = await db
      .from("funds")
      .update({ share_price: newSharePrice.toFixed(4), updated_at: new Date().toISOString() })
      .eq("id", fundId);
    if (fundUpdate.error) {
      throw new Error(fundUpdate.error.message || "Failed to update fund share price");
    }
  }

  const allocationsResult = await db
    .from("allocations")
    .select("id,user_id,current_value,units")
    .eq("fund_id", fundId);
  if (allocationsResult.error) {
    throw new Error(allocationsResult.error.message || "Failed to load allocations");
  }

  let impactedCount = 0;
  for (const row of allocationsResult.data || []) {
    const allocationId = Number(row.id);
    const userId = Number(row.user_id);
    const units = Number(row.units ?? 0);
    const priorValue = Number(row.current_value ?? 0);
    if (!Number.isFinite(allocationId) || !Number.isFinite(userId)) {
      continue;
    }

    const newValue = units > 0 ? Number((units * newSharePrice).toFixed(2)) : priorValue;
    const valueDelta = Number((newValue - priorValue).toFixed(2));

    const allocationUpdate = await db
      .from("allocations")
      .update({ current_value: newValue.toFixed(2), updated_at: new Date().toISOString() })
      .eq("id", allocationId);
    if (allocationUpdate.error) {
      throw new Error(allocationUpdate.error.message || "Failed to update allocation value");
    }

    const impactInsert = await db.from("fund_share_price_user_impacts").insert([
      {
        price_history_id: historyId,
        user_id: userId,
        fund_id: fundId,
        allocation_id: allocationId,
        units: units.toFixed(6),
        prior_value: priorValue.toFixed(2),
        new_value: newValue.toFixed(2),
        value_delta: valueDelta.toFixed(2),
      },
    ]);
    if (impactInsert.error) {
      throw new Error(impactInsert.error.message || "Failed to record user impact");
    }

    if (Math.abs(valueDelta) >= 0.005) {
      const priorMarkTx = await db
        .from("fund_transactions")
        .select("id,type,amount")
        .eq("user_id", userId)
        .eq("fund_id", fundId)
        .eq("note", autoNote);
      if (priorMarkTx.error) {
        throw new Error(priorMarkTx.error.message || "Failed to load prior share price transactions");
      }
      if ((priorMarkTx.data || []).length > 0) {
        const cleanup = await db
          .from("fund_transactions")
          .delete()
          .eq("user_id", userId)
          .eq("fund_id", fundId)
          .eq("note", autoNote);
        if (cleanup.error) {
          throw new Error(cleanup.error.message || "Failed to clean up prior share price transactions");
        }
      }

      const txInsert = await db.from("fund_transactions").insert([
        {
          user_id: userId,
          fund_id: fundId,
          type: valueDelta >= 0 ? "Gain" : "Loss",
          amount: Math.abs(valueDelta).toFixed(2),
          status: "Completed",
          note: autoNote,
          created_by: createdBy,
          effective_date: effectiveDate,
        },
      ]);
      if (txInsert.error) {
        throw new Error(txInsert.error.message || "Failed to record share price transaction");
      }
    }

    impactedCount += 1;
  }

  return { applied: true, historyId: String(historyId), impactedCount };
}

export async function computeSharePriceYtdPct(
  db: { from: (table: string) => any },
  fundId: number,
  currentSharePrice: number
): Promise<number | null> {
  if (!Number.isFinite(currentSharePrice) || currentSharePrice <= 0) {
    return null;
  }

  const yearStart = `${new Date().getUTCFullYear()}-01-01`;
  const historyResult = await db
    .from("fund_share_price_history")
    .select("share_price,effective_date")
    .eq("fund_id", fundId)
    .order("effective_date", { ascending: true });
  if (historyResult.error) {
    return null;
  }

  const rows = (historyResult.data || []) as Array<{ share_price: unknown; effective_date: string }>;
  if (rows.length === 0) {
    return null;
  }

  let baselinePrice: number | null = null;
  for (const row of rows) {
    const date = String(row.effective_date ?? "").slice(0, 10);
    const price = parseSharePrice(row.share_price);
    if (price == null) continue;
    if (date <= yearStart) {
      baselinePrice = price;
    } else if (baselinePrice == null && date.startsWith(String(new Date().getUTCFullYear()))) {
      baselinePrice = price;
      break;
    }
  }

  if (baselinePrice == null) {
    const firstInYear = rows.find((row) =>
      String(row.effective_date ?? "").slice(0, 10).startsWith(String(new Date().getUTCFullYear()))
    );
    baselinePrice = firstInYear ? parseSharePrice(firstInYear.share_price) : parseSharePrice(rows[0]?.share_price);
  }

  if (baselinePrice == null || baselinePrice <= 0) {
    return null;
  }

  return Number((((currentSharePrice - baselinePrice) / baselinePrice) * 100).toFixed(4));
}

export function markToMarketAllocation(params: {
  units: number;
  sharePrice: number | null;
  investedAmount: number;
  storedCurrentValue: number;
  txGainLoss: number;
  performanceYtdPct: number | null;
  sharePriceYtdPct: number | null;
}): {
  currentValue: number;
  gainLoss: number;
  fundYtdPct: number | null;
  usesSharePricing: boolean;
} {
  const { units, sharePrice, investedAmount, storedCurrentValue, txGainLoss, performanceYtdPct, sharePriceYtdPct } =
    params;

  if (sharePrice != null && units > 0) {
    const marketValue = Number((units * sharePrice).toFixed(2));
    const txAdjustment = Number.isFinite(txGainLoss) ? txGainLoss : 0;
    const portfolioValue =
      Number.isFinite(storedCurrentValue) && storedCurrentValue > 0
        ? Number(storedCurrentValue.toFixed(2))
        : Number((marketValue + txAdjustment).toFixed(2));
    const gainLoss = Number((portfolioValue - investedAmount).toFixed(2));
    return {
      currentValue: portfolioValue,
      gainLoss,
      fundYtdPct: sharePriceYtdPct ?? performanceYtdPct,
      usesSharePricing: true,
    };
  }

  return {
    currentValue: storedCurrentValue,
    gainLoss: txGainLoss,
    fundYtdPct: performanceYtdPct,
    usesSharePricing: false,
  };
}
