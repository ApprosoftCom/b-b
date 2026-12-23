import { Router, type Request } from "express";
import jwt from "jsonwebtoken";
import { getReactiveClient } from "../../reactive";
import {
  ConsentValidationError,
  getCurrentConsentsForUser,
  parseAndValidateSettingsConsents,
  applyConsentDecisions,
  CONSENT_SOURCE_SETTINGS,
} from "../../services/consentService";

export const consentRoutes = Router();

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
  const cookieToken = req.cookies?.access_token;
  return typeof cookieToken === "string" && cookieToken ? cookieToken : null;
}

type AccessJwtPayload = { sub: string; type?: string };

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

function clientIp(req: Request): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim() !== "") {
    return forwarded.split(",")[0]?.trim() ?? null;
  }
  return req.ip ?? null;
}

consentRoutes.get("/api/me/consents", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) {
      return res.status(401).json({ success: false, error: "Not authenticated" });
    }

    const userId = Number(auth.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ success: false, error: "Not authenticated" });
    }

    const db = getReactiveClient() as any;
    const consents = await getCurrentConsentsForUser(db, userId);

    return res.json({
      success: true,
      data: { consents },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Failed to load consents",
      message: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

consentRoutes.put("/api/me/consents", async (req, res) => {
  try {
    const auth = verifyAccessToken(req);
    if (!auth) {
      return res.status(401).json({ success: false, error: "Not authenticated" });
    }

    const userId = Number(auth.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ success: false, error: "Not authenticated" });
    }

    let decisions;
    try {
      decisions = parseAndValidateSettingsConsents(req.body?.consents);
    } catch (error) {
      if (error instanceof ConsentValidationError) {
        return res.status(400).json({
          success: false,
          error: "Validation failed",
          message: error.message,
        });
      }
      throw error;
    }

    const db = getReactiveClient() as any;
    await applyConsentDecisions(
      db,
      userId,
      decisions,
      CONSENT_SOURCE_SETTINGS,
      clientIp(req),
      typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    );

    const consents = await getCurrentConsentsForUser(db, userId);

    return res.json({
      success: true,
      data: { consents },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Failed to update consents",
      message: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});
