import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { Router } from "express";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import { getReactiveClient } from "../../reactive";
import { normalizeDateOnlyInput } from "../../utils/dateOnly";
import { createSignupPandaDoc } from "../../services/pandaDocSignup";
import { notifyDocumentChange } from "../../services/documentNotificationEmail";
import {
  issueMfaCode,
  maskEmailAddress,
  MFA_CODE_EXPIRY_MS,
  MFA_CODE_LENGTH,
  verifyMfaCode,
} from "../../services/mfaCodeService";
import {
  ACCESS_COOKIE,
  clearAuthCookies,
  evaluateUserSession,
  getIdleTimeoutHours,
  getIdleTimeoutMinutes,
  REFRESH_COOKIE,
  respondSessionExpired,
  revokeAllUserSessions,
  touchUserActivity,
} from "../../auth/sessionPolicy";
import {
  ConsentValidationError,
  parseAndValidateRegistrationConsents,
  recordRegistrationConsents,
} from "../../services/consentService";

type Role = "investor" | "admin";
type AuthUser = {
  id: string;
  email: string;
  fullName: string;
  role: Role;
};
type TokenPayload = {
  sub: string;
  email: string;
  role: Role;
  type: "access" | "refresh";
  jti: string;
};
type TemplateShortcodeParams = {
  id: string | null;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string | null;
  date_of_birth: string | null;
  address_one: string | null;
  address_two: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  country: string | null;
  accreditation_status: string | null;
  record_email: string | null;
  state_of_residence: string | null;
  reset_url: string | null;
  new_password: string | null;
};
type TemplateQueryResult = {
  data: { id?: number; subject?: string; body?: string } | null;
  error: { message?: string } | null;
};

const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const MFA_CHALLENGE_TTL_SECONDS = 10 * 60;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 1 * 60 * 1000;
const PASSWORD_RESET_TOKEN_EXPIRY_MS = 60 * 60 * 1000;
const inMemoryState = {
  revokedRefreshJti: new Set<string>(),
  loginAttempts: new Map<string, { failedAttempts: number; lockoutUntilMs: number }>(),
};

const PANDADOC_FALLBACK_STATUS = "document.draft";

function loginAttemptKey(loginId: string, ip: string): string {
  return `${loginId}::${ip}`;
}

function getMemoryAttemptState(key: string) {
  return inMemoryState.loginAttempts.get(key) ?? { failedAttempts: 0, lockoutUntilMs: 0 };
}

function clearMemoryAttemptState(key: string) {
  inMemoryState.loginAttempts.delete(key);
}

function registerFailedMemoryAttempt(key: string) {
  const current = getMemoryAttemptState(key);
  const failedAttempts = current.failedAttempts + 1;
  const lockoutUntilMs = failedAttempts >= MAX_FAILED_ATTEMPTS ? Date.now() + LOCKOUT_MS : 0;
  inMemoryState.loginAttempts.set(key, { failedAttempts, lockoutUntilMs });
  return { failedAttempts, lockoutUntilMs };
}

function mustEnv(name: string) {
  const value = process.env[name]?.trim().replace(/^"|"$/g, "");
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

const authUser: AuthUser = {
  id: process.env.AUTH_USER_ID || "local-user-1",
  email: (process.env.AUTH_USER_EMAIL || "investor@example.com").toLowerCase(),
  fullName: process.env.AUTH_USER_FULL_NAME || "Apiary Investor",
  role: (process.env.AUTH_USER_ROLE as Role) || "investor",
};

const accessSecret = mustEnv("JWT_ACCESS_SECRET");
const refreshSecret = mustEnv("JWT_REFRESH_SECRET");

function cryptoRandomId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function generateUniqueAccountNumber(supabase: any): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = `INV-${String(Math.floor(10000 + Math.random() * 90000))}`;
    const { data, error } = await supabase
      .from("accounts")
      .select("account_id")
      .eq("account_number", candidate)
      .maybeSingle();

    if (error) {
      throw new Error(error.message || "Failed to verify account number uniqueness");
    }
    if (!data?.account_id) {
      return candidate;
    }
  }

  throw new Error("Failed to generate unique account number");
}

async function generateNextAccountId(supabase: any): Promise<number> {
  const { data, error } = await supabase
    .from("accounts")
    .select("account_id")
    .order("account_id", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(error.message || "Failed to generate next account id");
  }

  const latest = Number(data?.account_id ?? 0);
  if (!Number.isFinite(latest) || latest < 0) {
    return 1;
  }
  return latest + 1;
}

type MfaChallengePayload = {
  sub: string;
  type: "mfa_challenge";
  jti: string;
};

function createMfaChallengeToken(userId: number | string): string {
  return jwt.sign(
    {
      sub: String(userId),
      type: "mfa_challenge",
      jti: cryptoRandomId(),
    } as MfaChallengePayload,
    accessSecret,
    { expiresIn: MFA_CHALLENGE_TTL_SECONDS }
  );
}

function verifyMfaChallengeToken(token: string): MfaChallengePayload | null {
  try {
    const payload = jwt.verify(String(token || ""), accessSecret) as MfaChallengePayload;
    if (payload.type !== "mfa_challenge") return null;
    if (!payload.sub) return null;
    return payload;
  } catch {
    return null;
  }
}

function createTokenPair(user: AuthUser) {
  const accessJti = cryptoRandomId();
  const refreshJti = cryptoRandomId();

  const accessToken = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      type: "access",
      jti: accessJti,
    } as TokenPayload,
    accessSecret,
    { expiresIn: ACCESS_TTL_SECONDS }
  );

  const refreshToken = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      type: "refresh",
      jti: refreshJti,
    } as TokenPayload,
    refreshSecret,
    { expiresIn: REFRESH_TTL_SECONDS }
  );

  return { accessToken, refreshToken };
}

function applyTemplateShortcodes(
  templateBody: string,
  user: TemplateShortcodeParams
): string {
  return templateBody
    .replaceAll("{id}", user.id ?? "")
    .replaceAll("{username}", user?.username)
    .replaceAll("{email}", user?.email)
    .replaceAll("{firstname}", user?.firstName)
    .replaceAll("{lastname}", user?.lastName)
    .replaceAll("{phone}", user?.phone ?? "")
    .replaceAll("{date_of_birth}", user?.date_of_birth ?? "")
    .replaceAll("{address_one}", user?.address_one ?? "")
    .replaceAll("{address_two}", user?.address_two ?? "")
    .replaceAll("{city}", user?.city ?? "")
    .replaceAll("{state}", user?.state ?? "")
    .replaceAll("{zip_code}", user?.zip_code ?? "")
    .replaceAll("{country}", user?.country ?? "")
    .replaceAll("{record_email}", user?.record_email ?? "")
    .replaceAll("{state_of_residence}", user?.state_of_residence ?? "")
    .replaceAll("{reset_url}", user?.reset_url ?? "")
    .replaceAll("{new_password}", user?.new_password ?? "");
}

function validateNewPasswordStrength(password: string): string | null {
  if (password.length < 8) {
    return "Password must be at least 8 characters";
  }
  if (!/[A-Z]/.test(password)) {
    return "Password must contain at least one uppercase letter";
  }
  if (!/[a-z]/.test(password)) {
    return "Password must contain at least one lowercase letter";
  }
  if (!/[0-9]/.test(password)) {
    return "Password must contain at least one number";
  }
  return null;
}

async function sendSmtpHtmlEmail(params: { to: string; subject: string; html: string }): Promise<void> {
  const smtpHost = process.env.SMTP_HOST?.trim();
  const smtpUsername = process.env.SMTP_USERNAME?.trim();
  const smtpPassword = process.env.SMTP_PASSWORD?.trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpFrom = process.env.SMTP_FROM?.trim() || smtpUsername || "";

  if (!smtpHost || !smtpUsername || !smtpPassword || !smtpFrom) {
    throw new Error("SMTP is not configured");
  }

  const transport = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
      user: smtpUsername,
      pass: smtpPassword,
    },
  });

  await transport.sendMail({
    from: smtpFrom,
    to: params.to,
    subject: params.subject,
    html: params.html,
  });
}

async function sendSignupTemplateEmail(params: {
} & TemplateShortcodeParams): Promise<void> {
  const smtpHost = process.env.SMTP_HOST?.trim();
  const smtpUsername = process.env.SMTP_USERNAME?.trim();
  const smtpPassword = process.env.SMTP_PASSWORD?.trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpFrom = process.env.SMTP_FROM?.trim() || smtpUsername || "";

  if (!smtpHost || !smtpUsername || !smtpPassword || !smtpFrom) return;

  const db = getReactiveClient() as any;
  const template = await db
    .from("email_templates")
    .select("id,title,subject,body")
    .eq("id", 1)
    .limit(1)
    .maybeSingle();

  if (template.error || !template.data?.id) return;

  const htmlBody = applyTemplateShortcodes(String(template.data.body || ""), params);
  const subject = applyTemplateShortcodes(String(template.data.subject || ""), params);

  if (htmlBody.trim() === "" || subject.trim() === "") return;

  const transport = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
      user: smtpUsername,
      pass: smtpPassword,
    },
  });

  const status = await transport.sendMail({
    from: smtpFrom,
    to: params.email,
    subject,
    html: htmlBody,
  });
  void status;
}

function getAccessTokenFromRequest(req: { headers: { authorization?: string }; cookies?: Record<string, string> }): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const c = req.cookies?.[ACCESS_COOKIE];
  return typeof c === "string" && c ? c : null;
}

function verifyAccessUserIdOptional(req: {
  headers: { authorization?: string };
  cookies?: Record<string, string>;
}): number | null {
  try {
    const token = getAccessTokenFromRequest(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret) as TokenPayload;
    if (payload.type !== "access") return null;
    const id = Number(payload.sub);
    return Number.isFinite(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function setAuthCookies(res: any, tokens: { accessToken: string; refreshToken: string }) {
  const secure = process.env.NODE_ENV === "production";
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: ACCESS_TTL_SECONDS * 1000,
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/api/auth/refresh",
    maxAge: REFRESH_TTL_SECONDS * 1000,
  });
}

async function recordUserSession(req: any, userId: number, refreshToken: string): Promise<void> {
  try {
    const db = getReactiveClient() as any;
    const decoded = jwt.decode(refreshToken) as { exp?: number } | null;
    const expiresAt = decoded?.exp ? new Date(decoded.exp * 1000).toISOString() : new Date(Date.now() + REFRESH_TTL_SECONDS * 1000).toISOString();
    await db.from("user_sessions").insert([
      {
        user_id: userId,
        refresh_token: refreshToken,
        ip_address: req.ip ?? null,
        user_agent: typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : null,
        expires_at: expiresAt,
      },
    ]);
  } catch {
    // Session tracking should not block authentication.
  }
}

async function revokeUserSession(refreshToken: string | undefined): Promise<void> {
  if (!refreshToken) return;
  try {
    const payload = jwt.verify(refreshToken, refreshSecret) as TokenPayload;
    inMemoryState.revokedRefreshJti.add(payload.jti);
    const db = getReactiveClient() as any;
    await db.from("user_sessions").delete().eq("user_id", Number(payload.sub)).eq("refresh_token", refreshToken);
  } catch {
    // Ignore malformed tokens on logout/revocation.
  }
}

export const authRoutes = Router();

authRoutes.post("/api/auth/register", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const username = String(req.body?.username || "")
      .trim()
      .toLowerCase();
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    const plainPassword = String(req.body?.password || "");
    const firstName = String(req.body?.firstName || "").trim();
    const lastName = String(req.body?.lastName || "").trim();
    const dateOfBirth = normalizeDateOnlyInput(req.body?.dateOfBirth);
    const phone = req.body?.phone ?? null;
    const addressLine1 = req.body?.addressLine1 ?? null;
    const addressLine2 = req.body?.addressLine2 ?? null;
    const city = req.body?.city ?? null;
    const state = req.body?.state ?? null;
    const zipCode = req.body?.zipCode ?? null;
    const country = req.body?.country ?? null;
    const isAccredited = Boolean(req.body?.isAccredited);

    if (!username || !email || !plainPassword) {
      return res.status(400).json({
        error: "Validation failed",
        message: "username, email and password are required",
      });
    }

    const { data: existingEmailUser, error: existingEmailError } = await db
      .from("users")
      .select("id,email")
      .eq("email", email)
      .maybeSingle();
    if (existingEmailError) {
      return res.status(500).json({ error: "Registration failed", message: existingEmailError.message });
    }

    const { data: existingUsernameUser, error: existingUsernameError } = await db
      .from("users")
      .select("id,username")
      .eq("username", username)
      .maybeSingle();
    if (existingUsernameError) {
      return res.status(500).json({ error: "Registration failed", message: existingUsernameError.message });
    }

    if (existingEmailUser?.id) {
      return res.status(400).json({ error: "Already exists", message: "Email already registered" });
    }
    if (existingUsernameUser?.id) {
      return res.status(400).json({ error: "Already exists", message: "Username already taken" });
    }

    const hasCompleteProfile =
      firstName !== "" &&
      lastName !== "" &&
      String(dateOfBirth || "").trim() !== "" &&
      String(phone || "").trim() !== "" &&
      String(addressLine1 || "").trim() !== "" &&
      String(city || "").trim() !== "" &&
      String(state || "").trim() !== "" &&
      String(zipCode || "").trim() !== "" &&
      String(country || "").trim() !== "";

    let consentDecisions: ReturnType<typeof parseAndValidateRegistrationConsents> | null = null;
    if (hasCompleteProfile) {
      try {
        consentDecisions = parseAndValidateRegistrationConsents(req.body?.consents);
      } catch (error) {
        if (error instanceof ConsentValidationError) {
          return res.status(400).json({
            error: "Validation failed",
            message: error.message,
          });
        }
        throw error;
      }
    }

    let createdInvestorId: number | null = null;
    let createdUserId: number | null = null;
    let createdAccountId: number | null = null;
    let createdAccountNumber: string | null = null;

    const passwordHash = await bcrypt.hash(plainPassword, 10);
    const { data: insertedRows, error: insertError } = await db
      .from("users")
      .insert([
        {
          investor_id: createdInvestorId,
          username,
          email,
          password_hash: passwordHash,
          first_name: firstName,
          last_name: lastName,
          date_of_birth: dateOfBirth,
          phone,
          address_one: addressLine1,
          address_two: addressLine2,
          city,
          state,
          zip_code: zipCode,
          country,
          accredited: isAccredited,
        },
      ])
      .select("id,email,username,role,investor_id")
      .limit(1);

    if (insertError) {
      return res.status(500).json({ error: "Registration failed", message: insertError.message });
    }
    const createdUser = insertedRows?.[0];
    if (!createdUser?.id) {
      return res.status(500).json({ error: "Registration failed", message: "User row was not returned by database" });
    }
    createdUserId = Number(createdUser.id);

    if (hasCompleteProfile && consentDecisions !== null) {
      try {
        await recordRegistrationConsents(
          db,
          createdUserId,
          consentDecisions,
          String(req.ip || "") || null,
          String(req.get("user-agent") || "") || null,
        );
      } catch (consentError) {
        await db.from("users").delete().eq("id", createdUserId);
        return res.status(500).json({
          error: "Registration failed",
          message:
            consentError instanceof Error ? consentError.message : "Failed to record communication consent",
        });
      }
    }

    if (hasCompleteProfile) {
      const investorInsert = await db
        .from("investors")
        .insert([
          {
            investor_id: createdUserId,
            first_name: firstName,
            last_name: lastName,
            email,
            date_of_birth: dateOfBirth,
            phone,
            address_line1: addressLine1,
            address_line2: addressLine2,
            city,
            state,
            zip_code: zipCode,
            country,
            status: "pending",
            kyc_status: "pending",
            accreditation_status: isAccredited ? "accredited" : "non-accredited",
          },
        ])
        .select("investor_id")
        .limit(1)
        .maybeSingle();

      if (investorInsert.error || !investorInsert.data?.investor_id) {
        await db.from("users").delete().eq("id", createdUserId);
        return res.status(500).json({
          error: "Registration failed",
          message: investorInsert.error?.message || "Investor row was not returned by database",
        });
      }

      createdInvestorId = Number(investorInsert.data.investor_id);
      await db.from("users").update({ investor_id: createdInvestorId }).eq("id", createdUserId);
    }

    if (createdInvestorId !== null) {
      try {
        const nextAccountId = await generateNextAccountId(db);
        createdAccountNumber = await generateUniqueAccountNumber(db);
        const accountInsert = await db
          .from("accounts")
          .insert([
            {
              account_id: nextAccountId,
              investor_id: createdInvestorId,
              account_number: createdAccountNumber,
              balance: 0,
              available_balance: 0,
              available_for_loan: 0,
              interest_rate: 0.08,
              loan_to_value_ratio: 0.8,
              status: "pending",
            },
          ])
          .select("account_id")
          .limit(1)
          .maybeSingle();

        if (accountInsert.error || !accountInsert.data?.account_id) {
          throw new Error(accountInsert.error?.message || "Account row was not returned by database");
        }
        createdAccountId = Number(accountInsert.data.account_id);
      } catch (accountError) {
        if (createdUserId !== null) {
          await db.from("users").delete().eq("id", createdUserId);
        }
        if (createdInvestorId !== null) {
          await db.from("investors").delete().eq("investor_id", createdInvestorId);
        }
        return res.status(500).json({
          error: "Registration failed",
          message: accountError instanceof Error ? accountError.message : "Failed to create account",
        });
      }
    }

    const createdUserRole = String(createdUser.role || "investor");
    const requiresSignupSignature = createdUserRole === "investor";

    if (createdUserId !== null && requiresSignupSignature) {
      try {
        const pandaDoc = await createSignupPandaDoc({
          userId: createdUserId,
          email,
          firstName,
          lastName,
          username,
        });

        const signatureInsert = await db
          .from("document_signatures")
          .insert([
            {
              user_id: createdUserId,
              name: pandaDoc.name,
              category: "Registration",
              file_url: "",
              requires_signature: true,
              status: pandaDoc.status,
              pandadoc_document_id: pandaDoc.documentId,
              pandadoc_recipient_email: pandaDoc.recipientEmail,
            },
          ])
          .select("id")
          .maybeSingle();
        if (signatureInsert.error) {
          throw new Error(signatureInsert.error.message || "Failed to create registration signature record");
        }
        if (signatureInsert.data?.id != null) {
          notifyDocumentChange(db, {
            userId: createdUserId,
            documentId: signatureInsert.data.id,
            name: pandaDoc.name,
            status: pandaDoc.status,
            category: "Registration",
            eventType: "created",
          });
        }
      } catch (pandaError) {
        const fallbackName = `Signup Agreement - ${firstName || username} ${lastName || ""}`.trim();
        const fallbackInsert = await db
          .from("document_signatures")
          .insert([
            {
              user_id: createdUserId,
              name: fallbackName,
              category: "Registration",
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
            userId: createdUserId,
            documentId: fallbackInsert.data.id,
            name: fallbackName,
            status: PANDADOC_FALLBACK_STATUS,
            category: "Registration",
            eventType: "created",
          });
        }

        console.warn("PandaDoc provisioning failed during signup, continuing with fallback draft document.", pandaError);
      }
    }

    const tokens = createTokenPair({
      ...authUser,
      id: String(createdUser.id),
      email: String(createdUser.email || email),
      role: (createdUser.role as Role) || "investor",
      fullName: username,
    });
    setAuthCookies(res, tokens);
    await recordUserSession(req, Number(createdUser.id), tokens.refreshToken);
    try {
      await sendSignupTemplateEmail({
        id: String(createdUser.id),
        username,
        email,
        firstName,
        lastName,
        phone: phone === null ? null : String(phone),
        date_of_birth: null,
        address_one: null,
        address_two: null,
        city: null,
        state: null,
        zip_code: null,
        country: null,
        accreditation_status: null,
        record_email: email,
        state_of_residence: null,
        reset_url: null,
        new_password: null,
      });
    } catch {
      // Email delivery must not block successful signup.
    }

    return res.status(200).json({
      success: true,
      message: "User successfully registered!",
      data: {
        user: {
          id: createdUser.id,
          email: createdUser.email || email,
          username,
          role: createdUser.role || "investor",
        },
        investorId: createdInvestorId,
        accountId: createdAccountId,
        accountNumber: createdAccountNumber,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenType: "Bearer",
        expiresIn: ACCESS_TTL_SECONDS,
      },
    });
  } catch (error) {
    return res.status(500).json({
      error: "Registration failed",
      message: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

authRoutes.post("/api/auth/login", async (req, res) => {
  try {
    const loginId = String(req.body?.username || req.body?.email || "")
      .trim()
      .toLowerCase();
    const password = String(req.body?.password || "");
    const attemptKey = loginAttemptKey(loginId, String(req.ip || ""));
    if (!loginId || !password) {
      return res.status(400).json({ error: "Username/email and password are required" });
    }

    const memoryState = getMemoryAttemptState(attemptKey);
    if (memoryState.lockoutUntilMs > Date.now()) {
      return res.status(423).json({
        error: "Too many failed attempts. Account locked for 1 minute",
        lockoutUntil: new Date(memoryState.lockoutUntilMs).toISOString(),
      });
    }

    const db = getReactiveClient() as any;
    const userSelectColumns =
      "id,email,username,role,password_hash,email_verified,failed_attempts,lockout_until,last_activity_at,first_name,last_name,mfa_enabled";
    let { data: user, error } = await db
      .from("users")
      .select(userSelectColumns)
      .eq("email", loginId)
      .maybeSingle();

    if (!user?.id && !error) {
      const usernameLookup = await db
        .from("users")
        .select(userSelectColumns)
        .eq("username", loginId)
        .maybeSingle();
      user = usernameLookup.data;
      error = usernameLookup.error;
    }

    if (error) return res.status(500).json({ error: "Login failed", message: error.message });
    if (!user?.id || !user.password_hash) {
      const failed = registerFailedMemoryAttempt(attemptKey);
      const locked = failed.lockoutUntilMs > Date.now();
      return res.status(locked ? 423 : 401).json({
        error: locked ? "Too many failed attempts. Account locked for 1 minute" : "Invalid credentials",
        ...(locked ? { lockoutUntil: new Date(failed.lockoutUntilMs).toISOString() } : {}),
      });
    }

    const lockoutUntilTs = user.lockout_until ? new Date(user.lockout_until).getTime() : 0;
    if (lockoutUntilTs > Date.now()) {
      return res.status(423).json({
        error: "Account is locked due to failed attempts",
        lockoutUntil: new Date(lockoutUntilTs).toISOString(),
      });
    }

    // Lockout window has expired: reset counters so a new bad attempt starts from 1.
    if (lockoutUntilTs > 0 && lockoutUntilTs <= Date.now()) {
      await db
        .from("users")
        .update({ failed_attempts: 0, lockout_until: null })
        .eq("id", user.id);
      user.failed_attempts = 0;
      user.lockout_until = null;
    }

    const passwordOk = await bcrypt.compare(password, String(user.password_hash));
    if (!passwordOk) {
      const attempts = Number(user.failed_attempts || 0) + 1;
      const shouldLock = attempts >= MAX_FAILED_ATTEMPTS;
      const nextLockoutUntil = shouldLock ? new Date(Date.now() + LOCKOUT_MS).toISOString() : null;
      await db.from("users").update({ failed_attempts: attempts, lockout_until: nextLockoutUntil }).eq("id", user.id);
      const failed = registerFailedMemoryAttempt(attemptKey);
      const locked = shouldLock || failed.lockoutUntilMs > Date.now();
      return res.status(locked ? 423 : 401).json({
        error: locked ? "Too many failed attempts. Account locked for 1 minute" : "Invalid credentials",
        ...(locked ? { lockoutUntil: new Date(Math.max(failed.lockoutUntilMs, Date.now() + LOCKOUT_MS)).toISOString() } : {}),
      });
    }

    if (!user.email_verified) {
      return res.status(403).json({ error: "Email must be verified before login" });
    }

    await db
      .from("users")
      .update({ failed_attempts: 0, lockout_until: null, last_activity_at: new Date().toISOString() })
      .eq("id", user.id);
    clearMemoryAttemptState(attemptKey);

    const role = (user.role as Role) || "investor";
    const fullName =
      [String(user.first_name || ""), String(user.last_name || "")]
        .join(" ")
        .trim() || String(user.username || user.email);

    // Email-based MFA second factor: if enabled, hold off on issuing tokens
    // until the user proves possession of their email by entering the code.
    if (Boolean(user.mfa_enabled)) {
      const email = String(user.email || "").trim();
      const displayName = fullName || String(user.username || email || "there");
      const issued = await issueMfaCode(db, {
        userId: Number(user.id),
        email,
        displayName,
        purpose: "login",
      });

      if (!issued.ok) {
        // If the code couldn't be issued (SMTP misconfiguration, missing
        // email, db error), surface a clear server error. The user has
        // already authenticated their password, so we don't want to count
        // this as a credential failure or lock them out.
        const status = issued.reason === "smtp_error" ? 502 : 500;
        const message =
          issued.reason === "throttled"
            ? "Please wait a few seconds and try again."
            : issued.reason === "email_missing"
              ? "No verified email is on file for this account. Contact support."
              : issued.message;
        return res.status(status).json({ success: false, error: "MFA send failed", message });
      }

      const challengeToken = createMfaChallengeToken(user.id);

      return res.json({
        success: true,
        message: "A verification code has been sent to your email.",
        mfaRequired: true,
        mfaChallengeToken: challengeToken,
        codeLength: MFA_CODE_LENGTH,
        expiresInMs: MFA_CODE_EXPIRY_MS,
        maskedEmail: maskEmailAddress(email),
      });
    }

    const tokens = createTokenPair({ id: String(user.id), email: String(user.email), fullName, role });
    setAuthCookies(res, tokens);
    await recordUserSession(req, Number(user.id), tokens.refreshToken);

    return res.json({
      success: true,
      message: "Login successful",
      user: { id: user.id, email: user.email, full_name: fullName, role },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: "Bearer",
      expiresIn: ACCESS_TTL_SECONDS,
    });
  } catch (error) {
    return res.status(500).json({ error: "Login failed", message: error instanceof Error ? error.message : "Unexpected error" });
  }
});

/**
 * POST /api/auth/login/mfa/verify
 * Body: { mfaChallengeToken, code }
 * Completes a sign-in challenge by verifying the emailed code and, on success,
 * issuing the access/refresh token pair.
 */
authRoutes.post("/api/auth/login/mfa/verify", async (req, res) => {
  try {
    const challengeToken = String(req.body?.mfaChallengeToken ?? "").trim();
    const code = String(req.body?.code ?? "").trim();
    if (challengeToken === "" || code === "") {
      return res.status(400).json({ success: false, message: "Verification code and challenge are required" });
    }

    const challenge = verifyMfaChallengeToken(challengeToken);
    if (!challenge) {
      return res.status(401).json({
        success: false,
        message: "Sign-in session expired. Please log in again.",
      });
    }

    const userId = Number(challenge.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ success: false, message: "Sign-in session expired. Please log in again." });
    }

    const db = getReactiveClient() as any;
    const userRow = await db
      .from("users")
      .select("id,email,username,role,first_name,last_name,mfa_enabled,email_verified")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (userRow.error || !userRow.data) {
      return res.status(401).json({ success: false, message: "Sign-in session expired. Please log in again." });
    }
    if (!Boolean(userRow.data.mfa_enabled)) {
      // MFA was disabled between login and verify; safest to reject this challenge.
      return res.status(409).json({
        success: false,
        message: "Two-factor authentication is no longer enabled on this account. Please sign in again.",
      });
    }
    if (!Boolean(userRow.data.email_verified)) {
      return res.status(403).json({ success: false, message: "Email must be verified before login" });
    }

    const verification = await verifyMfaCode(db, { userId, purpose: "login", code });
    if (!verification.ok) {
      const status =
        verification.reason === "db_error"
          ? 500
          : verification.reason === "no_code" || verification.reason === "expired"
            ? 410
            : 400;
      return res.status(status).json({ success: false, message: verification.message });
    }

    const userRecord = userRow.data;
    const role = (userRecord.role as Role) || "investor";
    const fullName =
      [String(userRecord.first_name || ""), String(userRecord.last_name || "")]
        .join(" ")
        .trim() || String(userRecord.username || userRecord.email);

    await db
      .from("users")
      .update({ last_activity_at: new Date().toISOString() })
      .eq("id", userRecord.id);

    const tokens = createTokenPair({
      id: String(userRecord.id),
      email: String(userRecord.email),
      fullName,
      role,
    });
    setAuthCookies(res, tokens);
    await recordUserSession(req, Number(userRecord.id), tokens.refreshToken);

    return res.json({
      success: true,
      message: "Login successful",
      user: { id: userRecord.id, email: userRecord.email, full_name: fullName, role },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: "Bearer",
      expiresIn: ACCESS_TTL_SECONDS,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Failed to verify code",
    });
  }
});

/**
 * POST /api/auth/login/mfa/resend
 * Body: { mfaChallengeToken }
 * Re-issues a fresh sign-in MFA code (throttle-aware) using the current
 * challenge token. The challenge token itself is unchanged.
 */
authRoutes.post("/api/auth/login/mfa/resend", async (req, res) => {
  try {
    const challengeToken = String(req.body?.mfaChallengeToken ?? "").trim();
    if (challengeToken === "") {
      return res.status(400).json({ success: false, message: "Challenge token is required" });
    }

    const challenge = verifyMfaChallengeToken(challengeToken);
    if (!challenge) {
      return res.status(401).json({
        success: false,
        message: "Sign-in session expired. Please log in again.",
      });
    }

    const userId = Number(challenge.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ success: false, message: "Sign-in session expired. Please log in again." });
    }

    const db = getReactiveClient() as any;
    const userRow = await db
      .from("users")
      .select("id,email,username,first_name,last_name,mfa_enabled")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (userRow.error || !userRow.data) {
      return res.status(401).json({ success: false, message: "Sign-in session expired. Please log in again." });
    }
    if (!Boolean(userRow.data.mfa_enabled)) {
      return res.status(409).json({
        success: false,
        message: "Two-factor authentication is not enabled on this account.",
      });
    }

    const email = String(userRow.data.email || "").trim();
    const displayName =
      [String(userRow.data.first_name || ""), String(userRow.data.last_name || "")]
        .map((p) => p.trim())
        .filter((p) => p !== "")
        .join(" ") || String(userRow.data.username || email || "there");

    const result = await issueMfaCode(db, {
      userId,
      email,
      displayName,
      purpose: "login",
    });

    if (!result.ok) {
      if (result.reason === "throttled") {
        const retryAfterSeconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
        return res.status(429).json({
          success: false,
          message: `Please wait ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"} before requesting a new code.`,
          retryAfterSeconds,
        });
      }
      const status = result.reason === "email_missing" ? 400 : result.reason === "smtp_error" ? 502 : 500;
      return res.status(status).json({ success: false, message: result.message });
    }

    return res.json({
      success: true,
      message: "A new verification code has been sent.",
      data: {
        codeLength: MFA_CODE_LENGTH,
        expiresInMs: MFA_CODE_EXPIRY_MS,
        maskedEmail: maskEmailAddress(email),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error instanceof Error ? error.message : "Failed to send verification code",
    });
  }
});

/**
 * POST /api/auth/forgot-password
 * Body: { email }
 * Always responds with success to avoid email enumeration (matches FlowState behavior).
 */
authRoutes.post("/api/auth/forgot-password", async (req, res) => {
  const genericMessage = "If an account with that email exists, a reset link has been sent.";
  
  try {
    const emailRaw = String(req.body?.email ?? "").trim().toLowerCase();
    if (emailRaw !== "") {
      const db = getReactiveClient() as any;
      const { data: user, error } = await db
        .from("users")
        .select("id,username,email,password_hash")
        .eq("email", emailRaw)
        .maybeSingle();

      if (!error && user?.id && user.password_hash) {
        const token = crypto.randomBytes(32).toString("hex");
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TOKEN_EXPIRY_MS).toISOString();
        const insert = await db.from("password_reset_tokens").insert([
          {
            user_id: Number(user.id),
            token,
            expires_at: expiresAt,
          },
        ]);
        if (!insert.error) {
          const appUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
          const resetUrl = `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;
          const displayName = String(user.username || user.email || "there");
		  
		  const db = getReactiveClient() as any;

		  const template = await db
		   .from("email_templates")
		   .select("id,title,subject,body")
		   .eq("id", 4)
		   .limit(1)
		   .maybeSingle();

		   if(template?.data?.id){
			  const params = {
				id: null,
				username: escapeHtml(displayName || ""),
				email: "",
				firstName: "",
				lastName: "",
				phone: null,
				date_of_birth: null,
				address_one: null,
				address_two: null,
				city: null,
				state: null,
				zip_code: null,
				country: null,			
				accreditation_status: null,			
				record_email: null,
				state_of_residence: null,
				reset_url: `<a href="${resetUrl}" style="text-decoration: none; border-radius: 4px; font-weight: bold;margin-top:15px;margin-bottom:15px;display-inline-block;">Reset Password</a>`,
				new_password: null,
			  };
			  
			  try {
				await sendSmtpHtmlEmail({
					to: emailRaw,
					subject: applyTemplateShortcodes(String(template.data.subject || ""), params),
					html: applyTemplateShortcodes(String(template.data.body || ""), params)
				});
			  } catch {
				// SMTP misconfiguration or send failure must not change the public response.
			  }
		   }
        }
      }
    }
  } catch {
    // Never leak errors to caller for this endpoint.
  }
  return res.json({ success: true, message: genericMessage });
});

/**
 * POST /api/auth/reset-password
 * Body: { token, password }
 */
authRoutes.post("/api/auth/reset-password", async (req, res) => {
  try {
    const token = String(req.body?.token ?? "").trim();
    const password = String(req.body?.password ?? "");
    if (token === "") {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "Reset token is required",
      });
    }
    if (password === "") {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "New password is required",
      });
    }
    const pwdErr = validateNewPasswordStrength(password);
    if (pwdErr !== null) {
      return res.status(400).json({
        success: false,
        error: "Validation Error",
        message: pwdErr,
      });
    }

    const db = getReactiveClient() as any;
    const nowIso = new Date().toISOString();
    const { data: row, error } = await db
      .from("password_reset_tokens")
      .select("token_id,user_id")
      .eq("token", token)
      .is("used_at", null)
      .gt("expires_at", nowIso)
      .limit(1)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        error: "Server Error",
        message: error.message || "Failed to validate reset token",
      });
    }
    if (!row?.user_id || !row?.token_id) {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "Invalid or expired reset token",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userUpdate = await db
      .from("users")
      .update({
        password_hash: passwordHash,
        failed_attempts: 0,
        lockout_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.user_id);

    if (userUpdate.error) {
      return res.status(500).json({
        success: false,
        error: "Server Error",
        message: userUpdate.error.message || "Failed to update password",
      });
    }

    await db
      .from("password_reset_tokens")
      .update({ used_at: new Date().toISOString() })
      .eq("token_id", row.token_id);

    return res.json({
      success: true,
      message: "Password has been reset successfully. You can now log in.",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Server Error",
      message: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

/**
 * POST /api/auth/change-password
 * Body: { currentPassword, newPassword }
 * Requires a valid access token (Bearer header or access_token cookie).
 */
authRoutes.post("/api/auth/change-password", async (req, res) => {
  try {
    const accessToken = getAccessTokenFromRequest(req);
    if (!accessToken) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Not authenticated",
      });
    }

    let payload: TokenPayload;
    try {
      payload = jwt.verify(accessToken, accessSecret) as TokenPayload;
    } catch {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Invalid or expired token",
      });
    }
    if (payload.type !== "access") {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Invalid token type",
      });
    }

    const currentPassword = String(req.body?.currentPassword ?? "");
    const newPassword = String(req.body?.newPassword ?? "");

    if (currentPassword === "") {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "Current password is required",
      });
    }
    if (newPassword === "") {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "New password is required",
      });
    }

    const pwdErr = validateNewPasswordStrength(newPassword);
    if (pwdErr !== null) {
      return res.status(400).json({
        success: false,
        error: "Validation Error",
        message: pwdErr,
      });
    }

    const db = getReactiveClient() as any;
    const { data: user, error } = await db
      .from("users")
      .select("id,username,email,password_hash")
      .eq("id", payload.sub)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        error: "Server Error",
        message: error.message || "Failed to load user",
      });
    }
    if (!user?.id || !user.password_hash) {
      return res.status(404).json({
        success: false,
        error: "Not Found",
        message: "User not found",
      });
    }

    const currentOk = await bcrypt.compare(currentPassword, String(user.password_hash));
    if (!currentOk) {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "Current password is incorrect",
      });
    }

    const sameAsCurrent = await bcrypt.compare(newPassword, String(user.password_hash));
    if (sameAsCurrent) {
      return res.status(400).json({
        success: false,
        error: "Validation Error",
        message: "New password must be different from your current password",
      });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const userUpdate = await db
      .from("users")
      .update({
        password_hash: passwordHash,
        failed_attempts: 0,
        lockout_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", user.id);

    if (userUpdate.error) {
      return res.status(500).json({
        success: false,
        error: "Server Error",
        message: userUpdate.error.message || "Failed to update password",
      });
    }

	const template = await db
	   .from("email_templates")
	   .select("id,title,subject,body")
	   .eq("id", 5)
	   .limit(1)
	   .maybeSingle();
	   
	if(
		user?.email &&
		template?.data?.id
	){
	  const params = {
		id: null,
		username: escapeHtml(user?.username || ""),
		email: String(user?.email || ""),
		firstName: "",
		lastName: "",
		phone: null,
		date_of_birth: null,
		address_one: null,
		address_two: null,
		city: null,
		state: null,
		zip_code: null,
		country: null,			
		accreditation_status: null,			
		record_email: null,
		state_of_residence: null,
		reset_url: null,
		new_password: escapeHtml(newPassword || ""),
	  };
	  
	  try {
		await sendSmtpHtmlEmail({
			to: user?.email,
			subject: applyTemplateShortcodes(String(template.data.subject || ""), params),
			html: applyTemplateShortcodes(String(template.data.body || ""), params)
		});
	  } catch {
		// SMTP misconfiguration or send failure must not change the public response.
	  }	
	}


    return res.json({
      success: true,
      message: "Password changed successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Server Error",
      message: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

authRoutes.post("/api/auth/refresh", async (req, res) => {
  try {
    const bodyToken =
      typeof req.body?.refreshToken === "string" ? req.body.refreshToken.trim() : "";
    const refreshToken = bodyToken || req.cookies?.[REFRESH_COOKIE];
    if (!refreshToken) return res.status(401).json({ error: "Missing refresh token" });
    const payload = jwt.verify(refreshToken, refreshSecret) as TokenPayload;
    if (payload.type !== "refresh") return res.status(401).json({ error: "Invalid refresh token" });
    if (inMemoryState.revokedRefreshJti.has(payload.jti)) return res.status(401).json({ error: "Refresh token revoked" });

    const db = getReactiveClient() as any;
    const existingSession = await db
      .from("user_sessions")
      .select("session_id")
      .eq("user_id", Number(payload.sub))
      .eq("refresh_token", refreshToken)
      .limit(1)
      .maybeSingle();
    if (existingSession.error) {
      return res.status(401).json({ error: "Invalid refresh token" });
    }
    if (!existingSession.data?.session_id) {
      const sessionCount = await db.from("user_sessions").select("session_id", { count: "exact", head: true }).eq("user_id", Number(payload.sub));
      if (!sessionCount.error && Number(sessionCount.count ?? 0) > 0) {
        return res.status(401).json({ error: "Refresh token revoked" });
      }
    }

    const userId = Number(payload.sub);
    const sessionStatus = await evaluateUserSession(userId);
    if (sessionStatus !== "active") {
      inMemoryState.revokedRefreshJti.add(payload.jti);
      await revokeAllUserSessions(userId);
      respondSessionExpired(res);
      return;
    }

    const role = payload.role || "investor";
    const tokens = createTokenPair({ id: payload.sub, email: payload.email, fullName: payload.email, role });
    inMemoryState.revokedRefreshJti.add(payload.jti);
    await db.from("user_sessions").delete().eq("user_id", Number(payload.sub)).eq("refresh_token", refreshToken);
    await recordUserSession(req, Number(payload.sub), tokens.refreshToken);
    await touchUserActivity(userId);
    setAuthCookies(res, tokens);
    return res.json({
      success: true,
      message: "Token refreshed",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: "Bearer",
      expiresIn: ACCESS_TTL_SECONDS,
    });
  } catch {
    return res.status(401).json({ error: "Invalid or expired refresh token" });
  }
});

authRoutes.post("/api/auth/logout", async (req, res) => {
  await revokeUserSession(req.cookies?.[REFRESH_COOKIE]);
  clearAuthCookies(res);
  return res.json({ success: true });
});

authRoutes.get("/api/auth/session", async (req, res) => {
  try {
    const accessToken = getAccessTokenFromRequest(req);
    if (!accessToken) return res.status(401).json({ error: "Not authenticated" });

    const payload = jwt.verify(accessToken, accessSecret) as TokenPayload;
    if (payload.type !== "access") return res.status(401).json({ error: "Invalid session token" });

    const userId = Number(payload.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      clearAuthCookies(res);
      return res.status(401).json({ error: "Invalid session token" });
    }

    const sessionStatus = await evaluateUserSession(userId);
    if (sessionStatus === "expired") {
      await revokeAllUserSessions(userId);
      respondSessionExpired(res);
      return;
    }

    const db = getReactiveClient() as any;
    const { data: user, error } = await db
      .from("users")
      .select("id,email,username,first_name,last_name,role,last_activity_at")
      .eq("id", userId)
      .maybeSingle();

    if (error) return res.status(500).json({ error: "Session check failed", message: error.message });
    if (!user?.id) {
      clearAuthCookies(res);
      return res.status(401).json({ error: "Session user not found" });
    }

    await touchUserActivity(userId);

    const fullName =
      [String(user.first_name || ""), String(user.last_name || "")]
        .join(" ")
        .trim() || String(user.username || user.email);

    return res.json({
      user: { id: user.id, email: user.email, full_name: fullName, role: (user.role as Role) || "investor" },
      idleTimeoutHours: getIdleTimeoutHours(),
      idleTimeoutMinutes: getIdleTimeoutMinutes(),
    });
  } catch {
    clearAuthCookies(res);
    return res.status(401).json({ error: "Session check failed" });
  }
});

authRoutes.post("/api/public/non-accredited-conversation-request", async (req, res) => {
  try {
    const firstName = String(req.body?.firstName || "").trim();
    const lastName = String(req.body?.lastName || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const phone = String(req.body?.phone || "").trim();
    const stateOfResidence = String(req.body?.stateOfResidence || "").trim();
    const consent = Boolean(req.body?.consent);

    if (!consent || !firstName || !lastName || !email) {
      return res.status(400).json({
        success: false,
        message: "First name, last name, email, and consent are required.",
      });
    }

    const leadTo = process.env.NON_ACCREDITED_LEAD_EMAIL?.trim() || "";
	
    const db = getReactiveClient() as any;
    const optionalUserId = verifyAccessUserIdOptional(req);
	
	let template: TemplateQueryResult | null = null;
	let params: TemplateShortcodeParams | null = null;
    let registrationSection = "";
    if (optionalUserId !== null) {
	  template = await db
		.from("email_templates")
		.select("id,title,subject,body")
		.eq("id", 3)
		.limit(1)
		.maybeSingle();

	  if (template?.error || !template?.data?.id) return;
	  
      const { data: u, error: uErr } = await db
        .from("users")
        .select(
          "id,username,email,first_name,last_name,date_of_birth,phone,address_one,address_two,city,state,zip_code,country,investor_id"
        )
        .eq("id", optionalUserId)
        .maybeSingle();
        if (!uErr && u?.id) {
		  const invId = u.investor_id != null ? Number(u.investor_id) : optionalUserId;
		  const { data: inv } = await db
		    .from("investors")
		    .select(
			   "investor_id,first_name,last_name,email,date_of_birth,phone,address_line1,address_line2,city,state,zip_code,country,accreditation_status"
		    )
		    .eq("investor_id", invId)
		    .maybeSingle();
			
		  params = {
			id: escapeHtml(String(u.id)),
			username: escapeHtml(String(u.username || "")),
			email: escapeHtml(String(u.email || "")),
			firstName: escapeHtml(String(u.first_name || "")),
			lastName: escapeHtml(String(u.last_name || "")),
			phone: escapeHtml(String(u.phone || "")),
			date_of_birth: escapeHtml(String(u.date_of_birth || "")),
			address_one: escapeHtml(String(u.address_one || "")),
			address_two: escapeHtml(String(u.address_two || "")),
			city: escapeHtml(String(u.city || "")),
			state: escapeHtml(String(u.state || "")),
			zip_code: escapeHtml(String(u.zip_code || "")),
			country: escapeHtml(String(u.country || "")),
			accreditation_status: escapeHtml(String((inv as { accreditation_status?: string }).accreditation_status || "")),
			record_email: ((inv && typeof inv === "object") ? escapeHtml(String((inv as { email?: string }).email || "")) : ""),
			state_of_residence: escapeHtml(stateOfResidence || "(not provided)"),
			reset_url: "",
			new_password: "",
		  };
		 }
	   }
	   else{
		  template = await db
			.from("email_templates")
			.select("id,title,subject,body")
			.eq("id", 2)
			.limit(1)
			.maybeSingle();
			
		  if (template?.error || !template?.data?.id) return;	
		  
		  params = {
			id: null,
			username: email || "",			  
			email: escapeHtml(email),
			firstName: escapeHtml(firstName),
			lastName: escapeHtml(lastName),
			phone: escapeHtml(phone),
			date_of_birth: null,
			address_one: null,
			address_two: null,
			city: null,
			state: null,
			zip_code: null,
			country: null,			
			accreditation_status: null,			
			record_email: escapeHtml(email),
			state_of_residence: escapeHtml(stateOfResidence || "(not provided)"),
			reset_url: null,			
			new_password: null,			
		  };
	   }

	   if (!template?.data || !params) return;
	   await sendSmtpHtmlEmail({
		 to: leadTo,
		 subject: applyTemplateShortcodes(String(template.data.subject || ""), params),
	 	 html: applyTemplateShortcodes(String(template.data.body || ""), params)
	   });

	   return res.json({
		 success: true,
	 	 message: "Your request has been sent.",
	   });
    } 
	catch (err) {
		const msg = err instanceof Error ? err.message : "Unexpected error";
		if (msg === "SMTP is not configured") {
			return res.status(503).json({
				success: false,
				message: "Email is not configured on the server. Please try again later.",
			});
		}
		
		return res.status(502).json({
			success: false,
			message: "Unable to send your request. Please try again later.",
		});
	}
});