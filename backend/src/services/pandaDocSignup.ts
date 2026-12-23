/**
 * PandaDoc signup / registration document API helpers.
 * Used by auth registration and investor documents routes.
 */

export type PandaDocCreateResponse = {
  id: string;
  status: string;
};

type PandaDocStatusResponse = {
  status?: string;
};

export type PandaDocSignupConfig = {
  apiKey: string;
  templateId: string;
  signerRole: string;
  baseUrl: string;
};

export type PandaDocTemplateConfig = PandaDocSignupConfig;

const PANDADOC_SEND_POLL_ATTEMPTS = 8;
const PANDADOC_SEND_POLL_DELAY_MS = 1000;
const PANDADOC_SEND_RETRY_ATTEMPTS = 6;
const PANDADOC_SEND_RETRY_DELAY_MS = 2000;
/** Sandbox soft limit — keep short for UX; 429 retries still back off. */
const PANDADOC_SANDBOX_MIN_REQUEST_SPACING_MS = 2000;
const PANDADOC_DEFAULT_MIN_REQUEST_SPACING_MS = 250;
const PANDADOC_THROTTLE_RETRY_ATTEMPTS = 5;
/** Interactive signing/session calls should not wait on the sandbox serial queue. */
const PANDADOC_INTERACTIVE_MIN_SPACING_MS = 250;

let lastPandaDocRequestFinishedAt = 0;
let pandaDocRequestChain: Promise<unknown> = Promise.resolve();

function mustEnv(name: string): string {
  const value = process.env[name]?.trim().replace(/^["']|["']$/g, "");
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

/** Optional env value with the same trim/quote normalization as mustEnv. */
function optionalEnv(name: string): string | null {
  const value = process.env[name]?.trim().replace(/^["']|["']$/g, "");
  return value != null && value !== "" ? value : null;
}

/** API key + base URL for PandaDoc HTTP calls (sessions, webhooks, etc.). */
export function getPandaDocConnection(): { apiKey: string; baseUrl: string } {
  return {
    apiKey: mustEnv("PANDADOC_API_KEY"),
    baseUrl: process.env.PANDADOC_API_BASE_URL?.trim() || "https://api.pandadoc.com",
  };
}

export function getPandaDocSignupConfig(): PandaDocSignupConfig {
  const { apiKey, baseUrl } = getPandaDocConnection();
  return {
    apiKey,
    baseUrl,
    templateId: mustEnv("PANDADOC_SIGNUP_TEMPLATE_ID"),
    signerRole: process.env.PANDADOC_SIGNER_ROLE?.trim() || "Client",
  };
}

export function getPandaDocFundConfig(): PandaDocTemplateConfig {
  const { apiKey, baseUrl } = getPandaDocConnection();
  return {
    apiKey,
    baseUrl,
    templateId: mustEnv("PANDADOC_FUND_TEMPLATE_ID"),
    signerRole: process.env.PANDADOC_SIGNER_ROLE?.trim() || "Client",
  };
}

/**
 * Optional second purchase-shares agreement (step 2). Returns null when unset
 * so purchase requests still succeed with only the primary fund template.
 */
export function getPandaDocFundSecondConfig(): PandaDocTemplateConfig | null {
  const templateId = optionalEnv("PANDADOC_FUND_SECOND_TEMPLATE_ID");
  if (templateId == null) {
    return null;
  }
  const { apiKey, baseUrl } = getPandaDocConnection();
  return {
    apiKey,
    baseUrl,
    templateId,
    signerRole: process.env.PANDADOC_SIGNER_ROLE?.trim() || "Client",
  };
}

/** Stable client id for the portal-wide shared investor PandaDoc (not a DB row). */
export const SHARED_INVESTOR_DOCUMENT_CLIENT_ID = "shared-investor";

/** Category used so /documents can place this under "Investor Documents". */
export const SHARED_INVESTOR_DOCUMENT_CATEGORY = "Investor Document";

/** Optional completed PandaDoc available for every authenticated investor to download. */
export function getPandaDocInvestorDocumentId(): string | null {
  return optionalEnv("PANDADOC_INVESTOR_DOCUMENT_ID");
}

export function isSharedInvestorDocumentClientId(documentId: unknown): boolean {
  return String(documentId ?? "").trim() === SHARED_INVESTOR_DOCUMENT_CLIENT_ID;
}

type SharedInvestorDocumentNameCache = { name: string; fetchedAt: number };
let sharedInvestorDocumentNameCache: SharedInvestorDocumentNameCache | null = null;
const SHARED_INVESTOR_DOCUMENT_NAME_CACHE_MS = 10 * 60 * 1000;

/**
 * Virtual document entry for GET /documents — downloadable by all users when
 * PANDADOC_INVESTOR_DOCUMENT_ID is configured.
 */
export async function getSharedInvestorDocumentForPortal(): Promise<{
  id: string;
  fundId: null;
  name: string;
  category: string;
  fileUrl: string;
  requiresSignature: boolean;
  status: string;
  signingUrl: null;
  downloadUrl: string;
  dateSent: string | null;
  dateCompleted: string | null;
  expirationDate: null;
  createdAt: string;
  updatedAt: string;
  recipients: [];
} | null> {
  const pandadocDocumentId = getPandaDocInvestorDocumentId();
  if (pandadocDocumentId == null) {
    return null;
  }

  let name = sharedInvestorDocumentNameCache?.name ?? "Investor Document";
  const cacheFresh =
    sharedInvestorDocumentNameCache != null &&
    Date.now() - sharedInvestorDocumentNameCache.fetchedAt < SHARED_INVESTOR_DOCUMENT_NAME_CACHE_MS;

  if (!cacheFresh) {
    try {
      const details = await fetchPandaDocDocumentDetailsInteractive(pandadocDocumentId);
      const liveName = String(details.name || "").trim();
      if (liveName !== "") {
        name = liveName;
      }
      sharedInvestorDocumentNameCache = { name, fetchedAt: Date.now() };
    } catch {
      // Keep cached/fallback name; download can still succeed via document id.
    }
  }

  const nowIso = new Date().toISOString();
  return {
    id: SHARED_INVESTOR_DOCUMENT_CLIENT_ID,
    fundId: null,
    name,
    category: SHARED_INVESTOR_DOCUMENT_CATEGORY,
    fileUrl: "",
    requiresSignature: false,
    status: "document.completed",
    signingUrl: null,
    downloadUrl: `/api/investor/documents/${SHARED_INVESTOR_DOCUMENT_CLIENT_ID}/download`,
    dateSent: null,
    dateCompleted: nowIso,
    expirationDate: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    recipients: [],
  };
}

function getPandaDocMinRequestSpacingMs(): number {
  const configured = Number(process.env.PANDADOC_MIN_REQUEST_INTERVAL_MS);
  if (Number.isFinite(configured) && configured >= 0) {
    return configured;
  }
  return isPandaDocSandboxKeyMode() ? PANDADOC_SANDBOX_MIN_REQUEST_SPACING_MS : PANDADOC_DEFAULT_MIN_REQUEST_SPACING_MS;
}

function getPandaDocPollDelayMs(): number {
  // Draft readiness polls should stay snappy; 429 handling still backs off.
  return isPandaDocSandboxKeyMode() ? 1000 : PANDADOC_SEND_POLL_DELAY_MS;
}

async function pauseForPandaDocRateLimit(spacingOverrideMs?: number): Promise<void> {
  const spacing = spacingOverrideMs ?? getPandaDocMinRequestSpacingMs();
  if (spacing <= 0) {
    return;
  }
  const elapsed = Date.now() - lastPandaDocRequestFinishedAt;
  if (elapsed < spacing) {
    await new Promise((resolve) => setTimeout(resolve, spacing - elapsed));
  }
}

function parsePandaDocThrottleWaitMs(status: number, text: string, headers: Headers): number | null {
  if (status !== 429) {
    return null;
  }

  const retryAfter = headers.get("retry-after");
  if (retryAfter != null && retryAfter.trim() !== "") {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000) + 1000;
    }
  }

  const match = text.match(/available in (\d+)\s*seconds?/i);
  if (match?.[1] != null) {
    return (Number(match[1]) + 1) * 1000;
  }

  return 60_000;
}

async function pandaDocRequestInternal(
  url: string,
  init?: RequestInit,
  options?: { spacingMs?: number },
): Promise<Response> {
  for (let throttleAttempt = 0; throttleAttempt <= PANDADOC_THROTTLE_RETRY_ATTEMPTS; throttleAttempt += 1) {
    await pauseForPandaDocRateLimit(options?.spacingMs);
    const response = await fetch(url, init);
    lastPandaDocRequestFinishedAt = Date.now();

    if (response.status !== 429 || throttleAttempt >= PANDADOC_THROTTLE_RETRY_ATTEMPTS) {
      return response;
    }

    const text = await response.text();
    const waitMs = parsePandaDocThrottleWaitMs(429, text, response.headers) ?? 60_000;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    lastPandaDocRequestFinishedAt = Date.now();
  }

  throw new Error("PandaDoc request failed after rate-limit retries");
}

async function pandaDocRequest(url: string, init?: RequestInit): Promise<Response> {
  const execute = (): Promise<Response> => pandaDocRequestInternal(url, init);
  if (!isPandaDocSandboxKeyMode()) {
    return execute();
  }

  const next = pandaDocRequestChain.then(execute, execute);
  pandaDocRequestChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * User-facing signing/session calls — bypass the sandbox serial queue so
 * background draft polls cannot block Finish → next document for minutes.
 * Still respects a short spacing and retries on HTTP 429.
 */
async function pandaDocRequestInteractive(url: string, init?: RequestInit): Promise<Response> {
  return pandaDocRequestInternal(url, init, { spacingMs: PANDADOC_INTERACTIVE_MIN_SPACING_MS });
}

async function waitForPandaDocDraft(baseUrl: string, apiKey: string, documentId: string): Promise<boolean> {
  const pollDelayMs = getPandaDocPollDelayMs();
  for (let attempt = 0; attempt < PANDADOC_SEND_POLL_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    const statusResponse = await pandaDocRequest(`${baseUrl}/public/v1/documents/${documentId}`, {
      method: "GET",
      headers: {
        Authorization: `API-Key ${apiKey}`,
        "Content-Type": "application/json",
        accept: "application/json",
      },
    });
    if (!statusResponse.ok) continue;
    const statusPayload = (await statusResponse.json()) as PandaDocStatusResponse;
    if (String(statusPayload.status || "") === "document.draft") return true;
  }
  return false;
}

/**
 * PandaDoc workspace member for admin Review and Send (editor + sender).
 * Prefer PANDADOC_ADMIN_EMAIL, then legacy editor/sender env vars, then logged-in admin.
 */
export function resolvePandaDocAdminEmail(fallbackEmail?: string): string {
  const fromAdmin = optionalEnv("PANDADOC_ADMIN_EMAIL");
  if (fromAdmin != null) return fromAdmin;

  const fromEditor = optionalEnv("PANDADOC_EDITOR_EMAIL");
  if (fromEditor != null) return fromEditor;

  const fromSender = optionalEnv("PANDADOC_SENDER_EMAIL");
  if (fromSender != null) return fromSender;

  const normalized = String(fallbackEmail || "").trim().replace(/^["']|["']$/g, "");
  if (normalized === "") {
    throw new Error(
      "PandaDoc admin email is required. Set PANDADOC_ADMIN_EMAIL to a PandaDoc workspace member address.",
    );
  }
  return normalized;
}

export function resolvePandaDocEditorEmail(adminEmail: string): string {
  return resolvePandaDocAdminEmail(adminEmail);
}

/** Workspace member email used as PandaDoc document sender (send API). */
export function resolvePandaDocSenderEmail(fallbackEmail?: string): string | null {
  const fromSender = optionalEnv("PANDADOC_SENDER_EMAIL");
  if (fromSender != null) return fromSender;

  const fromAdmin = optionalEnv("PANDADOC_ADMIN_EMAIL");
  if (fromAdmin != null) return fromAdmin;

  const fromEditor = optionalEnv("PANDADOC_EDITOR_EMAIL");
  if (fromEditor != null) return fromEditor;

  const normalized = String(fallbackEmail || "").trim().replace(/^["']|["']$/g, "");
  return normalized !== "" ? normalized : null;
}

/**
 * Sandbox / trial PandaDoc keys only allow send when sender and recipient share an email domain.
 * Defaults to enabled outside production; set PANDADOC_SANDBOX=false on production keys.
 */
export function isPandaDocSandboxKeyMode(): boolean {
  const flag = process.env.PANDADOC_SANDBOX?.trim().toLowerCase();
  if (flag === "true" || flag === "1" || flag === "yes") return true;
  if (flag === "false" || flag === "0" || flag === "no") return false;
  return process.env.NODE_ENV !== "production";
}

function extractEmailDomain(email: string): string | null {
  const parts = email.trim().toLowerCase().split("@");
  return parts.length === 2 && parts[1] !== "" ? parts[1] : null;
}

/**
 * Maps an external investor email to a workspace-domain alias for PandaDoc sandbox sends.
 * Production keys with external recipients are returned unchanged.
 */
export function buildPandaDocAlignedRecipientEmail(
  investorEmail: string,
  stableId: string | number,
  senderEmail?: string | null,
  forceAlign = false,
): string {
  const normalizedInvestor = investorEmail.trim().toLowerCase();
  if (normalizedInvestor === "") {
    return normalizedInvestor;
  }

  const sender = senderEmail ?? resolvePandaDocSenderEmail();
  const senderDomain = sender == null ? null : extractEmailDomain(sender);
  const investorDomain = extractEmailDomain(normalizedInvestor);
  if (senderDomain == null || investorDomain == null || investorDomain === senderDomain) {
    return normalizedInvestor;
  }

  if (!isPandaDocSandboxKeyMode() && !forceAlign) {
    return normalizedInvestor;
  }

  const localPart = normalizedInvestor.split("@")[0]?.replace(/[^a-z0-9._+-]/gi, "") || "signer";
  const idPart = String(stableId).replace(/[^a-z0-9]/gi, "") || "0";
  return `${localPart}.${idPart}@${senderDomain}`;
}

/** Email passed to PandaDoc embedded signing sessions (must match document recipient). */
export function resolvePandaDocSigningRecipientEmail(storedRecipientEmail: string, authEmail: string): string {
  const stored = storedRecipientEmail.trim().toLowerCase();
  const auth = authEmail.trim().toLowerCase();
  return stored !== "" ? stored : auth;
}

/** Role name for the countersigner on dual-signer fund templates. */
export function getPandaDocAdminSignerRole(): string {
  return optionalEnv("PANDADOC_ADMIN_SIGNER_ROLE") ?? "Admin Signer";
}

/**
 * Resolve the Admin Signer recipient email from live document details.
 * Must match the recipient on the PandaDoc document for embedded sessions.
 */
export function resolvePandaDocAdminSignerRecipientEmail(
  details: PandaDocDocumentDetailsResponse,
  fallbackEmail?: string,
): string {
  const preferredRole = getPandaDocAdminSignerRole().trim().toLowerCase();
  const clientRole = String(process.env.PANDADOC_SIGNER_ROLE || "Client")
    .trim()
    .toLowerCase();
  const recipients = details.recipients || [];

  const byRole = recipients.find((recipient) => recipientMatchesRole(recipient, preferredRole));
  const byRoleEmail = String(byRole?.email || "")
    .trim()
    .toLowerCase();
  if (byRoleEmail !== "") {
    return byRoleEmail;
  }

  const configuredAdmin = optionalEnv("PANDADOC_ADMIN_EMAIL")?.toLowerCase() ?? null;
  if (configuredAdmin != null) {
    const byConfigured = recipients.find(
      (recipient) => String(recipient.email || "").trim().toLowerCase() === configuredAdmin,
    );
    if (byConfigured != null) {
      return configuredAdmin;
    }
  }

  const nonClient = recipients.find((recipient) => {
    const role = String(recipient.role || "").trim().toLowerCase();
    const email = String(recipient.email || "").trim().toLowerCase();
    return (
      email !== "" &&
      !recipientMatchesRole(recipient, clientRole) &&
      role !== "cc" &&
      role !== "approver"
    );
  });
  const nonClientEmail = String(nonClient?.email || "")
    .trim()
    .toLowerCase();
  if (nonClientEmail !== "") {
    return nonClientEmail;
  }

  return resolvePandaDocAdminEmail(fallbackEmail).trim().toLowerCase();
}

export async function createPandaDocRecipientSigningSession(
  pandadocDocumentId: string,
  recipientEmail: string,
  lifetimeSeconds = 900,
): Promise<{ sessionUrl: string; expiresAt: string }> {
  const documentId = String(pandadocDocumentId || "").trim();
  const email = String(recipientEmail || "").trim().toLowerCase();
  if (documentId === "" || email === "") {
    throw new Error("PandaDoc document id and recipient email are required for a signing session");
  }

  const { apiKey, baseUrl } = getPandaDocConnection();
  const lifetime = Math.min(86400, Math.max(60, Math.floor(lifetimeSeconds)));
  const response = await pandaDocRequestInteractive(`${baseUrl}/public/v1/documents/${documentId}/session`, {
    method: "POST",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      recipient: email,
      lifetime,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(parsePandaDocApiError(response.status, text));
  }

  const sessionPayload = (await response.json()) as {
    id?: string;
    session_url?: string;
    session_view_url?: string;
    redirect_url?: string;
    url?: string;
    expires_at?: string;
  };
  const rawSessionUrl = String(
    sessionPayload.session_url ||
      sessionPayload.session_view_url ||
      sessionPayload.redirect_url ||
      sessionPayload.url ||
      "",
  ).trim();
  const sessionId = String(sessionPayload.id || "").trim();
  const sessionUrl =
    rawSessionUrl !== "" ? rawSessionUrl : sessionId !== "" ? `https://app.pandadoc.com/s/${sessionId}` : "";
  if (sessionUrl === "") {
    throw new Error("PandaDoc did not return a signing session URL");
  }

  return {
    sessionUrl,
    expiresAt: String(sessionPayload.expires_at || "").trim() || new Date(Date.now() + lifetime * 1000).toISOString(),
  };
}

type PandaDocRecipientDetails = {
  id?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
  role?: string;
  roles?: string[];
  has_completed?: boolean;
  completed?: boolean;
  signature_date?: string | null;
};

type PandaDocDocumentDetailsResponse = {
  name?: string;
  status?: string;
  recipients?: PandaDocRecipientDetails[];
};

const HARD_TERMINAL_PANDADOC_STATUSES = new Set([
  "document.declined",
  "document.expired",
  "document.voided",
]);

const PRE_COMPLETE_PANDADOC_STATUSES = new Set([
  "document.sent",
  "document.viewed",
  "document.waiting_approval",
]);

function recipientHasCompleted(recipient: PandaDocRecipientDetails): boolean {
  if (recipient.has_completed === true || recipient.completed === true) {
    return true;
  }
  return String(recipient.signature_date || "").trim() !== "";
}

function recipientMatchesRole(recipient: PandaDocRecipientDetails, roleName: string): boolean {
  const target = roleName.trim().toLowerCase();
  if (target === "") return false;
  if (String(recipient.role || "").trim().toLowerCase() === target) {
    return true;
  }
  const roles = recipient.roles || [];
  return roles.some((role) => String(role || "").trim().toLowerCase() === target);
}

/**
 * Prevent PandaDoc lag (still `viewed`/`sent`) from overwriting a local
 * `document.in_progress` after the Client finished signing.
 */
export function shouldSkipPandaDocStatusOverwrite(previousStatus: string, newStatus: string): boolean {
  const previous = previousStatus.trim().toLowerCase();
  const next = newStatus.trim().toLowerCase();
  if (HARD_TERMINAL_PANDADOC_STATUSES.has(previous)) {
    return true;
  }
  if (previous === "document.completed" && next === "document.in_progress") {
    return false;
  }
  if (previous === "document.completed") {
    return true;
  }
  // Never downgrade awaiting-admin back to a pre-complete lag status.
  if (previous === "document.in_progress" && PRE_COMPLETE_PANDADOC_STATUSES.has(next)) {
    return true;
  }
  if (next === "document.in_progress" && PRE_COMPLETE_PANDADOC_STATUSES.has(previous)) {
    return false;
  }
  return false;
}

/** Prefer local status when live PandaDoc would incorrectly downgrade it. */
export function coalescePandaDocStatus(localStatus: string, liveStatus: string): string {
  const previous = String(localStatus || "")
    .trim()
    .toLowerCase();
  const next = String(liveStatus || "")
    .trim()
    .toLowerCase();
  if (next === "") return previous !== "" ? previous : next;
  if (previous === "") return next;
  if (shouldSkipPandaDocStatusOverwrite(previous, next)) {
    return previous;
  }
  return next;
}

/**
 * Dual-signer fund templates can briefly stay on `document.viewed` after the
 * Client finishes. Prefer recipient completion flags when present.
 */
export function derivePandaDocEffectiveStatus(
  status: string,
  recipients: PandaDocRecipientDetails[] | undefined,
): string {
  const normalized = String(status || "")
    .trim()
    .toLowerCase();
  if (
    normalized === "document.completed" ||
    normalized === "document.declined" ||
    normalized === "document.expired" ||
    normalized === "document.voided" ||
    normalized === "document.draft"
  ) {
    return normalized;
  }

  const list = recipients || [];
  if (list.length === 0) {
    return normalized;
  }

  const adminRole = getPandaDocAdminSignerRole().trim().toLowerCase();
  const clientRole = String(process.env.PANDADOC_SIGNER_ROLE || "Client")
    .trim()
    .toLowerCase();
  const client = list.find((recipient) => recipientMatchesRole(recipient, clientRole));
  const admin = list.find((recipient) => recipientMatchesRole(recipient, adminRole));

  if (client != null && admin != null) {
    const clientDone = recipientHasCompleted(client);
    const adminDone = recipientHasCompleted(admin);
    if (clientDone && adminDone) {
      return "document.completed";
    }
    if (clientDone && !adminDone) {
      return "document.in_progress";
    }
  }

  // Fallback when role labels differ from env defaults: any dual-signer doc
  // where exactly one signer finished is awaiting the remaining signer.
  const signers = list.filter((recipient) => {
    const role = String(recipient.role || "").trim().toLowerCase();
    return role !== "cc" && role !== "approver";
  });
  if (signers.length >= 2) {
    const completedCount = signers.filter((recipient) => recipientHasCompleted(recipient)).length;
    if (completedCount > 0 && completedCount < signers.length) {
      return "document.in_progress";
    }
  }

  return normalized;
}

/** True when Client has signed and Admin Signer has not (fund dual-signer flow). */
export function isPandaDocAwaitingAdminSigner(details: PandaDocDocumentDetailsResponse): boolean {
  return derivePandaDocEffectiveStatus(String(details.status || ""), details.recipients) === "document.in_progress";
}

export async function fetchPandaDocDocumentDetailsRateLimited(
  pandadocDocumentId: string,
): Promise<PandaDocDocumentDetailsResponse> {
  return fetchPandaDocDocumentDetailsForSend(pandadocDocumentId);
}

/** Fast details fetch for post-sign / session flows (bypasses sandbox serial queue). */
export async function fetchPandaDocDocumentDetailsInteractive(
  pandadocDocumentId: string,
): Promise<PandaDocDocumentDetailsResponse> {
  const { apiKey, baseUrl } = getPandaDocConnection();
  const detailsRes = await pandaDocRequestInteractive(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/details`, {
    method: "GET",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
  });
  if (!detailsRes.ok) {
    const text = await detailsRes.text();
    throw new Error(parsePandaDocApiError(detailsRes.status, text));
  }
  return (await detailsRes.json()) as PandaDocDocumentDetailsResponse;
}

/**
 * Resolve status after the embedded signer clicks Finish.
 * Kept short: at most 2 interactive details calls (~sub-second spacing).
 */
export async function resolvePandaDocStatusAfterRecipientSign(
  pandadocDocumentId: string,
  options?: { preferCompletedOnLag?: boolean; forceInProgress?: boolean },
): Promise<string> {
  if (options?.forceInProgress === true) {
    return "document.in_progress";
  }

  const terminalStatuses = new Set([
    "document.completed",
    "document.declined",
    "document.expired",
    "document.voided",
  ]);

  let lastStatus = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    try {
      const details = await fetchPandaDocDocumentDetailsInteractive(pandadocDocumentId);
      lastStatus = derivePandaDocEffectiveStatus(String(details.status || ""), details.recipients);
      if (terminalStatuses.has(lastStatus) || lastStatus === "document.in_progress") {
        return lastStatus;
      }
    } catch {
      try {
        lastStatus = await fetchPandaDocDocumentStatusInteractive(pandadocDocumentId);
        if (terminalStatuses.has(lastStatus) || lastStatus === "document.in_progress") {
          return lastStatus;
        }
      } catch {
        // Fall through; prefer a fast local assumption below.
      }
    }
  }

  if (
    lastStatus === "" ||
    lastStatus === "document.sent" ||
    lastStatus === "document.viewed" ||
    lastStatus === "document.waiting_approval"
  ) {
    return options?.preferCompletedOnLag === true ? "document.completed" : "document.in_progress";
  }

  return lastStatus;
}

async function fetchPandaDocDocumentStatusInteractive(pandadocDocumentId: string): Promise<string> {
  const documentId = String(pandadocDocumentId || "").trim();
  if (documentId === "") {
    throw new Error("PandaDoc document id is required");
  }

  const { apiKey, baseUrl } = getPandaDocConnection();
  const statusResponse = await pandaDocRequestInteractive(`${baseUrl}/public/v1/documents/${documentId}`, {
    method: "GET",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
  });
  if (!statusResponse.ok) {
    const text = await statusResponse.text();
    throw new Error(parsePandaDocApiError(statusResponse.status, text));
  }

  const statusPayload = (await statusResponse.json()) as PandaDocStatusResponse;
  return String(statusPayload.status || "")
    .trim()
    .toLowerCase();
}

async function fetchPandaDocDocumentDetailsForSend(pandadocDocumentId: string): Promise<PandaDocDocumentDetailsResponse> {
  const { apiKey, baseUrl } = getPandaDocConnection();
  const detailsRes = await pandaDocRequest(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/details`, {
    method: "GET",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
  });
  if (!detailsRes.ok) {
    const text = await detailsRes.text();
    throw new Error(parsePandaDocApiError(detailsRes.status, text));
  }
  return (await detailsRes.json()) as PandaDocDocumentDetailsResponse;
}

async function updatePandaDocRecipientEmail(
  pandadocDocumentId: string,
  recipientId: string,
  patch: { email: string; first_name?: string; last_name?: string },
): Promise<void> {
  const documentId = String(pandadocDocumentId || "").trim();
  const normalizedRecipientId = String(recipientId || "").trim();
  if (documentId === "" || normalizedRecipientId === "") {
    throw new Error("PandaDoc recipient id is required");
  }

  const { apiKey, baseUrl } = getPandaDocConnection();
  const body: Record<string, unknown> = { email: patch.email.trim().toLowerCase() };
  if (patch.first_name != null && patch.first_name.trim() !== "") {
    body.first_name = patch.first_name.trim();
  }
  if (patch.last_name != null && patch.last_name.trim() !== "") {
    body.last_name = patch.last_name.trim();
  }

  const response = await pandaDocRequest(
    `${baseUrl}/public/v1/documents/${documentId}/recipients/recipient/${normalizedRecipientId}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `API-Key ${apiKey}`,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(parsePandaDocApiError(response.status, text));
  }
}

export type PandaDocSendPrepareResult = {
  signerEmail: string;
  recipientUpdated: boolean;
  recipientId?: string;
  signerFirstName?: string;
  signerLastName?: string;
};

/**
 * Prefer the configured investor signer role (default Client) so dual-signer
 * templates (Client + Admin Signer) update the investor recipient, not admin.
 */
function findPandaDocSignerRecipient(
  recipients: PandaDocRecipientDetails[] | undefined,
  options?: { preferredRole?: string; investorEmail?: string },
): PandaDocRecipientDetails | undefined {
  const list = recipients || [];
  const preferred = String(options?.preferredRole || process.env.PANDADOC_SIGNER_ROLE || "Client")
    .trim()
    .toLowerCase();
  if (preferred !== "") {
    const byRole = list.find((recipient) => String(recipient.role || "").trim().toLowerCase() === preferred);
    if (byRole != null) {
      return byRole;
    }
  }

  const investorEmail = String(options?.investorEmail || "").trim().toLowerCase();
  if (investorEmail !== "") {
    const byExactEmail = list.find(
      (recipient) => String(recipient.email || "").trim().toLowerCase() === investorEmail,
    );
    if (byExactEmail != null) {
      return byExactEmail;
    }

    const investorLocal = investorEmail.split("@")[0] || "";
    if (investorLocal !== "") {
      const byAlignedAlias = list.find((recipient) => {
        const email = String(recipient.email || "").trim().toLowerCase();
        return email.startsWith(`${investorLocal}.`) || email === investorEmail;
      });
      if (byAlignedAlias != null) {
        return byAlignedAlias;
      }
    }
  }

  const adminEmails = new Set(
    [optionalEnv("PANDADOC_ADMIN_EMAIL"), optionalEnv("PANDADOC_SENDER_EMAIL"), optionalEnv("PANDADOC_EDITOR_EMAIL")]
      .filter((value): value is string => value != null)
      .map((value) => value.toLowerCase()),
  );
  const nonAdminSigner = list.find((recipient) => {
    const role = String(recipient.role || "").trim().toLowerCase();
    if (role === "cc" || role === "approver") {
      return false;
    }
    const email = String(recipient.email || "").trim().toLowerCase();
    return email !== "" && !adminEmails.has(email);
  });
  if (nonAdminSigner != null) {
    return nonAdminSigner;
  }

  return (
    list.find((recipient) => {
      const role = String(recipient.role || "").trim().toLowerCase();
      return role !== "cc" && role !== "approver";
    }) ?? list[0]
  );
}

export async function preparePandaDocDocumentForSend(
  pandadocDocumentId: string,
  options?: {
    investorEmail?: string;
    stableId?: string | number;
    senderEmail?: string;
    force?: boolean;
    details?: PandaDocDocumentDetailsResponse;
    preferredSignerRole?: string;
  },
): Promise<PandaDocSendPrepareResult> {
  const details = options?.details ?? (await fetchPandaDocDocumentDetailsForSend(pandadocDocumentId));
  const signer = findPandaDocSignerRecipient(details.recipients, {
    preferredRole: options?.preferredSignerRole,
    investorEmail: options?.investorEmail,
  });

  const recipientId = String(signer?.id || "").trim();
  const currentEmail = String(signer?.email || "").trim().toLowerCase();
  if (recipientId === "" || currentEmail === "") {
    throw new Error("PandaDoc document has no signer recipient");
  }

  const investorEmail = String(options?.investorEmail || currentEmail).trim().toLowerCase();
  const stableId = options?.stableId ?? pandadocDocumentId;
  const senderEmail = resolvePandaDocSenderEmail(options?.senderEmail);
  const alignedEmail = buildPandaDocAlignedRecipientEmail(investorEmail, stableId, senderEmail, options?.force === true);

  if (alignedEmail === currentEmail) {
    return {
      signerEmail: currentEmail,
      recipientUpdated: false,
      recipientId,
      signerFirstName: signer?.first_name,
      signerLastName: signer?.last_name,
    };
  }

  const senderDomain = senderEmail == null ? null : extractEmailDomain(senderEmail);
  const currentDomain = extractEmailDomain(currentEmail);
  const shouldAlign =
    options?.force === true ||
    (isPandaDocSandboxKeyMode() && senderDomain != null && currentDomain != null && currentDomain !== senderDomain);

  if (!shouldAlign) {
    return {
      signerEmail: currentEmail,
      recipientUpdated: false,
      recipientId,
      signerFirstName: signer?.first_name,
      signerLastName: signer?.last_name,
    };
  }

  if (senderEmail == null || senderDomain == null) {
    throw new Error(
      "PandaDoc sandbox requires a workspace sender email. Set PANDADOC_ADMIN_EMAIL (or PANDADOC_SENDER_EMAIL) to a PandaDoc workspace member address.",
    );
  }

  await updatePandaDocRecipientEmail(pandadocDocumentId, recipientId, {
    email: alignedEmail,
    first_name: signer?.first_name,
    last_name: signer?.last_name,
  });

  return {
    signerEmail: alignedEmail,
    recipientUpdated: true,
    recipientId,
    signerFirstName: signer?.first_name,
    signerLastName: signer?.last_name,
  };
}

export async function createPandaDocDocumentEditingSession(
  pandadocDocumentId: string,
  editorEmail: string,
  lifetimeSeconds = 3600,
): Promise<{ token: string; expiresAt: string; sessionId: string }> {
  const pandadocId = String(pandadocDocumentId || "").trim();
  if (pandadocId === "") {
    throw new Error("PandaDoc document id is required");
  }

  const email = resolvePandaDocAdminEmail(editorEmail);
  const { apiKey, baseUrl } = getPandaDocConnection();
  const lifetime = Math.min(86400, Math.max(60, Math.floor(lifetimeSeconds)));

  const response = await pandaDocRequest(`${baseUrl}/public/v1/documents/${pandadocId}/editing-sessions`, {
    method: "POST",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      email,
      lifetime,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    const detail = parsePandaDocApiError(response.status, text);
    throw new Error(
      `PandaDoc editing session failed (${response.status}): ${detail}. ` +
        `Editor email must be a PandaDoc workspace member (currently using PANDADOC_ADMIN_EMAIL / fallback).`,
    );
  }

  const payload = (await response.json()) as {
    token?: string;
    key?: string;
    expires_at?: string;
    id?: string;
  };
  const token = String(payload.token || payload.key || "").trim();
  if (token === "") {
    throw new Error("PandaDoc did not return an editing session token");
  }

  return {
    token,
    expiresAt: String(payload.expires_at || ""),
    sessionId: String(payload.id || ""),
  };
}

export type PandaDocSendOptions = {
  message?: string;
  subject?: string;
  /** When true, PandaDoc does not email recipients (portal delivers signing). */
  silent?: boolean;
  senderEmail?: string;
};

export type PandaDocDraftSendOptions = PandaDocSendOptions & {
  investorEmail?: string;
  stableRecipientId?: string | number;
};

const PANDADOC_SENT_LIKE_STATUSES = new Set<string>([
  "document.sent",
  "document.waiting_approval",
  "document.viewed",
  "document.in_progress",
]);

export async function fetchPandaDocDocumentStatus(pandadocDocumentId: string): Promise<string> {
  const documentId = String(pandadocDocumentId || "").trim();
  if (documentId === "") {
    throw new Error("PandaDoc document id is required");
  }

  const { apiKey, baseUrl } = getPandaDocConnection();
  const statusResponse = await pandaDocRequest(`${baseUrl}/public/v1/documents/${documentId}`, {
    method: "GET",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
  });
  if (!statusResponse.ok) {
    const text = await statusResponse.text();
    throw new Error(parsePandaDocApiError(statusResponse.status, text));
  }

  const statusPayload = (await statusResponse.json()) as PandaDocStatusResponse;
  return String(statusPayload.status || "").trim().toLowerCase();
}

function parsePandaDocApiError(status: number, text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") {
    return `PandaDoc request failed (${status})`;
  }

  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof json.detail === "string" && json.detail.trim() !== "") {
      return json.detail.trim();
    }
    if (Array.isArray(json.detail)) {
      const parts = json.detail
        .map((item) => {
          if (typeof item === "string") return item.trim();
          if (typeof item === "object" && item != null && "msg" in item) {
            return String((item as { msg: unknown }).msg).trim();
          }
          return "";
        })
        .filter((part) => part !== "");
      if (parts.length > 0) {
        return parts.join("; ");
      }
    }
    if (typeof json.info_message === "string" && json.info_message.trim() !== "") {
      return json.info_message.trim();
    }
    if (typeof json.message === "string" && json.message.trim() !== "") {
      return json.message.trim();
    }
  } catch {
    // Response body is not JSON.
  }

  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
}

function isPandaDocSendRetryable(status: number, detail: string): boolean {
  if (status === 429) {
    return false;
  }
  const normalized = detail.toLowerCase();
  if (status === 423 || status === 409) {
    return true;
  }
  return (
    normalized.includes("locked") ||
    normalized.includes("still processing") ||
    normalized.includes("try again")
  );
}

function getPandaDocSendRetryDelayMs(status: number, detail: string): number {
  if (status === 423) {
    return Math.max(PANDADOC_SEND_RETRY_DELAY_MS, getPandaDocMinRequestSpacingMs());
  }
  return PANDADOC_SEND_RETRY_DELAY_MS;
}

function isPandaDocOutsideOrganizationError(detail: string): boolean {
  const normalized = detail.toLowerCase();
  return (
    normalized.includes("outside of your organization") ||
    normalized.includes("outside your organization") ||
    normalized.includes("same organisation") ||
    normalized.includes("same organization")
  );
}

function buildPandaDocSendBody(options: PandaDocSendOptions | undefined, silent: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { silent };
  if (!silent) {
    body.message = options?.message ?? "Please review and sign this document.";
    const subject = options?.subject == null ? null : String(options.subject).trim();
    if (subject != null && subject !== "") {
      body.subject = subject;
    }
  }

  const senderEmail = resolvePandaDocSenderEmail(options?.senderEmail);
  if (senderEmail != null) {
    body.sender = { email: senderEmail };
  }

  return body;
}

async function postPandaDocSendRequest(documentId: string, body: Record<string, unknown>): Promise<void> {
  const { apiKey, baseUrl } = getPandaDocConnection();
  let lastError = "PandaDoc send failed";

  for (let attempt = 0; attempt < PANDADOC_SEND_RETRY_ATTEMPTS; attempt += 1) {
    const sendResponse = await pandaDocRequest(`${baseUrl}/public/v1/documents/${documentId}/send`, {
      method: "POST",
      headers: {
        Authorization: `API-Key ${apiKey}`,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });

    if (sendResponse.ok || sendResponse.status === 204) {
      return;
    }

    const text = await sendResponse.text();
    lastError = parsePandaDocApiError(sendResponse.status, text);
    const canRetry = attempt < PANDADOC_SEND_RETRY_ATTEMPTS - 1 && isPandaDocSendRetryable(sendResponse.status, lastError);
    if (!canRetry) {
      throw new Error(lastError);
    }

    await new Promise((resolve) => setTimeout(resolve, getPandaDocSendRetryDelayMs(sendResponse.status, lastError)));
  }

  throw new Error(lastError);
}

export async function sendPandaDocDraftDocument(
  pandadocDocumentId: string,
  options?: PandaDocDraftSendOptions,
): Promise<{ status: string; alreadySent: boolean; signerEmail: string }> {
  const { apiKey, baseUrl } = getPandaDocConnection();
  let documentDetails = await fetchPandaDocDocumentDetailsForSend(pandadocDocumentId);
  let status = String(documentDetails.status || "").trim().toLowerCase();

  if (status === "document.uploaded") {
    const draftReady = await waitForPandaDocDraft(baseUrl, apiKey, pandadocDocumentId);
    if (!draftReady) {
      throw new Error("Document is still processing in PandaDoc. Please wait a moment and try again.");
    }
    documentDetails = await fetchPandaDocDocumentDetailsForSend(pandadocDocumentId);
    status = String(documentDetails.status || "document.draft").trim().toLowerCase();
  }

  if (PANDADOC_SENT_LIKE_STATUSES.has(status)) {
    const aligned = buildPandaDocAlignedRecipientEmail(
      String(options?.investorEmail || ""),
      options?.stableRecipientId ?? pandadocDocumentId,
      resolvePandaDocSenderEmail(options?.senderEmail),
    );
    return {
      status,
      alreadySent: true,
      signerEmail: aligned !== "" ? aligned : String(options?.investorEmail || ""),
    };
  }

  if (status !== "document.draft") {
    throw new Error(`Document cannot be sent while PandaDoc status is ${status}`);
  }

  let prepareResult = await preparePandaDocDocumentForSend(pandadocDocumentId, {
    investorEmail: options?.investorEmail,
    stableId: options?.stableRecipientId ?? pandadocDocumentId,
    senderEmail: options?.senderEmail,
    details: documentDetails,
  });

  const sendOptions: PandaDocSendOptions = {
    ...options,
    silent: options?.silent ?? true,
  };

  try {
    await sendPandaDocDocument(pandadocDocumentId, sendOptions);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "";
    if (!isPandaDocOutsideOrganizationError(detail) || prepareResult.recipientUpdated) {
      throw error;
    }

    const alignedEmail = buildPandaDocAlignedRecipientEmail(
      String(options?.investorEmail || prepareResult.signerEmail),
      options?.stableRecipientId ?? pandadocDocumentId,
      resolvePandaDocSenderEmail(options?.senderEmail),
      true,
    );
    const recipientId = String(prepareResult.recipientId || "").trim();
    if (recipientId === "" || alignedEmail === prepareResult.signerEmail) {
      throw error;
    }

    await updatePandaDocRecipientEmail(pandadocDocumentId, recipientId, {
      email: alignedEmail,
      first_name: prepareResult.signerFirstName,
      last_name: prepareResult.signerLastName,
    });
    prepareResult = {
      ...prepareResult,
      signerEmail: alignedEmail,
      recipientUpdated: true,
    };
    await sendPandaDocDocument(pandadocDocumentId, sendOptions);
  }

  return { status: "document.sent", alreadySent: false, signerEmail: prepareResult.signerEmail };
}

export type PandaDocAutoSendOptions = {
  investorEmail: string;
  stableRecipientId: string | number;
  message?: string;
  subject?: string;
};

/**
 * Same send path as admin User Documents "Review and Send" (without opening the editor).
 * Used after PandaDoc document creation so investors receive signing access automatically.
 */
export async function autoSendPandaDocDraftOnCreate(
  pandadocDocumentId: string,
  options: PandaDocAutoSendOptions,
): Promise<{ status: string; signerEmail: string }> {
  try {
    const senderEmail = resolvePandaDocAdminEmail();
    const sendResult = await sendPandaDocDraftDocument(pandadocDocumentId, {
      message: options.message ?? "Please review and sign this document.",
      subject: options.subject,
      silent: true,
      senderEmail,
      investorEmail: options.investorEmail,
      stableRecipientId: options.stableRecipientId,
    });
    const nextStatus = sendResult.status === "document.draft" ? "document.sent" : sendResult.status;
    return {
      status: nextStatus,
      signerEmail: sendResult.signerEmail.trim() !== "" ? sendResult.signerEmail : options.investorEmail,
    };
  } catch (error) {
    console.warn(
      `PandaDoc auto-send failed for document ${pandadocDocumentId}; document remains in draft for manual send.`,
      error,
    );
    return { status: "document.draft", signerEmail: options.investorEmail };
  }
}

export async function sendPandaDocDocument(
  pandadocDocumentId: string,
  options?: PandaDocSendOptions,
): Promise<void> {
  const documentId = String(pandadocDocumentId || "").trim();
  if (documentId === "") {
    throw new Error("PandaDoc document id is required");
  }

  const silent = options?.silent ?? false;
  await postPandaDocSendRequest(documentId, buildPandaDocSendBody(options, silent));
}

export type PandaDocTemplateToken = {
  name: string;
  value: string;
};

async function createPandaDocFromTemplate(params: {
  config: PandaDocTemplateConfig;
  name: string;
  metadata: Record<string, string>;
  email: string;
  firstName: string;
  lastName: string;
  /** Optional merge tokens for templates that define custom fields (e.g. fund subscription). */
  tokens?: PandaDocTemplateToken[];
  autoSend?: boolean;
  sendMessage?: string;
  sendSubject?: string;
}): Promise<{ documentId: string; status: string; name: string; recipientEmail: string }> {
  const { apiKey, baseUrl, templateId, signerRole } = params.config;
  const stableId = params.metadata.user_id || params.metadata.fund_request_id || params.name;
  let recipientEmail = buildPandaDocAlignedRecipientEmail(params.email, stableId);

  const createBody: Record<string, unknown> = {
    name: params.name,
    template_uuid: templateId,
    recipients: [
      {
        email: recipientEmail,
        first_name: params.firstName,
        last_name: params.lastName,
        role: signerRole,
        // Do not set signing_order here. Dual-role templates (e.g. Client +
        // Admin Signer) reject create when only one recipient has an order.
      },
    ],
    metadata: params.metadata,
  };

  if (params.tokens != null && params.tokens.length > 0) {
    createBody.tokens = params.tokens.map((token) => ({
      name: token.name,
      value: token.value,
    }));
  }

  const createResponse = await pandaDocRequest(`${baseUrl}/public/v1/documents`, {
    method: "POST",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(createBody),
  });
  if (!createResponse.ok) {
    const text = await createResponse.text();
    throw new Error(`PandaDoc create failed (${createResponse.status}): ${text}`);
  }

  const created = (await createResponse.json()) as PandaDocCreateResponse;
  if (!created?.id) {
    throw new Error("PandaDoc create failed: missing document id");
  }

  const documentId = String(created.id);
  let status = "document.draft";

  const shouldAutoSend = params.autoSend ?? true;
  if (shouldAutoSend) {
    const autoSend = await autoSendPandaDocDraftOnCreate(documentId, {
      investorEmail: params.email,
      stableRecipientId: stableId,
      message: params.sendMessage,
      subject: params.sendSubject,
    });
    status = autoSend.status;
    if (autoSend.signerEmail.trim() !== "") {
      recipientEmail = autoSend.signerEmail.trim().toLowerCase();
    }
  } else {
    await waitForPandaDocDraft(baseUrl, apiKey, documentId);
  }

  return { documentId, status, name: params.name, recipientEmail };
}

export async function createSignupPandaDoc(params: {
  userId: number;
  email: string;
  firstName: string;
  lastName: string;
  username: string;
}): Promise<{ documentId: string; status: string; name: string; recipientEmail: string }> {
  const config = getPandaDocSignupConfig();

  const displayFirstName = params.firstName || params.username || "Investor";
  const displayLastName = params.lastName || "User";
  const fullName = `${displayFirstName} ${displayLastName}`.trim();
  const docName = `Signup Agreement - ${fullName}`;

  return createPandaDocFromTemplate({
    config,
    name: docName,
    email: params.email,
    firstName: displayFirstName,
    lastName: displayLastName,
    sendSubject: "Please review and sign your onboarding document",
    sendMessage: "Please complete your e-signature to activate your account access.",
    metadata: {
      user_id: String(params.userId),
      signup_flow: "true",
    },
  });
}

/** PandaDoc manual status codes (see Document Status Change API). */
export const PANDADOC_MANUAL_STATUS = {
  COMPLETED: 2,
  EXPIRED: 10,
  PAID: 11,
  DECLINED: 12,
} as const;

export async function changePandaDocDocumentStatusManually(
  documentId: string,
  statusCode: number,
  options?: { note?: string | null; notifyRecipients?: boolean },
): Promise<void> {
  const pandadocId = String(documentId || "").trim();
  if (pandadocId === "") {
    throw new Error("PandaDoc document id is required");
  }

  const { apiKey, baseUrl } = getPandaDocConnection();
  const body: Record<string, unknown> = {
    status: statusCode,
    notify_recipients: options?.notifyRecipients ?? false,
  };
  const note = options?.note == null ? null : String(options.note).trim();
  if (note !== "") {
    body.note = note;
  }

  const response = await pandaDocRequest(`${baseUrl}/public/v1/documents/${pandadocId}/status`, {
    method: "PATCH",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (response.status === 204 || response.ok) {
    return;
  }

  const text = await response.text();
  throw new Error(`PandaDoc status change failed (${response.status}): ${text}`);
}

export async function declinePandaDocDocument(documentId: string, note?: string | null): Promise<void> {
  await changePandaDocDocumentStatusManually(documentId, PANDADOC_MANUAL_STATUS.DECLINED, {
    note,
    notifyRecipients: false,
  });
}

function formatPandaDocMoneyToken(amount: string): string {
  const numeric = Number(String(amount).replace(/[$,]/g, "").trim());
  if (!Number.isFinite(numeric)) {
    return String(amount || "").trim();
  }
  return `$${numeric.toFixed(2)}`;
}

function formatPandaDocSharesToken(shares: string | number | null | undefined): string {
  if (shares == null) {
    return "";
  }
  const raw = String(shares).trim();
  if (raw === "") {
    return "";
  }
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) {
    return raw;
  }
  // Trim trailing zeros for readable subscription agreements (e.g. 10.0000 → 10).
  return String(Number(numeric.toFixed(4)));
}

/** Builds a single-line mailing address for PandaDoc `clientAddress` tokens. */
export function formatPandaDocClientAddress(parts: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  zipCode?: string | null;
  country?: string | null;
}): string {
  const line1 = String(parts.addressLine1 ?? "").trim();
  const line2 = String(parts.addressLine2 ?? "").trim();
  const city = String(parts.city ?? "").trim();
  const state = String(parts.state ?? "").trim();
  const zip = String(parts.zipCode ?? "").trim();
  const country = String(parts.country ?? "").trim();
  const cityStateZip = [city, [state, zip].filter((part) => part !== "").join(" ")]
    .filter((part) => part !== "")
    .join(", ");
  return [line1, line2, cityStateZip, country].filter((part) => part !== "").join(", ");
}

export async function createFundRequestPandaDoc(params: {
  userId: number;
  fundId: string;
  fundName: string;
  requestId: string;
  requestType: "add_funds" | "withdrawal";
  amount: string;
  shares?: string | number | null;
  clientAddress?: string | null;
  email: string;
  firstName: string;
  lastName: string;
  username: string;
}): Promise<{ documentId: string; status: string; name: string; recipientEmail: string }> {
  const config = getPandaDocFundConfig();
  const displayFirstName = params.firstName || params.username || "Investor";
  const displayLastName = params.lastName || "User";
  const requestLabel = params.requestType === "add_funds" ? "Add Funds" : "Withdrawal";
  const safeFundName = String(params.fundName || "Fund").trim();
  const docName = `Fund Request Agreement - ${requestLabel} - ${safeFundName} #${params.requestId}`;
  const sharesValue = formatPandaDocSharesToken(params.shares);
  const amountValue = formatPandaDocMoneyToken(params.amount);
  const clientAddress = String(params.clientAddress ?? "").trim();

  return createPandaDocFromTemplate({
    config,
    name: docName,
    email: params.email,
    firstName: displayFirstName,
    lastName: displayLastName,
    // AU42 / fund subscription templates expect these merge tokens.
    // Extra tokens are ignored by templates that do not define them.
    tokens: [
      { name: "Client.Email", value: params.email.trim().toLowerCase() },
      { name: "Client.FirstName", value: displayFirstName },
      { name: "Client.LastName", value: displayLastName },
      { name: "clientAddress", value: clientAddress },
      { name: "numberOfShares", value: sharesValue },
      { name: "totalAmount", value: amountValue },
    ],
    metadata: {
      user_id: String(params.userId),
      fund_id: String(params.fundId),
      fund_request_id: String(params.requestId),
      fund_request_type: params.requestType,
      amount: String(params.amount),
      shares: sharesValue,
      fund_request_flow: "true",
      fund_request_step: "1",
    },
  });
}

/**
 * Second purchase-shares agreement (PANDADOC_FUND_SECOND_TEMPLATE_ID).
 * Created only for add_funds; investor signs after completing step 1.
 */
export async function createFundRequestSecondPandaDoc(params: {
  userId: number;
  fundId: string;
  fundName: string;
  requestId: string;
  amount: string;
  shares?: string | number | null;
  clientAddress?: string | null;
  email: string;
  firstName: string;
  lastName: string;
  username: string;
}): Promise<{ documentId: string; status: string; name: string; recipientEmail: string } | null> {
  const config = getPandaDocFundSecondConfig();
  if (config == null) {
    return null;
  }

  const displayFirstName = params.firstName || params.username || "Investor";
  const displayLastName = params.lastName || "User";
  const safeFundName = String(params.fundName || "Fund").trim();
  // Keep "Fund Request Agreement" + same #requestId so it groups with step 1
  // in Action Required; "Step 2" marks the sequential purchase document.
  const docName = `Fund Request Agreement - Step 2 - Add Funds - ${safeFundName} #${params.requestId}`;
  const sharesValue = formatPandaDocSharesToken(params.shares);
  const amountValue = formatPandaDocMoneyToken(params.amount);
  const clientAddress = String(params.clientAddress ?? "").trim();

  return createPandaDocFromTemplate({
    config,
    name: docName,
    email: params.email,
    firstName: displayFirstName,
    lastName: displayLastName,
    tokens: [
      { name: "Client.Email", value: params.email.trim().toLowerCase() },
      { name: "Client.FirstName", value: displayFirstName },
      { name: "Client.LastName", value: displayLastName },
      { name: "clientAddress", value: clientAddress },
      { name: "numberOfShares", value: sharesValue },
      { name: "totalAmount", value: amountValue },
    ],
    metadata: {
      user_id: String(params.userId),
      fund_id: String(params.fundId),
      fund_request_id: String(params.requestId),
      fund_request_type: "add_funds",
      amount: String(params.amount),
      shares: sharesValue,
      fund_request_flow: "true",
      fund_request_step: "2",
    },
  });
}
