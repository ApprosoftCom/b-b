import { Router } from "express";
import bcrypt from "bcryptjs";
import fs from "fs";
import jwt from "jsonwebtoken";
import multer from "multer";
import path from "path";
import { Pool } from "pg";
import { getReactiveClient } from "../../reactive";
import { notifyDocumentChange } from "../../services/documentNotificationEmail";
import {
  createPandaDocDocumentEditingSession,
  createPandaDocRecipientSigningSession,
  derivePandaDocEffectiveStatus,
  fetchPandaDocDocumentDetailsRateLimited,
  fetchPandaDocDocumentStatus,
  getPandaDocConnection,
  resolvePandaDocAdminEmail,
  resolvePandaDocAdminSignerRecipientEmail,
  sendPandaDocDraftDocument,
} from "../../services/pandaDocSignup";
import { declineFundRequestDocumentOnReject } from "../../services/fundRequestDocuments";
import {
  notifyFundRequestStatusEmail,
  notifySharePurchaseApprovedAdmins,
  notifySharePurchaseRejectedAdmins,
  notifyWithdrawalApprovedAdmins,
  notifyWithdrawalRejectedAdmins,
} from "../../services/fundRequestStatusEmail";
import { notifyBalanceAdjustmentEmail } from "../../services/balanceAdjustmentNotificationEmail";
import { attachSuperAdminObservabilityRoutes } from "./superAdminObservabilityRoutes";
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  touchUserActivity,
} from "../../auth/sessionPolicy";
import {
  applyAllocationDelta,
  applyGainLossAllocationDelta,
  applySharePricedGain,
  applySharePricedLossFee,
  applyWithdrawalByWholeShares,
  applyWithdrawalFromAllocation,
  calculateAumFromShares,
  formatSharesForStorage,
  inferPurchaseSharesFromAmount,
  parsePurchaseShares,
  parseSharePrice,
  parseTotalShares,
  parseWholeShares,
  resolveBalanceAdjustmentAmount,
  resolveSharePurchaseInput,
  roundPurchaseShares,
} from "../../utils/fundShares";
import { formatDateOnlyForApi, normalizeDateOnlyInput } from "../../utils/dateOnly";
import {
  checkSharePurchaseCapacity,
  loadAdminFundsListShareMetrics,
  loadFundShareAvailability,
  type AdminFundListShareMetrics,
} from "../../services/fundShareAvailability";
import { buildFundOfferingPeriods } from "../../services/fundOfferingPeriods";
import {
  attachShareFields,
  buildRequestSharesLookups,
  dedupeApprovedFundRequestAccountRows,
  loadFundMetaById,
  normalizeLedgerType,
  resolveAndAttachShareFields,
  resolveFundRequestShares,
  resolvePurchaseSharePriceAtDate,
  txDateIso,
} from "../../services/fundLedgerEnrichment";
import {
  loadDividendEligibleHolders,
  parseDividendToDate,
  parseWholeDividendPerShare,
} from "../../utils/fundDividendEligibility";
import {
  sharePriceAsOf,
  splitPooledDividendForReinvestment,
} from "../../utils/fundDividendReinvestment";
import { computeFundLedgerBalances, replayShareAllocationFromTransactions, type LedgerTxRow } from "../../utils/fundLedgerBalances";
import {
  countAwaitingAdminSignatureDocumentsForAdmin,
  countDraftDocumentsForAdmin,
  listAwaitingAdminSignatureDocumentsForAdmin,
  listDocumentsForUser,
  listDraftDocumentsForAdmin,
} from "../../services/investorDocumentsService";
import { purgeUserScopedData } from "../../services/purgeUserScopedData";
import {
  parseAdminUserNotificationPayload,
  sendAdminUserNotifications,
} from "../../services/adminUserNotificationEmail";
import {
  applySharePriceMark,
  listFundSharePriceHistory,
  listSharePriceUserImpacts,
  loadSharePriceHistoryByFundIds,
  seedInitialSharePriceHistory,
} from "../../services/fundSharePriceHistory";
import {
  loadWithdrawableShareCapacity,
  sumPendingWithdrawalHolds,
} from "../../services/fundWithdrawalValidation";

export const adminRoutes = Router();
type AccessJwtPayload = { sub: string; type?: string; role?: string };
type AuthTokenPayload = { sub: string; email: string; role: string; type: "access" | "refresh"; jti: string };
const TEST_EMAIL_DOMAIN = "testdata.local";
const DEFAULT_TEST_PASSWORD = "TestPassword123!";
const MIN_INITIAL_DEPOSIT = 25000;
const ADMIN_TX_VALID_TYPES = new Set(["investment", "deposit", "withdrawal", "interest", "fee"]);
const ADMIN_TX_OUTFLOW_TYPES = new Set(["withdrawal", "fee"]);

const rawPool = new Pool({
  host: process.env.POSTGRES_HOST || process.env.PGHOST || "localhost",
  port: Number(process.env.POSTGRES_PORT || process.env.PGPORT || 5432),
  database: process.env.POSTGRES_DB || process.env.PGDATABASE || "bucketandbarrel_test",
  user: process.env.POSTGRES_USER || process.env.PGUSER || "bb_test",
  password: process.env.POSTGRES_PASSWORD || process.env.PGPASSWORD || "oP5_AZ8DW81Vxfpigl69",
});

const uploadsRoot = path.resolve(process.cwd(), "public", "uploads", "funds");
const heroDir = path.join(uploadsRoot, "hero");
const managerDir = path.join(uploadsRoot, "manager");

function ensureUploadDirs() {
  for (const dir of [heroDir, managerDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

const storage = multer.diskStorage({
  destination: (_req, file, cb) => {
    ensureUploadDirs();
    cb(null, file.fieldname === "managerPhoto" ? managerDir : heroDir);
  },
  filename: (_req, file, cb) => {
    const safeExt = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${safeExt}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024,
    // Rich-text Full Description (and other form fields) can exceed multer's 1MB default.
    fieldSize: 12 * 1024 * 1024,
    fields: 64,
  },
  fileFilter: (_req, file, cb) => {
    const ok = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.mimetype);
    if (ok) {
      cb(null, true);
      return;
    }
    cb(new Error("Unsupported image type"));
  },
});

const fundImageUpload = upload.fields([
  { name: "heroImage", maxCount: 1 },
  { name: "managerPhoto", maxCount: 1 },
]);

function handleFundImageUpload(req: any, res: any, next: (err?: unknown) => void): void {
  fundImageUpload(req, res, (err: unknown) => {
    if (err == null) {
      next();
      return;
    }

    const multerErr = err as { code?: string; message?: string };
    if (multerErr.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({
        success: false,
        message: "Image must be 5 MB or smaller.",
      });
      return;
    }
    if (multerErr.code === "LIMIT_FIELD_VALUE") {
      res.status(400).json({
        success: false,
        message: "Full Description or another field is too large. Shorten the text or remove pasted images, then try again.",
      });
      return;
    }
    if (String(multerErr.message || "").includes("Unsupported image type")) {
      res.status(400).json({
        success: false,
        message: "Unsupported image type. Use JPEG, PNG, WebP, or GIF.",
      });
      return;
    }

    res.status(400).json({
      success: false,
      message: multerErr.message || "Invalid investment upload payload.",
    });
  });
}

function nullableString(value: unknown): string | null {
  if (value == null) return null;
  const str = String(value).trim();
  return str === "" ? null : str;
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value == null || String(value).trim() === "") return fallback;
  return String(value).toLowerCase() === "true";
}

function parseNumberOrNull(value: unknown): number | null {
  if (value == null || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseInvestmentHighlights(raw: unknown): string[] | null {
  if (Array.isArray(raw)) return raw.map((v) => String(v));
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function toJsonbOrNull(value: string[] | null): string | null {
  if (value == null) return null;
  return JSON.stringify(value);
}

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function refreshSecret(): string {
  const value = process.env.JWT_REFRESH_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_REFRESH_SECRET");
  return value;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function generateTestEmail(firstName: string, lastName: string): string {
  const cleanFirst = firstName.replace(/[^a-zA-Z]/g, "").toLowerCase();
  const cleanLast = lastName.replace(/[^a-zA-Z]/g, "").toLowerCase();
  const suffix = randomInt(1000, 9999);
  return `${cleanFirst}${cleanLast}${suffix}.created@${TEST_EMAIL_DOMAIN}`;
}

function generateDateOfBirth(): string {
  const age = randomInt(25, 65);
  const now = new Date();
  now.setFullYear(now.getFullYear() - age);
  return now.toISOString().slice(0, 10);
}

function formatMoney(value: number): string {
  return value.toFixed(2);
}

function isValidIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function toRatePercent(rawRate: unknown): number {
  const parsed = Number(rawRate);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed <= 1 ? parsed * 100 : parsed;
}

function normalizeAdminTransactionType(rawType: unknown): "deposit" | "withdrawal" | "interest" | "fee" | null {
  const type = String(rawType ?? "").trim().toLowerCase();
  if (!ADMIN_TX_VALID_TYPES.has(type)) return null;
  return type === "investment" ? "deposit" : (type as "deposit" | "withdrawal" | "interest" | "fee");
}

function randomDateInMonth(year: number, monthIndex: number): string {
  const day = randomInt(1, 28);
  const hour = randomInt(8, 20);
  const minute = randomInt(0, 59);
  const second = randomInt(0, 59);
  const date = new Date(Date.UTC(year, monthIndex, day, hour, minute, second));
  return date.toISOString();
}

async function generateUniqueAccountNumber(supabase: any): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const candidate = `INV-${String(randomInt(1, 99999)).padStart(5, "0")}`;
    const check = await supabase
      .from("accounts")
      .select("account_id")
      .eq("account_number", candidate)
      .limit(1)
      .maybeSingle();
    if (check.error) throw new Error(check.error.message || "Failed to verify account number");
    if (!check.data?.account_id) return candidate;
  }
  throw new Error("Failed to generate unique account number");
}

async function generateNextAccountId(supabase: any): Promise<number> {
  const latest = await supabase
    .from("accounts")
    .select("account_id")
    .order("account_id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) throw new Error(latest.error.message || "Failed to generate next account id");
  const maxId = Number(latest.data?.account_id ?? 0);
  return Number.isFinite(maxId) && maxId > 0 ? maxId + 1 : 1;
}

function getAccessToken(req: any): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const token = req.cookies?.access_token;
  return typeof token === "string" && token ? token : null;
}

function decodeAccessPayload(req: any): AccessJwtPayload | null {
  const token = getAccessToken(req);
  if (!token) return null;
  try {
    return jwt.verify(token, accessSecret()) as AccessJwtPayload;
  } catch {
    return null;
  }
}

function normalizeTemplatePayload(body: any): { title: string; subject: string; body: string } {
  return {
    title: String(body?.title ?? "").trim(),
    subject: String(body?.subject ?? "").trim(),
    body: String(body?.body ?? "").trim(),
  };
}

adminRoutes.use("/api/admin", async (req, res, next) => {
  try {
    const token = getAccessToken(req);
    if (!token) return res.status(401).json({ success: false, message: "Unauthorized" });
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(payload.sub);
    if (!Number.isFinite(userId)) return res.status(401).json({ success: false, message: "Unauthorized" });
    const supabase = getReactiveClient() as any;
    const user = await supabase.from("users").select("id,role").eq("id", userId).limit(1).maybeSingle();
    const role = String(user.data?.role || payload.role || "");
    if (user.error || (role !== "admin" && role !== "super_admin")) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    next();
  } catch {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
});

adminRoutes.use("/api/super-admin", async (req, res, next) => {
  try {
    const token = getAccessToken(req);
    if (!token) return res.status(401).json({ success: false, message: "Unauthorized" });
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return res.status(401).json({ success: false, message: "Unauthorized" });
    const userId = Number(payload.sub);
    if (!Number.isFinite(userId)) return res.status(401).json({ success: false, message: "Unauthorized" });
    const supabase = getReactiveClient() as any;
    const user = await supabase.from("users").select("id,role").eq("id", userId).limit(1).maybeSingle();
    const role = String(user.data?.role || payload.role || "");
    if (user.error || role !== "super_admin") {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    next();
  } catch {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
});

adminRoutes.get("/api/admin/email-templates", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const rows = await supabase
      .from("email_templates")
      .select("*")
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false });

    if (rows.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load email templates",
        error: rows.error.message,
      });
    }

    const templates = (rows.data || []).map((row: any) => ({
      id: Number(row.id),
      title: String(row.title ?? ""),
      subject: String(row.subject ?? ""),
      body: String(row.body ?? ""),
      createdBy: row.created_by == null ? null : Number(row.created_by),
      updatedBy: row.updated_by == null ? null : Number(row.updated_by),
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
    }));

    return res.json({ success: true, data: { templates } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load email templates",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/email-templates/:id", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const templateId = Number(req.params.id);

    if (!Number.isInteger(templateId) || templateId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid template ID" });
    }

    const row = await supabase
      .from("email_templates")
      .select("*")
      .eq("id", templateId)
      .limit(1)
      .maybeSingle();

    if (row.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load email template",
        error: row.error.message,
      });
    }
    if (!row.data?.id) {
      return res.status(404).json({ success: false, message: "Email template not found" });
    }

    const template = {
      id: Number(row.data.id),
      title: String(row.data.title ?? ""),
      subject: String(row.data.subject ?? ""),
      body: String(row.data.body ?? ""),
      createdBy: row.data.created_by == null ? null : Number(row.data.created_by),
      updatedBy: row.data.updated_by == null ? null : Number(row.data.updated_by),
      createdAt: String(row.data.created_at ?? ""),
      updatedAt: String(row.data.updated_at ?? ""),
    };

    return res.json({ success: true, data: template });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load email template",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/email-templates", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const payload = decodeAccessPayload(req);
    const actorId = Number(payload?.sub);
    const { title, subject, body } = normalizeTemplatePayload(req.body);

    if (title === "" || subject === "" || body === "") {
      return res.status(400).json({ success: false, message: "Title, subject, and email body are required" });
    }

    const created = await supabase
      .from("email_templates")
      .insert([
        {
          title,
          subject,
          body,
          created_by: Number.isFinite(actorId) ? actorId : null,
          updated_by: Number.isFinite(actorId) ? actorId : null,
        },
      ])
      .select("*")
      .limit(1)
      .maybeSingle();

    if (created.error || !created.data?.id) {
      return res.status(500).json({
        success: false,
        message: "Failed to create email template",
        error: created.error?.message || "Insert failed",
      });
    }

    return res.status(201).json({
      success: true,
      data: {
        id: Number(created.data.id),
        title: String(created.data.title ?? ""),
        subject: String(created.data.subject ?? ""),
        body: String(created.data.body ?? ""),
        createdBy: created.data.created_by == null ? null : Number(created.data.created_by),
        updatedBy: created.data.updated_by == null ? null : Number(created.data.updated_by),
        createdAt: String(created.data.created_at ?? ""),
        updatedAt: String(created.data.updated_at ?? ""),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to create email template",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.put("/api/admin/email-templates/:id", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const payload = decodeAccessPayload(req);
    const actorId = Number(payload?.sub);
    const templateId = Number(req.params.id);
    const { title, subject, body } = normalizeTemplatePayload(req.body);

    if (!Number.isInteger(templateId) || templateId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid template ID" });
    }
    if (title === "" || subject === "" || body === "") {
      return res.status(400).json({ success: false, message: "Title, subject, and email body are required" });
    }

    const updated = await supabase
      .from("email_templates")
      .update({
        title,
        subject,
        body,
        updated_by: Number.isFinite(actorId) ? actorId : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", templateId)
      .select("*")
      .limit(1)
      .maybeSingle();

    if (updated.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to update email template",
        error: updated.error.message,
      });
    }
    if (!updated.data?.id) {
      return res.status(404).json({ success: false, message: "Email template not found" });
    }

    return res.json({
      success: true,
      data: {
        id: Number(updated.data.id),
        title: String(updated.data.title ?? ""),
        subject: String(updated.data.subject ?? ""),
        body: String(updated.data.body ?? ""),
        createdBy: updated.data.created_by == null ? null : Number(updated.data.created_by),
        updatedBy: updated.data.updated_by == null ? null : Number(updated.data.updated_by),
        createdAt: String(updated.data.created_at ?? ""),
        updatedAt: String(updated.data.updated_at ?? ""),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update email template",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/super-admin/test-user", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const firstName = String(req.body?.firstName || "").trim();
    const lastName = String(req.body?.lastName || "").trim();
    const emailRaw = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "").trim() || DEFAULT_TEST_PASSWORD;
    const kycStatus = String(req.body?.kycStatus || "verified").trim().toLowerCase();
    const createAccount = req.body?.createAccount !== false;
    const initialDepositRaw = req.body?.initialDeposit ?? req.body?.initialInvestment;
    const initialDepositNum = Number(initialDepositRaw ?? MIN_INITIAL_DEPOSIT);
    const initialDeposit = Number.isFinite(initialDepositNum) ? initialDepositNum : MIN_INITIAL_DEPOSIT;

    if (firstName === "") {
      return res.status(400).json({ success: false, message: "First name is required" });
    }
    if (lastName === "") {
      return res.status(400).json({ success: false, message: "Last name is required" });
    }
    if (!["pending", "verified", "rejected"].includes(kycStatus)) {
      return res.status(400).json({ success: false, message: "Invalid KYC status. Must be pending, verified, or rejected" });
    }

    const email = emailRaw || generateTestEmail(firstName, lastName);
    if (!email.endsWith(`@${TEST_EMAIL_DOMAIN}`)) {
      return res.status(400).json({ success: false, message: `Test user email must end with @${TEST_EMAIL_DOMAIN}` });
    }

    const [existingUserByEmail, existingInvestorByEmail] = await Promise.all([
      supabase.from("users").select("id").eq("email", email).limit(1).maybeSingle(),
      supabase.from("investors").select("investor_id").eq("email", email).limit(1).maybeSingle(),
    ]);
    if (existingUserByEmail.error) {
      return res.status(500).json({ success: false, message: "Failed to create test user", error: existingUserByEmail.error.message });
    }
    if (existingInvestorByEmail.error) {
      return res.status(500).json({ success: false, message: "Failed to create test user", error: existingInvestorByEmail.error.message });
    }
    if (existingUserByEmail.data?.id || existingInvestorByEmail.data?.investor_id) {
      return res.status(409).json({ success: false, message: "Email already exists" });
    }

    if (createAccount && initialDeposit < MIN_INITIAL_DEPOSIT) {
      return res.status(400).json({ success: false, message: `Initial deposit must be at least ${MIN_INITIAL_DEPOSIT}` });
    }

    const usernameBase = email.split("@")[0] || `${firstName}${lastName}`.toLowerCase();
    const username = `${usernameBase}-${randomInt(1000, 9999)}`;
    const passwordHash = await bcrypt.hash(password, 10);
    const dateOfBirth = generateDateOfBirth();

    const createdUser = await supabase
      .from("users")
      .insert([
        {
          username,
          email,
          password_hash: passwordHash,
          first_name: firstName,
          last_name: lastName,
          role: "investor",
          email_verified: true,
        },
      ])
      .select("id,email")
      .limit(1)
      .maybeSingle();
    if (createdUser.error || !createdUser.data?.id) {
      return res.status(500).json({
        success: false,
        message: "Failed to create test user",
        error: createdUser.error?.message || "User insert failed",
      });
    }

    const userId = Number(createdUser.data.id);
    let investorId: number | null = null;
    let accountId: number | null = null;
    let accountNumber: string | null = null;

    try {
      const createdInvestor = await supabase
        .from("investors")
        .insert([
          {
            investor_id: userId,
            first_name: firstName,
            last_name: lastName,
            email,
            date_of_birth: dateOfBirth,
            country: "USA",
            kyc_status: kycStatus,
            status: "active",
          },
        ])
        .select("investor_id")
        .limit(1)
        .maybeSingle();
      if (createdInvestor.error || !createdInvestor.data?.investor_id) {
        throw new Error(createdInvestor.error?.message || "Investor insert failed");
      }

      investorId = Number(createdInvestor.data.investor_id);
      await supabase.from("users").update({ investor_id: investorId }).eq("id", userId);

      if (createAccount) {
        accountNumber = await generateUniqueAccountNumber(supabase);
        accountId = await generateNextAccountId(supabase);
        const accountInsert = await supabase
          .from("accounts")
          .insert([
            {
              account_id: accountId,
              investor_id: investorId,
              account_number: accountNumber,
              balance: initialDeposit.toFixed(2),
              available_balance: initialDeposit.toFixed(2),
              available_for_loan: initialDeposit.toFixed(2),
              interest_rate: 0.08,
              loan_to_value_ratio: 0.8,
              status: "active",
              opened_date: new Date().toISOString().slice(0, 10),
            },
          ])
          .select("account_id")
          .limit(1)
          .maybeSingle();
        if (accountInsert.error || !accountInsert.data?.account_id) {
          throw new Error(accountInsert.error?.message || "Account insert failed");
        }
        accountId = Number(accountInsert.data.account_id);

        const txInsert = await supabase.from("transactions").insert([
          {
            user_id: userId,
            fund_id: accountId,
            type: "deposit",
            amount: initialDeposit.toFixed(2),
            note: "Initial test deposit",
            status: "completed",
          },
        ]);
        if (txInsert.error) {
          throw new Error(txInsert.error.message || "Initial transaction insert failed");
        }
      }
    } catch (error) {
      if (accountId !== null) {
        await supabase.from("accounts").delete().eq("account_id", accountId);
      }
      if (investorId !== null) {
        await supabase.from("investors").delete().eq("investor_id", investorId);
      }
      await supabase.from("users").delete().eq("id", userId);
      throw error;
    }

    return res.status(201).json({
      success: true,
      message: "Test user created successfully",
      data: {
        userId,
        investorId,
        accountId,
        accountNumber,
        email,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to create test user",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/super-admin/accounts", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;

    const accountsResult = await supabase
      .from("accounts")
      .select("account_id,account_number,balance,status,investor_id,created_at")
      .order("created_at", { ascending: false });
    if (accountsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load super admin accounts",
        error: accountsResult.error.message,
      });
    }

    const accountRows = accountsResult.data || [];
    const investorIds = [
      ...new Set(
        accountRows
          .map((row: any) => Number(row.investor_id))
          .filter((id: number) => Number.isFinite(id) && id > 0)
      ),
    ];

    const investorsResult =
      investorIds.length > 0
        ? await supabase
            .from("investors")
            .select("investor_id,first_name,last_name,email")
            .in("investor_id", investorIds)
        : { data: [], error: null };
    if (investorsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load super admin accounts",
        error: investorsResult.error.message,
      });
    }

    const investorsById = new Map<number, any>(
      (investorsResult.data || []).map((row: any) => [Number(row.investor_id), row])
    );

    const accounts = accountRows.map((row: any) => {
      const investorId = Number(row.investor_id);
      const investor = investorsById.get(investorId);
      const firstName = String(investor?.first_name || "").trim();
      const lastName = String(investor?.last_name || "").trim();
      const investorName = `${firstName} ${lastName}`.trim();
      return {
        accountId: Number(row.account_id),
        accountNumber: String(row.account_number || ""),
        balance: row.balance == null ? "0.00" : String(row.balance),
        status: String(row.status || "pending"),
        investorName,
        email: investor?.email == null ? "" : String(investor.email),
      };
    });

    const [usersResult, investorsAllResult, accountsCountResult, transactionsCountResult] =
      await Promise.all([
        supabase
          .from("users")
          .select("id,email"),
        supabase
          .from("investors")
          .select("investor_id,email"),
        supabase
          .from("accounts")
          .select("account_id", { count: "exact", head: true })
          .in("investor_id", investorIds.length > 0 ? investorIds : [-1]),
        supabase
          .from("transactions")
          .select("id", { count: "exact", head: true })
          .in(
            "user_id",
            investorIds.length > 0 ? investorIds : [-1]
          ),
      ]);

    const countError =
      usersResult.error ||
      investorsAllResult.error ||
      accountsCountResult.error ||
      transactionsCountResult.error;
    if (countError) {
      return res.status(500).json({
        success: false,
        message: "Failed to load test data counts",
        error: countError.message,
      });
    }

    return res.json({
      success: true,
      data: {
        accounts,
        testDataCounts: {
          users: (usersResult.data || []).filter((row: any) =>
            String(row.email || "").toLowerCase().endsWith(`@${TEST_EMAIL_DOMAIN}`)
          ).length,
          investors: (investorsAllResult.data || []).filter((row: any) =>
            String(row.email || "").toLowerCase().endsWith(`@${TEST_EMAIL_DOMAIN}`)
          ).length,
          accounts: Number(accountsCountResult.count ?? 0),
          transactions: Number(transactionsCountResult.count ?? 0),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load super admin accounts",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/super-admin/users", async (_req, res) => {
  try {
    const usersResult = await rawPool.query<{
      id: string;
      username: string | null;
      email: string | null;
      role: string | null;
      email_verified: boolean | null;
      last_activity_at: string | null;
      created_at: string | null;
      kyc_status: string | null;
      investor_status: string | null;
      accredited: boolean | null;
      account_status: string | null;
      account_number: string | null;
      investor_id: string | null;
    }>(`
      SELECT DISTINCT ON (u.id)
        u.id::text AS id,
        u.username,
        u.email,
        u.role,
        u.email_verified,
        u.last_activity_at::text AS last_activity_at,
        u.created_at::text AS created_at,
        u.accredited,
        i.kyc_status,
        i.status AS investor_status,
        acct.status AS account_status,
        acct.account_number,
        COALESCE(i.investor_id, u.investor_id)::text AS investor_id
      FROM users u
      LEFT JOIN investors i
        ON i.investor_id = COALESCE(u.investor_id, u.id)
        OR (
          u.email IS NOT NULL
          AND i.email IS NOT NULL
          AND lower(i.email) = lower(u.email)
        )
      LEFT JOIN LATERAL (
        SELECT a.status, a.account_number
        FROM accounts a
        WHERE a.investor_id = COALESCE(i.investor_id, u.investor_id)
        ORDER BY a.created_at DESC NULLS LAST
        LIMIT 1
      ) acct ON COALESCE(i.investor_id, u.investor_id) IS NOT NULL
      ORDER BY
        u.id,
        i.updated_at DESC NULLS LAST,
        i.created_at DESC NULLS LAST
    `);

    const users = (usersResult.rows || []).map((row) => {
      const role = String(row.role || "investor").toLowerCase();
      const normalizedRole = role === "admin" || role === "super_admin" ? role : "investor";
      const kycRaw = row.kyc_status == null ? "" : String(row.kyc_status).trim().toLowerCase();
      const kycStatus = kycRaw === "pending" || kycRaw === "verified" || kycRaw === "rejected" ? kycRaw : null;
      const investorStatusRaw =
        row.investor_status == null ? "" : String(row.investor_status).trim().toLowerCase();
      const investorStatus = investorStatusRaw === "" ? null : investorStatusRaw;
      const accredited = row.accredited == null ? null : Boolean(row.accredited);
      const accountStatusRaw =
        row.account_status == null ? "" : String(row.account_status).trim().toLowerCase();
      const accountStatus = accountStatusRaw === "" ? null : accountStatusRaw;
      const accountNumber =
        row.account_number == null || String(row.account_number).trim() === ""
          ? null
          : String(row.account_number);
      const investorIdNum = Number(row.investor_id);
      const investorId = Number.isFinite(investorIdNum) && investorIdNum > 0 ? investorIdNum : null;
      return {
        userId: Number(row.id),
        username: String(row.username || ""),
        email: String(row.email || ""),
        role: normalizedRole,
        kycStatus,
        investorStatus,
        accredited,
        accountStatus,
        accountNumber,
        investorId,
        isActive: Boolean(row.email_verified ?? true),
        lastLogin: row.last_activity_at == null ? null : String(row.last_activity_at),
        createdAt: String(row.created_at ?? new Date().toISOString()),
      };
    });

    return res.json({
      success: true,
      data: { users },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load users",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.delete("/api/super-admin/users/:id", async (req, res) => {
  const appEnv = String(process.env.APP_ENV || process.env.NODE_ENV || "development").toLowerCase();
  if (appEnv === "prod" || appEnv === "production") {
    return res.status(404).json({
      success: false,
      message: "This endpoint is not available in production",
    });
  }

  const userId = Number(req.params.id);
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(422).json({
      success: false,
      error: "Validation Error",
      message: "Valid user id is required",
    });
  }

  const actingUser = decodeAccessPayload(req);
  const actingUserId = Number(actingUser?.sub ?? NaN);
  if (Number.isFinite(actingUserId) && actingUserId === userId) {
    return res.status(409).json({
      success: false,
      message: "Cannot delete your own account",
    });
  }

  const client = await rawPool.connect();
  try {
    await client.query("BEGIN");
    const result = await purgeUserScopedData(client, userId, { deleteCoreRecords: true });
    await client.query("COMMIT");

    return res.json({
      success: true,
      message: `User ${userId} and associated data deleted`,
      data: result.counts,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof Error && error.message === "USER_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to delete user",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  } finally {
    client.release();
  }
});

adminRoutes.post("/api/super-admin/users/:id/purge-data", async (req, res) => {
  const appEnv = String(process.env.APP_ENV || process.env.NODE_ENV || "development").toLowerCase();
  if (appEnv === "prod" || appEnv === "production") {
    return res.status(404).json({
      success: false,
      message: "This endpoint is not available in production",
    });
  }

  const userId = Number(req.params.id);
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(422).json({
      success: false,
      error: "Validation Error",
      message: "Valid user id is required",
    });
  }

  const actingUser = decodeAccessPayload(req);
  const actingUserId = Number(actingUser?.sub ?? NaN);
  if (Number.isFinite(actingUserId) && actingUserId === userId) {
    return res.status(409).json({
      success: false,
      message: "Cannot purge your own account data",
    });
  }

  const client = await rawPool.connect();
  try {
    await client.query("BEGIN");
    const result = await purgeUserScopedData(client, userId, { deleteCoreRecords: false });
    await client.query("COMMIT");

    return res.json({
      success: true,
      message: `Activity data cleared. Profile and login remain active.`,
      data: result.counts,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error instanceof Error && error.message === "USER_NOT_FOUND") {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to purge user data",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  } finally {
    client.release();
  }
});

adminRoutes.post("/api/super-admin/bulk-data", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const userCountRaw = Number(req.body?.userCount ?? 5);
    const userCount = Number.isFinite(userCountRaw) ? Math.floor(userCountRaw) : 5;
    if (userCount < 1 || userCount > 50) {
      return res.status(422).json({
        success: false,
        error: "Validation Error",
        message: "User count must be between 1 and 50",
      });
    }

    const firstNames = ["James", "Mary", "John", "Patricia", "Robert", "Jennifer", "Michael", "Linda", "William", "Elizabeth"];
    const lastNames = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez"];

    let usersCreated = 0;
    let accountsCreated = 0;
    let transactionsCreated = 0;

    for (let i = 0; i < userCount; i += 1) {
      const firstName = firstNames[randomInt(0, firstNames.length - 1)];
      const lastName = lastNames[randomInt(0, lastNames.length - 1)];

      let email = generateTestEmail(firstName, lastName);
      for (let attempts = 0; attempts < 20; attempts += 1) {
        const [u, v] = await Promise.all([
          supabase.from("users").select("id").eq("email", email).limit(1).maybeSingle(),
          supabase.from("investors").select("investor_id").eq("email", email).limit(1).maybeSingle(),
        ]);
        if (u.error) throw new Error(u.error.message || "Failed to validate test email");
        if (v.error) throw new Error(v.error.message || "Failed to validate test email");
        if (!u.data?.id && !v.data?.investor_id) break;
        email = generateTestEmail(firstName, lastName);
      }

      const username = `${email.split("@")[0]}-${randomInt(1000, 9999)}`;
      const passwordHash = await bcrypt.hash(DEFAULT_TEST_PASSWORD, 10);
      const dateOfBirth = generateDateOfBirth();
      const kycStatus = randomInt(1, 10) <= 8 ? "verified" : "pending";
      const initialDeposit = randomInt(25, 2000) * 1000;

      const createdUser = await supabase
        .from("users")
        .insert([
          {
            username,
            email,
            password_hash: passwordHash,
            first_name: firstName,
            last_name: lastName,
            role: "investor",
            email_verified: true,
          },
        ])
        .select("id")
        .limit(1)
        .maybeSingle();
      if (createdUser.error || !createdUser.data?.id) {
        throw new Error(createdUser.error?.message || "Failed to create bulk user");
      }
      usersCreated += 1;
      const userId = Number(createdUser.data.id);

      try {
        const createdInvestor = await supabase
          .from("investors")
          .insert([
            {
              investor_id: userId,
              first_name: firstName,
              last_name: lastName,
              email,
              date_of_birth: dateOfBirth,
              country: "USA",
              kyc_status: kycStatus,
              status: "active",
            },
          ])
          .select("investor_id")
          .limit(1)
          .maybeSingle();
        if (createdInvestor.error || !createdInvestor.data?.investor_id) {
          throw new Error(createdInvestor.error?.message || "Failed to create bulk investor");
        }
        const investorId = Number(createdInvestor.data.investor_id);
        await supabase.from("users").update({ investor_id: investorId }).eq("id", userId);

        const accountNumber = await generateUniqueAccountNumber(supabase);
        const accountId = await generateNextAccountId(supabase);
        const createdAt = new Date().toISOString();
        const createdAccount = await supabase
          .from("accounts")
          .insert([
            {
              account_id: accountId,
              investor_id: investorId,
              account_number: accountNumber,
              balance: initialDeposit.toFixed(2),
              available_balance: initialDeposit.toFixed(2),
              available_for_loan: initialDeposit.toFixed(2),
              interest_rate: 0.08,
              loan_to_value_ratio: 0.8,
              status: "active",
              opened_date: createdAt.slice(0, 10),
            },
          ])
          .select("account_id")
          .limit(1)
          .maybeSingle();
        if (createdAccount.error || !createdAccount.data?.account_id) {
          throw new Error(createdAccount.error?.message || "Failed to create bulk account");
        }
        accountsCreated += 1;

        const tx = await supabase.from("transactions").insert([
          {
            user_id: userId,
            fund_id: Number(createdAccount.data.account_id),
            type: "deposit",
            amount: initialDeposit.toFixed(2),
            note: "Initial test deposit",
            status: "completed",
            created_at: createdAt,
          },
        ]);
        if (tx.error) {
          throw new Error(tx.error.message || "Failed to create bulk transaction");
        }
        transactionsCreated += 1;
      } catch (error) {
        await supabase.from("accounts").delete().eq("investor_id", userId);
        await supabase.from("investors").delete().eq("investor_id", userId);
        await supabase.from("users").delete().eq("id", userId);
        throw error;
      }
    }

    return res.status(201).json({
      success: true,
      message: `Generated ${usersCreated} users, ${accountsCreated} accounts, ${transactionsCreated} transactions`,
      data: {
        usersCreated,
        accountsCreated,
        transactionsCreated,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to generate bulk data",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/super-admin/generate-transactions", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const accountIdRaw = Number(req.body?.accountId);
    if (!Number.isFinite(accountIdRaw) || accountIdRaw <= 0) {
      return res.status(400).json({
        success: false,
        error: "Bad Request",
        message: "Account ID is required",
      });
    }
    const accountId = Math.floor(accountIdRaw);
    const monthsBackRaw = Number(req.body?.monthsBack ?? 6);
    const monthsBack = Number.isFinite(monthsBackRaw) ? Math.floor(monthsBackRaw) : 6;
    if (monthsBack < 1 || monthsBack > 120) {
      return res.status(422).json({
        success: false,
        error: "Validation Error",
        message: "Months back must be between 1 and 120",
      });
    }

    const accountResult = await supabase
      .from("accounts")
      .select("account_id,investor_id,balance,available_balance,interest_rate")
      .eq("account_id", accountId)
      .limit(1)
      .maybeSingle();
    if (accountResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to generate transactions",
        error: accountResult.error.message,
      });
    }
    if (!accountResult.data?.account_id) {
      return res.status(404).json({
        success: false,
        error: "Not Found",
        message: "Account not found",
      });
    }

    const account = accountResult.data;
    let balance = Number(account.balance ?? 0);
    if (!Number.isFinite(balance)) balance = 0;
    let transactionsCreated = 0;
    let totalDeposits = 0;
    let totalWithdrawals = 0;
    let totalInterest = 0;
    let totalFees = 0;

    const annualRateRaw = Number(account.interest_rate ?? 0.08);
    const annualRate = Number.isFinite(annualRateRaw) ? (annualRateRaw > 1 ? annualRateRaw / 100 : annualRateRaw) : 0.08;

    const now = new Date();
    for (let monthOffset = monthsBack; monthOffset >= 1; monthOffset -= 1) {
      const monthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthOffset, 1, 12, 0, 0));
      const year = monthDate.getUTCFullYear();
      const monthIndex = monthDate.getUTCMonth();

      // 70% chance of 1-2 deposits
      if (randomInt(1, 100) <= 70) {
        const depositsThisMonth = randomInt(1, 2);
        for (let i = 0; i < depositsThisMonth; i += 1) {
          const amount = randomInt(5, 50) * 1000;
          balance += amount;
          const tx = await supabase.from("transactions").insert([
            {
              user_id: Number(account.investor_id),
              fund_id: accountId,
              type: "deposit",
              amount: formatMoney(amount),
              note: "Investment contribution",
              status: "completed",
              created_at: randomDateInMonth(year, monthIndex),
            },
          ]);
          if (tx.error) throw new Error(tx.error.message || "Failed to insert deposit transaction");
          totalDeposits += amount;
          transactionsCreated += 1;
        }
      }

      // 60% chance of 1-3 withdrawals when balance allows
      if (randomInt(1, 100) <= 60 && balance > MIN_INITIAL_DEPOSIT) {
        const withdrawalsThisMonth = randomInt(1, 3);
        for (let i = 0; i < withdrawalsThisMonth; i += 1) {
          const maxWithdrawal = Math.max(1000, Math.floor((balance - MIN_INITIAL_DEPOSIT) * 0.3));
          if (maxWithdrawal < 1000) break;
          const amount = randomInt(1, Math.max(1, Math.floor(maxWithdrawal / 1000))) * 1000;
          balance -= amount;
          const tx = await supabase.from("transactions").insert([
            {
              user_id: Number(account.investor_id),
              fund_id: accountId,
              type: "withdrawal",
              amount: formatMoney(amount),
              note: "Funds distribution",
              status: "completed",
              created_at: randomDateInMonth(year, monthIndex),
            },
          ]);
          if (tx.error) throw new Error(tx.error.message || "Failed to insert withdrawal transaction");
          totalWithdrawals += amount;
          transactionsCreated += 1;
        }
      }

      // Monthly interest (always)
      const interestAmount = Math.round((balance * (annualRate / 12)) * 100) / 100;
      if (interestAmount > 0) {
        balance += interestAmount;
        const tx = await supabase.from("transactions").insert([
          {
            user_id: Number(account.investor_id),
            fund_id: accountId,
            type: "interest",
            amount: formatMoney(interestAmount),
            note: "Monthly interest payment",
            status: "completed",
            created_at: new Date(Date.UTC(year, monthIndex, 28, 23, 59, 59)).toISOString(),
          },
        ]);
        if (tx.error) throw new Error(tx.error.message || "Failed to insert interest transaction");
        totalInterest += interestAmount;
        transactionsCreated += 1;
      }

      // 20% chance fee
      if (randomInt(1, 100) <= 20) {
        const feeAmount = randomInt(25, 100);
        balance -= feeAmount;
        const tx = await supabase.from("transactions").insert([
          {
            user_id: Number(account.investor_id),
            fund_id: accountId,
            type: "fee",
            amount: formatMoney(feeAmount),
            note: "Account maintenance fee",
            status: "completed",
            created_at: randomDateInMonth(year, monthIndex),
          },
        ]);
        if (tx.error) throw new Error(tx.error.message || "Failed to insert fee transaction");
        totalFees += feeAmount;
        transactionsCreated += 1;
      }
    }

    const accountUpdate = await supabase
      .from("accounts")
      .update({
        balance: formatMoney(balance),
        available_balance: formatMoney(balance),
        updated_at: new Date().toISOString(),
      })
      .eq("account_id", accountId);
    if (accountUpdate.error) {
      throw new Error(accountUpdate.error.message || "Failed to update account balance");
    }

    return res.json({
      success: true,
      message: "Transactions generated successfully",
      data: {
        transactionsCreated,
        totalDeposits: formatMoney(totalDeposits),
        totalWithdrawals: formatMoney(totalWithdrawals),
        totalInterest: formatMoney(totalInterest),
        totalFees: formatMoney(totalFees),
        finalBalance: formatMoney(balance),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to generate transactions",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/super-admin/interest-projection", async (req, res) => {
  try {
    const endDate = String(req.query?.endDate ?? "").trim();
    if (!endDate) {
      return res.status(400).json({
        success: false,
        message: "endDate query parameter is required",
      });
    }
    if (!isValidIsoDate(endDate)) {
      return res.status(400).json({
        success: false,
        message: "endDate must be in YYYY-MM-DD format",
      });
    }

    const startDate = new Date();
    startDate.setUTCHours(0, 0, 0, 0);
    const endDateObj = new Date(`${endDate}T00:00:00Z`);

    if (endDateObj.getTime() <= startDate.getTime()) {
      return res.status(400).json({
        success: false,
        message: "End date must be in the future",
      });
    }

    const accountResult = await rawPool.query<{
      account_id: string;
      account_number: string | null;
      investor_name: string | null;
      balance: string | null;
      interest_rate: string | null;
    }>(`
      SELECT
        a.account_id::text AS account_id,
        a.account_number,
        TRIM(CONCAT(COALESCE(i.first_name, ''), ' ', COALESCE(i.last_name, ''))) AS investor_name,
        a.balance::text AS balance,
        a.interest_rate::text AS interest_rate
      FROM accounts a
      JOIN investors i ON i.investor_id = a.investor_id
      WHERE a.status = 'active'
        AND COALESCE(a.balance, 0) > 0
      ORDER BY a.account_number ASC
    `);

    const rows: Array<{
      accountId: number;
      accountNumber: string;
      investorName: string;
      date: string;
      dailyBalance: string;
      annualRate: string;
      dailyInterest: string;
      monthlyAccumulated: string;
      totalAccumulated: string;
      posted: boolean;
    }> = [];

    for (const account of accountResult.rows) {
      const accountId = Number(account.account_id);
      if (!Number.isFinite(accountId) || accountId <= 0) continue;

      const ratePercent = toRatePercent(account.interest_rate);
      if (ratePercent <= 0) continue;

      let balance = Number(account.balance ?? 0);
      if (!Number.isFinite(balance) || balance <= 0) continue;

      let monthlyAccumulated = 0;
      let totalAccumulated = 0;
      const cursor = new Date(startDate.getTime());

      while (cursor.getTime() <= endDateObj.getTime()) {
        const dayOfMonth = cursor.getUTCDate();
        let posted = false;

        if (dayOfMonth === 1 && monthlyAccumulated > 0.005) {
          const postedAmount = Math.round(monthlyAccumulated * 100) / 100;
          balance += postedAmount;
          monthlyAccumulated = 0;
          posted = true;
        }

        const dailyInterest = balance * (ratePercent / 100 / 365);
        monthlyAccumulated += dailyInterest;
        totalAccumulated += dailyInterest;

        rows.push({
          accountId,
          accountNumber: String(account.account_number ?? ""),
          investorName: String(account.investor_name ?? ""),
          date: cursor.toISOString().slice(0, 10),
          dailyBalance: balance.toFixed(2),
          annualRate: ratePercent.toFixed(2),
          dailyInterest: dailyInterest.toFixed(6),
          monthlyAccumulated: monthlyAccumulated.toFixed(6),
          totalAccumulated: totalAccumulated.toFixed(2),
          posted,
        });

        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }

    return res.json({
      success: true,
      data: rows,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to project interest",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/impersonate/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ success: false, message: "Valid userId is required" });
    }

    const supabase = getReactiveClient() as any;
    const targetUserResult = await supabase
      .from("users")
      .select("id,username,email,role")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();

    if (targetUserResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to impersonate user",
        error: targetUserResult.error.message,
      });
    }
    if (!targetUserResult.data?.id) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const targetUser = targetUserResult.data;
    const role = String(targetUser.role || "investor");
    const accessJti = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    const refreshJti = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    const expiresIn = 15 * 60;
    const refreshExpiresIn = 30 * 24 * 60 * 60;
    const tokenEmail = String(targetUser.email || "");

    const accessToken = jwt.sign(
      {
        sub: String(targetUser.id),
        email: tokenEmail,
        role,
        type: "access",
        jti: accessJti,
      } as AuthTokenPayload,
      accessSecret(),
      { expiresIn }
    );

    const refreshToken = jwt.sign(
      {
        sub: String(targetUser.id),
        email: tokenEmail,
        role,
        type: "refresh",
        jti: refreshJti,
      } as AuthTokenPayload,
      refreshSecret(),
      { expiresIn: refreshExpiresIn }
    );

    await touchUserActivity(Number(targetUser.id));

    try {
      const decoded = jwt.decode(refreshToken) as { exp?: number } | null;
      const expiresAt = decoded?.exp
        ? new Date(decoded.exp * 1000).toISOString()
        : new Date(Date.now() + refreshExpiresIn * 1000).toISOString();
      await supabase.from("user_sessions").insert([
        {
          user_id: Number(targetUser.id),
          refresh_token: refreshToken,
          ip_address: req.ip ?? null,
          user_agent: typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : null,
          expires_at: expiresAt,
        },
      ]);
    } catch {
      // Session tracking should not block impersonation.
    }

    const secure = process.env.NODE_ENV === "production";
    res.cookie(ACCESS_COOKIE, accessToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: expiresIn * 1000,
    });
    res.cookie(REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/api/auth/refresh",
      maxAge: refreshExpiresIn * 1000,
    });

    let impersonatedBy: number | null = null;
    const token = getAccessToken(req);
    if (token) {
      try {
        const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
        const adminId = Number(payload.sub);
        if (Number.isFinite(adminId)) {
          impersonatedBy = adminId;
        }
      } catch {
        // Ignore token decode errors for metadata field.
      }
    }

    return res.json({
      success: true,
      message: "Impersonation successful",
      data: {
        user: {
          userId: Number(targetUser.id),
          username: String(targetUser.username || ""),
          email: tokenEmail,
          role,
        },
        accessToken,
        refreshToken,
        expiresIn,
        tokenType: "Bearer",
        impersonatedBy,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to impersonate user",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

function parseJsonbObject(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === "null") return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function readJsonText(obj: Record<string, unknown>, key: string): string | null {
  const raw = obj[key];
  if (raw == null) return null;
  const s = String(raw).trim();
  return s === "" ? null : s;
}

function formatDecimalString(value: number, fractionDigits: number): string {
  if (!Number.isFinite(value)) return "0";
  const fixed = value.toFixed(fractionDigits);
  return fixed.replace(/\.?0+$/, "") || "0";
}

function buildCapClassSeriesLabel(
  legal: Record<string, unknown>,
  fund: Record<string, unknown>
): string | null {
  const classSeriesComposed = [
    fund.status != null ? String(fund.status) : null,
    fund.vintage_year != null ? `Vintage ${String(fund.vintage_year)}` : null,
  ]
    .filter((p): p is string => Boolean(p && String(p).trim() !== ""))
    .join(" · ");
  return readJsonText(legal, "classSeries") ?? (classSeriesComposed.trim() === "" ? null : classSeriesComposed);
}

function sumCapInvestmentsTotal(principalByUser: Map<string, number>): number {
  let total = 0;
  for (const principal of principalByUser.values()) {
    if (Number.isFinite(principal)) {
      total += principal;
    }
  }
  return total;
}

function buildAdminCapCompanyValuation(
  legal: Record<string, unknown>,
  fund: Record<string, unknown>,
  investmentsTotal: number
): {
  seriesLabel: string | null;
  investmentsTotal: string;
  preMoneyValuation: string | null;
  preMoneyShares: string | null;
} {
  return {
    seriesLabel: buildCapClassSeriesLabel(legal, fund),
    investmentsTotal: formatDecimalString(Math.max(0, investmentsTotal), 2),
    preMoneyValuation: readJsonText(legal, "preMoneyValuation"),
    preMoneyShares: readJsonText(legal, "preMoneyShares"),
  };
}

function readFundManagerName(fund: Record<string, unknown>): string | null {
  const raw = fund.manager_name;
  if (raw == null || String(raw).trim() === "") return null;
  return String(raw).trim();
}

function readInvestorCapitalOverrides(legal: Record<string, unknown>): Record<string, string> {
  const raw = legal.investorCapitals;
  if (raw == null) return {};
  const obj =
    typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : typeof raw === "string"
        ? parseJsonbObject(raw)
        : {};
  const result: Record<string, string> = {};
  for (const [userId, value] of Object.entries(obj)) {
    const text = value == null ? null : String(value).trim();
    if (text != null && text !== "") {
      result[userId] = text;
    }
  }
  return result;
}

function buildAdminCapOwnershipTable(
  legal: Record<string, unknown>,
  holdingRows: Array<{ userId: string; investor: string | null; totalInvested: string | null; sharesOrUnits: string | null }>
): {
  foundersCapital: string | null;
  investors: Array<{
    userId: string;
    name: string;
    defaultCapital: string;
    capitalOverride: string | null;
  }>;
} {
  const investorOverrides = readInvestorCapitalOverrides(legal);
  const activeRows = holdingRows.filter((row) => {
    const invested = Number(row.totalInvested ?? 0);
    const shares = Number(row.sharesOrUnits ?? 0);
    return (Number.isFinite(invested) && invested > 1e-9) || (Number.isFinite(shares) && shares > 1e-9);
  });
  return {
    foundersCapital: readJsonText(legal, "foundersCapital"),
    investors: activeRows.map((row) => ({
      userId: row.userId,
      name:
        row.investor != null && String(row.investor).trim() !== ""
          ? String(row.investor).trim()
          : `User ${row.userId}`,
      defaultCapital:
        row.totalInvested != null && String(row.totalInvested).trim() !== ""
          ? String(row.totalInvested).trim()
          : "0",
      capitalOverride: investorOverrides[row.userId] ?? null,
    })),
  };
}

function parseCapValuationNumericInput(value: unknown, maxFractionDigits: number): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim().replace(/,/g, "");
  if (raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error("Value must be a non-negative number");
  }
  return formatDecimalString(num, maxFractionDigits);
}

function isInvestorCompletedDocumentRow(row: Record<string, unknown>): boolean {
  const status = String(row.status ?? "").trim().toLowerCase();
  if (status === "document.completed" || status === "completed") return true;
  if (row.signed_at != null && String(row.signed_at).trim() !== "") return true;
  const signedFile = String(row.signed_file_url ?? "").trim();
  if (signedFile !== "") return true;
  const requiresSignature = Boolean(row.requires_signature);
  const fileUrl = String(row.file_url ?? "").trim();
  if (!requiresSignature && fileUrl !== "") return true;
  return false;
}

type CapHoldingDocAgg = { summaryParts: string[]; completed: Array<{ id: string; name: string }> };

function appendCapDocSignatureToBucket(
  bucket: CapHoldingDocAgg,
  r: {
    id: string;
    name: string | null;
    status: string | null;
    file_url: string | null;
    signed_file_url: string | null;
    pandadoc_document_id: string | null;
    signed_at: Date | string | null;
    requires_signature: boolean | null;
  }
): void {
  const labelName = r.name == null || String(r.name).trim() === "" ? "Document" : String(r.name).trim();
  const st = r.status == null ? "" : String(r.status).trim();
  bucket.summaryParts.push(`${labelName} (${st === "" ? "—" : st})`);
  const rowRecord: Record<string, unknown> = {
    status: r.status,
    signed_at: r.signed_at,
    signed_file_url: r.signed_file_url,
    requires_signature: r.requires_signature,
    file_url: r.file_url,
  };
  if (isInvestorCompletedDocumentRow(rowRecord)) {
    bucket.completed.push({ id: String(r.id), name: labelName });
  }
}

function mapAdminFundRow(row: any, shareMetrics?: AdminFundListShareMetrics) {
  const lastUpdatedRaw = row.updated_at ?? row.created_at ?? null;
  return {
    id: String(row.id ?? ""),
    name: row.name ?? "",
    type: row.type ?? "",
    status: row.status ?? "Active",
    descriptionShort: row.description_short ?? null,
    descriptionFull: row.description_full ?? null,
    heroImageUrl: row.hero_image_url ?? null,
    aum: row.aum == null ? null : String(row.aum),
    targetReturn: row.target_return ?? null,
    minInvestment: row.min_investment == null ? null : String(row.min_investment),
    managerName: row.manager_name ?? null,
    irEmail: row.ir_email ?? null,
    published: Boolean(row.published ?? false),
    vintageYear: row.vintage_year ?? null,
    fundLife: row.fund_life ?? null,
    geographicFocus: row.geographic_focus ?? null,
    targetIrr: row.target_irr ?? null,
    managementFeePct: row.management_fee_pct == null ? null : String(row.management_fee_pct),
    carriedInterestPct: row.carried_interest_pct == null ? null : String(row.carried_interest_pct),
    investmentHighlights: row.investment_highlights ?? null,
    riskFactors: row.risk_factors ?? null,
    managerBio: row.manager_bio ?? null,
    managerPhotoUrl: row.manager_photo_url ?? null,
    irContactName: row.ir_contact_name ?? null,
    irContactPhone: row.ir_contact_phone ?? null,
    nextDistributionDate: row.next_distribution_date ?? null,
    liquidity: row.liquidity ?? null,
    heroImageAlt: row.hero_image_alt ?? null,
    investorCount: shareMetrics?.sharePurchaserCount ?? Number(row.investor_count ?? 0),
    soldShares: shareMetrics?.soldShares ?? null,
    remainingShares: shareMetrics?.remainingShares ?? null,
    lastUpdated: lastUpdatedRaw == null ? null : String(lastUpdatedRaw),
    totalShares: row.total_shares == null ? null : String(row.total_shares),
    sharePrice: row.share_price == null ? null : String(row.share_price),
    wireAccountTitle: row.wire_account_title ?? null,
    wireAccountDetails: row.wire_account_details ?? null,
    sellSharesEnabled: row.sell_shares_enabled !== false,
  };
}

async function mapAdminFundRowWithShareMetrics(db: any, row: any) {
  const fundId = Number(row.id);
  if (!Number.isFinite(fundId) || fundId <= 0) {
    return mapAdminFundRow(row);
  }
  const shareMetricsByFundId = await loadAdminFundsListShareMetrics(db, [row]);
  return mapAdminFundRow(row, shareMetricsByFundId.get(fundId));
}

adminRoutes.get("/api/admin/cap", async (_req, res) => {
  try {
    const { rows } = await rawPool.query<{
      id: string;
      name: string;
      total_shares: string | null;
      share_price: string | null;
      investments_total: string;
    }>(
      `
        SELECT
          f.id::text AS id,
          f.name AS name,
          f.total_shares::text AS total_shares,
          f.share_price::text AS share_price,
          COALESCE(
            SUM(
              CASE
                WHEN LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
                  AND LOWER(TRIM(COALESCE(ft.type, ''))) IN ('deposit', 'adjustment')
                THEN ft.amount::numeric
                WHEN LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
                  AND LOWER(TRIM(COALESCE(ft.type, ''))) = 'withdrawal'
                THEN -ft.amount::numeric
                ELSE 0::numeric
              END
            ),
            0
          )::text AS investments_total
        FROM funds f
        LEFT JOIN fund_transactions ft ON ft.fund_id = f.id
        GROUP BY f.id, f.name, f.total_shares, f.share_price
        ORDER BY f.name ASC
      `
    );

    const trimNumericString = (value: string): string => {
      const trimmed = value.replace(/\.?0+$/, "");
      return trimmed === "" ? "0" : trimmed;
    };

    const supabase = getReactiveClient() as any;
    const shareMetricsByFundId = await loadAdminFundsListShareMetrics(
      supabase,
      rows.map((row) => ({
        id: row.id,
        total_shares: row.total_shares,
        share_price: row.share_price,
      }))
    );

    const capRows = rows.map((row) => {
      const investments = String(row.investments_total ?? "0");
      const fundId = Number(row.id);
      const metrics = Number.isFinite(fundId) ? shareMetricsByFundId.get(fundId) : undefined;

      let sharesPurchased: string | null = null;
      let availableShares: string | null = null;

      if (metrics != null) {
        sharesPurchased = trimNumericString(metrics.soldShares.toFixed(6));
        if (metrics.remainingShares != null) {
          availableShares = trimNumericString(metrics.remainingShares.toFixed(6));
        }
      } else {
        const invNum = Number(investments);
        const priceNum = row.share_price == null || row.share_price === "" ? null : Number(row.share_price);
        const capNum = row.total_shares == null || row.total_shares === "" ? null : Number(row.total_shares);

        if (priceNum != null && Number.isFinite(priceNum) && priceNum > 0 && Number.isFinite(invNum)) {
          const rawPurchased = invNum / priceNum;
          sharesPurchased = trimNumericString(rawPurchased.toFixed(6));
        }

        if (
          capNum != null &&
          Number.isFinite(capNum) &&
          priceNum != null &&
          Number.isFinite(priceNum) &&
          priceNum > 0 &&
          Number.isFinite(invNum)
        ) {
          const purchased = invNum / priceNum;
          const avail = capNum - purchased;
          availableShares = trimNumericString(Math.max(0, avail).toFixed(6));
        }
      }

      return {
        fundId: String(row.id),
        name: String(row.name ?? ""),
        investments,
        sharesPurchased,
        availableShares,
      };
    });

    return res.json({ success: true, data: { rows: capRows } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load cap table",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/cap/:fundId/holdings", async (req, res) => {
  try {
    const fundId = Number(String(req.params.fundId || "").trim());
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Valid fund id is required" });
    }

    const fundResult = await rawPool.query(
      `
        SELECT
          id,
          name,
          type,
          status,
          vintage_year,
          manager_name,
          ir_contact_name,
          target_return,
          total_shares,
          share_price,
          cap_legal_terms
        FROM funds
        WHERE id = $1
        LIMIT 1
      `,
      [fundId]
    );
    if (fundResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const fund = fundResult.rows[0] as Record<string, unknown>;
    const fundName = String(fund.name ?? "");
    const managerName = readFundManagerName(fund);
    const legal = parseJsonbObject(fund.cap_legal_terms);
    const issuerFromFund =
      (fund.manager_name == null || String(fund.manager_name).trim() === ""
        ? null
        : String(fund.manager_name).trim()) ??
      (fund.ir_contact_name == null || String(fund.ir_contact_name).trim() === ""
        ? null
        : String(fund.ir_contact_name).trim());

    const sharePriceRaw = fund.share_price;
    const sharePriceNum =
      sharePriceRaw == null || String(sharePriceRaw).trim() === "" ? null : Number(sharePriceRaw);

    const totalSharesRaw = fund.total_shares;
    const totalSharesNum =
      totalSharesRaw == null || String(totalSharesRaw).trim() === "" ? null : Number(totalSharesRaw);
    const totalSharesOk = totalSharesNum != null && Number.isFinite(totalSharesNum) && totalSharesNum > 0;

    const principalRows = await rawPool.query<{
      user_id: string;
      principal: string;
      first_acquired_at: Date | null;
    }>(
      `
        SELECT
          ft.user_id::text AS user_id,
          COALESCE(
            SUM(
              CASE
                WHEN LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
                  AND LOWER(TRIM(COALESCE(ft.type, ''))) IN ('deposit', 'adjustment')
                THEN ft.amount::numeric
                WHEN LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
                  AND LOWER(TRIM(COALESCE(ft.type, ''))) = 'withdrawal'
                THEN -ft.amount::numeric
                ELSE 0::numeric
              END
            ),
            0
          )::text AS principal,
          MIN(
            CASE
              WHEN LOWER(TRIM(COALESCE(ft.status, ''))) = 'completed'
                AND LOWER(TRIM(COALESCE(ft.type, ''))) IN ('deposit', 'adjustment')
              THEN ft.created_at
              ELSE NULL::timestamptz
            END
          ) AS first_acquired_at
        FROM fund_transactions ft
        WHERE ft.fund_id = $1
        GROUP BY ft.user_id
      `,
      [fundId]
    );

    const allocRows = await rawPool.query<{
      user_id: string;
      current_value: string;
      cap_position_extension: unknown;
      allocation_created_at: Date | null;
    }>(
      `
        SELECT DISTINCT ON (a.user_id)
          a.user_id::text AS user_id,
          a.current_value::text AS current_value,
          a.cap_position_extension AS cap_position_extension,
          a.created_at AS allocation_created_at
        FROM allocations a
        WHERE a.fund_id = $1
        ORDER BY a.user_id, a.updated_at DESC NULLS LAST, a.id DESC
      `,
      [fundId]
    );

    const principalByUser = new Map<string, number>();
    const firstAcquiredByUser = new Map<string, Date | null>();
    for (const row of principalRows.rows) {
      principalByUser.set(row.user_id, Number(row.principal));
      firstAcquiredByUser.set(row.user_id, row.first_acquired_at);
    }

    const allocByUser = new Map<
      string,
      { currentValue: number; extension: Record<string, unknown>; allocationCreatedAt: Date | null }
    >();
    for (const row of allocRows.rows) {
      allocByUser.set(row.user_id, {
        currentValue: Number(row.current_value),
        extension: parseJsonbObject(row.cap_position_extension),
        allocationCreatedAt: row.allocation_created_at,
      });
    }

    const fundTxUserResult = await rawPool.query<{ user_id: string }>(
      `
        SELECT DISTINCT user_id::text AS user_id
        FROM fund_transactions
        WHERE fund_id = $1
      `,
      [fundId]
    );
    const fundTxUserIds = new Set(fundTxUserResult.rows.map((row) => row.user_id));

    const userIdSet = new Set<string>();
    for (const [uid, p] of principalByUser) {
      if (Number.isFinite(p) && Math.abs(p) > 1e-9) userIdSet.add(uid);
    }
    for (const [uid, a] of allocByUser) {
      if (!Number.isFinite(a.currentValue) || a.currentValue <= 1e-9) continue;
      const hasPrincipal = Math.abs(principalByUser.get(uid) ?? 0) > 1e-9;
      if (hasPrincipal || fundTxUserIds.has(uid)) {
        userIdSet.add(uid);
      }
    }
    for (const uid of fundTxUserIds) {
      userIdSet.add(uid);
    }

    const investmentsTotal = sumCapInvestmentsTotal(principalByUser);
    const companyValuation = buildAdminCapCompanyValuation(legal, fund, investmentsTotal);

    if (userIdSet.size === 0) {
      const offeringPeriods = await buildFundOfferingPeriods(
        getReactiveClient() as any,
        fundId,
        sharePriceNum != null && Number.isFinite(sharePriceNum) ? sharePriceNum : null
      );

      return res.json({
        success: true,
        data: {
          fundId: String(fundId),
          fundName,
          managerName,
          rows: [],
          offeringPeriods,
          companyValuation,
          ownershipCapTable: buildAdminCapOwnershipTable(legal, []),
        },
      });
    }

    const userIds = [...userIdSet].map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0);
    const pendingRows = await rawPool.query<{ user_id: string }>(
      `
        SELECT DISTINCT r.user_id::text AS user_id
        FROM fund_cashflow_requests r
        WHERE r.fund_id = $1
          AND LOWER(TRIM(COALESCE(r.status, ''))) = 'pending'
          AND r.request_type = 'add_funds'
      `,
      [fundId]
    );
    const pendingSubscription = new Set((pendingRows.rows || []).map((r) => r.user_id));

    const docListResult = await rawPool.query<{
      id: string;
      user_id: string;
      name: string | null;
      status: string | null;
      file_url: string | null;
      signed_file_url: string | null;
      pandadoc_document_id: string | null;
      signed_at: Date | string | null;
      requires_signature: boolean | null;
    }>(
      `
        SELECT
          ds.id::text AS id,
          ds.user_id::text AS user_id,
          ds.name AS name,
          ds.status AS status,
          ds.file_url AS file_url,
          ds.signed_file_url AS signed_file_url,
          ds.pandadoc_document_id AS pandadoc_document_id,
          ds.signed_at AS signed_at,
          ds.requires_signature AS requires_signature
        FROM document_signatures ds
        WHERE ds.user_id IS NOT NULL
          AND (ds.fund_id = $1 OR ds.fund_id IS NULL)
        ORDER BY ds.user_id::bigint, ds.id::bigint
      `,
      [fundId]
    );

    const fundSharedDocResult = await rawPool.query<{
      id: string;
      name: string | null;
      status: string | null;
      file_url: string | null;
      signed_file_url: string | null;
      pandadoc_document_id: string | null;
      signed_at: Date | string | null;
      requires_signature: boolean | null;
    }>(
      `
        SELECT
          ds.id::text AS id,
          ds.name AS name,
          ds.status AS status,
          ds.file_url AS file_url,
          ds.signed_file_url AS signed_file_url,
          ds.pandadoc_document_id AS pandadoc_document_id,
          ds.signed_at AS signed_at,
          ds.requires_signature AS requires_signature
        FROM document_signatures ds
        WHERE ds.fund_id = $1
          AND ds.user_id IS NULL
        ORDER BY ds.id::bigint
      `,
      [fundId]
    );

    const docsByUser = new Map<string, CapHoldingDocAgg>();
    for (const r of docListResult.rows || []) {
      const uid = String(r.user_id);
      if (!docsByUser.has(uid)) docsByUser.set(uid, { summaryParts: [], completed: [] });
      const bucket = docsByUser.get(uid) as CapHoldingDocAgg;
      appendCapDocSignatureToBucket(bucket, r);
    }

    for (const r of fundSharedDocResult.rows || []) {
      for (const uid of userIdSet) {
        if (!docsByUser.has(uid)) docsByUser.set(uid, { summaryParts: [], completed: [] });
        const bucket = docsByUser.get(uid) as CapHoldingDocAgg;
        appendCapDocSignatureToBucket(bucket, r);
      }
    }

    const usersResult = await rawPool.query<{
      id: string;
      email: string | null;
      username: string | null;
      investor_id: string | null;
      first_name: string | null;
      last_name: string | null;
      investor_email: string | null;
      kyc_status: string | null;
      accreditation_status: string | null;
    }>(
      `
        SELECT
          u.id::text AS id,
          u.email,
          u.username,
          u.investor_id::text AS investor_id,
          i.first_name,
          i.last_name,
          i.email AS investor_email,
          i.kyc_status,
          i.accreditation_status
        FROM users u
        LEFT JOIN investors i ON i.investor_id = u.investor_id
        WHERE u.id = ANY($1::bigint[])
      `,
      [userIds]
    );
    const userMeta = new Map<string, (typeof usersResult.rows)[0]>();
    for (const row of usersResult.rows) {
      userMeta.set(row.id, row);
    }

    const fundTxResult = await rawPool.query<{
      user_id: string;
      type: string;
      amount: string;
      shares: string | null;
      reinvested_shares: string | null;
      dividend_share_price: string | null;
      status: string;
      effective_date: Date | string | null;
      created_at: Date | string;
      note: string | null;
    }>(
      `
        SELECT
          user_id::text AS user_id,
          type,
          amount::text AS amount,
          shares::text AS shares,
          reinvested_shares::text AS reinvested_shares,
          dividend_share_price::text AS dividend_share_price,
          status,
          effective_date,
          created_at,
          note
        FROM fund_transactions
        WHERE fund_id = $1
          AND LOWER(TRIM(COALESCE(status, ''))) = 'completed'
      `,
      [fundId]
    );

    const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(getReactiveClient() as any, [fundId]);
    const sharePriceHistory = sharePriceHistoryByFund.get(fundId) ?? [];
    const replayOptions = {
      sharePriceHistory,
      fallbackSharePrice: sharePriceNum != null && Number.isFinite(sharePriceNum) ? sharePriceNum : null,
    };

    const fundTxByUser = new Map<string, LedgerTxRow[]>();
    for (const row of fundTxResult.rows) {
      const uid = String(row.user_id);
      if (!fundTxByUser.has(uid)) {
        fundTxByUser.set(uid, []);
      }
      (fundTxByUser.get(uid) as LedgerTxRow[]).push({
        type: row.type,
        amount: row.amount,
        shares: row.shares,
        reinvested_shares: row.reinvested_shares,
        dividend_share_price: row.dividend_share_price,
        effective_date: row.effective_date,
        created_at: row.created_at,
        note: row.note,
      });
    }

    const unitsByUser = new Map<string, number>();
    for (const uid of userIdSet) {
      const userTxs = fundTxByUser.get(uid) ?? [];
      const replayed = replayShareAllocationFromTransactions(
        userTxs,
        sharePriceNum != null && Number.isFinite(sharePriceNum) ? sharePriceNum : null,
        replayOptions
      );
      if (replayed != null && Number.isFinite(replayed.units) && replayed.units > 0) {
        unitsByUser.set(uid, replayed.units);
      }
    }

    let sumSharesOutstanding = 0;
    for (const uid of userIdSet) {
      const replayedUnits = unitsByUser.get(uid);
      if (replayedUnits != null && replayedUnits > 0) {
        sumSharesOutstanding += replayedUnits;
        continue;
      }
      const principal = principalByUser.get(uid) ?? 0;
      const invested = Number.isFinite(principal) ? principal : 0;
      const alloc = allocByUser.get(uid);
      const pos = alloc?.extension ?? {};
      const priceOverride = readJsonText(pos, "pricePerUnit");
      const effectivePrice =
        priceOverride != null && Number.isFinite(Number(priceOverride)) && Number(priceOverride) > 0
          ? Number(priceOverride)
          : sharePriceNum;
      const priceOk = effectivePrice != null && Number.isFinite(effectivePrice) && effectivePrice > 0;
      if (priceOk && invested > 1e-12) {
        sumSharesOutstanding += invested / (effectivePrice as number);
      }
    }

    const offering =
      readJsonText(legal, "offering") ?? (fundName.trim() === "" ? null : fundName.trim());
    const securityTypeDefault =
      readJsonText(legal, "securityType") ??
      (fund.type == null || String(fund.type).trim() === "" ? null : String(fund.type).trim());
    const classSeriesDefault = buildCapClassSeriesLabel(legal, fund);
    const votingDefault = readJsonText(legal, "votingRights");
    const distributionDefault =
      readJsonText(legal, "distributionCoupon") ??
      (fund.target_return == null || String(fund.target_return).trim() === ""
        ? null
        : String(fund.target_return).trim());
    const conversionDefault = readJsonText(legal, "conversionTerms");
    const transferDefault = readJsonText(legal, "transferRestrictions");

    const holdingRows = [...userIdSet].sort((a, b) => Number(a) - Number(b)).map((uid) => {
      const meta = userMeta.get(uid);
      const principal = principalByUser.get(uid) ?? 0;
      const invested = Number.isFinite(principal) ? principal : 0;
      const alloc = allocByUser.get(uid);
      const pos = alloc?.extension ?? {};

      const investorName =
        [meta?.first_name, meta?.last_name]
          .filter((p) => p != null && String(p).trim() !== "")
          .map((p) => String(p).trim())
          .join(" ")
          .trim() ||
        (meta?.username != null && String(meta.username).trim() !== "" ? String(meta.username).trim() : null) ||
        (meta?.email != null && String(meta.email).trim() !== "" ? String(meta.email).trim() : null) ||
        `User ${uid}`;

      const investorEmail =
        (meta?.investor_email != null && String(meta.investor_email).trim() !== ""
          ? String(meta.investor_email).trim()
          : null) ??
        (meta?.email != null && String(meta.email).trim() !== "" ? String(meta.email).trim() : null);

      const issuer = readJsonText(pos, "issuer") ?? readJsonText(legal, "issuer") ?? issuerFromFund;
      const offeringCell = readJsonText(pos, "offering") ?? offering;
      const securityType = readJsonText(pos, "securityType") ?? securityTypeDefault;
      const classOrSeries = readJsonText(pos, "classSeries") ?? classSeriesDefault;

      const priceOverride = readJsonText(pos, "pricePerUnit");
      const pricePerUnitNum =
        priceOverride != null && Number.isFinite(Number(priceOverride)) && Number(priceOverride) > 0
          ? Number(priceOverride)
          : sharePriceNum;
      const pricePerUnitOk = pricePerUnitNum != null && Number.isFinite(pricePerUnitNum) && pricePerUnitNum > 0;

      const replayedUnits = unitsByUser.get(uid);
      const shares =
        replayedUnits != null && replayedUnits > 0
          ? replayedUnits
          : pricePerUnitOk
            ? invested / (pricePerUnitNum as number)
            : 0;
      const sharesOrUnits = shares > 0 ? formatDecimalString(shares, 6) : null;
      const pricePerUnit = pricePerUnitOk ? formatDecimalString(pricePerUnitNum as number, 6) : null;

      let ownershipPctIssued: string | null = null;
      if (pricePerUnitOk && sumSharesOutstanding > 1e-12) {
        ownershipPctIssued = formatDecimalString((100 * shares) / sumSharesOutstanding, 4);
      }

      let ownershipPctFd: string | null = null;
      if (pricePerUnitOk && totalSharesOk && (totalSharesNum as number) > 1e-12) {
        ownershipPctFd = formatDecimalString((100 * shares) / (totalSharesNum as number), 4);
      }

      const firstAt =
        firstAcquiredByUser.get(uid) ??
        (alloc != null && alloc.allocationCreatedAt instanceof Date ? alloc.allocationCreatedAt : null);
      const dateAcquired =
        firstAt instanceof Date && !Number.isNaN(firstAt.getTime()) ? firstAt.toISOString().slice(0, 10) : null;

      let subscriptionStatus = "No active subscription";
      if (pendingSubscription.has(uid)) {
        subscriptionStatus = "Subscription pending";
      }
      if (invested > 1e-6 || (alloc != null && alloc.currentValue > 1e-6)) {
        subscriptionStatus = pendingSubscription.has(uid) ? "Active (pending add-on)" : "Active";
      }

      const doc = docsByUser.get(uid);
      let documents: string | null = null;
      const completedDocuments: Array<{ id: string; name: string }> = doc != null ? doc.completed : [];
      if (doc != null && doc.summaryParts.length > 0) {
        documents = doc.summaryParts.join("; ");
      }

      return {
        userId: uid,
        issuer,
        offering: offeringCell,
        investor: investorName,
        investorEmail,
        securityType,
        classOrSeries,
        sharesOrUnits,
        pricePerUnit,
        totalInvested: formatDecimalString(invested, 2),
        ownershipPctIssued,
        ownershipPctFullyDiluted: ownershipPctFd,
        dateAcquired,
        votingRights: readJsonText(pos, "votingRights") ?? votingDefault,
        distributionCoupon: readJsonText(pos, "distributionCoupon") ?? distributionDefault,
        conversionTerms: readJsonText(pos, "conversionTerms") ?? conversionDefault,
        transferRestrictions: readJsonText(pos, "transferRestrictions") ?? transferDefault,
        kycStatus: meta?.kyc_status == null || String(meta.kyc_status).trim() === "" ? null : String(meta.kyc_status).trim(),
        accreditationStatus:
          meta?.accreditation_status == null || String(meta.accreditation_status).trim() === ""
            ? null
            : String(meta.accreditation_status).trim(),
        subscriptionStatus,
        documents,
        completedDocuments,
      };
    });

    const offeringPeriods = await buildFundOfferingPeriods(
      getReactiveClient() as any,
      fundId,
      sharePriceNum != null && Number.isFinite(sharePriceNum) ? sharePriceNum : null
    );

    const ownershipCapTable = buildAdminCapOwnershipTable(legal, holdingRows);

    return res.json({
      success: true,
      data: {
        fundId: String(fundId),
        fundName,
        managerName,
        rows: holdingRows,
        offeringPeriods,
        companyValuation,
        ownershipCapTable,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load cap holdings",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.patch("/api/admin/cap/:fundId/company-valuation", async (req, res) => {
  try {
    const fundId = Number(String(req.params.fundId || "").trim());
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Valid fund id is required" });
    }

    const body = (req.body ?? {}) as {
      preMoneyValuation?: unknown;
      preMoneyShares?: unknown;
      foundersCapital?: unknown;
      investorCapitals?: unknown;
    };

    let preMoneyValuation: string | null | undefined;
    let preMoneyShares: string | null | undefined;
    let foundersCapital: string | null | undefined;
    let investorCapitals: Record<string, string> | undefined;
    try {
      if ("preMoneyValuation" in body) {
        preMoneyValuation = parseCapValuationNumericInput(body.preMoneyValuation, 2);
      }
      if ("preMoneyShares" in body) {
        preMoneyShares = parseCapValuationNumericInput(body.preMoneyShares, 6);
      }
      if ("foundersCapital" in body) {
        foundersCapital = parseCapValuationNumericInput(body.foundersCapital, 2);
      }
      if ("investorCapitals" in body) {
        if (body.investorCapitals != null && (typeof body.investorCapitals !== "object" || Array.isArray(body.investorCapitals))) {
          throw new Error("investorCapitals must be an object");
        }
        investorCapitals = {};
        if (body.investorCapitals != null) {
          for (const [userId, value] of Object.entries(body.investorCapitals as Record<string, unknown>)) {
            const uid = String(userId).trim();
            if (uid === "") continue;
            const parsed = parseCapValuationNumericInput(value, 2);
            if (parsed != null) {
              investorCapitals[uid] = parsed;
            }
          }
        }
      }
    } catch (parseError) {
      return res.status(400).json({
        success: false,
        message: parseError instanceof Error ? parseError.message : "Invalid valuation input",
      });
    }

    const fundResult = await rawPool.query<{ cap_legal_terms: unknown }>(
      `
        SELECT cap_legal_terms
        FROM funds
        WHERE id = $1
        LIMIT 1
      `,
      [fundId]
    );
    if (fundResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const legal = parseJsonbObject(fundResult.rows[0]?.cap_legal_terms);
    const merged: Record<string, unknown> = { ...legal };
    if (preMoneyValuation !== undefined) {
      if (preMoneyValuation == null) {
        delete merged.preMoneyValuation;
      } else {
        merged.preMoneyValuation = preMoneyValuation;
      }
    }
    if (preMoneyShares !== undefined) {
      if (preMoneyShares == null) {
        delete merged.preMoneyShares;
      } else {
        merged.preMoneyShares = preMoneyShares;
      }
    }
    if (foundersCapital !== undefined) {
      if (foundersCapital == null) {
        delete merged.foundersCapital;
      } else {
        merged.foundersCapital = foundersCapital;
      }
    }
    if (investorCapitals !== undefined) {
      if (Object.keys(investorCapitals).length === 0) {
        delete merged.investorCapitals;
      } else {
        merged.investorCapitals = investorCapitals;
      }
    }

    const updateResult = await rawPool.query(
      `
        UPDATE funds
        SET cap_legal_terms = $2::jsonb
        WHERE id = $1
      `,
      [fundId, JSON.stringify(merged)]
    );
    if ((updateResult.rowCount ?? 0) === 0) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    return res.json({
      success: true,
      data: {
        preMoneyValuation: readJsonText(merged, "preMoneyValuation"),
        preMoneyShares: readJsonText(merged, "preMoneyShares"),
        foundersCapital: readJsonText(merged, "foundersCapital"),
        investorCapitals: readInvestorCapitalOverrides(merged),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to save company valuation",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/documents/:id/download", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid document id" });
    }

    const doc = await supabase.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle();
    if (doc.error) {
      return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    }
    if (!doc.data) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const row = doc.data as Record<string, unknown>;
    if (!isInvestorCompletedDocumentRow(row)) {
      return res.status(422).json({
        success: false,
        message: "Document is not completed or has no downloadable file",
      });
    }

    const pandadocDocumentId = String(row.pandadoc_document_id ?? "").trim();
    if (pandadocDocumentId !== "") {
      try {
        const { apiKey, baseUrl } = getPandaDocConnection();
        const downloadRes = await fetch(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/download`, {
          method: "GET",
          headers: {
            Authorization: `API-Key ${apiKey}`,
            accept: "application/pdf",
          },
        });
        if (!downloadRes.ok) {
          const text = await downloadRes.text();
          return res.status(502).json({ success: false, message: "Failed to download from PandaDoc", error: text });
        }
        const pdfBuffer = Buffer.from(await downloadRes.arrayBuffer());
        const fileName = `${String(row.name || "document").replace(/[^A-Za-z0-9 ._\-]/g, "_")}.pdf`;
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
        res.setHeader("Cache-Control", "private, no-store");
        return res.status(200).send(pdfBuffer);
      } catch (e) {
        return res.status(502).json({
          success: false,
          message: "PandaDoc download failed",
          error: e instanceof Error ? e.message : "Unexpected error",
        });
      }
    }

    const signedUrl = String(row.signed_file_url ?? row.file_url ?? "").trim();
    if (signedUrl.startsWith("http://") || signedUrl.startsWith("https://")) {
      return res.redirect(302, signedUrl);
    }

    if (signedUrl.startsWith("/")) {
      const relative = signedUrl.replace(/^\/+/, "");
      const publicRoot = path.resolve(process.cwd(), "public");
      const filePath = path.resolve(publicRoot, relative);
      if (!filePath.startsWith(publicRoot) || !fs.existsSync(filePath)) {
        return res.status(404).json({ success: false, message: "File not found on server" });
      }
      return res.sendFile(filePath);
    }

    return res.status(422).json({ success: false, message: "No downloadable file is configured for this document" });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to download document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/funds", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const search = String(req.query.search || "").trim();
    const type = String(req.query.type || "").trim();
    const status = String(req.query.status || "").trim();
    const publishedRaw = req.query.published;
    const from = (page - 1) * limit;
    const to = from + limit - 1;

    let query = supabase
      .from("funds")
      .select(
        "id,name,type,status,description_short,hero_image_url,aum,target_return,min_investment,manager_name,ir_email,published,vintage_year,fund_life,geographic_focus,target_irr,management_fee_pct,carried_interest_pct,investment_highlights,manager_photo_url,ir_contact_name,ir_contact_phone,next_distribution_date,liquidity,hero_image_alt,investor_count,total_shares,share_price,wire_account_title,wire_account_details,sell_shares_enabled,created_at,updated_at",
        { count: "exact" }
      );
    if (search) query = query.or(`name.ilike.%${search}%,manager_name.ilike.%${search}%,ir_email.ilike.%${search}%`);
    if (type) query = query.eq("type", type);
    if (status) query = query.eq("status", status);
    if (publishedRaw !== undefined && String(publishedRaw).trim() !== "") {
      const published = String(publishedRaw).toLowerCase() === "true";
      query = query.eq("published", published);
    }

    const { data, error, count } = await query
      .order("published", { ascending: false })
      .order("status", { ascending: true })
      .order("name", { ascending: true })
      .range(from, to);

    if (error) {
      return res.status(500).json({ success: false, message: "Failed to load admin funds", error: error.message });
    }

    const shareMetricsByFundId = await loadAdminFundsListShareMetrics(supabase, data || []);
    const funds = (data || []).map((row: any) => {
      const fundId = Number(row.id);
      const shareMetrics =
        Number.isFinite(fundId) && fundId > 0 ? shareMetricsByFundId.get(fundId) : undefined;
      return mapAdminFundRow(row, shareMetrics);
    });
    const total = Number(count || 0);

    return res.json({
      success: true,
      data: {
        funds,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load admin funds",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post(
  "/api/admin/funds",
  handleFundImageUpload,
  async (req, res) => {
    try {
      const supabase = getReactiveClient() as any;
      const files = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const heroImageFile = files.heroImage?.[0];
      const managerPhotoFile = files.managerPhoto?.[0];
      const body = (req.body || {}) as Record<string, unknown>;

      const name = nullableString(body.name);
      const type = nullableString(body.type);
      const status = nullableString(body.status);
      if (!name || !type || !status) {
        return res.status(400).json({ success: false, message: "name, type and status are required" });
      }

      const payload = {
        name,
        type,
        status,
        description_short: nullableString(body.descriptionShort),
        description_full: nullableString(body.descriptionFull),
        hero_image_url: heroImageFile
          ? `/uploads/funds/hero/${heroImageFile.filename}`
          : nullableString(body.heroImageUrl),
        aum: calculateAumFromShares(nullableString(body.totalShares), nullableString(body.sharePrice)),
        target_return: nullableString(body.targetReturn),
        min_investment: nullableString(body.minInvestment),
        manager_name: nullableString(body.managerName),
        ir_email: nullableString(body.irEmail),
        published: parseBoolean(body.published, false),
        vintage_year: parseNumberOrNull(body.vintageYear),
        fund_life: nullableString(body.fundLife),
        geographic_focus: nullableString(body.geographicFocus),
        target_irr: nullableString(body.targetIrr),
        management_fee_pct: nullableString(body.managementFeePct),
        carried_interest_pct: nullableString(body.carriedInterestPct),
        investment_highlights: toJsonbOrNull(parseInvestmentHighlights(body.investmentHighlights)),
        risk_factors: nullableString(body.riskFactors),
        manager_bio: nullableString(body.managerBio),
        manager_photo_url: managerPhotoFile
          ? `/uploads/funds/manager/${managerPhotoFile.filename}`
          : nullableString(body.managerPhotoUrl),
        ir_contact_name: nullableString(body.irContactName),
        ir_contact_phone: nullableString(body.irContactPhone),
        next_distribution_date: nullableString(body.nextDistributionDate),
        liquidity: nullableString(body.liquidity),
        hero_image_alt: nullableString(body.heroImageAlt),
        total_shares: nullableString(body.totalShares),
        share_price: nullableString(body.sharePrice),
        wire_account_title: nullableString(body.wireAccountTitle),
        wire_account_details: nullableString(body.wireAccountDetails),
        sell_shares_enabled: parseBoolean(body.sellSharesEnabled, true),
        updated_at: new Date().toISOString(),
      };

      const created = await supabase.from("funds").insert([payload]).select("*").limit(1).maybeSingle();
	  
      if (created.error) {
        return res.status(500).json({ success: false, message: "Failed to create fund", error: created.error.message });
      }
      if (!created.data) return res.status(500).json({ success: false, message: "Fund create returned no data" });

      const createdFundId = Number(created.data.id);
      const initialSharePrice = parseSharePrice(created.data.share_price);
      if (Number.isFinite(createdFundId) && initialSharePrice != null) {
        await seedInitialSharePriceHistory(supabase, createdFundId, initialSharePrice);
      }

      return res.status(201).json({
        success: true,
        data: await mapAdminFundRowWithShareMetrics(supabase, created.data),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to create fund",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  }
);

adminRoutes.get("/api/admin/funds/:id", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const existing = await supabase.from("funds").select("*").eq("id", id).limit(1).maybeSingle();
    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund", error: existing.error.message });
    }
    if (!existing.data) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    return res.json({
      success: true,
      data: await mapAdminFundRowWithShareMetrics(supabase, existing.data),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load fund",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post(
  "/api/admin/funds/:id",
  handleFundImageUpload,
  async (req, res) => {
    try {
      const supabase = getReactiveClient() as any;
      const id = String(req.params.id || "").trim();
      if (!id) return res.status(400).json({ success: false, message: "Fund id is required" });

      const existing = await supabase.from("funds").select("*").eq("id", id).limit(1).maybeSingle();
      if (existing.error) {
        return res.status(500).json({ success: false, message: "Failed to load fund", error: existing.error.message });
      }
      if (!existing.data) return res.status(404).json({ success: false, message: "Fund not found" });

      const priorSharePrice = parseSharePrice(existing.data.share_price);
      const files = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const heroImageFile = files.heroImage?.[0];
      const managerPhotoFile = files.managerPhoto?.[0];
      const body = (req.body || {}) as Record<string, unknown>;
      const nextSharePriceRaw = body.sharePrice !== undefined ? nullableString(body.sharePrice) : null;
      const nextSharePrice =
        nextSharePriceRaw !== null ? parseSharePrice(nextSharePriceRaw) : priorSharePrice;

      const totalSharesValue =
        nullableString(body.totalShares) ?? nullableString(existing.data.total_shares);
      const sharePriceValue =
        nullableString(body.sharePrice) ?? nullableString(existing.data.share_price);

      const payload = {
        name: nullableString(body.name) ?? existing.data.name,
        type: nullableString(body.type) ?? existing.data.type,
        status: nullableString(body.status) ?? existing.data.status,
        description_short: nullableString(body.descriptionShort),
        description_full: nullableString(body.descriptionFull),
        hero_image_url: heroImageFile
          ? `/uploads/funds/hero/${heroImageFile.filename}`
          : nullableString(body.heroImageUrl) ?? existing.data.hero_image_url ?? null,
        aum: calculateAumFromShares(totalSharesValue, sharePriceValue),
        target_return: nullableString(body.targetReturn),
        min_investment: nullableString(body.minInvestment),
        manager_name: nullableString(body.managerName),
        ir_email: nullableString(body.irEmail),
        published: parseBoolean(body.published, Boolean(existing.data.published)),
        vintage_year: parseNumberOrNull(body.vintageYear),
        fund_life: nullableString(body.fundLife),
        geographic_focus: nullableString(body.geographicFocus),
        target_irr: nullableString(body.targetIrr),
        management_fee_pct: nullableString(body.managementFeePct),
        carried_interest_pct: nullableString(body.carriedInterestPct),
        investment_highlights: toJsonbOrNull(parseInvestmentHighlights(body.investmentHighlights)),
        risk_factors: nullableString(body.riskFactors),
        manager_bio: nullableString(body.managerBio),
        manager_photo_url: managerPhotoFile
          ? `/uploads/funds/manager/${managerPhotoFile.filename}`
          : nullableString(body.managerPhotoUrl) ?? existing.data.manager_photo_url ?? null,
        ir_contact_name: nullableString(body.irContactName),
        ir_contact_phone: nullableString(body.irContactPhone),
        next_distribution_date: nullableString(body.nextDistributionDate),
        liquidity: nullableString(body.liquidity),
        hero_image_alt: nullableString(body.heroImageAlt),
        total_shares: totalSharesValue,
        share_price: sharePriceValue,
        wire_account_title: nullableString(body.wireAccountTitle),
        wire_account_details: nullableString(body.wireAccountDetails),
        sell_shares_enabled:
          body.sellSharesEnabled !== undefined
            ? parseBoolean(body.sellSharesEnabled, Boolean(existing.data.sell_shares_enabled ?? true))
            : Boolean(existing.data.sell_shares_enabled ?? true),
        updated_at: new Date().toISOString(),
      };

      const updated = await supabase.from("funds").update(payload).eq("id", id).select("*").limit(1).maybeSingle();
      if (updated.error) {
        return res.status(500).json({ success: false, message: "Failed to update fund", error: updated.error.message });
      }
      if (!updated.data) return res.status(404).json({ success: false, message: "Fund not found" });

      const fundIdNum = Number(id);
      if (Number.isFinite(fundIdNum) && nextSharePrice != null) {
        if (priorSharePrice == null) {
          await seedInitialSharePriceHistory(supabase, fundIdNum, nextSharePrice);
        } else if (Math.abs(priorSharePrice - nextSharePrice) >= 0.0001) {
          const createdByRaw = Number(req.body?.createdBy);
          const createdBy = Number.isFinite(createdByRaw) && createdByRaw > 0 ? createdByRaw : null;
          await applySharePriceMark(supabase, {
            fundId: fundIdNum,
            newSharePrice: nextSharePrice,
            previousSharePrice: priorSharePrice,
            createdBy,
            updateFundRow: false,
            skipIfUnchanged: false,
            note: nullableString(body.sharePriceNote) ?? "Share price updated in fund settings",
          });
        }
      }

      return res.json({
        success: true,
        data: await mapAdminFundRowWithShareMetrics(supabase, updated.data),
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to update fund",
        error: error instanceof Error ? error.message : "Unexpected error",
      });
    }
  }
);

adminRoutes.patch("/api/admin/funds/:id/sell-shares", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ success: false, message: "Fund id is required" });

    const existing = await supabase.from("funds").select("id").eq("id", id).limit(1).maybeSingle();
    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund", error: existing.error.message });
    }
    if (!existing.data) return res.status(404).json({ success: false, message: "Fund not found" });

    const sellSharesEnabled = parseBoolean((req.body as Record<string, unknown>)?.sellSharesEnabled, true);
    const updated = await supabase
      .from("funds")
      .update({ sell_shares_enabled: sellSharesEnabled, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("*")
      .limit(1)
      .maybeSingle();

    if (updated.error) {
      return res.status(500).json({ success: false, message: "Failed to update sell shares setting", error: updated.error.message });
    }
    if (!updated.data) return res.status(404).json({ success: false, message: "Fund not found" });

    return res.json({ success: true, data: mapAdminFundRow(updated.data) });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update sell shares setting",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/funds/:id/share-price-history", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const fundId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const history = await listFundSharePriceHistory(supabase, fundId, 100);

    return res.json({ success: true, data: { history } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load share price history",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/funds/:id/share-price-history/:historyId/impacts", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const historyId = Number(String(req.params.historyId || "").trim());
    if (!Number.isFinite(historyId) || historyId <= 0) {
      return res.status(400).json({ success: false, message: "History id is required" });
    }

    const impacts = await listSharePriceUserImpacts(supabase, historyId);
    const userIds = [...new Set(impacts.map((row) => row.userId).filter((id) => id > 0))];
    let userById = new Map<number, { email: string; firstName: string; lastName: string }>();
    if (userIds.length > 0) {
      const usersResult = await supabase.from("users").select("id,email,first_name,last_name").in("id", userIds);
      if (!usersResult.error) {
        userById = new Map(
          (usersResult.data || []).map((u: any) => [
            Number(u.id),
            {
              email: String(u.email ?? ""),
              firstName: String(u.first_name ?? ""),
              lastName: String(u.last_name ?? ""),
            },
          ])
        );
      }
    }

    return res.json({
      success: true,
      data: {
        impacts: impacts.map((row) => {
          const user = userById.get(row.userId);
          return {
            ...row,
            userEmail: user?.email ?? "",
            userFirstName: user?.firstName ?? "",
            userLastName: user?.lastName ?? "",
          };
        }),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load share price impacts",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/funds/:id/share-price", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const fundId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Fund id is required" });
    }

    const newSharePrice = parseSharePrice(req.body?.sharePrice);
    if (newSharePrice == null) {
      return res.status(400).json({ success: false, message: "A valid share price is required" });
    }

    const existing = await supabase.from("funds").select("share_price").eq("id", fundId).limit(1).maybeSingle();
    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund", error: existing.error.message });
    }
    if (!existing.data) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const priorSharePrice = parseSharePrice(existing.data.share_price);
    const createdByRaw = Number(req.body?.createdBy);
    const createdBy = Number.isFinite(createdByRaw) && createdByRaw > 0 ? createdByRaw : null;
    const effectiveDate =
      typeof req.body?.effectiveDate === "string" && req.body.effectiveDate.trim() !== ""
        ? req.body.effectiveDate.trim().slice(0, 10)
        : undefined;

    let result: { applied: boolean; historyId: string | null; impactedCount: number };
    if (priorSharePrice == null) {
      await seedInitialSharePriceHistory(supabase, fundId, newSharePrice, createdBy);
      await supabase.from("funds").update({ share_price: newSharePrice.toFixed(4) }).eq("id", fundId);
      result = { applied: true, historyId: null, impactedCount: 0 };
    } else {
      result = await applySharePriceMark(supabase, {
        fundId,
        newSharePrice,
        previousSharePrice: priorSharePrice,
        effectiveDate,
        note: nullableString(req.body?.note),
        createdBy,
        skipIfUnchanged: false,
      });
    }

    return res.json({
      success: true,
      message: result.applied ? "Share price updated and investor positions revalued" : "Share price unchanged",
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update share price",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/funds/:id/performance", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const fundId = String(req.params.id || "").trim();
    if (!fundId) return res.status(400).json({ success: false, message: "Fund id is required" });

    const fund = await supabase.from("funds").select("id").eq("id", fundId).limit(1).maybeSingle();
    if (fund.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund", error: fund.error.message });
    }
    if (!fund.data) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const rows = await supabase
      .from("fund_performance")
      .select("*")
      .eq("fund_id", fundId)
      .order("date", { ascending: false });
    if (rows.error) {
      return res.status(500).json({ success: false, message: "Failed to load performance", error: rows.error.message });
    }

    const performance = (rows.data || []).map((row: any) => {
      const dateIso = String(row.date ?? row.created_at ?? "");
      const d = dateIso ? new Date(dateIso) : null;
      const year = d && !Number.isNaN(d.getTime()) ? d.getUTCFullYear() : null;
      const month = d && !Number.isNaN(d.getTime()) ? d.getUTCMonth() + 1 : null;
      return {
        year,
        month,
        returnPct: row.return_pct == null ? null : Number(row.return_pct),
        benchmarkPct: row.benchmark_pct == null ? null : Number(row.benchmark_pct),
        commentary: row.commentary ?? null,
      };
    });

    return res.json({ success: true, data: { performance } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load performance",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/funds/:id/performance", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const fundId = String(req.params.id || "").trim();
    if (!fundId) return res.status(400).json({ success: false, message: "Fund id is required" });

    const year = Number(req.body?.year);
    const month = Number(req.body?.month);
    const returnPctRaw = req.body?.returnPct;
    const benchmarkPctRaw = req.body?.benchmarkPct;
    const commentary = nullableString(req.body?.commentary);

    if (!Number.isInteger(year) || year < 1900 || year > 3000) {
      return res.status(400).json({ success: false, message: "Valid year is required" });
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, message: "Valid month (1-12) is required" });
    }

    const returnPct = returnPctRaw == null || returnPctRaw === "" ? null : Number(returnPctRaw);
    const benchmarkPct = benchmarkPctRaw == null || benchmarkPctRaw === "" ? null : Number(benchmarkPctRaw);
    if (returnPctRaw != null && returnPctRaw !== "" && Number.isNaN(returnPct)) {
      return res.status(400).json({ success: false, message: "returnPct must be a number or null" });
    }
    if (benchmarkPctRaw != null && benchmarkPctRaw !== "" && Number.isNaN(benchmarkPct)) {
      return res.status(400).json({ success: false, message: "benchmarkPct must be a number or null" });
    }

    const fund = await supabase.from("funds").select("id").eq("id", fundId).limit(1).maybeSingle();
    if (fund.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund", error: fund.error.message });
    }
    if (!fund.data) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const date = `${year}-${String(month).padStart(2, "0")}-01`;
    const existing = await supabase
      .from("fund_performance")
      .select("id")
      .eq("fund_id", fundId)
      .eq("date", date)
      .limit(1)
      .maybeSingle();
    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to load performance record", error: existing.error.message });
    }

    const payload = {
      fund_id: fundId,
      date,
      return_pct: returnPct,
      benchmark_pct: benchmarkPct,
      commentary,
    };
    const fundIdNum = Number(fundId);
    if (!Number.isFinite(fundIdNum)) {
      return res.status(400).json({ success: false, message: "Fund id must be numeric" });
    }
    const createdByRaw = Number(req.body?.createdBy);
    const createdBy = Number.isFinite(createdByRaw) && createdByRaw > 0 ? createdByRaw : null;
    const autoPerformanceNote = `Auto performance ${date}`;

    const applyAutoPerformanceImpact = async () => {
      const returnPctNum = Number(returnPct ?? 0);
      const allocationsResult = await supabase
        .from("allocations")
        .select("id,user_id,current_value")
        .eq("fund_id", fundIdNum);
      if (allocationsResult.error) {
        throw new Error(allocationsResult.error.message || "Failed to load allocations");
      }

      let appliedCount = 0;
      for (const row of allocationsResult.data || []) {
        const allocationId = Number(row.id);
        const userId = Number(row.user_id);
        const currentValue = Number(row.current_value ?? 0);
        if (!Number.isFinite(allocationId) || !Number.isFinite(userId) || !Number.isFinite(currentValue)) {
          continue;
        }

        const priorAutoTx = await supabase
          .from("fund_transactions")
          .select("id,type,amount")
          .eq("user_id", userId)
          .eq("fund_id", fundIdNum)
          .eq("note", autoPerformanceNote);
        if (priorAutoTx.error) {
          throw new Error(priorAutoTx.error.message || "Failed to load prior auto-performance transactions");
        }

        let priorDelta = 0;
        for (const tx of priorAutoTx.data || []) {
          const txType = String(tx.type || "");
          const amount = Number(tx.amount || 0);
          if (!Number.isFinite(amount)) continue;
          if (txType.toLowerCase() === "gain") priorDelta += amount;
          if (txType.toLowerCase() === "loss") priorDelta -= amount;
        }

        const baseValue = Math.max(0, currentValue - priorDelta);
        const rawDelta = baseValue * (Number.isFinite(returnPctNum) ? returnPctNum / 100 : 0);
        const nextValue = Math.max(0, baseValue + rawDelta);
        const appliedDelta = nextValue - baseValue;

        const allocationUpdate = await supabase
          .from("allocations")
          .update({ current_value: nextValue.toFixed(2), updated_at: new Date().toISOString() })
          .eq("id", allocationId);
        if (allocationUpdate.error) {
          throw new Error(allocationUpdate.error.message || "Failed to update allocation");
        }

        if ((priorAutoTx.data || []).length > 0) {
          const cleanup = await supabase
            .from("fund_transactions")
            .delete()
            .eq("user_id", userId)
            .eq("fund_id", fundIdNum)
            .eq("note", autoPerformanceNote);
          if (cleanup.error) {
            throw new Error(cleanup.error.message || "Failed to clean up prior auto-performance transactions");
          }
        }

        if (Math.abs(appliedDelta) >= 0.005) {
          const txInsert = await supabase.from("fund_transactions").insert([
            {
              user_id: userId,
              fund_id: fundIdNum,
              type: appliedDelta >= 0 ? "Gain" : "Loss",
              amount: Math.abs(appliedDelta).toFixed(2),
              status: "Completed",
              note: autoPerformanceNote,
              created_by: createdBy,
              effective_date: date,
            },
          ]);
          if (txInsert.error) {
            throw new Error(txInsert.error.message || "Failed to record auto-performance transaction");
          }
        }

        appliedCount += 1;
      }

      return { appliedCount };
    };

    if (existing.data?.id) {
      const updated = await supabase
        .from("fund_performance")
        .update(payload)
        .eq("id", existing.data.id)
        .select("*")
        .limit(1)
        .maybeSingle();
      if (updated.error) {
        return res.status(500).json({ success: false, message: "Failed to update performance", error: updated.error.message });
      }

      const applyResult = await applyAutoPerformanceImpact();
      return res.json({
        success: true,
        message: "Performance data updated and propagated successfully",
        data: { appliedToAllocations: true, updated: true, appliedCount: applyResult.appliedCount },
      });
    } else {
      const created = await supabase.from("fund_performance").insert([payload]).select("*").limit(1).maybeSingle();
      if (created.error) {
        return res.status(500).json({ success: false, message: "Failed to create performance", error: created.error.message });
      }
      const applyResult = await applyAutoPerformanceImpact();
      return res.json({
        success: true,
        message: "Performance data saved and propagated to investor allocations successfully",
        data: { appliedToAllocations: true, appliedCount: applyResult.appliedCount },
      });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to save performance data",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/funds/:id/performance/recalculate", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const fundId = String(req.params.id || "").trim();
    if (!fundId) return res.status(400).json({ success: false, message: "Fund id is required" });

    const year = Number(req.body?.year);
    const month = Number(req.body?.month);
    if (!Number.isInteger(year) || year < 1900 || year > 3000) {
      return res.status(400).json({ success: false, message: "Valid year is required" });
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, message: "Valid month (1-12) is required" });
    }

    const fundIdNum = Number(fundId);
    if (!Number.isFinite(fundIdNum)) {
      return res.status(400).json({ success: false, message: "Fund id must be numeric" });
    }
    const date = `${year}-${String(month).padStart(2, "0")}-01`;
    const createdByRaw = Number(req.body?.createdBy);
    const createdBy = Number.isFinite(createdByRaw) && createdByRaw > 0 ? createdByRaw : null;

    const perfResult = await supabase
      .from("fund_performance")
      .select("id,return_pct")
      .eq("fund_id", fundId)
      .eq("date", date)
      .limit(1)
      .maybeSingle();
    if (perfResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load performance record", error: perfResult.error.message });
    }
    if (!perfResult.data?.id) {
      return res.status(404).json({ success: false, message: "Performance record not found for selected month" });
    }

    const returnPctNum = Number(perfResult.data.return_pct ?? 0);
    if (!Number.isFinite(returnPctNum) || returnPctNum === 0) {
      return res.json({
        success: true,
        message: "No recalculation required because return % is zero",
        data: { appliedToAllocations: false, appliedCount: 0 },
      });
    }

    const allocationsResult = await supabase
      .from("allocations")
      .select("id,user_id,current_value")
      .eq("fund_id", fundIdNum);
    if (allocationsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load allocations for recalculation",
        error: allocationsResult.error.message,
      });
    }

    const recalcNote = `Manual performance recalculation ${date}`;
    let appliedCount = 0;
    for (const row of allocationsResult.data || []) {
      const allocationId = Number(row.id);
      const userId = Number(row.user_id);
      const currentValue = Number(row.current_value ?? 0);
      if (!Number.isFinite(allocationId) || !Number.isFinite(userId) || !Number.isFinite(currentValue) || currentValue <= 0) continue;

      const deltaRaw = currentValue * (returnPctNum / 100);
      const nextValue = Math.max(0, currentValue + deltaRaw);
      const appliedDelta = nextValue - currentValue;
      if (Math.abs(appliedDelta) < 0.005) continue;

      const allocationUpdate = await supabase
        .from("allocations")
        .update({ current_value: nextValue.toFixed(2), updated_at: new Date().toISOString() })
        .eq("id", allocationId);
      if (allocationUpdate.error) {
        return res.status(500).json({
          success: false,
          message: "Failed to apply recalculated performance to allocations",
          error: allocationUpdate.error.message,
        });
      }

      const txInsert = await supabase.from("fund_transactions").insert([
        {
          user_id: userId,
          fund_id: fundIdNum,
          type: appliedDelta >= 0 ? "Gain" : "Loss",
          amount: Math.abs(appliedDelta).toFixed(2),
          status: "Completed",
          note: recalcNote,
          created_by: createdBy,
          effective_date: date,
        },
      ]);
      if (txInsert.error) {
        return res.status(500).json({
          success: false,
          message: "Failed to record recalculated gain/loss transactions",
          error: txInsert.error.message,
        });
      }

      appliedCount += 1;
    }

    return res.json({
      success: true,
      message: "Performance impact recalculated successfully",
      data: { appliedToAllocations: true, appliedCount },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to recalculate performance impact",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/stats", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;

    const [totalInvestorsQ, activeInvestorsQ, pendingKycQ, totalAccountsQ, activeAccountsQ, pendingAccountsQ, aumQ] =
      await Promise.all([
        supabase.from("investors").select("investor_id", { count: "exact", head: true }),
        supabase.from("investors").select("investor_id", { count: "exact", head: true }).eq("status", "active"),
        supabase.from("investors").select("investor_id", { count: "exact", head: true }).eq("kyc_status", "pending"),
        supabase.from("accounts").select("account_id", { count: "exact", head: true }),
        supabase.from("accounts").select("account_id", { count: "exact", head: true }).eq("status", "active"),
        supabase.from("accounts").select("account_id", { count: "exact", head: true }).eq("status", "pending"),
        supabase.from("accounts").select("balance,available_for_loan"),
      ]);

    const countErrors = [
      totalInvestorsQ.error,
      activeInvestorsQ.error,
      pendingKycQ.error,
      totalAccountsQ.error,
      activeAccountsQ.error,
      pendingAccountsQ.error,
      aumQ.error,
    ].filter(Boolean);
    if (countErrors.length > 0) {
      const first = countErrors[0] as { message?: string };
      return res.status(500).json({
        success: false,
        message: "Failed to load admin stats",
        error: first.message ?? "Stats query failed",
      });
    }

    const accountRows = (aumQ.data || []) as Array<{ balance?: string | number | null; available_for_loan?: string | number | null }>;
    const totalAumNum = accountRows.reduce((sum, row) => sum + Number(row.balance ?? 0), 0);
    const totalAvailableForLoanNum = accountRows.reduce((sum, row) => sum + Number(row.available_for_loan ?? 0), 0);

    return res.json({
      success: true,
      data: {
        totalInvestors: Number(totalInvestorsQ.count ?? 0),
        activeInvestors: Number(activeInvestorsQ.count ?? 0),
        pendingKyc: Number(pendingKycQ.count ?? 0),
        totalAccounts: Number(totalAccountsQ.count ?? 0),
        activeAccounts: Number(activeAccountsQ.count ?? 0),
        pendingAccounts: Number(pendingAccountsQ.count ?? 0),
        totalAum: String(totalAumNum),
        totalAvailableForLoan: String(totalAvailableForLoanNum),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load admin stats",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/aum-history", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;

    const txResult = await supabase
      .from("transactions")
      .select("user_id,type,amount,created_at,status")
      .eq("status", "completed")
      .order("created_at", { ascending: true });

    if (txResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load AUM history",
        error: txResult.error.message,
      });
    }

    type TxRow = {
      user_id: string | number;
      type: string | null;
      amount: string | number | null;
      created_at: string;
    };

    const dailyNet = new Map<string, number>();
    for (const row of (txResult.data || []) as TxRow[]) {
      const createdAt = new Date(row.created_at);
      if (Number.isNaN(createdAt.getTime())) continue;

      const date = createdAt.toISOString().slice(0, 10);
      const amount = Number(row.amount ?? 0);
      if (!Number.isFinite(amount)) continue;
      const type = String(row.type ?? "").toLowerCase();
      const signedAmount = ["withdrawal", "transfer_out", "loan_payment", "loss", "fee"].includes(type) ? -amount : amount;
      dailyNet.set(date, (dailyNet.get(date) || 0) + signedAmount);
    }

    let runningTotal = 0;
    const data = Array.from(dailyNet.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, net]) => {
        runningTotal += net;
        return { date, value: runningTotal };
      });

    return res.json({ success: true, data });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load AUM history",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/users", async (_req, res) => {
  try {
    const usersResult = await rawPool.query<{
      id: string;
      username: string | null;
      email: string | null;
      role: string | null;
      first_name: string | null;
      last_name: string | null;
    }>(`
      SELECT
        u.id::text AS id,
        u.username,
        u.email,
        u.role,
        u.first_name,
        u.last_name
      FROM users u
      ORDER BY lower(COALESCE(u.email, u.username, '')) ASC, u.id ASC
    `);

    const users = (usersResult.rows || []).map((row) => {
      const role = String(row.role || "investor").toLowerCase();
      const normalizedRole = role === "admin" || role === "super_admin" ? role : "investor";
      const firstName = String(row.first_name ?? "").trim();
      const lastName = String(row.last_name ?? "").trim();
      const displayName = `${firstName} ${lastName}`.trim();
      return {
        userId: Number(row.id),
        username: String(row.username || ""),
        email: String(row.email || ""),
        role: normalizedRole,
        displayName: displayName !== "" ? displayName : String(row.username || row.email || `User ${row.id}`),
      };
    });

    return res.json({ success: true, data: { users } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load users",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/user-notifications", async (req, res) => {
  try {
    const { userIds, subject, message } = parseAdminUserNotificationPayload(req.body);

    const usersResult = await rawPool.query<{
      id: string;
      email: string | null;
      first_name: string | null;
      last_name: string | null;
      username: string | null;
    }>(
      `
        SELECT
          u.id::text AS id,
          u.email,
          u.first_name,
          u.last_name,
          u.username
        FROM users u
        WHERE u.id = ANY($1::bigint[])
      `,
      [userIds]
    );

    const foundIds = new Set(
      (usersResult.rows || []).map((row) => Number(row.id)).filter((id) => Number.isFinite(id))
    );
    const missingIds = userIds.filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "One or more selected users were not found",
      });
    }

    const recipients = (usersResult.rows || []).map((row) => {
      const firstName = String(row.first_name ?? "").trim();
      const lastName = String(row.last_name ?? "").trim();
      const displayName = `${firstName} ${lastName}`.trim();
      return {
        userId: Number(row.id),
        email: String(row.email ?? ""),
        displayName:
          displayName !== ""
            ? displayName
            : String(row.username ?? row.email ?? `User ${row.id}`),
      };
    });

    const result = await sendAdminUserNotifications({ recipients, subject, message });

    if (result.sentCount === 0) {
      const smtpMisconfigured = result.failures.some((f) =>
        f.reason.toLowerCase().includes("smtp is not configured")
      );
      return res.status(smtpMisconfigured ? 503 : 422).json({
        success: false,
        message:
          result.skippedCount > 0 && result.failures.every((f) => f.reason.includes("no valid email"))
            ? "None of the selected users have a valid email address"
            : "Failed to send notification emails",
        data: result,
      });
    }

    return res.json({
      success: true,
      message:
        result.failedCount > 0
          ? `Sent ${result.sentCount} email(s); ${result.failedCount} failed`
          : `Sent ${result.sentCount} email(s)`,
      data: result,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    const isValidation =
      message.includes("Select at least") ||
      message.includes("Subject") ||
      message.includes("Message") ||
      message.includes("at most") ||
      message.includes("valid user");
    return res.status(isValidation ? 400 : 500).json({
      success: false,
      message: isValidation ? message : "Failed to send user notifications",
      error: isValidation ? undefined : message,
    });
  }
});

adminRoutes.get("/api/admin/documents/drafts/count", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const [draftTotal, awaitingAdminSignatureTotal] = await Promise.all([
      countDraftDocumentsForAdmin(supabase),
      countAwaitingAdminSignatureDocumentsForAdmin(supabase),
    ]);
    return res.json({
      success: true,
      data: {
        draftTotal,
        awaitingAdminSignatureTotal,
        // Nav "User Documents" badge = drafts (Review and Send) + awaiting countersign.
        total: draftTotal + awaitingAdminSignatureTotal,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to count draft documents",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/documents/awaiting-admin-signature/count", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const total = await countAwaitingAdminSignatureDocumentsForAdmin(supabase);
    return res.json({ success: true, data: { total } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to count documents awaiting admin signature",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/documents/drafts", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const documents = await listDraftDocumentsForAdmin(supabase);
    return res.json({ success: true, data: { documents, total: documents.length } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load draft documents",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/documents/awaiting-admin-signature", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const documents = await listAwaitingAdminSignatureDocumentsForAdmin(supabase);
    return res.json({ success: true, data: { documents, total: documents.length } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load documents awaiting admin signature",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/documents/:id/admin-signer-session", async (req, res) => {
  try {
    const id = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid document id" });
    }

    const payload = decodeAccessPayload(req);
    const adminUserId = Number(payload?.sub);
    if (!Number.isFinite(adminUserId) || adminUserId <= 0) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const supabase = getReactiveClient() as any;
    const [docResult, adminUserResult] = await Promise.all([
      supabase.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle(),
      supabase.from("users").select("email").eq("id", adminUserId).limit(1).maybeSingle(),
    ]);

    if (docResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load document",
        error: docResult.error.message,
      });
    }
    if (!docResult.data) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const row = docResult.data as Record<string, unknown>;
    const status = String(row.status || "").trim().toLowerCase();
    const category = String(row.category || "").trim().toLowerCase();
    const name = String(row.name || "").trim().toLowerCase();
    const isFundRequest = category === "fund request" || name.includes("fund request agreement");
    if (!isFundRequest) {
      return res.status(422).json({
        success: false,
        message: "Admin countersign is only available for fund request agreements",
      });
    }

    const eligibleLocalStatuses = new Set([
      "document.in_progress",
      "document.viewed",
      "document.sent",
      "document.waiting_approval",
    ]);
    if (!eligibleLocalStatuses.has(status)) {
      return res.status(422).json({
        success: false,
        message: "Only documents awaiting admin signature can be countersigned",
      });
    }

    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({
        success: false,
        message: "Document is not linked to PandaDoc",
      });
    }

    if (adminUserResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load admin user",
        error: adminUserResult.error.message,
      });
    }

    const adminEmail = String(adminUserResult.data?.email || "").trim();
    const details = await fetchPandaDocDocumentDetailsRateLimited(pandadocDocumentId);
    const liveStatus = derivePandaDocEffectiveStatus(String(details.status || ""), details.recipients);
    if (liveStatus === "document.completed") {
      const nowIso = new Date().toISOString();
      await supabase
        .from("document_signatures")
        .update({ status: "document.completed", signed_at: nowIso, updated_at: nowIso })
        .eq("id", id);
      return res.status(422).json({
        success: false,
        message: "Document is already completed in PandaDoc",
      });
    }

    // Repair stale local viewed/sent after Client finished signing.
    if (liveStatus === "document.in_progress" && status !== "document.in_progress") {
      const nowIso = new Date().toISOString();
      await supabase
        .from("document_signatures")
        .update({ status: "document.in_progress", signed_at: null, updated_at: nowIso })
        .eq("id", id);
    } else if (liveStatus !== "document.in_progress" && liveStatus !== "") {
      // If recipient flags are missing but investor finished, still allow countersign
      // when local/live status is a post-send non-terminal state for fund dual-signer docs.
      const allowWithoutInProgress =
        liveStatus === "document.viewed" ||
        liveStatus === "document.sent" ||
        liveStatus === "document.waiting_approval";
      if (!allowWithoutInProgress) {
        return res.status(422).json({
          success: false,
          message: `Document cannot be countersigned while PandaDoc status is ${liveStatus}`,
        });
      }
    }

    const signerEmail = resolvePandaDocAdminSignerRecipientEmail(details, adminEmail);
    const session = await createPandaDocRecipientSigningSession(pandadocDocumentId, signerEmail);

    return res.json({
      success: true,
      data: {
        sessionUrl: session.sessionUrl,
        expiresAt: session.expiresAt,
        signerEmail,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    const isValidation =
      message.includes("required") ||
      message.includes("not linked") ||
      message.includes("Only documents") ||
      message.includes("only available");
    return res.status(isValidation ? 422 : 502).json({
      success: false,
      message: isValidation ? message : "Failed to create Admin Signer session",
      error: message,
    });
  }
});

adminRoutes.post("/api/admin/documents/:id/admin-signer-complete", async (req, res) => {
  try {
    const id = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid document id" });
    }

    const payload = decodeAccessPayload(req);
    const adminUserId = Number(payload?.sub);
    if (!Number.isFinite(adminUserId) || adminUserId <= 0) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const supabase = getReactiveClient() as any;
    const docResult = await supabase.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle();
    if (docResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load document",
        error: docResult.error.message,
      });
    }
    if (!docResult.data) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const row = docResult.data as Record<string, unknown>;
    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({
        success: false,
        message: "Document is not linked to PandaDoc",
      });
    }

    let nextStatus = "";
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      try {
        nextStatus = await fetchPandaDocDocumentStatus(pandadocDocumentId);
        if (
          nextStatus === "document.completed" ||
          nextStatus === "document.declined" ||
          nextStatus === "document.expired" ||
          nextStatus === "document.voided"
        ) {
          break;
        }
      } catch {
        // Keep polling briefly after Admin Signer finishes.
      }
    }
    if (nextStatus === "") {
      nextStatus = String(row.status || "document.in_progress").trim().toLowerCase() || "document.in_progress";
    }

    const previousStatus = String(row.status || "");
    const nowIso = new Date().toISOString();
    const updateResult = await supabase
      .from("document_signatures")
      .update({
        status: nextStatus,
        signed_at: nextStatus === "document.completed" ? nowIso : null,
        updated_at: nowIso,
      })
      .eq("id", id)
      .select("*")
      .limit(1)
      .maybeSingle();

    if (updateResult.error || !updateResult.data) {
      return res.status(500).json({
        success: false,
        message: "Failed to update document status",
        error: updateResult.error?.message || "Unknown error",
      });
    }

    if (previousStatus !== nextStatus) {
      const uid = Number(row.user_id);
      if (Number.isFinite(uid) && uid > 0) {
        notifyDocumentChange(supabase, {
          userId: uid,
          documentId: id,
          name: String(row.name ?? ""),
          status: nextStatus,
          previousStatus,
          category: row.category == null ? null : String(row.category),
          eventType: "status_changed",
        });
      }
    }

    return res.json({
      success: true,
      message:
        nextStatus === "document.completed"
          ? "Document completed after admin signature"
          : "Admin signature recorded",
      data: {
        status: nextStatus,
        signedAt: updateResult.data.signed_at ?? null,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to finalize admin signature",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/documents/:id/editing-session", async (req, res) => {
  try {
    const id = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid document id" });
    }

    const payload = decodeAccessPayload(req);
    const adminUserId = Number(payload?.sub);
    if (!Number.isFinite(adminUserId) || adminUserId <= 0) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const supabase = getReactiveClient() as any;
    const [docResult, adminUserResult] = await Promise.all([
      supabase.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle(),
      supabase.from("users").select("email").eq("id", adminUserId).limit(1).maybeSingle(),
    ]);

    if (docResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load document",
        error: docResult.error.message,
      });
    }
    if (!docResult.data) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const row = docResult.data as Record<string, unknown>;
    const status = String(row.status || "").trim().toLowerCase();
    if (status !== "document.draft") {
      return res.status(422).json({
        success: false,
        message: "Only draft documents can be reviewed and sent",
      });
    }

    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({
        success: false,
        message: "Document is not linked to PandaDoc",
      });
    }

    if (adminUserResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load admin user",
        error: adminUserResult.error.message,
      });
    }

    const adminEmail = String(adminUserResult.data?.email || "").trim();
    const pandaDocAdminEmail = resolvePandaDocAdminEmail(adminEmail);
    const session = await createPandaDocDocumentEditingSession(pandadocDocumentId, pandaDocAdminEmail);

    return res.json({
      success: true,
      data: {
        token: session.token,
        expiresAt:
          session.expiresAt !== ""
            ? session.expiresAt
            : new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    const isValidation =
      message.includes("email is required") ||
      message.includes("PandaDoc document id is required") ||
      message.includes("editing session failed") ||
      message.includes("Only draft documents") ||
      message.includes("not linked to PandaDoc");
    return res.status(isValidation ? 422 : 502).json({
      success: false,
      message: isValidation ? message : "Failed to create PandaDoc editing session",
      error: message,
    });
  }
});

adminRoutes.post("/api/admin/documents/:id/send", async (req, res) => {
  try {
    const id = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid document id" });
    }

    const payload = decodeAccessPayload(req);
    const adminUserId = Number(payload?.sub);
    if (!Number.isFinite(adminUserId) || adminUserId <= 0) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const supabase = getReactiveClient() as any;
    const [docResult, adminUserResult] = await Promise.all([
      supabase.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle(),
      supabase.from("users").select("email").eq("id", adminUserId).limit(1).maybeSingle(),
    ]);
    if (docResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load document",
        error: docResult.error.message,
      });
    }
    if (!docResult.data) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const row = docResult.data as Record<string, unknown>;
    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({
        success: false,
        message: "Document is not linked to PandaDoc",
      });
    }

    const localStatus = String(row.status || "").trim().toLowerCase();
    if (localStatus === "document.completed") {
      return res.status(422).json({
        success: false,
        message: "This document has already been completed",
      });
    }

    if (adminUserResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load admin user",
        error: adminUserResult.error.message,
      });
    }

    const adminEmail = String(adminUserResult.data?.email || "").trim();
    const pandaDocAdminEmail = resolvePandaDocAdminEmail(adminEmail);
    const recipientUserId = Number(row.user_id);
    let investorEmail = String(row.pandadoc_recipient_email || "").trim();
    if (Number.isFinite(recipientUserId) && recipientUserId > 0) {
      const investorUserResult = await supabase
        .from("users")
        .select("email")
        .eq("id", recipientUserId)
        .limit(1)
        .maybeSingle();
      if (!investorUserResult.error && investorUserResult.data?.email) {
        investorEmail = String(investorUserResult.data.email).trim();
      }
    }

    const message =
      typeof req.body?.message === "string" && req.body.message.trim() !== ""
        ? req.body.message.trim()
        : "Please review and sign this document.";
    const subject =
      typeof req.body?.subject === "string" && req.body.subject.trim() !== ""
        ? req.body.subject.trim()
        : undefined;

    const sendResult = await sendPandaDocDraftDocument(pandadocDocumentId, {
      message,
      subject,
      silent: true,
      senderEmail: pandaDocAdminEmail,
      investorEmail,
      stableRecipientId: Number.isFinite(recipientUserId) && recipientUserId > 0 ? recipientUserId : id,
    });

    const nowIso = new Date().toISOString();
    const nextStatus = sendResult.status === "document.draft" ? "document.sent" : sendResult.status;
    const previousStatus = String(row.status ?? "");
    const updatePayload: Record<string, unknown> = { status: nextStatus, updated_at: nowIso };
    if (sendResult.signerEmail.trim() !== "") {
      updatePayload.pandadoc_recipient_email = sendResult.signerEmail.trim().toLowerCase();
    }
    await supabase.from("document_signatures").update(updatePayload).eq("id", id);

    const recipientId = Number(row.user_id);
    if (Number.isFinite(recipientId) && recipientId > 0 && previousStatus !== nextStatus) {
      notifyDocumentChange(supabase, {
        userId: recipientId,
        documentId: String(row.id ?? id),
        name: String(row.name ?? ""),
        status: nextStatus,
        previousStatus,
        category: row.category == null ? null : String(row.category),
        eventType: "status_changed",
      });
    }

    return res.json({
      success: true,
      message: "Document sent to recipient",
      data: { status: nextStatus },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    return res.status(502).json({
      success: false,
      message,
      error: message,
    });
  }
});

adminRoutes.get("/api/admin/users/:userId/documents", async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ success: false, message: "Valid userId is required" });
    }

    const supabase = getReactiveClient() as any;
    const userCheck = await supabase.from("users").select("id").eq("id", userId).limit(1).maybeSingle();
    if (userCheck.error) {
      return res.status(500).json({ success: false, message: "Failed to load user", error: userCheck.error.message });
    }
    if (!userCheck.data?.id) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const documents = await listDocumentsForUser(supabase, userId);
    return res.json({ success: true, data: { documents } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load user documents",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/investors", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const pageRaw = Number(req.query.page || 1);
    const limitRaw = Number(req.query.limit || 20);
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 20;
    const search = String(req.query.search || "").trim();
    const kycStatus = String(req.query.kycStatus || "").trim();
    const status = String(req.query.status || "").trim();
    const from = (page - 1) * limit;
    const to = from + limit - 1;

    let countQuery = supabase.from("investors").select("investor_id", { count: "exact", head: true });
    let listQuery = supabase
      .from("investors")
      .select("investor_id,first_name,last_name,email,phone,kyc_status,status,created_at")
      .order("created_at", { ascending: false })
      .range(from, to);

    if (search) {
      const searchExpr = `first_name.ilike.%${search}%,last_name.ilike.%${search}%,email.ilike.%${search}%`;
      countQuery = countQuery.or(searchExpr);
      listQuery = listQuery.or(searchExpr);
    }
    if (kycStatus) {
      countQuery = countQuery.eq("kyc_status", kycStatus);
      listQuery = listQuery.eq("kyc_status", kycStatus);
    }
    if (status) {
      countQuery = countQuery.eq("status", status);
      listQuery = listQuery.eq("status", status);
    }

    const [countResult, listResult] = await Promise.all([countQuery, listQuery]);
    if (countResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load investors", error: countResult.error.message });
    }
    if (listResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load investors", error: listResult.error.message });
    }

    const investorRows = (listResult.data || []) as Array<{
      investor_id: number;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
      phone: string | null;
      kyc_status: "pending" | "verified" | "rejected" | null;
      status: "active" | "inactive" | "suspended" | null;
      created_at: string | null;
    }>;

    const investorIds = investorRows.map((r) => r.investor_id);
    let accountsByInvestor = new Map<number, any>();
    const usersByInvestor = new Map<number, number>();
    if (investorIds.length > 0) {
      const [accountsResult, usersResult] = await Promise.all([
        supabase
          .from("accounts")
          .select("account_id,investor_id,account_number,balance,available_balance,status,created_at")
          .in("investor_id", investorIds)
          .order("created_at", { ascending: false }),
        supabase.from("users").select("id,investor_id").in("investor_id", investorIds),
      ]);

      if (accountsResult.error) {
        return res.status(500).json({ success: false, message: "Failed to load investors", error: accountsResult.error.message });
      }
      if (usersResult.error) {
        return res.status(500).json({ success: false, message: "Failed to load investors", error: usersResult.error.message });
      }

      for (const row of accountsResult.data || []) {
        const investorId = Number(row.investor_id);
        if (!accountsByInvestor.has(investorId)) {
          accountsByInvestor.set(investorId, row);
        }
      }

      for (const row of usersResult.data || []) {
        const investorId = Number(row.investor_id);
        const userId = Number(row.id);
        if (!usersByInvestor.has(investorId) && Number.isFinite(userId)) {
          usersByInvestor.set(investorId, userId);
        }
      }
    }

    const investors = investorRows.map((row) => {
      const account = accountsByInvestor.get(Number(row.investor_id));
      return {
        investorId: Number(row.investor_id),
        firstName: row.first_name ?? "",
        lastName: row.last_name ?? "",
        email: row.email ?? "",
        phone: row.phone,
        kycStatus: (row.kyc_status ?? "pending") as "pending" | "verified" | "rejected",
        status: (row.status ?? "active") as "active" | "inactive" | "suspended",
        createdAt: row.created_at ?? new Date().toISOString(),
        accountId: account ? Number(account.account_id) : null,
        accountNumber: account?.account_number ?? null,
        balance: account?.balance == null ? null : String(account.balance),
        availableBalance: account?.available_balance == null ? null : String(account.available_balance),
        accountStatus: account?.status ?? null,
        userId: usersByInvestor.get(Number(row.investor_id)) ?? null,
      };
    });

    return res.json({
      success: true,
      data: {
        investors,
        total: Number(countResult.count ?? 0),
        page,
        limit,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load investors",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.get("/api/admin/investors/:id", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const investorId = Number(req.params.id);
    if (!Number.isFinite(investorId) || investorId <= 0) {
      return res.status(400).json({ success: false, message: "Valid investor id is required" });
    }

    const investorResult = await supabase
      .from("investors")
      .select(
        "investor_id,first_name,last_name,email,phone,date_of_birth,address_line1,address_line2,city,state,zip_code,country,kyc_status,status,created_at,updated_at"
      )
      .eq("investor_id", investorId)
      .limit(1)
      .maybeSingle();
    if (investorResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load investor detail",
        error: investorResult.error.message,
      });
    }
    if (!investorResult.data) {
      return res.status(404).json({ success: false, message: "Investor not found" });
    }

    const [accountResult, userResult] = await Promise.all([
      supabase
        .from("accounts")
        .select(
          "account_id,account_number,balance,available_balance,available_for_loan,interest_rate,loan_to_value_ratio,status,opened_date,created_at"
        )
        .eq("investor_id", investorId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase.from("users").select("id,username,role").eq("investor_id", investorId).limit(1).maybeSingle(),
    ]);

    if (accountResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load investor detail",
        error: accountResult.error.message,
      });
    }
    if (userResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load investor detail",
        error: userResult.error.message,
      });
    }

    const investor = investorResult.data;
    const account = accountResult.data;
    const user = userResult.data;

    return res.json({
      success: true,
      data: {
        investorId: Number(investor.investor_id),
        firstName: investor.first_name ?? "",
        lastName: investor.last_name ?? "",
        email: investor.email ?? "",
        phone: investor.phone ?? null,
        dateOfBirth: formatDateOnlyForApi(investor.date_of_birth),
        addressLine1: investor.address_line1 ?? null,
        addressLine2: investor.address_line2 ?? null,
        city: investor.city ?? null,
        state: investor.state ?? null,
        zipCode: investor.zip_code ?? null,
        country: investor.country ?? null,
        kycStatus: investor.kyc_status ?? "pending",
        status: investor.status ?? "active",
        createdAt: investor.created_at ?? new Date().toISOString(),
        updatedAt: investor.updated_at ?? investor.created_at ?? new Date().toISOString(),
        accountId: account?.account_id == null ? null : Number(account.account_id),
        accountNumber: account?.account_number ?? null,
        balance: account?.balance == null ? null : String(account.balance),
        availableBalance: account?.available_balance == null ? null : String(account.available_balance),
        availableForLoan: account?.available_for_loan == null ? null : String(account.available_for_loan),
        interestRate: account?.interest_rate == null ? null : String(account.interest_rate),
        loanToValueRatio: account?.loan_to_value_ratio == null ? null : String(account.loan_to_value_ratio),
        accountStatus: account?.status ?? null,
        openedDate: account?.opened_date ?? null,
        userId: user?.id == null ? null : Number(user.id),
        username: user?.username ?? null,
        role: user?.role ?? null,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load investor detail",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

async function updateInvestorKycStatus(req: any, res: any) {
  try {
    const supabase = getReactiveClient() as any;
    const investorId = Number(req.params.id);
    if (!Number.isFinite(investorId) || investorId <= 0) {
      return res.status(400).json({ success: false, message: "Valid investor id is required" });
    }

    const nextStatus = String(req.body?.kycStatus ?? req.body?.status ?? "")
      .trim()
      .toLowerCase();
    if (!["pending", "verified", "rejected"].includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid KYC status. Must be pending, verified, or rejected",
      });
    }

    const nowIso = new Date().toISOString();
    const investorPatch: Record<string, unknown> = {
      kyc_status: nextStatus,
      updated_at: nowIso,
    };
    if (nextStatus === "verified") {
      investorPatch.status = "active";
    }

    const updated = await supabase
      .from("investors")
      .update(investorPatch)
      .eq("investor_id", investorId)
      .select("investor_id,kyc_status")
      .limit(1)
      .maybeSingle();
    if (updated.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to update KYC status",
        error: updated.error.message,
      });
    }
    if (!updated.data?.investor_id) {
      return res.status(404).json({ success: false, message: "Investor not found" });
    }

    if (nextStatus === "verified") {
      await supabase
        .from("accounts")
        .update({ status: "active", updated_at: nowIso })
        .eq("investor_id", investorId);
    }

    return res.json({
      success: true,
      data: {
        investorId: Number(updated.data.investor_id),
        kycStatus: String(updated.data.kyc_status ?? nextStatus),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update KYC status",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

function validateAdminSetPasswordStrength(password: string): string | null {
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

adminRoutes.put("/api/admin/investors/:id", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const investorId = Number(req.params.id);
    if (!Number.isFinite(investorId) || investorId <= 0) {
      return res.status(400).json({ success: false, message: "Valid investor id is required" });
    }

    const { data: row, error: fetchError } = await supabase
      .from("investors")
      .select("investor_id")
      .eq("investor_id", investorId)
      .limit(1)
      .maybeSingle();
    if (fetchError) {
      return res.status(500).json({
        success: false,
        message: "Failed to load investor",
        error: fetchError.message,
      });
    }
    if (!row?.investor_id) {
      return res.status(404).json({ success: false, message: "Investor not found" });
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

    if (patch.first_name !== undefined && String(patch.first_name).trim() === "") {
      return res.status(400).json({ success: false, message: "First name is required" });
    }
    if (patch.last_name !== undefined && String(patch.last_name).trim() === "") {
      return res.status(400).json({ success: false, message: "Last name is required" });
    }

    // Optional password update for the linked login user (leave blank / omit to keep current).
    const passwordRaw = body.password;
    const newPassword =
      passwordRaw === undefined || passwordRaw === null ? "" : String(passwordRaw);
    if (newPassword !== "") {
      const pwdErr = validateAdminSetPasswordStrength(newPassword);
      if (pwdErr != null) {
        return res.status(400).json({ success: false, message: pwdErr });
      }

      const { data: linkedUser, error: userFetchError } = await supabase
        .from("users")
        .select("id")
        .eq("investor_id", investorId)
        .limit(1)
        .maybeSingle();
      if (userFetchError) {
        return res.status(500).json({
          success: false,
          message: "Failed to load linked user account",
          error: userFetchError.message,
        });
      }
      if (linkedUser?.id == null) {
        return res.status(400).json({
          success: false,
          message: "No user account is linked to this investor; cannot set a password",
        });
      }

      const passwordHash = await bcrypt.hash(newPassword, 10);
      const { error: passwordUpdateError } = await supabase
        .from("users")
        .update({
          password_hash: passwordHash,
          failed_attempts: 0,
          lockout_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", linkedUser.id);
      if (passwordUpdateError) {
        return res.status(500).json({
          success: false,
          message: "Failed to update password",
          error: passwordUpdateError.message,
        });
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from("investors")
      .update(patch)
      .eq("investor_id", investorId)
      .select(
        "investor_id,first_name,last_name,email,phone,date_of_birth,address_line1,address_line2,city,state,zip_code,country,updated_at"
      )
      .limit(1)
      .maybeSingle();
    if (updateError) {
      return res.status(500).json({
        success: false,
        message: "Failed to update investor",
        error: updateError.message,
      });
    }
    if (!updated) {
      return res.status(404).json({ success: false, message: "Investor not found" });
    }

    return res.json({
      success: true,
      message: "Investor updated",
      data: {
        investorId: Number(updated.investor_id),
        firstName: updated.first_name ?? "",
        lastName: updated.last_name ?? "",
        email: updated.email ?? "",
        phone: updated.phone ?? null,
        dateOfBirth: formatDateOnlyForApi(updated.date_of_birth),
        addressLine1: updated.address_line1 ?? null,
        addressLine2: updated.address_line2 ?? null,
        city: updated.city ?? null,
        state: updated.state ?? null,
        zipCode: updated.zip_code ?? null,
        country: updated.country ?? null,
        updatedAt: updated.updated_at ?? new Date().toISOString(),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update investor",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.put("/api/admin/investors/:id/kyc", updateInvestorKycStatus);
adminRoutes.put("/api/investors/:id/kyc", updateInvestorKycStatus);

const ADMIN_REQUEST_TABLE_NAME = "fund_cashflow_requests";

function queueSharePurchaseStatusEmail(
  supabase: unknown,
  row: {
    id?: unknown;
    user_id?: unknown;
    fund_id?: unknown;
    request_type?: unknown;
    amount?: unknown;
    shares?: unknown;
    reason?: unknown;
  },
  userMeta: { email?: unknown; first_name?: unknown; last_name?: unknown } | null | undefined,
  fundMeta: { name?: unknown } | null | undefined,
  status: "approved" | "rejected",
  rejectionReason?: string | null
): void {
  notifyFundRequestStatusEmail(supabase, {
    status,
    toEmail: String(userMeta?.email ?? "").trim(),
    firstName: String(userMeta?.first_name ?? ""),
    lastName: String(userMeta?.last_name ?? ""),
    fundName: String(fundMeta?.name ?? "Fund"),
    requestType: String(row.request_type ?? "add_funds"),
    amount: String(row.amount ?? "0"),
    shares: row.shares == null ? null : String(row.shares),
    rejectionReason: rejectionReason ?? (row.reason == null ? null : String(row.reason)),
    requestId: String(row.id ?? ""),
  });
}

function resolveInvestorDisplayName(
  user: { first_name?: unknown; last_name?: unknown; investor_id?: unknown; id?: unknown } | undefined,
  investorById: Map<number, { first_name?: unknown; last_name?: unknown }>
): { firstName: string; lastName: string } {
  const investorId = Number(user?.investor_id ?? user?.id ?? 0);
  const investor =
    Number.isFinite(investorId) && investorId > 0 ? investorById.get(investorId) : undefined;
  return {
    firstName: String(investor?.first_name ?? user?.first_name ?? ""),
    lastName: String(investor?.last_name ?? user?.last_name ?? ""),
  };
}

async function loadInvestorByIdForUsers(
  supabase: any,
  users: Array<{ investor_id?: unknown; id?: unknown }>
): Promise<Map<number, { first_name?: unknown; last_name?: unknown }>> {
  const investorIds = [
    ...new Set(
      users
        .map((user) => Number(user.investor_id ?? user.id))
        .filter((id) => Number.isFinite(id) && id > 0)
    ),
  ];
  if (investorIds.length === 0) {
    return new Map();
  }

  const investorsResult = await supabase
    .from("investors")
    .select("investor_id,first_name,last_name")
    .in("investor_id", investorIds);
  if (investorsResult.error) {
    return new Map();
  }

  return new Map(
    (investorsResult.data || []).map((investor: { investor_id?: unknown; first_name?: unknown; last_name?: unknown }) => [
      Number(investor.investor_id),
      { first_name: investor.first_name, last_name: investor.last_name },
    ])
  );
}

function mapAdminFundRequestRow(
  row: any,
  userById: Map<number, any>,
  investorById: Map<number, { first_name?: unknown; last_name?: unknown }>,
  fundById: Map<string, any>,
  sharePriceHistoryByFund: Map<number, Array<{ effective_date: string; share_price: string }>>
) {
  const userId = Number(row.user_id ?? 0);
  const fundId = String(row.fund_id ?? "");
  const fundIdNum = Number(fundId);
  const user = userById.get(userId);
  const { firstName, lastName } = resolveInvestorDisplayName(user, investorById);
  const fund = fundById.get(fundId);
  const historyRows =
    Number.isFinite(fundIdNum) && fundIdNum > 0
      ? sharePriceHistoryByFund.get(fundIdNum) ?? []
      : [];
  const resolved = resolveFundRequestShares({ row, historyRows });

  return {
    id: String(row.id ?? ""),
    userId,
    fundId,
    requestType: String(row.request_type ?? "add_funds"),
    amount: String(row.amount ?? "0"),
    shares: resolved.shares,
    purchaseSharePrice: resolved.purchaseSharePrice,
    status: String(row.status ?? "pending"),
    wireReference: row.wire_reference == null ? null : String(row.wire_reference),
    reason: row.reason == null ? null : String(row.reason),
    notes: row.notes == null ? null : String(row.notes),
    createdAt: String(row.created_at ?? new Date().toISOString()),
    userEmail: String(user?.email ?? ""),
    userFirstName: firstName,
    userLastName: lastName,
    fundName: String(fund?.name ?? ""),
    pandaDocStatus: row.pandaDocStatus == null ? null : String(row.pandaDocStatus),
  };
}

adminRoutes.get("/api/admin/fund-requests", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const status = String(req.query.status || "").trim();
    const requestType = String(req.query.requestType || "").trim();
    const search = String(req.query.search || "").trim().toLowerCase();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();

    let baseQuery = supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .order("created_at", { ascending: false });

    if (status && status !== "all") baseQuery = baseQuery.eq("status", status);
    if (requestType) baseQuery = baseQuery.eq("request_type", requestType);
    if (startDate) baseQuery = baseQuery.gte("created_at", `${startDate}T00:00:00`);
    if (endDate) baseQuery = baseQuery.lte("created_at", `${endDate}T23:59:59`);

    const baseResult = await baseQuery;
    if (baseResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund requests", error: baseResult.error.message });
    }

    const allRows = baseResult.data || [];
    const userIds = [...new Set(allRows.map((row: any) => Number(row.user_id)).filter((id: number) => Number.isFinite(id)))];
    const fundIds = [...new Set(allRows.map((row: any) => String(row.fund_id)).filter((id: string) => id !== ""))];

    const [usersResult, fundsResult] = await Promise.all([
      userIds.length > 0
        ? supabase.from("users").select("id,email,first_name,last_name,investor_id").in("id", userIds)
        : Promise.resolve({ data: [], error: null }),
      fundIds.length > 0
        ? supabase.from("funds").select("id,name,share_price,total_shares").in("id", fundIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (usersResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund requests", error: usersResult.error.message });
    }
    if (fundsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund requests", error: fundsResult.error.message });
    }

    const userById = new Map<number, any>((usersResult.data || []).map((u: any) => [Number(u.id), u]));
    const investorById = await loadInvestorByIdForUsers(supabase, usersResult.data || []);
    const fundById = new Map<string, any>((fundsResult.data || []).map((f: any) => [String(f.id), f]));
    const fundIdNums: number[] = [
      ...new Set<number>(
        allRows
          .map((row: { fund_id?: unknown }) => Number(row.fund_id))
          .filter((id: number): id is number => Number.isFinite(id) && id > 0)
      ),
    ];
    const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(supabase, fundIdNums);
    const docSignaturesResult =
      allRows.length > 0
        ? await supabase
            .from("document_signatures")
            .select("id,user_id,fund_id,name,status,category,created_at,updated_at")
            .eq("category", "Fund Request")
            .order("created_at", { ascending: false })
        : { data: [], error: null };
    if (docSignaturesResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund requests", error: docSignaturesResult.error.message });
    }
    const docs = docSignaturesResult.data || [];
    const docByRequestId = new Map<string, any>();
    const fallbackDocByUserFund = new Map<string, any>();
    for (const doc of docs) {
      const docName = String(doc.name ?? "");
      const requestIdMatch = docName.match(/#(\d+)\s*$/);
      if (requestIdMatch?.[1] && !docByRequestId.has(requestIdMatch[1])) {
        docByRequestId.set(requestIdMatch[1], doc);
      }
      const userId = Number(doc.user_id ?? 0);
      const fundId = String(doc.fund_id ?? "");
      const fallbackKey = `${userId}::${fundId}`;
      if (!fallbackDocByUserFund.has(fallbackKey)) {
        fallbackDocByUserFund.set(fallbackKey, doc);
      }
    }

    const mapped = allRows.map((row: any) => {
      const requestId = String(row.id ?? "");
      const fallbackKey = `${Number(row.user_id ?? 0)}::${String(row.fund_id ?? "")}`;
      const matchedDoc = docByRequestId.get(requestId) ?? fallbackDocByUserFund.get(fallbackKey);
      return mapAdminFundRequestRow(
        {
          ...row,
          pandaDocStatus: matchedDoc?.status ?? null,
        },
        userById,
        investorById,
        fundById,
        sharePriceHistoryByFund
      );
    });
    const filtered = search
      ? mapped.filter((row: any) =>
          `${row.userEmail} ${row.userFirstName} ${row.userLastName} ${row.fundName} ${row.wireReference ?? ""}`
            .toLowerCase()
            .includes(search)
        )
      : mapped;

    const total = filtered.length;
    const from = (page - 1) * limit;
    const requests = filtered.slice(from, from + limit);

    return res.json({
      success: true,
      data: {
        requests,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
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

adminRoutes.patch("/api/admin/fund-requests/:id/approve", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ success: false, message: "Request id is required" });

    const requestResult = await supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (requestResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund request", error: requestResult.error.message });
    }
    if (!requestResult.data) {
      return res.status(404).json({ success: false, message: "Fund request not found" });
    }
    if (String(requestResult.data.status) !== "pending") {
      return res.status(422).json({ success: false, message: "Only pending fund requests can be approved" });
    }

    const userId = Number(requestResult.data.user_id);
    const userResult = await supabase.from("users").select("id,investor_id").eq("id", userId).limit(1).maybeSingle();
    if (userResult.error || !userResult.data?.id) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const investorId = Number(userResult.data.investor_id ?? userResult.data.id);
    const accountResult = await supabase
      .from("accounts")
      .select("account_id,balance,available_balance")
      .eq("investor_id", investorId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (accountResult.error || !accountResult.data?.account_id) {
      return res.status(404).json({ success: false, message: "Investor account not found" });
    }

    const requestType = String(requestResult.data.request_type);
    const txType = requestType === "add_funds" ? "deposit" : "transfer_in";
    const fundTxType = requestType === "add_funds" ? "Deposit" : "Withdrawal";
    const amountNum = Number(requestResult.data.amount ?? 0);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return res.status(422).json({ success: false, message: "Invalid request amount" });
    }
    const fundIdNum = Number(requestResult.data.fund_id);
    if (!Number.isFinite(fundIdNum)) {
      return res.status(422).json({ success: false, message: "Invalid fund id on request" });
    }
    const txInsert = await supabase
      .from("transactions")
      .insert([
        {
          user_id: userId,
          fund_id: fundIdNum,
          type: txType,
          amount: String(requestResult.data.amount),
          note: `Approved fund ${String(requestResult.data.request_type).replace("_", " ")} request`,
          status: "completed",
        },
      ])
      .select("id")
      .limit(1)
      .maybeSingle();
    if (txInsert.error) {
      return res.status(500).json({ success: false, message: "Failed to approve fund request", error: txInsert.error.message });
    }

    const fundMetaResult = await supabase
      .from("funds")
      .select("share_price,total_shares")
      .eq("id", fundIdNum)
      .limit(1)
      .maybeSingle();
    if (fundMetaResult.error) {
      return res.status(500).json({ success: false, message: "Failed to approve fund request", error: fundMetaResult.error.message });
    }
    const sharePrice = parseSharePrice(fundMetaResult.data?.share_price);
    const totalShares = parseTotalShares(fundMetaResult.data?.total_shares);
    const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(supabase, [fundIdNum]);
    const requestHistoryRows = sharePriceHistoryByFund.get(fundIdNum) ?? [];
    const purchaseSharePriceAtRequest = resolvePurchaseSharePriceAtDate(
      requestResult.data.share_price,
      String(requestResult.data.created_at ?? ""),
      requestHistoryRows
    );
    const sharePriceForPurchaseResolution =
      requestType === "add_funds" && purchaseSharePriceAtRequest != null
        ? purchaseSharePriceAtRequest
        : sharePrice;
    const parsedRequestShares = parsePurchaseShares(requestResult.data.shares);
    const requestShares =
      parsedRequestShares ??
      (sharePriceForPurchaseResolution != null
        ? inferPurchaseSharesFromAmount(amountNum, sharePriceForPurchaseResolution) ??
          roundPurchaseShares(amountNum / sharePriceForPurchaseResolution)
        : null);

    const existingAllocation = await supabase
      .from("allocations")
      .select("id,current_value,units")
      .eq("user_id", userId)
      .eq("fund_id", fundIdNum)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingAllocation.error) {
      return res.status(500).json({ success: false, message: "Failed to approve fund request", error: existingAllocation.error.message });
    }

    const signedDelta = requestType === "add_funds" ? amountNum : -amountNum;
    const signedShareDelta =
      requestShares != null
        ? requestType === "add_funds"
          ? requestShares
          : -requestShares
        : null;
    const allocationState = {
      currentValue: Number(existingAllocation.data?.current_value ?? 0),
      units: Number(existingAllocation.data?.units ?? 0),
    };
    const allocationBefore = allocationState.currentValue;

    if (requestType === "withdrawal") {
      const withdrawableCapacity = await loadWithdrawableShareCapacity(supabase, {
        userId,
        fundId: fundIdNum,
        sharePrice,
      });
      if (withdrawableCapacity == null) {
        return res.status(500).json({
          success: false,
          message: "Failed to validate withdrawal balance",
        });
      }

      const pendingHolds = await sumPendingWithdrawalHolds(supabase, {
        userId,
        fundId: fundIdNum,
        sharePrice,
        excludeRequestId: id,
      });

      if (
        requestShares != null &&
        sharePrice != null &&
        sharePrice > 0 &&
        withdrawableCapacity.usesSharePricing
      ) {
        const remainingShares = Math.max(
          0,
          withdrawableCapacity.maxWithdrawableShares - pendingHolds.pendingShares
        );
        const requestedShares = roundPurchaseShares(requestShares);
        if (requestedShares > remainingShares + 1e-9) {
          return res.status(422).json({
            success: false,
            message: `Withdrawal exceeds withdrawable share position (${requestedShares} requested vs ${roundPurchaseShares(remainingShares)} available)`,
          });
        }
      } else if (amountNum > withdrawableCapacity.maxWithdrawableBalance - pendingHolds.pendingAmount + 0.01) {
        return res.status(422).json({
          success: false,
          message: "Withdrawal exceeds current allocation balance",
        });
      }
    }

    const nextAllocation =
      requestType === "withdrawal" &&
      requestShares != null &&
      sharePrice != null &&
      sharePrice > 0
        ? applyWithdrawalByWholeShares(allocationState, requestShares, sharePrice)
        : requestType === "withdrawal"
          ? applyWithdrawalFromAllocation(allocationState, amountNum, sharePrice)
          : applyAllocationDelta(allocationState, signedDelta, sharePrice, signedShareDelta);
    const allocationAfter = nextAllocation.currentValue;
    if (nextAllocation.currentValue < 0 || nextAllocation.units < -1e-9) {
      return res.status(422).json({ success: false, message: "Withdrawal exceeds current share position" });
    }

    if (requestType === "add_funds" && requestShares != null && Number.isFinite(requestShares) && requestShares > 0) {
      const availability = await loadFundShareAvailability(supabase, fundIdNum, { excludeRequestId: id });
      if (availability != null) {
        const capacityError = checkSharePurchaseCapacity(availability, requestShares);
        if (capacityError != null) {
          return res.status(422).json({ success: false, message: capacityError });
        }
      }
    }

    if (existingAllocation.data?.id) {
      const allocationUpdate = await supabase
        .from("allocations")
        .update({
          current_value: nextAllocation.currentValue.toFixed(2),
          units: formatSharesForStorage(nextAllocation.units),
          updated_at: new Date().toISOString(),
        })
        .eq("id", existingAllocation.data.id);
      if (allocationUpdate.error) {
        return res.status(500).json({ success: false, message: "Failed to approve fund request", error: allocationUpdate.error.message });
      }
    } else {
      const allocationInsert = await supabase.from("allocations").insert([
        {
          user_id: userId,
          fund_id: fundIdNum,
          current_value: nextAllocation.currentValue.toFixed(2),
          units: formatSharesForStorage(nextAllocation.units),
        },
      ]);
      if (allocationInsert.error) {
        return res.status(500).json({ success: false, message: "Failed to approve fund request", error: allocationInsert.error.message });
      }
    }

    const fundTxInsert = await supabase.from("fund_transactions").insert([
      {
        user_id: userId,
        fund_id: fundIdNum,
        type: fundTxType,
        amount: amountNum.toFixed(2),
        shares:
          nextAllocation.sharesDelta == null
            ? null
            : formatSharesForStorage(Math.abs(nextAllocation.sharesDelta)),
        status: "Completed",
        note: `Approved fund ${String(requestType).replace("_", " ")} request`,
        created_by: Number(req.body?.createdBy || userId),
        effective_date: new Date().toISOString().slice(0, 10),
      },
    ]);
    if (fundTxInsert.error) {
      return res.status(500).json({ success: false, message: "Failed to approve fund request", error: fundTxInsert.error.message });
    }

    const accountBalance = Number(accountResult.data.balance ?? 0);
    const accountAvailableBalance = Number(accountResult.data.available_balance ?? 0);
    const nextAccountBalance = requestType === "add_funds" ? accountBalance + amountNum : accountBalance;
    const nextAccountAvailableBalance = requestType === "withdrawal" ? accountAvailableBalance + amountNum : accountAvailableBalance;

    const accountUpdate = await supabase
      .from("accounts")
      .update({
        balance: nextAccountBalance.toFixed(2),
        available_balance: nextAccountAvailableBalance.toFixed(2),
        updated_at: new Date().toISOString(),
      })
      .eq("account_id", Number(accountResult.data.account_id));
    if (accountUpdate.error) {
      return res.status(500).json({ success: false, message: "Failed to approve fund request", error: accountUpdate.error.message });
    }

    const requestApprovalPatch: Record<string, string> = {
      status: "approved",
      updated_at: new Date().toISOString(),
    };
    if (parsedRequestShares == null && requestShares != null && requestShares > 0) {
      requestApprovalPatch.shares = formatSharesForStorage(requestShares);
    }
    const resolvedPurchaseSharePrice =
      purchaseSharePriceAtRequest ??
      (requestShares != null && amountNum > 0 ? Number((amountNum / requestShares).toFixed(4)) : null);
    if (requestResult.data.share_price == null && resolvedPurchaseSharePrice != null) {
      requestApprovalPatch.share_price = resolvedPurchaseSharePrice.toFixed(4);
    }

    const updateResult = await supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .update(requestApprovalPatch)
      .eq("id", id)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .limit(1)
      .maybeSingle();
    if (updateResult.error || !updateResult.data) {
      return res.status(500).json({
        success: false,
        message: "Failed to approve fund request",
        error: updateResult.error?.message || "Request update failed",
      });
    }

    const [userMetaResult, fundNameResult] = await Promise.all([
      supabase.from("users").select("id,email,first_name,last_name,investor_id").eq("id", userId).limit(1).maybeSingle(),
      supabase.from("funds").select("id,name").eq("id", String(updateResult.data.fund_id)).limit(1).maybeSingle(),
    ]);

    const userById = new Map<number, any>();
    if (userMetaResult.data) userById.set(Number(userMetaResult.data.id), userMetaResult.data);
    const investorById = await loadInvestorByIdForUsers(
      supabase,
      userMetaResult.data ? [userMetaResult.data] : []
    );
    const fundById = new Map<string, any>();
    if (fundNameResult.data) fundById.set(String(fundNameResult.data.id), fundNameResult.data);

    queueSharePurchaseStatusEmail(
      supabase,
      updateResult.data,
      userMetaResult.data,
      fundNameResult.data,
      "approved"
    );

    const approvedRequestType = String(updateResult.data.request_type ?? "").trim().toLowerCase();
    if (approvedRequestType === "add_funds") {
      notifySharePurchaseApprovedAdmins(supabase, {
        investorEmail: String(userMetaResult.data?.email ?? "").trim(),
        investorFirstName: String(userMetaResult.data?.first_name ?? ""),
        investorLastName: String(userMetaResult.data?.last_name ?? ""),
        fundName: String(fundNameResult.data?.name ?? "Fund"),
        requestType: "add_funds",
        amount: String(updateResult.data.amount ?? "0"),
        shares: updateResult.data.shares == null ? null : String(updateResult.data.shares),
        requestId: String(updateResult.data.id ?? ""),
      });
    } else if (approvedRequestType === "withdrawal") {
      notifyWithdrawalApprovedAdmins(supabase, {
        investorEmail: String(userMetaResult.data?.email ?? "").trim(),
        investorFirstName: String(userMetaResult.data?.first_name ?? ""),
        investorLastName: String(userMetaResult.data?.last_name ?? ""),
        fundName: String(fundNameResult.data?.name ?? "Fund"),
        requestType: "withdrawal",
        amount: String(updateResult.data.amount ?? "0"),
        shares: updateResult.data.shares == null ? null : String(updateResult.data.shares),
        requestId: String(updateResult.data.id ?? ""),
      });
    }

    return res.json({
      success: true,
      data: {
        ...mapAdminFundRequestRow(updateResult.data, userById, investorById, fundById, sharePriceHistoryByFund),
        approvalAudit: {
          requestType,
          amount: amountNum.toFixed(2),
          allocation: {
            before: allocationBefore.toFixed(2),
            after: allocationAfter.toFixed(2),
            shares: nextAllocation.units.toFixed(6),
          },
          account: {
            balanceBefore: accountBalance.toFixed(2),
            balanceAfter: nextAccountBalance.toFixed(2),
            availableBalanceBefore: accountAvailableBalance.toFixed(2),
            availableBalanceAfter: nextAccountAvailableBalance.toFixed(2),
          },
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to approve fund request",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.patch("/api/admin/fund-requests/:id/reject", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ success: false, message: "Request id is required" });
    const reason = nullableString(req.body?.reason);
    if (!reason) {
      return res.status(400).json({ success: false, message: "Rejection reason is required" });
    }

    const requestResult = await supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (requestResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load fund request", error: requestResult.error.message });
    }
    if (!requestResult.data) {
      return res.status(404).json({ success: false, message: "Fund request not found" });
    }
    if (String(requestResult.data.status) !== "pending") {
      return res.status(422).json({ success: false, message: "Only pending fund requests can be rejected" });
    }

    const updateResult = await supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .update({ status: "rejected", reason, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .limit(1)
      .maybeSingle();
    if (updateResult.error || !updateResult.data) {
      return res.status(500).json({
        success: false,
        message: "Failed to reject fund request",
        error: updateResult.error?.message || "Request update failed",
      });
    }

    try {
      await declineFundRequestDocumentOnReject(supabase, {
        requestId: id,
        userId: Number(updateResult.data.user_id),
        fundId: updateResult.data.fund_id,
        rejectionReason: reason,
      });
    } catch (docError) {
      console.warn(`Fund request ${id} rejected but linked PandaDoc decline failed.`, docError);
    }

    const userId = Number(updateResult.data.user_id);
    const [userMetaResult, fundMetaResult] = await Promise.all([
      supabase.from("users").select("id,email,first_name,last_name,investor_id").eq("id", userId).limit(1).maybeSingle(),
      supabase.from("funds").select("id,name").eq("id", String(updateResult.data.fund_id)).limit(1).maybeSingle(),
    ]);

    const userById = new Map<number, any>();
    if (userMetaResult.data) userById.set(Number(userMetaResult.data.id), userMetaResult.data);
    const investorById = await loadInvestorByIdForUsers(
      supabase,
      userMetaResult.data ? [userMetaResult.data] : []
    );
    const fundById = new Map<string, any>();
    if (fundMetaResult.data) fundById.set(String(fundMetaResult.data.id), fundMetaResult.data);

    queueSharePurchaseStatusEmail(
      supabase,
      updateResult.data,
      userMetaResult.data,
      fundMetaResult.data,
      "rejected",
      reason
    );

    const rejectedRequestType = String(updateResult.data.request_type ?? "").trim().toLowerCase();
    if (rejectedRequestType === "add_funds") {
      notifySharePurchaseRejectedAdmins(supabase, {
        investorEmail: String(userMetaResult.data?.email ?? "").trim(),
        investorFirstName: String(userMetaResult.data?.first_name ?? ""),
        investorLastName: String(userMetaResult.data?.last_name ?? ""),
        fundName: String(fundMetaResult.data?.name ?? "Fund"),
        requestType: "add_funds",
        amount: String(updateResult.data.amount ?? "0"),
        shares: updateResult.data.shares == null ? null : String(updateResult.data.shares),
        requestId: String(updateResult.data.id ?? ""),
        rejectionReason: reason,
      });
    } else if (rejectedRequestType === "withdrawal") {
      notifyWithdrawalRejectedAdmins(supabase, {
        investorEmail: String(userMetaResult.data?.email ?? "").trim(),
        investorFirstName: String(userMetaResult.data?.first_name ?? ""),
        investorLastName: String(userMetaResult.data?.last_name ?? ""),
        fundName: String(fundMetaResult.data?.name ?? "Fund"),
        requestType: "withdrawal",
        amount: String(updateResult.data.amount ?? "0"),
        shares: updateResult.data.shares == null ? null : String(updateResult.data.shares),
        requestId: String(updateResult.data.id ?? ""),
        rejectionReason: reason,
      });
    }

    const rejectedFundIdNum = Number(updateResult.data.fund_id);
    const rejectedSharePriceHistoryByFund = Number.isFinite(rejectedFundIdNum)
      ? await loadSharePriceHistoryByFundIds(supabase, [rejectedFundIdNum])
      : new Map<number, Array<{ effective_date: string; share_price: string }>>();

    return res.json({
      success: true,
      data: mapAdminFundRequestRow(
        updateResult.data,
        userById,
        investorById,
        fundById,
        rejectedSharePriceHistoryByFund
      ),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to reject fund request",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

// Spec-aligned aliases/endpoints
adminRoutes.get("/api/admin/requests", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const status = String(req.query.status || "pending").trim();
    const requestType = String(req.query.requestType || "").trim();

    let query = supabase
      .from(ADMIN_REQUEST_TABLE_NAME)
      .select("id,user_id,fund_id,request_type,amount,shares,share_price,status,wire_reference,reason,notes,created_at")
      .order("created_at", { ascending: false });

    if (status && status !== "all") query = query.eq("status", status);
    if (requestType) query = query.eq("request_type", requestType);

    const result = await query;
    if (result.error) return res.status(500).json({ success: false, message: "Failed to load requests", error: result.error.message });

    return res.json({ success: true, data: { requests: result.data || [] } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load requests", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.get("/api/admin/funds/:fundId/dividend-estimate", async (req, res) => {
  try {
    const fundId = Number(req.params.fundId);
    const dividendPerShare = parseWholeDividendPerShare(req.query.dividendPerShare);
    const toDate = parseDividendToDate(req.query.toDate);
    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "Valid fundId is required" });
    }
    if (dividendPerShare == null) {
      return res.status(400).json({
        success: false,
        message: "dividendPerShare must be a whole number greater than zero",
      });
    }
    if (toDate == null) {
      return res.status(400).json({ success: false, message: "toDate must be a valid YYYY-MM-DD date" });
    }

    const holders = await loadDividendEligibleHolders(rawPool, fundId, toDate);

    let holderCount = 0;
    let totalShares = 0;
    let totalPayout = 0;
    for (const holder of holders) {
      const shares = holder.eligibleShares;
      if (shares <= 0) continue;
      holderCount += 1;
      totalShares = roundPurchaseShares(totalShares + shares);
      totalPayout += Number((shares * dividendPerShare).toFixed(2));
    }

    return res.json({
      success: true,
      data: {
        fundId: String(fundId),
        toDate,
        dividendPerShare: String(dividendPerShare),
        holderCount,
        totalShares: roundPurchaseShares(totalShares),
        totalPayout: totalPayout.toFixed(2),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    if (message.includes("toDate")) {
      return res.status(400).json({ success: false, message });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to estimate dividend payout",
      error: message,
    });
  }
});

adminRoutes.get("/api/admin/dividends", async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const offset = (page - 1) * limit;

    const fundIdRaw = String(req.query.fundId || "").trim();
    const search = String(req.query.search || "").trim();
    const status = String(req.query.status || "").trim();
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || "").trim();

    const conditions: string[] = [`LOWER(TRIM(ft.type)) = 'dividend'`];
    const params: Array<string | number> = [];

    if (fundIdRaw) {
      const fundId = Number(fundIdRaw);
      if (!Number.isFinite(fundId) || fundId <= 0) {
        return res.status(400).json({ success: false, message: "fundId must be numeric" });
      }
      params.push(fundId);
      conditions.push(`ft.fund_id = $${params.length}`);
    }

    if (status) {
      params.push(status.toLowerCase());
      conditions.push(`LOWER(TRIM(COALESCE(ft.status, ''))) = $${params.length}`);
    }

    if (startDate) {
      params.push(`${startDate}T00:00:00`);
      conditions.push(`ft.created_at >= $${params.length}::timestamptz`);
    }

    if (endDate) {
      params.push(`${endDate}T23:59:59`);
      conditions.push(`ft.created_at <= $${params.length}::timestamptz`);
    }

    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      const searchParam = `$${params.length}`;
      conditions.push(`(
        LOWER(COALESCE(u.email, '')) LIKE ${searchParam}
        OR LOWER(COALESCE(f.name, '')) LIKE ${searchParam}
        OR LOWER(COALESCE(ft.note, '')) LIKE ${searchParam}
        OR LOWER(COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(i.first_name, ''), ' ', COALESCE(i.last_name, ''))), ''),
          NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''),
          ''
        )) LIKE ${searchParam}
      )`);
    }

    const whereSql = conditions.join(" AND ");
    const fromSql = `
      FROM fund_transactions ft
      LEFT JOIN funds f ON f.id = ft.fund_id
      LEFT JOIN users u ON u.id = ft.user_id
      LEFT JOIN investors i ON i.investor_id = COALESCE(u.investor_id, u.id)
      WHERE ${whereSql}
    `;

    const countResult = await rawPool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total ${fromSql}`,
      params
    );
    const total = Number(countResult.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const summaryResult = await rawPool.query<{ total_shares: string; total_amount: string }>(
      `
        SELECT
          COALESCE(SUM(COALESCE(ft.shares, 0)), 0)::text AS total_shares,
          COALESCE(SUM(COALESCE(ft.amount, 0)), 0)::text AS total_amount
        ${fromSql}
      `,
      params
    );
    const filterSummary = {
      totalShares: summaryResult.rows[0]?.total_shares ?? "0",
      totalAmount: summaryResult.rows[0]?.total_amount ?? "0",
    };

    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;
    const dataParams = [...params, limit, offset];

    const result = await rawPool.query<{
      id: number;
      user_id: number;
      fund_id: number;
      amount: string;
      shares: string | null;
      status: string;
      effective_date: string | null;
      note: string | null;
      created_at: string;
      fund_name: string | null;
      investor_name: string | null;
      investor_email: string | null;
    }>(
      `
        SELECT
          ft.id,
          ft.user_id,
          ft.fund_id,
          ft.amount::text,
          ft.shares::text,
          ft.status,
          ft.effective_date,
          ft.note,
          ft.created_at,
          f.name AS fund_name,
          COALESCE(
            NULLIF(TRIM(CONCAT(COALESCE(i.first_name, ''), ' ', COALESCE(i.last_name, ''))), ''),
            NULLIF(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))), ''),
            u.email,
            ''
          ) AS investor_name,
          COALESCE(u.email, '') AS investor_email
        ${fromSql}
        ORDER BY ft.created_at DESC
        LIMIT ${limitParam}
        OFFSET ${offsetParam}
      `,
      dataParams
    );

    const dividends = result.rows.map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      fundId: String(row.fund_id),
      fundName: row.fund_name ?? "",
      investorName: row.investor_name ?? "",
      investorEmail: row.investor_email ?? "",
      amount: row.amount ?? "0",
      shares: row.shares == null ? null : String(row.shares),
      status: row.status ?? "",
      effectiveDate: row.effective_date ?? null,
      note: row.note ?? null,
      createdAt: row.created_at ?? new Date().toISOString(),
    }));

    return res.json({
      success: true,
      data: {
        dividends,
        pagination: { total, page, limit, totalPages },
        filterSummary,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load dividends",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/dividends", async (req, res) => {
  try {
    const fundId = Number(req.body?.fundId);
    const dividendPerShare = parseWholeDividendPerShare(req.body?.dividendPerShare);
    const toDate = parseDividendToDate(req.body?.toDate);
    const effectiveDate = nullableString(req.body?.effectiveDate) ?? new Date().toISOString().slice(0, 10);
    const note =
      nullableString(req.body?.internalNote ?? req.body?.note) ??
      `Dividend distribution at $${dividendPerShare ?? 0} per share`;
    const createdBy = Number(req.body?.createdBy);

    if (!Number.isFinite(fundId) || fundId <= 0) {
      return res.status(400).json({ success: false, message: "fundId is required" });
    }
    if (dividendPerShare == null) {
      return res.status(400).json({
        success: false,
        message: "dividendPerShare must be a whole number greater than zero",
      });
    }
    if (toDate == null) {
      return res.status(400).json({ success: false, message: "toDate must be a valid YYYY-MM-DD date" });
    }

    const fundCheck = await rawPool.query<{ id: number; name: string; share_price: string | null }>(
      `SELECT id, name, share_price FROM funds WHERE id = $1 LIMIT 1`,
      [fundId]
    );
    if (fundCheck.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }

    const fundSharePrice = parseSharePrice(fundCheck.rows[0]?.share_price);
    if (fundSharePrice == null) {
      return res.status(422).json({
        success: false,
        message: "Fund share price is required before applying dividends",
      });
    }

    const historyResult = await rawPool.query<{ effective_date: string; share_price: string }>(
      `
        SELECT effective_date::text, share_price::text
        FROM fund_share_price_history
        WHERE fund_id = $1
        ORDER BY effective_date ASC
      `,
      [fundId]
    );
    const payoutSharePrice = sharePriceAsOf(historyResult.rows, effectiveDate, fundSharePrice);
    if (payoutSharePrice == null) {
      return res.status(422).json({
        success: false,
        message: "Could not resolve share price for dividend reinvestment",
      });
    }

    const holders = await loadDividendEligibleHolders(rawPool, fundId, toDate);

    if (holders.length === 0) {
      return res.status(422).json({
        success: false,
        message: `No investors with shares purchased on or before ${toDate} in this fund`,
      });
    }

    const existingTxResult = await rawPool.query<{
      user_id: number;
      fund_id: number;
      type: string;
      amount: string;
      shares: string | null;
      reinvested_shares: string | null;
      dividend_share_price: string | null;
      effective_date: string | null;
      created_at: string | null;
    }>(
      `
        SELECT
          user_id,
          fund_id,
          type,
          amount::text,
          shares,
          reinvested_shares,
          dividend_share_price,
          effective_date,
          created_at
        FROM fund_transactions
        WHERE fund_id = $1
          AND LOWER(TRIM(COALESCE(status, ''))) = 'completed'
      `,
      [fundId]
    );

    const replayOptions = {
      sharePriceHistory: historyResult.rows,
      fallbackSharePrice: fundSharePrice,
    };
    const txsByUserId = new Map<number, typeof existingTxResult.rows>();
    for (const row of existingTxResult.rows) {
      const userId = Number(row.user_id);
      if (!Number.isFinite(userId)) continue;
      const list = txsByUserId.get(userId) ?? [];
      list.push(row);
      txsByUserId.set(userId, list);
    }

    type PlannedDividendPayout = {
      holder: (typeof holders)[number];
      shares: number;
      amount: number;
      incrementalShares: number;
      leftoverCash: string;
    };
    const plannedPayouts: PlannedDividendPayout[] = [];
    let totalReinvestedShares = 0;
    let totalPayout = 0;

    for (const holder of holders) {
      const shares = holder.eligibleShares;
      if (shares <= 0) continue;

      const amount = Number((shares * dividendPerShare).toFixed(2));
      if (amount <= 0) continue;

      const holderTxs = txsByUserId.get(holder.userId) ?? [];
      const existingPool = computeFundLedgerBalances(holderTxs, replayOptions).dividendsBalance;
      const reinvestment = splitPooledDividendForReinvestment(existingPool, amount, payoutSharePrice);
      const incrementalShares = roundPurchaseShares(reinvestment.incrementalShares);
      if (incrementalShares > 0) {
        totalReinvestedShares = roundPurchaseShares(totalReinvestedShares + incrementalShares);
      }

      plannedPayouts.push({
        holder,
        shares,
        amount,
        incrementalShares,
        leftoverCash: reinvestment.leftoverCash.toFixed(2),
      });
      totalPayout += amount;
    }

    if (plannedPayouts.length === 0) {
      return res.status(422).json({ success: false, message: "No dividend payouts could be calculated" });
    }

    if (totalReinvestedShares > 0) {
      const availability = await loadFundShareAvailability(getReactiveClient() as any, fundId);
      if (availability != null) {
        const capacityError = checkSharePurchaseCapacity(availability, totalReinvestedShares);
        if (capacityError != null) {
          return res.status(422).json({ success: false, message: capacityError });
        }
      }
    }

    const client = await rawPool.connect();
    const payouts: Array<{
      userId: number;
      shares: number;
      amount: string;
      reinvestedShares: number;
      leftoverCash: string;
    }> = [];

    try {
      await client.query("BEGIN");

      for (const planned of plannedPayouts) {
        const { holder, shares, amount, incrementalShares, leftoverCash } = planned;
        const nextValue = Number((holder.currentValue + amount).toFixed(2));

        await client.query(
          `
            UPDATE allocations
            SET
              current_value = $1,
              units = COALESCE(units, 0) + $2,
              updated_at = NOW()
            WHERE id = $3
          `,
          [nextValue.toFixed(2), formatSharesForStorage(incrementalShares), holder.allocationId]
        );

        await client.query(
          `
            INSERT INTO fund_transactions (
              user_id,
              fund_id,
              type,
              amount,
              shares,
              reinvested_shares,
              dividend_share_price,
              status,
              note,
              created_by,
              effective_date
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          `,
          [
            holder.userId,
            fundId,
            "Dividend",
            amount.toFixed(2),
            formatSharesForStorage(shares),
            incrementalShares > 0 ? formatSharesForStorage(incrementalShares) : null,
            payoutSharePrice.toFixed(4),
            "Completed",
            note,
            Number.isFinite(createdBy) ? createdBy : null,
            effectiveDate,
          ]
        );

        payouts.push({
          userId: holder.userId,
          shares,
          amount: amount.toFixed(2),
          reinvestedShares: incrementalShares,
          leftoverCash,
        });
      }

      await client.query("COMMIT");

      return res.status(201).json({
        success: true,
        message: `Dividend applied to ${payouts.length} investor${payouts.length === 1 ? "" : "s"}`,
        data: {
          fundId: String(fundId),
          fundName: String(fundCheck.rows[0]?.name ?? ""),
          dividendPerShare: String(dividendPerShare),
          investorsCredited: payouts.length,
          totalPayout: totalPayout.toFixed(2),
          payouts,
        },
      });
    } catch (dbError) {
      await client.query("ROLLBACK");
      return res.status(500).json({
        success: false,
        message: "Failed to apply dividend",
        error: dbError instanceof Error ? dbError.message : "Unexpected error",
      });
    } finally {
      client.release();
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to apply dividend",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

adminRoutes.post("/api/admin/balances", async (req, res) => {
  try {
    const userId = Number(req.body?.userId);
    const fundId = Number(req.body?.fundId);
    const typeInput = req.body?.transactionType ?? req.body?.type ?? "adjustment";
    const typeRaw = String(typeInput).trim();
    const typeLower = typeRaw.toLowerCase();
    const isSharePurchase = typeLower === "purchase_shares" || typeLower === "purchase shares";
    const typeMap: Record<string, string> = {
      deposit: "Deposit",
      withdrawal: "Withdrawal",
      gain: "Gain",
      loss: "Loss",
      fee: "Fee",
      adjustment: "Adjustment",
      dividend: "Dividend",
      purchase_shares: "Deposit",
      "purchase shares": "Deposit",
    };
    const type = typeMap[typeLower] ?? typeRaw;
    const note = nullableString(req.body?.internalNote ?? req.body?.note);
    const createdBy = Number(req.body?.createdBy || userId);
    const effectiveDate = nullableString(req.body?.effectiveDate) ?? new Date().toISOString().slice(0, 10);
    const notifyInvestor = req.body?.notifyInvestor === true;

    const fundMetaResult = await rawPool.query(
      `SELECT id, name, share_price, total_shares FROM funds WHERE id = $1 LIMIT 1`,
      [fundId]
    );
    if (fundMetaResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Fund not found" });
    }
    const fundName = String(fundMetaResult.rows[0]?.name ?? "");
    const sharePrice = parseSharePrice(fundMetaResult.rows[0]?.share_price);
    const resolved = isSharePurchase
      ? resolveSharePurchaseInput(req.body, sharePrice)
      : resolveBalanceAdjustmentAmount(req.body);
    if (resolved.error != null) {
      return res.status(400).json({ success: false, message: resolved.error });
    }
    const amount = resolved.amount;

    if (!Number.isFinite(userId) || !Number.isFinite(fundId) || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "userId, fundId, and amount are required" });
    }

    const positiveTypes = new Set(["deposit", "gain", "adjustment", "purchase_shares", "purchase shares"]);
    const negativeTypes = new Set(["withdrawal", "loss", "fee"]);
    const gainLossFeeTypes = new Set(["gain", "loss", "fee"]);
    const signedDelta = positiveTypes.has(typeLower) ? amount : negativeTypes.has(typeLower) ? -amount : amount;

    const isSharePricedGainLossFee = gainLossFeeTypes.has(typeLower) && sharePrice != null;
    let payoutSharePrice: number | null = null;
    if (isSharePricedGainLossFee) {
      const historyResult = await rawPool.query<{ effective_date: string; share_price: string }>(
        `
          SELECT effective_date::text, share_price::text
          FROM fund_share_price_history
          WHERE fund_id = $1
          ORDER BY effective_date ASC
        `,
        [fundId]
      );
      payoutSharePrice = sharePriceAsOf(historyResult.rows, effectiveDate, sharePrice);
      if (payoutSharePrice == null) {
        return res.status(422).json({
          success: false,
          message: "Could not resolve share price for gain, loss, or fee",
        });
      }
    }

    const client = await rawPool.connect();
    try {
      await client.query("BEGIN");

      const allocationResult = await client.query(
        `
          SELECT id, current_value, units
          FROM allocations
          WHERE user_id = $1 AND fund_id = $2
          ORDER BY created_at DESC, id DESC
          LIMIT 1
          FOR UPDATE
        `,
        [userId, fundId]
      );

      const existingAllocation = allocationResult.rows[0] ?? null;
      const allocationState = {
        currentValue: Number(existingAllocation?.current_value ?? 0),
        units: Number(existingAllocation?.units ?? 0),
      };
      const signedShareDelta =
        resolved.shares != null
          ? signedDelta >= 0
            ? resolved.shares
            : -resolved.shares
          : null;

      let nextAllocation:
        | ReturnType<typeof applyGainLossAllocationDelta>
        | ReturnType<typeof applyAllocationDelta>
        | ReturnType<typeof applySharePricedGain>
        | ReturnType<typeof applySharePricedLossFee>;
      let reinvestedSharesForCap = 0;
      let sharesAtTransaction: number | null = null;
      let ledgerAmountForTx = amount;

      if (isSharePricedGainLossFee && payoutSharePrice != null) {
        sharesAtTransaction = roundPurchaseShares(allocationState.units);
        if (typeLower === "gain") {
          const gainResult = applySharePricedGain(allocationState, amount, payoutSharePrice);
          if (gainResult.reinvestedShares > 0) {
            const availability = await loadFundShareAvailability(getReactiveClient() as any, fundId);
            if (availability != null) {
              const capacityError = checkSharePurchaseCapacity(availability, gainResult.reinvestedShares);
              if (capacityError != null) {
                await client.query("ROLLBACK");
                return res.status(422).json({ success: false, message: capacityError });
              }
            }
          }
          nextAllocation = gainResult;
          reinvestedSharesForCap = gainResult.reinvestedShares;
          ledgerAmountForTx = gainResult.ledgerAmount;
        } else {
          const lossFeeResult = applySharePricedLossFee(allocationState, amount, payoutSharePrice);
          if (lossFeeResult.error != null) {
            await client.query("ROLLBACK");
            return res.status(422).json({ success: false, message: lossFeeResult.error });
          }
          nextAllocation = lossFeeResult;
          reinvestedSharesForCap = lossFeeResult.reinvestedShares;
          ledgerAmountForTx = lossFeeResult.ledgerAmount;
        }
      } else if (gainLossFeeTypes.has(typeLower)) {
        nextAllocation = applyGainLossAllocationDelta(allocationState, signedDelta, sharePrice);
      } else {
        nextAllocation = applyAllocationDelta(
          allocationState,
          signedDelta,
          sharePrice,
          signedShareDelta
        );
      }

      if (nextAllocation.currentValue < 0 || nextAllocation.units < -1e-9) {
        await client.query("ROLLBACK");
        return res.status(422).json({ success: false, message: "Balance update would result in a negative share position" });
      }

      if (
        isSharePurchase &&
        signedDelta > 0 &&
        resolved.shares != null &&
        Number.isFinite(resolved.shares) &&
        resolved.shares > 0
      ) {
        const availability = await loadFundShareAvailability(getReactiveClient() as any, fundId);
        if (availability != null) {
          const capacityError = checkSharePurchaseCapacity(availability, resolved.shares);
          if (capacityError != null) {
            await client.query("ROLLBACK");
            return res.status(422).json({ success: false, message: capacityError });
          }
        }
      }

      if (existingAllocation?.id != null) {
        await client.query(
          `
            UPDATE allocations
            SET current_value = $1, units = $2, updated_at = NOW()
            WHERE id = $3
          `,
          [nextAllocation.currentValue.toFixed(2), formatSharesForStorage(nextAllocation.units), Number(existingAllocation.id)]
        );
      } else {
        await client.query(
          `
            INSERT INTO allocations (user_id, fund_id, current_value, units)
            VALUES ($1, $2, $3, $4)
          `,
          [userId, fundId, nextAllocation.currentValue.toFixed(2), formatSharesForStorage(nextAllocation.units)]
        );
      }

      const txSharesColumn =
        isSharePricedGainLossFee && sharesAtTransaction != null
          ? formatSharesForStorage(sharesAtTransaction)
          : nextAllocation.sharesDelta == null
            ? null
            : formatSharesForStorage(Math.abs(nextAllocation.sharesDelta));
      const txReinvestedShares =
        isSharePricedGainLossFee && reinvestedSharesForCap > 0
          ? formatSharesForStorage(reinvestedSharesForCap)
          : null;
      const txSharePrice =
        isSharePricedGainLossFee && payoutSharePrice != null ? payoutSharePrice.toFixed(4) : null;

      const txInsert = await client.query(
        isSharePricedGainLossFee
          ? `
              INSERT INTO fund_transactions (
                user_id,
                fund_id,
                type,
                amount,
                shares,
                reinvested_shares,
                dividend_share_price,
                status,
                note,
                created_by,
                effective_date
              )
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
              RETURNING *
            `
          : `
              INSERT INTO fund_transactions (user_id, fund_id, type, amount, shares, status, note, created_by, effective_date)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
              RETURNING *
            `,
        isSharePricedGainLossFee
          ? [
              userId,
              fundId,
              type,
              ledgerAmountForTx.toFixed(2),
              txSharesColumn,
              txReinvestedShares,
              txSharePrice,
              "Completed",
              note,
              Number.isFinite(createdBy) ? createdBy : null,
              effectiveDate,
            ]
          : [
              userId,
              fundId,
              type,
              amount.toFixed(2),
              txSharesColumn,
              "Completed",
              note,
              Number.isFinite(createdBy) ? createdBy : null,
              effectiveDate,
            ]
      );

      await client.query("COMMIT");

      if (
        notifyInvestor &&
        gainLossFeeTypes.has(typeLower) &&
        (typeLower === "gain" || typeLower === "loss" || typeLower === "fee")
      ) {
        notifyBalanceAdjustmentEmail(getReactiveClient() as any, {
          userId,
          fundName,
          transactionType: typeLower,
          amount: ledgerAmountForTx.toFixed(2),
          reinvestedShares: txReinvestedShares,
          sharePrice: txSharePrice,
          effectiveDate,
          internalNote: note,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Balance updated.",
        data: txInsert.rows[0] ?? null,
      });
    } catch (dbError) {
      await client.query("ROLLBACK");
      return res.status(500).json({
        success: false,
        message: "Failed to create balance update",
        error: dbError instanceof Error ? dbError.message : "Unexpected error",
      });
    } finally {
      client.release();
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to create balance update", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.get("/api/admin/balances/:userId", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const userId = Number(req.params.userId);
    const fundIdRaw = String(req.query.fundId || "").trim();
    const limitRaw = Number(req.query.limit || 50);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;

    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ success: false, message: "Valid userId is required" });
    }

    let query = supabase
      .from("fund_transactions")
      .select("id,user_id,fund_id,type,amount,status,effective_date,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (fundIdRaw) {
      const fundId = Number(fundIdRaw);
      if (!Number.isFinite(fundId)) {
        return res.status(400).json({ success: false, message: "fundId must be numeric" });
      }
      query = query.eq("fund_id", fundId);
    }

    const txResult = await query;
    if (txResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load balance history", error: txResult.error.message });
    }

    const rows = txResult.data || [];
    const fundIds = [...new Set(rows.map((r: any) => Number(r.fund_id)).filter((id: number) => Number.isFinite(id)))];
    const fundsResult =
      fundIds.length > 0
        ? await supabase.from("funds").select("id,name").in("id", fundIds)
        : { data: [], error: null };
    if (fundsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load balance history", error: fundsResult.error.message });
    }
    const fundById = new Map<number, string>((fundsResult.data || []).map((f: any) => [Number(f.id), String(f.name || "")]));

    const history = rows.map((row: any) => ({
      id: String(row.id ?? ""),
      userId: Number(row.user_id ?? 0),
      fundId: String(row.fund_id ?? ""),
      type: String(row.type ?? ""),
      amount: String(row.amount ?? "0"),
      status: String(row.status ?? "Completed"),
      effectiveDate: String(row.effective_date ?? ""),
      createdAt: String(row.created_at ?? new Date().toISOString()),
      fundName: fundById.get(Number(row.fund_id)) ?? "",
    }));

    return res.json({ success: true, data: history });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load balance history", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.post("/api/admin/performance", async (req, res) => {
  return res.status(410).json({
    success: false,
    message: "Legacy endpoint disabled. Use /api/admin/funds/:id/performance to ensure investor allocations are updated.",
  });
});

adminRoutes.get("/api/admin/performance", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const rows = await supabase.from("fund_performance").select("*").order("date", { ascending: false });
    if (rows.error) return res.status(500).json({ success: false, message: "Failed to load performance", error: rows.error.message });
    return res.json({ success: true, data: { performance: rows.data || [] } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load performance", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.get("/api/admin/documents", async (_req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const docs = await supabase.from("document_signatures").select("*").order("created_at", { ascending: false });
    if (docs.error) return res.status(500).json({ success: false, message: "Failed to load documents", error: docs.error.message });
    return res.json({ success: true, data: { documents: docs.data || [] } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load documents", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.post("/api/admin/documents", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const name = nullableString(req.body?.name);
    const fileUrl = nullableString(req.body?.fileUrl);
    if (!name || !fileUrl) return res.status(400).json({ success: false, message: "name and fileUrl are required" });

    const requiresSignature = Boolean(req.body?.requiresSignature ?? false);
    const fundIdRaw = req.body?.fundId;
    const fundId = fundIdRaw == null || String(fundIdRaw).trim() === "" ? null : Number(fundIdRaw);
    const uploadedByRaw = req.body?.uploadedBy;
    const uploadedBy = uploadedByRaw == null || String(uploadedByRaw).trim() === "" ? null : Number(uploadedByRaw);

    const created = await supabase
      .from("document_signatures")
      .insert([
        {
          user_id: null,
          name,
          file_url: fileUrl,
          category: nullableString(req.body?.category) ?? "Other",
          requires_signature: requiresSignature,
          fund_id: Number.isFinite(fundId) ? fundId : null,
          uploaded_by: Number.isFinite(uploadedBy) ? uploadedBy : null,
          status: requiresSignature ? "document.sent" : "document.completed",
        },
      ])
      .select("*")
      .limit(1)
      .maybeSingle();
    if (created.error || !created.data) return res.status(500).json({ success: false, message: "Failed to create document", error: created.error?.message || "Insert failed" });

    return res.status(201).json({ success: true, data: created.data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to create document", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.get("/api/admin/transactions", async (req, res) => {
  const FUND_TX_ID_OFFSET = 1_000_000_000;
  try {
    const supabase = getReactiveClient() as any;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const typeFilter = String(req.query.type || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim().toLowerCase();
    const startDateFilter = normalizeDateOnlyInput(req.query.startDate);
    const endDateFilter = normalizeDateOnlyInput(req.query.endDate);
    const fundIdRaw = String(req.query.fundId || "").trim();
    const fundIdFilter = fundIdRaw && fundIdRaw.toLowerCase() !== "all" ? Number(fundIdRaw) : null;
    const from = (page - 1) * limit;
    const to = from + limit;

    // Both queries are date-filtered in memory against the effective date below, so
    // there is no created_at pre-filter here: it would drop backdated rows that fall
    // inside the selected range.
    let accountQuery = supabase.from("transactions").select("*").order("created_at", { ascending: false });
    if (fundIdFilter != null && Number.isFinite(fundIdFilter)) {
      accountQuery = accountQuery.eq("fund_id", fundIdFilter);
    }

    let fundTxQuery = supabase
      .from("fund_transactions")
      .select("id,user_id,fund_id,type,amount,shares,status,note,effective_date,created_at")
      .order("created_at", { ascending: false });
    if (fundIdFilter != null && Number.isFinite(fundIdFilter)) {
      fundTxQuery = fundTxQuery.eq("fund_id", fundIdFilter);
    }

    const [txResult, fundTxResult] = await Promise.all([accountQuery, fundTxQuery]);
    if (txResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: txResult.error.message });
    }
    if (fundTxResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: fundTxResult.error.message });
    }

    const txRows = txResult.data || [];
    const fundTxRows = fundTxResult.data || [];

    const fundIdList = fundTxRows
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const txFundIds = txRows
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const fundIds = [...new Set<number>([...fundIdList, ...txFundIds])];

    const fundsResult =
      fundIds.length > 0
        ? await supabase.from("funds").select("id,name,type,share_price").in("id", fundIds)
        : { data: [], error: null };
    if (fundsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: fundsResult.error.message });
    }
    const fundMetaById = loadFundMetaById(fundsResult.data || []);

    const cashflowRequestsResult = await supabase
      .from("fund_cashflow_requests")
      .select("user_id,fund_id,amount,shares,share_price,status,created_at,updated_at")
      .in("status", ["approved", "Approved"]);
    if (cashflowRequestsResult.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to load transactions",
        error: cashflowRequestsResult.error.message,
      });
    }
    const requestFundIds = (cashflowRequestsResult.data || [])
      .map((row: { fund_id?: unknown }) => Number(row.fund_id))
      .filter((id: number): id is number => Number.isFinite(id) && id > 0);
    const allFundIds = [...new Set<number>([...fundIds, ...requestFundIds])];
    const sharePriceHistoryByFund = await loadSharePriceHistoryByFundIds(supabase, allFundIds);
    const requestShareLookups = buildRequestSharesLookups(
      cashflowRequestsResult.data || [],
      sharePriceHistoryByFund
    );

    const userIdList = [
      ...new Set(
        [...txRows, ...fundTxRows]
          .map((row: { user_id?: unknown }) => Number(row.user_id))
          .filter((id: number): id is number => Number.isFinite(id) && id > 0)
      ),
    ];

    const usersResult =
      userIdList.length > 0
        ? await supabase.from("users").select("id,investor_id,first_name,last_name").in("id", userIdList)
        : { data: [], error: null };
    if (usersResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: usersResult.error.message });
    }
    const userById = new Map<number, any>((usersResult.data || []).map((u: any) => [Number(u.id), u]));

    const investorIds = [
      ...new Set(
        (usersResult.data || [])
          .map((u: { investor_id?: unknown; id?: unknown }) => Number(u.investor_id ?? u.id))
          .filter((id: number): id is number => Number.isFinite(id) && id > 0)
      ),
    ];

    const accountsResult =
      investorIds.length > 0
        ? await supabase.from("accounts").select("account_id,account_number,balance,investor_id").in("investor_id", investorIds)
        : { data: [], error: null };
    if (accountsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: accountsResult.error.message });
    }
    const accountsByInvestorId = new Map<number, any>((accountsResult.data || []).map((a: any) => [Number(a.investor_id), a]));

    const investorsResult =
      investorIds.length > 0
        ? await supabase.from("investors").select("investor_id,first_name,last_name").in("investor_id", investorIds)
        : { data: [], error: null };
    if (investorsResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load transactions", error: investorsResult.error.message });
    }
    const investorsById = new Map<number, any>((investorsResult.data || []).map((i: any) => [Number(i.investor_id), i]));

    const fundRowsForDedupe = fundTxRows.map((row: any) => ({
      fundId: Number(row.fund_id ?? 0),
      amount: String(row.amount ?? "0"),
      note: row.note ?? null,
      effectiveDate: row.effective_date ?? row.created_at ?? null,
      createdAt: row.created_at ?? null,
    }));

    type AdminLedgerRow = {
      transactionId: number;
      accountId: number;
      transactionType: string;
      amount: string;
      balanceAfter: string;
      poolBalanceAfter: string;
      note: string | null;
      referenceNumber: string | null;
      createdAt: string;
      status: string;
      accountNumber: string;
      investorFirstName: string;
      investorLastName: string;
      fundId: number | null;
      fundName: string | null;
      shares: string | null;
      currentSharePrice: string | null;
      purchasedSharePrice: string | null;
    };

    const accountMapped = txRows.map((row: any) => {
      const userId = Number(row.user_id);
      const fundIdNum = Number(row.fund_id ?? 0);
      const platformUser = userById.get(userId);
      const investorId = Number(platformUser?.investor_id ?? userId);
      const account = accountsByInvestorId.get(investorId);
      const investor = investorsById.get(investorId);
      const fundMeta = Number.isFinite(fundIdNum) ? fundMetaById.get(fundIdNum) : undefined;
      const amount = String(row.amount ?? "0");
      const dateIso = txDateIso(row);
      const shareFields =
        Number.isFinite(fundIdNum) && fundIdNum > 0
          ? resolveAndAttachShareFields(row.type, row.note, amount, fundMeta, null, {
              fundIdNum,
              dateIso,
              lookups: requestShareLookups,
              historyRows: sharePriceHistoryByFund.get(fundIdNum) ?? [],
              userId,
            })
          : attachShareFields(row.type, row.note, amount, fundMeta, null);

      return {
        transactionId: Number(row.id),
        accountId: Number(account?.account_id ?? userId),
        transactionType: normalizeLedgerType(row.type),
        amount,
        balanceAfter: String(account?.balance ?? "0"),
        poolBalanceAfter: String(account?.balance ?? "0"),
        note: row.note ?? null,
        referenceNumber: null,
        createdAt: String(row.created_at ?? new Date().toISOString()),
        status: String(row.status ?? "completed"),
        accountNumber: account?.account_number ?? "",
        investorFirstName: investor?.first_name ?? platformUser?.first_name ?? "",
        investorLastName: investor?.last_name ?? platformUser?.last_name ?? "",
        fundId: Number.isFinite(fundIdNum) && fundIdNum > 0 ? fundIdNum : null,
        fundName: fundMeta?.fundName ?? null,
        ...shareFields,
      };
    });

    const dedupedAccountRows = dedupeApprovedFundRequestAccountRows(
      accountMapped.map((row: AdminLedgerRow) => ({
        ...row,
        fundId: row.fundId ?? 0,
        effectiveDate: row.createdAt,
      })),
      fundRowsForDedupe
    );

    const fundMapped = fundTxRows.map((row: any) => {
      const userId = Number(row.user_id);
      const fundIdNum = Number(row.fund_id ?? 0);
      const platformUser = userById.get(userId);
      const investorId = Number(platformUser?.investor_id ?? userId);
      const account = accountsByInvestorId.get(investorId);
      const investor = investorsById.get(investorId);
      const fundMeta = fundMetaById.get(fundIdNum);
      const amount = String(row.amount ?? "0");
      const dateIso = txDateIso(row);
      const shareFields =
        Number.isFinite(fundIdNum) && fundIdNum > 0
          ? resolveAndAttachShareFields(row.type, row.note, amount, fundMeta, row.shares, {
              fundIdNum,
              dateIso,
              lookups: requestShareLookups,
              historyRows: sharePriceHistoryByFund.get(fundIdNum) ?? [],
              userId,
            })
          : attachShareFields(row.type, row.note, amount, fundMeta, row.shares);

      return {
        transactionId: FUND_TX_ID_OFFSET + Number(row.id ?? 0),
        accountId: Number(account?.account_id ?? userId),
        transactionType: normalizeLedgerType(row.type),
        amount,
        balanceAfter: String(account?.balance ?? "0"),
        poolBalanceAfter: String(account?.balance ?? "0"),
        note: row.note ?? null,
        referenceNumber: null,
        createdAt: String(row.effective_date ?? row.created_at ?? new Date().toISOString()),
        status: String(row.status ?? "completed"),
        accountNumber: account?.account_number ?? "",
        investorFirstName: investor?.first_name ?? platformUser?.first_name ?? "",
        investorLastName: investor?.last_name ?? platformUser?.last_name ?? "",
        fundId: Number.isFinite(fundIdNum) ? fundIdNum : null,
        fundName: fundMeta?.fundName ?? null,
        ...shareFields,
      };
    });

    let merged: AdminLedgerRow[] = [...dedupedAccountRows, ...fundMapped];
    merged.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    if (typeFilter) {
      merged = merged.filter((row) => row.transactionType === typeFilter);
    }

    if (fundIdFilter != null && Number.isFinite(fundIdFilter)) {
      merged = merged.filter((row) => Number(row.fundId) === fundIdFilter);
    }

    // `row.createdAt` carries the effective date and can be a stringified JS Date,
    // so it must be normalized before comparing against the YYYY-MM-DD bounds.
    if (startDateFilter != null) {
      merged = merged.filter((row) => {
        const rowDate = formatDateOnlyForApi(row.createdAt);
        return rowDate !== "" && rowDate >= startDateFilter;
      });
    }
    if (endDateFilter != null) {
      merged = merged.filter((row) => {
        const rowDate = formatDateOnlyForApi(row.createdAt);
        return rowDate !== "" && rowDate <= endDateFilter;
      });
    }

    if (search) {
      merged = merged.filter((row) =>
        `${row.investorFirstName} ${row.investorLastName} ${row.accountNumber} ${row.fundName ?? ""} ${row.note ?? ""}`
          .toLowerCase()
          .includes(search)
      );
    }

    const total = merged.length;
    const pageRows = merged.slice(from, to);

    return res.json({
      success: true,
      data: {
        transactions: pageRows,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to load transactions", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.post("/api/admin/accounts/:accountId/transactions", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const accountId = Number(req.params.accountId);
    const transactionTypeRaw = String(req.body?.transactionType ?? "").trim().toLowerCase();
    const transactionType = normalizeAdminTransactionType(transactionTypeRaw);
    const amount = Number(req.body?.amount);
    const note = nullableString(req.body?.note ?? req.body?.description);

    if (!Number.isInteger(accountId) || accountId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid account ID" });
    }
    if (!transactionType) {
      return res.status(422).json({
        success: false,
        message: "Invalid transaction type. Must be one of: investment, deposit, withdrawal, interest, fee",
      });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(422).json({ success: false, message: "Amount must be greater than zero" });
    }

    const accountResult = await supabase
      .from("accounts")
      .select("account_id,investor_id,account_number,balance,available_balance,available_for_loan,status")
      .eq("account_id", accountId)
      .limit(1)
      .maybeSingle();
    if (accountResult.error) {
      return res.status(500).json({ success: false, message: "Failed to verify account", error: accountResult.error.message });
    }
    if (!accountResult.data?.account_id) {
      return res.status(404).json({ success: false, message: `Account with ID ${accountId} not found` });
    }

    const accountStatus = String(accountResult.data.status ?? "").toLowerCase();
    if (accountStatus === "closed") {
      return res.status(422).json({ success: false, message: "Cannot create transaction on a closed account" });
    }
    if (accountStatus === "frozen" && transactionType !== "interest") {
      return res.status(422).json({ success: false, message: "Cannot create transaction on a frozen account" });
    }

    const currentBalance = Number(accountResult.data.balance ?? 0);
    const currentAvailable = Number(accountResult.data.available_balance ?? currentBalance);
    if (ADMIN_TX_OUTFLOW_TYPES.has(transactionType) && amount > currentAvailable) {
      return res.status(422).json({ success: false, message: "Insufficient available balance for this transaction" });
    }

    const signedAmount = ADMIN_TX_OUTFLOW_TYPES.has(transactionType) ? -amount : amount;
    const balanceAfter = currentBalance + signedAmount;
    const availableAfter = currentAvailable + signedAmount;

    const txInsert = await supabase
      .from("transactions")
      .insert([
        {
          user_id: Number(accountResult.data.investor_id),
          fund_id: accountId,
          type: transactionType,
          amount: amount.toFixed(2),
          note,
          status: "completed",
        },
      ])
      .select("*")
      .limit(1)
      .maybeSingle();

    if (txInsert.error || !txInsert.data) {
      return res.status(500).json({ success: false, message: "Failed to create transaction", error: txInsert.error?.message || "Insert failed" });
    }

    const accountUpdate = await supabase
      .from("accounts")
      .update({
        balance: balanceAfter.toFixed(2),
        available_balance: availableAfter.toFixed(2),
        available_for_loan: availableAfter.toFixed(2),
        updated_at: new Date().toISOString(),
      })
      .eq("account_id", accountId);
    if (accountUpdate.error) {
      return res.status(500).json({ success: false, message: "Transaction created but failed to update account balance", error: accountUpdate.error.message });
    }

    return res.status(201).json({
      success: true,
      message: `${transactionTypeRaw === "investment" ? "Investment" : transactionType.charAt(0).toUpperCase() + transactionType.slice(1)} recorded successfully`,
      data: {
        transactionId: Number(txInsert.data.id),
        accountId,
        transactionType: String(txInsert.data.type),
        amount: String(txInsert.data.amount ?? amount.toFixed(2)),
        balanceBefore: currentBalance.toFixed(2),
        balanceAfter: balanceAfter.toFixed(2),
        note: txInsert.data.note ?? null,
        createdAt: String(txInsert.data.created_at ?? new Date().toISOString()),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Failed to create transaction", error: error instanceof Error ? error.message : "Unexpected error" });
  }
});

adminRoutes.post("/api/admin/sql-query/run", async (req, res) => {
  try {
    const query = String(req.body?.query || "").trim();
    if (query === "") {
      return res.status(400).json({ success: false, message: "Query is required" });
    }

    const startedAt = Date.now();
    const result = await rawPool.query(query);
    const elapsedMs = Date.now() - startedAt;

    return res.json({
      success: true,
      data: {
        command: result.command,
        rowCount: result.rowCount ?? 0,
        rows: result.rows ?? [],
        fields: (result.fields || []).map((f) => f.name),
        elapsedMs,
      },
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: "Query execution failed",
      error: error instanceof Error ? error.message : "Unexpected query error",
    });
  }
});

adminRoutes.post("/api/sql-query/run", async (req, res) => {
  try {
    const query = String(req.body?.query || "").trim();
    if (query === "") {
      return res.status(400).json({ success: false, message: "Query is required" });
    }

    const startedAt = Date.now();
    const result = await rawPool.query(query);
    const elapsedMs = Date.now() - startedAt;

    return res.json({
      success: true,
      data: {
        command: result.command,
        rowCount: result.rowCount ?? 0,
        rows: result.rows ?? [],
        fields: (result.fields || []).map((f) => f.name),
        elapsedMs,
      },
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: "Query execution failed",
      error: error instanceof Error ? error.message : "Unexpected query error",
    });
  }
});

adminRoutes.patch("/api/super-admin/users/:id/role", async (req, res) => {
  try {
    const supabase = getReactiveClient() as any;
    const id = String(req.params.id || "").trim();
	const payload = req.body;
    const role = String(payload?.role || "investor").trim();
	
    if (!id) return res.status(400).json({ success: false, message: "Request id is required" });	
    if (!role) return res.status(400).json({ success: false, message: "Request role is required" });	
	
	await supabase.from("users").update({ role: role }).eq("id", id);
	
	return res.status(201).json({ success: true, message: "User role successfully updated" });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: "Query execution failed",
      error: error instanceof Error ? error.message : "Unexpected query error",
    });
  }	
});

attachSuperAdminObservabilityRoutes(adminRoutes, rawPool);