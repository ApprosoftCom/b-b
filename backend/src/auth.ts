import jwt from "jsonwebtoken";
import type { Request, Response } from "express";

type Role = "investor" | "admin";

const ACCESS_TTL_SEC = 15 * 60; // 15 min
const REFRESH_TTL_SEC = 30 * 24 * 60 * 60; // 30 days

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

function generateTokenPair(userId: string, role: Role) {
  const accessToken = jwt.sign(
    { sub: userId, role, type: "access" },
    env("JWT_ACCESS_SECRET"),
    { expiresIn: ACCESS_TTL_SEC }
  );

  const refreshToken = jwt.sign(
    { sub: userId, role, type: "refresh" },
    env("JWT_REFRESH_SECRET"),
    { expiresIn: REFRESH_TTL_SEC }
  );

  return { accessToken, refreshToken };
}

// Optional in-memory revoked set (clears on restart)
const revokedRefreshTokens = new Set<string>();

export function loginHandler(req: Request, res: Response) {
  // after credential validation...
  const userId = "user-id";
  const role: Role = "investor";

  const tokens = generateTokenPair(userId, role);

  const secure = process.env.NODE_ENV === "production";

  res.cookie("access_token", tokens.accessToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    maxAge: ACCESS_TTL_SEC * 1000,
    path: "/",
  });

  res.cookie("refresh_token", tokens.refreshToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    maxAge: REFRESH_TTL_SEC * 1000,
    path: "/api/auth/refresh",
  });

  res.json({ success: true });
}

export function refreshHandler(req: Request, res: Response) {
  const token = req.cookies?.refresh_token;
  if (!token) return res.status(401).json({ error: "Missing refresh token" });
  if (revokedRefreshTokens.has(token)) {
    return res.status(401).json({ error: "Refresh token revoked" });
  }

  try {
    const payload = jwt.verify(token, env("JWT_REFRESH_SECRET")) as {
      sub: string;
      role: Role;
      type: string;
    };

    if (payload.type !== "refresh") {
      return res.status(401).json({ error: "Invalid token type" });
    }

    // Rotate tokens
    revokedRefreshTokens.add(token);
    const tokens = generateTokenPair(payload.sub, payload.role);

    const secure = process.env.NODE_ENV === "production";
    res.cookie("access_token", tokens.accessToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      maxAge: ACCESS_TTL_SEC * 1000,
      path: "/",
    });
    res.cookie("refresh_token", tokens.refreshToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      maxAge: REFRESH_TTL_SEC * 1000,
      path: "/api/auth/refresh",
    });

    return res.json({ success: true });
  } catch {
    return res.status(401).json({ error: "Invalid or expired refresh token" });
  }
}

export function logoutHandler(req: Request, res: Response) {
  const token = req.cookies?.refresh_token;
  if (token) revokedRefreshTokens.add(token);

  res.clearCookie("access_token", { path: "/" });
  res.clearCookie("refresh_token", { path: "/api/auth/refresh" });
  res.json({ success: true });
}