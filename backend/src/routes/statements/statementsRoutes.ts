import { Router } from "express";
import fs from "fs";
import jwt from "jsonwebtoken";
import path from "path";
import { ensureStatementsTable, getReactiveClient } from "../../reactive";

export const statementsRoutes = Router();

const STATEMENTS_PUBLIC_PATH = "/uploads/statements";
const statementsDir = path.resolve(process.cwd(), "public", "uploads", "statements");
const MAX_STATEMENT_BYTES = 15 * 1024 * 1024;

type AccessJwtPayload = { sub: string; type?: string };

type ResolveStatementsUserResult =
  | { ok: true; userId: number }
  | { ok: false; status: number; message: string };

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function getAccessToken(req: any): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const c = req.cookies?.access_token;
  return typeof c === "string" && c ? c : null;
}

function getAuthenticatedUserId(req: any): number | null {
  try {
    const token = getAccessToken(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    const id = Number(payload.sub);
    return Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

/** Investors see only their statements; admins may pass userId to view/save for another user. */
async function resolveStatementsUserId(
  req: any,
  db: any,
  requestedRaw: string
): Promise<ResolveStatementsUserResult> {
  const authenticatedUserId = getAuthenticatedUserId(req);
  if (authenticatedUserId == null) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }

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

async function isAdminCaller(db: any, authenticatedUserId: number): Promise<boolean> {
  const callerResult = await db.from("users").select("id,role").eq("id", authenticatedUserId).limit(1).maybeSingle();
  if (callerResult.error || callerResult.data == null) return false;
  const role = String(callerResult.data.role ?? "").trim().toLowerCase();
  return role === "admin" || role === "super_admin";
}

/** Strips an optional data-URI prefix and returns the decoded PDF bytes. */
function decodePdfBase64(raw: unknown): Buffer | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const marker = "base64,";
  const markerIndex = raw.indexOf(marker);
  const base64 = (markerIndex === -1 ? raw : raw.slice(markerIndex + marker.length)).replace(/\s/g, "");
  if (base64 === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length === 0 || buffer.length > MAX_STATEMENT_BYTES) return null;
  if (buffer.subarray(0, 4).toString("latin1") !== "%PDF") return null;
  return buffer;
}

/** Keeps stored files inside the statements directory regardless of the persisted URL. */
function resolveStatementFilePath(fileUrl: string): string | null {
  const trimmed = String(fileUrl ?? "").trim();
  if (!trimmed.startsWith(`${STATEMENTS_PUBLIC_PATH}/`)) return null;
  const fileName = path.basename(trimmed);
  if (fileName === "" || fileName === "." || fileName === "..") return null;
  const resolved = path.resolve(statementsDir, fileName);
  return resolved.startsWith(statementsDir) ? resolved : null;
}

function mapStatementRow(row: any) {
  return {
    id: String(row.id ?? ""),
    period: String(row.period ?? ""),
    type: String(row.type ?? "Quarterly"),
    fileUrl: String(row.file_url ?? ""),
    generatedAt: row.generated_at ?? row.created_at ?? null,
  };
}

statementsRoutes.get("/api/statements", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const resolved = await resolveStatementsUserId(req, db, String(req.query.userId ?? "").trim());
    if (!resolved.ok) {
      return res.status(resolved.status).json({ success: false, message: resolved.message });
    }
    await ensureStatementsTable();

    const result = await db
      .from("statements")
      .select("*")
      .eq("user_id", resolved.userId)
      .order("generated_at", { ascending: false });
    if (result.error) {
      return res.status(500).json({ success: false, message: "Failed to load statements", error: result.error.message });
    }

    const statements = (result.data || []).map(mapStatementRow);
    return res.json({ success: true, data: { statements } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load statements",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

/** Records a downloaded statement so it stays available under /statements. */
statementsRoutes.post("/api/statements", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const resolved = await resolveStatementsUserId(req, db, String(body.userId ?? req.query.userId ?? "").trim());
    if (!resolved.ok) {
      return res.status(resolved.status).json({ success: false, message: resolved.message });
    }
    await ensureStatementsTable();

    const period = String(body.period ?? "").trim();
    const type = String(body.type ?? "").trim() || "Transactions";
    if (period === "") {
      return res.status(400).json({ success: false, message: "Statement period is required" });
    }

    const pdf = decodePdfBase64(body.fileBase64);
    if (pdf == null) {
      return res.status(400).json({ success: false, message: "A valid PDF file is required" });
    }

    fs.mkdirSync(statementsDir, { recursive: true });
    const fileName = `statement-${resolved.userId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`;
    fs.writeFileSync(path.join(statementsDir, fileName), pdf);
    const fileUrl = `${STATEMENTS_PUBLIC_PATH}/${fileName}`;

    const generatedAt = new Date().toISOString();
    const inserted = await db
      .from("statements")
      .insert([{ user_id: resolved.userId, period, type, file_url: fileUrl, generated_at: generatedAt }])
      .select("*")
      .limit(1)
      .maybeSingle();

    if (inserted.error) {
      fs.rmSync(path.join(statementsDir, fileName), { force: true });
      return res.status(500).json({ success: false, message: "Failed to save statement", error: inserted.error.message });
    }

    const row = inserted.data ?? {};
    return res.status(201).json({
      success: true,
      data: {
        statement: mapStatementRow({
          ...row,
          period: row.period ?? period,
          type: row.type ?? type,
          file_url: row.file_url ?? fileUrl,
          generated_at: row.generated_at ?? generatedAt,
        }),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to save statement",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

statementsRoutes.delete("/api/statements/:id", async (req, res) => {
  try {
    const authenticatedUserId = getAuthenticatedUserId(req);
    if (authenticatedUserId == null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    await ensureStatementsTable();
    const db = getReactiveClient() as any;

    const statementId = Number(req.params.id);
    if (!Number.isFinite(statementId) || statementId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid statement id" });
    }

    const existing = await db.from("statements").select("*").eq("id", statementId).limit(1).maybeSingle();
    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to delete statement", error: existing.error.message });
    }
    if (existing.data == null) {
      return res.status(404).json({ success: false, message: "Statement not found" });
    }

    const ownerId = Number(existing.data.user_id);
    if (ownerId !== authenticatedUserId) {
      const admin = await isAdminCaller(db, authenticatedUserId);
      if (!admin) {
        return res.status(404).json({ success: false, message: "Statement not found" });
      }
    }

    const deleted = await db.from("statements").delete().eq("id", statementId);
    if (deleted.error) {
      return res.status(500).json({ success: false, message: "Failed to delete statement", error: deleted.error.message });
    }

    const filePath = resolveStatementFilePath(String(existing.data.file_url ?? ""));
    if (filePath != null) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Row is already gone; a leftover file must not fail the request.
      }
    }

    return res.json({ success: true, message: "Statement deleted" });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to delete statement",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});
