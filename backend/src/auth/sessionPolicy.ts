import type { Response } from "express";
import { getReactiveClient } from "../reactive";

export const ACCESS_COOKIE = "access_token";
export const REFRESH_COOKIE = "refresh_token";

/** Default idle logout after 10 minutes without API activity. */
const DEFAULT_IDLE_TIMEOUT_MINUTES = 20;

export function getIdleTimeoutMinutes(): number {
  const hoursRaw = process.env.SESSION_IDLE_TIMEOUT_HOURS;
  if (hoursRaw != null && String(hoursRaw).trim() !== "") {
    const hours = Number(hoursRaw);
    if (Number.isFinite(hours) && hours > 0) {
      return Math.round(hours * 60);
    }
  }

  const configured = Number(process.env.SESSION_IDLE_TIMEOUT_MINUTES ?? DEFAULT_IDLE_TIMEOUT_MINUTES);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_IDLE_TIMEOUT_MINUTES;
}

export function getIdleTimeoutHours(): number {
  return getIdleTimeoutMinutes() / 60;
}

export function getIdleTimeoutMs(): number {
  return getIdleTimeoutMinutes() * 60 * 1000;
}

export type UserSessionStatus = "active" | "expired" | "missing";

export function sessionExpiredMessage(): string {
  const minutes = getIdleTimeoutMinutes();
  if (minutes < 60) {
    return `Your session has expired due to inactivity (${minutes} minute${minutes === 1 ? "" : "s"}). Please sign in again.`;
  }

  const hours = minutes / 60;
  const hoursLabel = Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
  return `Your session has expired due to inactivity (${hoursLabel} hours). Please sign in again.`;
}

export async function evaluateUserSession(userId: number): Promise<UserSessionStatus> {
  if (!Number.isFinite(userId) || userId <= 0) {
    return "missing";
  }

  const db = getReactiveClient() as any;
  const { data: user, error } = await db
    .from("users")
    .select("id,last_activity_at")
    .eq("id", userId)
    .limit(1)
    .maybeSingle();

  if (error || !user?.id) {
    return "missing";
  }

  const lastActivityAt = user.last_activity_at ? new Date(user.last_activity_at).getTime() : 0;
  if (!lastActivityAt) {
    await touchUserActivity(userId);
    return "active";
  }

  if (Date.now() - lastActivityAt > getIdleTimeoutMs()) {
    return "expired";
  }

  return "active";
}

export async function touchUserActivity(userId: number): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) {
    return;
  }

  const db = getReactiveClient() as any;
  await db
    .from("users")
    .update({ last_activity_at: new Date().toISOString() })
    .eq("id", userId);
}

export async function revokeAllUserSessions(userId: number): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) {
    return;
  }

  const db = getReactiveClient() as any;
  await db.from("user_sessions").delete().eq("user_id", userId);
}

export function clearAuthCookies(res: Response): void {
  const secure = process.env.NODE_ENV === "production";
  res.clearCookie(ACCESS_COOKIE, { path: "/", httpOnly: true, secure, sameSite: "lax" });
  res.clearCookie(REFRESH_COOKIE, {
    path: "/api/auth/refresh",
    httpOnly: true,
    secure,
    sameSite: "lax",
  });
}

export function respondSessionExpired(res: Response): void {
  clearAuthCookies(res);
  res.status(401).json({
    success: false,
    error: "session_expired",
    message: sessionExpiredMessage(),
  });
}
