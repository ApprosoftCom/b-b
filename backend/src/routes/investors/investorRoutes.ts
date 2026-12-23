import { Router, type Request } from "express";
import jwt from "jsonwebtoken";
import { getReactiveClient } from "../../reactive";
import { formatDateOnlyForApi } from "../../utils/dateOnly";
import { hasTransactionalConsent } from "../../services/consentService";

export const investorRoutes = Router();

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) {
    throw new Error("Missing JWT_ACCESS_SECRET");
  }
  return value;
}

function getAccessToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const c = req.cookies?.access_token;
  return typeof c === "string" && c ? c : null;
}

type AccessJwtPayload = { sub: string; type?: string; exp?: number };

function verifyAccessToken(req: Request): AccessJwtPayload | null {
  try {
    const token = getAccessToken(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    return payload;
  } catch {
    return null;
  }
}

function mapInvestorRow(investor: Record<string, unknown>, userId: number) {
  return {
    investorId: Number(investor.investor_id),
    userId,
    firstName: investor.first_name ?? "",
    lastName: investor.last_name ?? "",
    email: investor.email ?? "",
    dateOfBirth: formatDateOnlyForApi(investor.date_of_birth),
    phone: investor.phone ?? "",
    addressLine1: investor.address_line1 ?? "",
    addressLine2: investor.address_line2 ?? "",
    city: investor.city ?? "",
    state: investor.state ?? "",
    zipCode: investor.zip_code ?? "",
    country: investor.country ?? "",
    kycStatus: investor.kyc_status ?? "pending",
    status: investor.status ?? "active",
    createdAt: investor.created_at ?? null,
    updatedAt: investor.updated_at ?? null,
  };
}

function mapPreferences(row: any) {
  return {
    notifyRequestUpdates: Boolean(row.notify_request_updates ?? true),
    notifyMonthlyPerformance: Boolean(row.notify_monthly_performance ?? true),
    notifyNewDocument: Boolean(row.notify_new_document ?? true),
    notifyNewStatement: Boolean(row.notify_new_statement ?? true),
    mfaEnabled: Boolean(row.mfa_enabled ?? false),
  };
}

function currentSessionFromRequest(req: Request, auth: AccessJwtPayload) {
  const now = new Date().toISOString();
  return {
    sessionId: 0,
    ipAddress: req.ip ?? null,
    userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    expiresAt: auth.exp ? new Date(auth.exp * 1000).toISOString() : null,
    createdAt: now,
    isCurrent: true,
  };
}

investorRoutes.get("/api/investors/user/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const db = getReactiveClient() as any;
    if (!Number.isFinite(userId)) {
      return res.status(400).json({ success: false, message: "Invalid user id" });
    }

    const { data: userRow, error: userError } = await db
      .from("users")
      .select("id,investor_id")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (userError) {
      return res.status(500).json({ success: false, message: "Failed to load investor profile" });
    }

    const mappedInvestorId = Number(userRow?.investor_id ?? userId);

    const { data: investor, error } = await db
      .from("investors")
      .select("*")
      .eq("investor_id", mappedInvestorId)
      .limit(1)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ success: false, message: "Failed to load investor profile" });
    }
    if (!investor) {
      return res.status(404).json({ success: false, message: "Investor profile not found" });
    }

    return res.json({
      success: true,
      message: "Investor profile fetched",
      data: mapInvestorRow(investor, userId),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load investor profile" });
  }
});

investorRoutes.put("/api/auth/investors/:investorId", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const investorId = Number(req.params.investorId);
    if (!Number.isFinite(investorId)) {
      return res.status(400).json({ success: false, message: "Invalid investor id" });
    }

    const db = getReactiveClient() as any;
    const { data: row, error: fetchError } = await db
      .from("investors")
      .select("*")
      .eq("investor_id", investorId)
      .maybeSingle();

    if (fetchError) {
      return res.status(500).json({ success: false, message: "Failed to load investor profile" });
    }
    if (!row) {
      return res.status(404).json({ success: false, message: "Investor profile not found" });
    }

    const { data: authUserRow, error: authUserError } = await db
      .from("users")
      .select("id,investor_id")
      .eq("id", Number(auth.sub))
      .limit(1)
      .maybeSingle();
    if (authUserError || !authUserRow?.id) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (Number(authUserRow.investor_id ?? authUserRow.id) !== investorId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const body = req.body ?? {};
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    const stringFields: [string, string][] = [
      ["firstName", "first_name"],
      ["lastName", "last_name"],
      ["phone", "phone"],
      ["addressLine1", "address_line1"],
      ["addressLine2", "address_line2"],
      ["city", "city"],
      ["state", "state"],
      ["zipCode", "zip_code"],
      ["country", "country"],
    ];

    for (const [camel, snake] of stringFields) {
      if (body[camel] !== undefined) {
        patch[snake] = String(body[camel] ?? "");
      }
    }

    const { data: updated, error: updateError } = await db
      .from("investors")
      .update(patch)
      .eq("investor_id", investorId)
      .select("*")
      .maybeSingle();

    if (updateError) {
      return res.status(500).json({ success: false, message: "Failed to update investor profile" });
    }
    if (!updated) {
      return res.status(404).json({ success: false, message: "Investor profile not found" });
    }

    const userStringFields: [string, string][] = [
      ["firstName", "first_name"],
      ["lastName", "last_name"],
      ["phone", "phone"],
      ["addressLine1", "address_one"],
      ["addressLine2", "address_two"],
      ["city", "city"],
      ["state", "state"],
      ["zipCode", "zip_code"],
      ["country", "country"],
    ];
    const userPatch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    for (const [camel, snake] of userStringFields) {
      if (body[camel] !== undefined) {
        userPatch[snake] = String(body[camel] ?? "");
      }
    }
    if (Object.keys(userPatch).length > 1) {
      const { error: userUpdateError } = await db
        .from("users")
        .update(userPatch)
        .eq("id", Number(authUserRow.id));
      if (userUpdateError) {
        return res.status(500).json({ success: false, message: "Failed to update investor profile" });
      }
    }

    return res.json({
      success: true,
      message: "Investor profile updated",
      data: mapInvestorRow(updated, Number(authUserRow.id)),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to update investor profile" });
  }
});

investorRoutes.get("/api/investors/preferences", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(auth.sub);
    if (!Number.isFinite(userId)) return res.status(401).json({ success: false, message: "Unauthorized" });

    const db = getReactiveClient() as any;
    const result = await db
      .from("users")
      .select("notify_request_updates,notify_monthly_performance,notify_new_document,notify_new_statement,mfa_enabled")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (result.error || !result.data) return res.status(500).json({ success: false, message: "Failed to load preferences" });

    return res.json({
      success: true,
      data: mapPreferences(result.data),
    });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load preferences" });
  }
});

investorRoutes.put("/api/investors/preferences", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(auth.sub);
    if (!Number.isFinite(userId)) return res.status(401).json({ success: false, message: "Unauthorized" });

    const db = getReactiveClient() as any;

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    const fields: Array<[string, string]> = [
      ["notifyRequestUpdates", "notify_request_updates"],
      ["notifyMonthlyPerformance", "notify_monthly_performance"],
      ["notifyNewDocument", "notify_new_document"],
      ["notifyNewStatement", "notify_new_statement"],
      ["mfaEnabled", "mfa_enabled"],
    ];

    const wantsEmailPreferenceChange =
      (req.body?.notifyRequestUpdates !== undefined && Boolean(req.body.notifyRequestUpdates)) ||
      (req.body?.notifyNewDocument !== undefined && Boolean(req.body.notifyNewDocument));

    if (wantsEmailPreferenceChange) {
      const allowed = await hasTransactionalConsent(db, userId);
      if (!allowed) {
        return res.status(400).json({
          success: false,
          message:
            "Enable transactional communications under Settings → Communications before turning on email notifications.",
        });
      }
    }

    for (const [camel, snake] of fields) {
      if (req.body?.[camel] !== undefined) {
        patch[snake] = Boolean(req.body[camel]);
      }
    }

    const updated = await db
      .from("users")
      .update(patch)
      .eq("id", userId)
      .select("notify_request_updates,notify_monthly_performance,notify_new_document,notify_new_statement,mfa_enabled")
      .limit(1)
      .maybeSingle();
    if (updated.error || !updated.data) return res.status(500).json({ success: false, message: "Failed to update preferences" });
    return res.json({ success: true, message: "Preferences updated", data: mapPreferences(updated.data) });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to update preferences" });
  }
});

investorRoutes.get("/api/investors/sessions", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(auth.sub);
    if (!Number.isFinite(userId)) return res.status(401).json({ success: false, message: "Unauthorized" });
    const db = getReactiveClient() as any;
    const sessions = await db
      .from("user_sessions")
      .select("session_id,ip_address,user_agent,expires_at,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (sessions.error) return res.status(500).json({ success: false, message: "Failed to load sessions" });
    const mapped = (sessions.data || []).map((session: any) => ({
      sessionId: Number(session.session_id),
      ipAddress: session.ip_address ?? null,
      userAgent: session.user_agent ?? null,
      expiresAt: session.expires_at ?? null,
      createdAt: session.created_at ?? null,
      isCurrent: false,
    }));
    const currentSession = currentSessionFromRequest(req, auth);
    return res.json({ success: true, data: { sessions: [currentSession, ...mapped] } });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to load sessions" });
  }
});

investorRoutes.delete("/api/investors/sessions/:sessionId", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(auth.sub);
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(userId) || !Number.isFinite(sessionId)) return res.status(400).json({ success: false, message: "Invalid session id" });
    const db = getReactiveClient() as any;
    const existing = await db
      .from("user_sessions")
      .select("refresh_token")
      .eq("user_id", userId)
      .eq("session_id", sessionId)
      .limit(1)
      .maybeSingle();
    if (existing.error) return res.status(500).json({ success: false, message: "Failed to revoke session" });
    if (!existing.data?.refresh_token) return res.status(404).json({ success: false, message: "Session not found" });

    try {
      const refreshSecret = process.env.JWT_REFRESH_SECRET?.trim().replace(/^"|"$/g, "");
      if (refreshSecret) {
        jwt.verify(String(existing.data.refresh_token), refreshSecret);
      }
    } catch {
      // Continue deleting stale or malformed session rows.
    }

    const deleted = await db.from("user_sessions").delete().eq("user_id", userId).eq("session_id", sessionId);
    if (deleted.error) return res.status(500).json({ success: false, message: "Failed to revoke session" });
    return res.json({ success: true, message: "Session revoked" });
  } catch {
    return res.status(500).json({ success: false, message: "Failed to revoke session" });
  }
});
