import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import {
  evaluateUserSession,
  respondSessionExpired,
  touchUserActivity,
} from "../auth/sessionPolicy";

type AccessJwtPayload = {
  sub: string;
  type?: string;
};

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) {
    throw new Error("Missing JWT_ACCESS_SECRET");
  }
  return value;
}

function getAccessToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const cookieToken = req.cookies?.access_token;
  return typeof cookieToken === "string" && cookieToken !== "" ? cookieToken : null;
}

function shouldSkipSessionActivityCheck(req: Request): boolean {
  const path = req.path.toLowerCase();
  const method = req.method.toUpperCase();

  if (path.startsWith("/uploads")) {
    return true;
  }

  if (path.startsWith("/api/public/")) {
    return true;
  }

  if (!path.startsWith("/api/")) {
    return true;
  }

  if (path === "/api/auth/login" && method === "POST") return true;
  if (path === "/api/auth/register" && method === "POST") return true;
  if (path === "/api/auth/refresh" && method === "POST") return true;
  if (path === "/api/auth/logout" && method === "POST") return true;
  if (path === "/api/auth/forgot-password" && method === "POST") return true;
  if (path === "/api/auth/reset-password" && method === "POST") return true;
  if (path.startsWith("/api/auth/login/mfa/") && method === "POST") return true;
  if (path === "/api/auth/session" && method === "GET") return true;
  if (path.startsWith("/api/admin/impersonate/") && method === "POST") return true;

  return false;
}

/**
 * Enforces idle session timeout for authenticated API traffic and keeps last_activity_at fresh.
 */
export async function sessionActivityMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (shouldSkipSessionActivityCheck(req)) {
    next();
    return;
  }

  const token = getAccessToken(req);
  if (token == null) {
    next();
    return;
  }

  try {
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") {
      next();
      return;
    }

    const userId = Number(payload.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      next();
      return;
    }

    const status = await evaluateUserSession(userId);
    if (status === "expired") {
      respondSessionExpired(res);
      return;
    }
    if (status === "missing") {
      next();
      return;
    }

    await touchUserActivity(userId);
    next();
  } catch {
    next();
  }
}
