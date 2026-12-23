import type { Request, Response, Router } from "express";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";

export const LOG_LEVELS: Record<string, number> = {
  debug: 100,
  info: 200,
  notice: 300,
  warning: 400,
  error: 500,
  critical: 600,
  alert: 700,
  emergency: 800,
};

type AccessJwtPayload = { sub: string; type?: string };

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function getAccessUserId(req: Request): number | null {
  const auth = req.headers.authorization;
  let token: string | null = null;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    token = auth.slice(7).trim();
  } else if (typeof req.cookies?.access_token === "string" && req.cookies.access_token) {
    token = req.cookies.access_token;
  }
  if (!token) return null;
  try {
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    const userId = Number(payload.sub);
    return Number.isFinite(userId) ? userId : null;
  } catch {
    return null;
  }
}

function parseJsonValue(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed != null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { value: raw };
    }
  }
  return { value: raw };
}

function parseJsonOrNull(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null;
  return parseJsonValue(raw);
}

function mapSystemSetting(row: Record<string, unknown>) {
  return {
    settingId: Number(row.setting_id ?? row.settingId),
    settingKey: String(row.setting_key ?? row.settingKey ?? ""),
    settingValue: parseJsonValue(row.setting_value ?? row.settingValue),
    description: row.description == null ? null : String(row.description),
    updatedBy: row.updated_by == null && row.updatedBy == null ? null : Number(row.updated_by ?? row.updatedBy),
    createdAt: String(row.created_at ?? row.createdAt ?? ""),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? ""),
  };
}

function mapErrorLog(row: Record<string, unknown>) {
  return {
    errorId: Number(row.error_id ?? row.errorId),
    level: String(row.level ?? ""),
    levelValue: Number(row.level_value ?? row.levelValue),
    errorCode: row.error_code == null && row.errorCode == null ? null : String(row.error_code ?? row.errorCode),
    message: String(row.message ?? ""),
    stackTrace: row.stack_trace == null && row.stackTrace == null ? null : String(row.stack_trace ?? row.stackTrace),
    requestUri: row.request_uri == null && row.requestUri == null ? null : String(row.request_uri ?? row.requestUri),
    requestMethod:
      row.request_method == null && row.requestMethod == null ? null : String(row.request_method ?? row.requestMethod),
    userId: row.user_id == null && row.userId == null ? null : Number(row.user_id ?? row.userId),
    username: row.username == null ? null : String(row.username),
    userEmail: row.user_email == null && row.userEmail == null ? null : String(row.user_email ?? row.userEmail),
    sessionId: row.session_id == null && row.sessionId == null ? null : Number(row.session_id ?? row.sessionId),
    sessionCreatedAt:
      row.session_created_at == null && row.sessionCreatedAt == null
        ? null
        : String(row.session_created_at ?? row.sessionCreatedAt),
    ipAddress: row.ip_address == null && row.ipAddress == null ? null : String(row.ip_address ?? row.ipAddress),
    userAgent: row.user_agent == null && row.userAgent == null ? null : String(row.user_agent ?? row.userAgent),
    requestBody: parseJsonOrNull(row.request_body ?? row.requestBody),
    context: parseJsonOrNull(row.context),
    resolvedAt: row.resolved_at == null && row.resolvedAt == null ? null : String(row.resolved_at ?? row.resolvedAt),
    resolvedBy: row.resolved_by == null && row.resolvedBy == null ? null : Number(row.resolved_by ?? row.resolvedBy),
    resolvedByUsername:
      row.resolved_by_username == null && row.resolvedByUsername == null
        ? null
        : String(row.resolved_by_username ?? row.resolvedByUsername),
    resolutionNotes:
      row.resolution_notes == null && row.resolutionNotes == null
        ? null
        : String(row.resolution_notes ?? row.resolutionNotes),
    createdAt: String(row.created_at ?? row.createdAt ?? ""),
    isResolved: Boolean(row.is_resolved ?? row.isResolved),
  };
}

function validateLogLevelThreshold(value: Record<string, unknown>): string | null {
  const level = typeof value.level === "string" ? value.level : "";
  const levelValue = Number(value.value);
  if (!level || !Object.prototype.hasOwnProperty.call(LOG_LEVELS, level)) {
    return "Invalid log level";
  }
  if (levelValue !== LOG_LEVELS[level]) {
    return `Level value mismatch for '${level}'`;
  }
  return null;
}

export function attachSuperAdminObservabilityRoutes(router: Router, pool: Pool): void {
  router.get("/api/super-admin/settings", async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT setting_id, setting_key, setting_value, description, updated_by, created_at, updated_at
         FROM system_settings
         ORDER BY setting_key`
      );
      return res.json({
        success: true,
        data: {
          settings: result.rows.map((row) => mapSystemSetting(row)),
          logLevels: LOG_LEVELS,
        },
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load system settings",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });

  router.patch("/api/super-admin/settings/:key", async (req, res) => {
    try {
      const userId = getAccessUserId(req);
      if (userId == null) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const key = String(req.params.key || "").trim();
      if (!key) {
        return res.status(400).json({ success: false, message: "Setting key is required" });
      }

      const body = req.body as { value?: unknown; level?: string };
      if (body.value === undefined && key !== "log_level_threshold") {
        return res.status(400).json({ success: false, message: "value is required" });
      }

      let settingValue: Record<string, unknown>;
      if (key === "log_level_threshold" && typeof body.level === "string") {
        const level = body.level.trim();
        if (!Object.prototype.hasOwnProperty.call(LOG_LEVELS, level)) {
          return res.status(400).json({ success: false, message: "Invalid log level" });
        }
        settingValue = { value: LOG_LEVELS[level], level };
      } else {
        const rawValue = body.value;
        settingValue =
          typeof rawValue === "object" && rawValue != null && !Array.isArray(rawValue)
            ? (rawValue as Record<string, unknown>)
            : { value: rawValue };
      }

      if (key === "log_level_threshold") {
        const validationError = validateLogLevelThreshold(settingValue);
        if (validationError) {
          return res.status(400).json({ success: false, message: validationError });
        }
      }

      if (key === "error_log_retention_days") {
        const retention = Number(settingValue.value);
        if (!Number.isFinite(retention) || retention < 0) {
          return res.status(400).json({
            success: false,
            message: "Retention days must be 0 or greater (0 = indefinite)",
          });
        }
      }

      const existing = await pool.query(
        "SELECT setting_id FROM system_settings WHERE setting_key = $1 LIMIT 1",
        [key]
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ success: false, message: `Setting '${key}' not found` });
      }

      const updated = await pool.query(
        `UPDATE system_settings
         SET setting_value = $1::jsonb, updated_by = $2, updated_at = NOW()
         WHERE setting_key = $3
         RETURNING setting_id, setting_key, setting_value, description, updated_by, created_at, updated_at`,
        [JSON.stringify(settingValue), userId, key]
      );

      const row = updated.rows[0] as Record<string, unknown>;
      return res.json({
        success: true,
        message: `Setting '${key}' updated successfully`,
        data: mapSystemSetting(row),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to update system setting",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });

  router.get("/api/super-admin/error-logs", async (req, res) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 25));
      const offset = (page - 1) * limit;

      const conditions: string[] = [];
      const params: unknown[] = [];
      let paramIndex = 1;

      const level = typeof req.query.level === "string" ? req.query.level.trim() : "";
      if (level) {
        conditions.push(`level = $${paramIndex++}`);
        params.push(level);
      }

      const minLevelValue = Number(req.query.minLevelValue);
      if (Number.isFinite(minLevelValue) && minLevelValue > 0) {
        conditions.push(`level_value >= $${paramIndex++}`);
        params.push(minLevelValue);
      }

      const userIdFilter = Number(req.query.userId);
      if (Number.isFinite(userIdFilter) && userIdFilter > 0) {
        conditions.push(`user_id = $${paramIndex++}`);
        params.push(userIdFilter);
      }

      if (req.query.resolved === "true") {
        conditions.push("resolved_at IS NOT NULL");
      } else if (req.query.resolved === "false") {
        conditions.push("resolved_at IS NULL");
      }

      const startDate = typeof req.query.startDate === "string" ? req.query.startDate.trim() : "";
      if (startDate) {
        conditions.push(`created_at >= $${paramIndex++}`);
        params.push(startDate);
      }

      const endDate = typeof req.query.endDate === "string" ? req.query.endDate.trim() : "";
      if (endDate) {
        conditions.push(`created_at <= $${paramIndex++}`);
        params.push(endDate);
      }

      const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
      if (search) {
        conditions.push(
          `(message ILIKE $${paramIndex} OR error_code ILIKE $${paramIndex} OR request_uri ILIKE $${paramIndex})`
        );
        params.push(`%${search}%`);
        paramIndex++;
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      const sortColumnMap: Record<string, string> = {
        errorId: "error_id",
        level: "level",
        levelValue: "level_value",
        message: "message",
        requestUri: "request_uri",
        userId: "user_id",
        resolvedAt: "resolved_at",
        createdAt: "created_at",
      };
      const sortByKey = typeof req.query.sortBy === "string" ? req.query.sortBy : "createdAt";
      const sortColumn = sortColumnMap[sortByKey] ?? "created_at";
      const sortOrder = String(req.query.sortOrder || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";

      const countResult = await pool.query(
        `SELECT COUNT(*)::int AS total FROM error_logs_detailed ${whereClause}`,
        params
      );
      const total = Number(countResult.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listResult = await pool.query(
        `SELECT * FROM error_logs_detailed ${whereClause}
         ORDER BY ${sortColumn} ${sortOrder}
         LIMIT $${paramIndex++} OFFSET $${paramIndex}`,
        listParams
      );

      const countsResult = await pool.query(
        `SELECT level, COUNT(*)::int AS count
         FROM error_logs
         WHERE resolved_at IS NULL
         GROUP BY level
         ORDER BY get_log_level_value(level) DESC`
      );
      const countsByLevel: Record<string, number> = {};
      for (const row of countsResult.rows) {
        countsByLevel[String(row.level)] = Number(row.count);
      }

      const unresolvedResult = await pool.query(
        "SELECT COUNT(*)::int AS count FROM error_logs WHERE resolved_at IS NULL"
      );
      const unresolvedCount = Number(unresolvedResult.rows[0]?.count ?? 0);

      return res.json({
        success: true,
        data: {
          errors: listResult.rows.map((row) => mapErrorLog(row as Record<string, unknown>)),
          pagination: {
            total,
            page,
            limit,
            totalPages: limit > 0 ? Math.ceil(total / limit) : 0,
          },
          summary: {
            countsByLevel,
            unresolvedCount,
          },
          logLevels: LOG_LEVELS,
        },
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load error logs",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });

  router.get("/api/super-admin/error-logs/:id", async (req, res) => {
    try {
      const errorId = Number(req.params.id);
      if (!Number.isInteger(errorId) || errorId <= 0) {
        return res.status(400).json({ success: false, message: "Invalid error log ID" });
      }

      const result = await pool.query("SELECT * FROM error_logs_detailed WHERE error_id = $1 LIMIT 1", [errorId]);
      if (result.rows.length === 0) {
        return res.status(404).json({ success: false, message: "Error log not found" });
      }

      return res.json({
        success: true,
        data: mapErrorLog(result.rows[0] as Record<string, unknown>),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load error log",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });

  router.patch("/api/super-admin/error-logs/:id/resolve", async (req, res) => {
    try {
      const userId = getAccessUserId(req);
      if (userId == null) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }

      const errorId = Number(req.params.id);
      if (!Number.isInteger(errorId) || errorId <= 0) {
        return res.status(400).json({ success: false, message: "Invalid error log ID" });
      }

      const notes = String((req.body as { notes?: string })?.notes ?? "").trim();
      if (!notes) {
        return res.status(400).json({ success: false, message: "Resolution notes are required" });
      }

      const existing = await pool.query(
        "SELECT error_id, resolved_at FROM error_logs WHERE error_id = $1 LIMIT 1",
        [errorId]
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ success: false, message: "Error log not found" });
      }
      if (existing.rows[0].resolved_at != null) {
        return res.status(409).json({ success: false, message: "Error is already resolved" });
      }

      const updated = await pool.query(
        `UPDATE error_logs
         SET resolved_at = NOW(), resolved_by = $1, resolution_notes = $2
         WHERE error_id = $3 AND resolved_at IS NULL
         RETURNING error_id`,
        [userId, notes, errorId]
      );
      if (updated.rowCount === 0) {
        return res.status(500).json({ success: false, message: "Failed to resolve error" });
      }

      const detail = await pool.query("SELECT * FROM error_logs_detailed WHERE error_id = $1 LIMIT 1", [errorId]);
      return res.json({
        success: true,
        message: "Error resolved successfully",
        data: mapErrorLog(detail.rows[0] as Record<string, unknown>),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to resolve error log",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });

  router.delete("/api/super-admin/error-logs", async (req, res) => {
    try {
      const idsRaw = (req.body as { ids?: unknown })?.ids;
      if (!Array.isArray(idsRaw)) {
        return res.status(400).json({ success: false, message: "ids array is required" });
      }

      const ids = idsRaw
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (ids.length === 0) {
        return res.status(400).json({ success: false, message: "At least one valid ID is required" });
      }

      const placeholders = ids.map((_, index) => `$${index + 1}`).join(", ");
      const deleted = await pool.query(`DELETE FROM error_logs WHERE error_id IN (${placeholders})`, ids);

      return res.json({
        success: true,
        message: `Deleted ${String(deleted.rowCount ?? 0)} error log(s)`,
        data: {
          deletedCount: deleted.rowCount ?? 0,
          requestedCount: ids.length,
        },
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to delete error logs",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  });
}
