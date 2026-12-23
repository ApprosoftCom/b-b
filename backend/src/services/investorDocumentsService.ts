import {
  coalescePandaDocStatus,
  derivePandaDocEffectiveStatus,
  fetchPandaDocDocumentDetailsRateLimited,
  getSharedInvestorDocumentForPortal,
  isPandaDocAwaitingAdminSigner,
  shouldSkipPandaDocStatusOverwrite,
} from "./pandaDocSignup";
import { notifyDocumentChange } from "./documentNotificationEmail";
import { isFundRequestStep2DocumentName } from "./fundRequestDocuments";

type PandaDocDocumentDetails = {
  id?: string;
  status?: string;
  name?: string;
  date_created?: string;
  date_modified?: string;
  date_completed?: string;
  expiration_date?: string;
  recipients?: Array<{
    email?: string;
    first_name?: string;
    last_name?: string;
    role?: string;
    roles?: string[];
    signing_order?: number;
    has_completed?: boolean;
    completed?: boolean;
    signature_date?: string | null;
  }>;
};

export function mapDocumentRow(row: Record<string, unknown>, signatureStatusOverride?: string | null) {
  const status =
    signatureStatusOverride ??
    (row.status
      ? String(row.status)
      : row.requires_signature
        ? "document.sent"
        : "document.completed");
  return {
    id: String(row.id ?? ""),
    fundId: row.fund_id == null ? null : String(row.fund_id),
    name: String(row.name ?? ""),
    category: String(row.category ?? "Other"),
    fileUrl: String(row.file_url ?? ""),
    requiresSignature: Boolean(row.requires_signature ?? false),
    status,
    signingUrl: row.signing_url == null ? null : String(row.signing_url),
    downloadUrl: status === "document.completed" && row.file_url ? String(row.file_url) : null,
    dateSent: row.created_at ?? null,
    dateCompleted: status === "document.completed" ? row.updated_at ?? row.created_at ?? null : null,
    expirationDate: null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? row.created_at ?? new Date().toISOString()),
    recipients: [],
  };
}

function isSignupRegistrationDocument(row: Record<string, unknown>): boolean {
  const category = String(row?.category || "").trim().toLowerCase();
  const name = String(row?.name || "").trim().toLowerCase();
  return category === "registration" || name.includes("signup agreement");
}

/**
 * Terminal PandaDoc statuses. Once a local document_signatures row reaches
 * one of these, the PandaDoc poll must never overwrite it with a transient
 * status — except allowing correction of premature `document.completed` back
 * to `document.in_progress` when a counter-signer (Admin Signer) is still pending.
 * See shouldSkipPandaDocStatusOverwrite in pandaDocSignup.ts.
 */

async function activateInvestorAfterSignupCompletion(db: unknown, userId: number, atIso: string): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) return;
  const client = db as {
    from: (table: string) => {
      update: (payload: Record<string, unknown>) => {
        eq: (col: string, val: number) => Promise<unknown>;
      };
    };
  };
  await client
    .from("investors")
    .update({ kyc_status: "verified", status: "active", updated_at: atIso })
    .eq("investor_id", userId);
  await client
    .from("accounts")
    .update({ status: "active", updated_at: atIso })
    .eq("investor_id", userId);
}

export function mapDocumentWithPandaDoc(row: Record<string, unknown>, details?: PandaDocDocumentDetails | null) {
  if (!details) return mapDocumentRow(row);
  const derivedStatus = derivePandaDocEffectiveStatus(String(details.status || row.status || "document.draft"), details.recipients);
  const status = coalescePandaDocStatus(String(row.status || ""), derivedStatus);
  return {
    id: String(row.id ?? ""),
    fundId: row.fund_id == null ? null : String(row.fund_id),
    name: String(details.name || row.name || ""),
    category: String(row.category ?? "Other"),
    fileUrl: String(row.file_url ?? ""),
    requiresSignature: Boolean(row.requires_signature ?? false),
    status,
    signingUrl: row.signing_url == null ? null : String(row.signing_url),
    downloadUrl: status === "document.completed" && row.file_url ? String(row.file_url) : null,
    dateSent: details.date_created ?? row.created_at ?? null,
    dateCompleted: details.date_completed ?? (status === "document.completed" ? row.updated_at ?? row.created_at ?? null : null),
    expirationDate: details.expiration_date ?? null,
    createdAt: String(details.date_created ?? row.created_at ?? new Date().toISOString()),
    updatedAt: String(details.date_modified ?? row.updated_at ?? row.created_at ?? new Date().toISOString()),
    recipients: (details.recipients || []).map((recipient) => ({
      email: String(recipient.email || ""),
      firstName: String(recipient.first_name || ""),
      lastName: String(recipient.last_name || ""),
      role: String(recipient.role || ""),
      signingOrder: recipient.signing_order == null ? undefined : Number(recipient.signing_order),
    })),
  };
}

function documentVisibleToUser(row: Record<string, unknown>, userId: number): boolean {
  return row.user_id == null || Number(row.user_id) === userId;
}

export type MappedInvestorDocument = ReturnType<typeof mapDocumentRow> | ReturnType<typeof mapDocumentWithPandaDoc>;

const DRAFT_DOCUMENT_STATUS = "document.draft";

export type AdminDraftDocument = MappedInvestorDocument & {
  userId: number;
  userDisplayName: string;
  userEmail: string;
};

function isDraftDocumentStatus(status: unknown): boolean {
  return String(status ?? "").trim().toLowerCase() === DRAFT_DOCUMENT_STATUS;
}

async function mapDocumentRowWithPandaDocSync(
  db: unknown,
  row: Record<string, unknown>,
  nowIso: string
): Promise<MappedInvestorDocument> {
  const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
  if (pandadocDocumentId === "") return mapDocumentRow(row);
  try {
    const details = (await fetchPandaDocDocumentDetailsRateLimited(pandadocDocumentId)) as PandaDocDocumentDetails;
    const newStatus = derivePandaDocEffectiveStatus(String(details.status || "").trim(), details.recipients);
    const previousStatus = String(row.status || "");
    if (
      newStatus !== "" &&
      newStatus !== previousStatus &&
      !shouldSkipPandaDocStatusOverwrite(previousStatus, newStatus)
    ) {
      const updateClient = db as {
        from: (table: string) => {
          update: (payload: Record<string, unknown>) => {
            eq: (col: string, val: unknown) => Promise<unknown>;
          };
        };
      };
      await updateClient
        .from("document_signatures")
        .update({
          status: newStatus,
          signed_at: newStatus === "document.completed" ? nowIso : null,
          updated_at: nowIso,
        })
        .eq("id", row.id);
      if (newStatus === "document.completed" && isSignupRegistrationDocument(row)) {
        await activateInvestorAfterSignupCompletion(db, Number(row.user_id), nowIso);
      }
      row.status = newStatus;
      row.updated_at = nowIso;

      const recipientId = Number(row.user_id);
      if (Number.isFinite(recipientId) && recipientId > 0) {
        notifyDocumentChange(db as Parameters<typeof notifyDocumentChange>[0], {
          userId: recipientId,
          documentId: String(row.id ?? ""),
          name: String(row.name ?? ""),
          status: newStatus,
          previousStatus,
          category: row.category == null ? null : String(row.category),
          eventType: "status_changed",
        });
      }
    }
    return mapDocumentWithPandaDoc(row, details);
  } catch {
    return mapDocumentRow(row);
  }
}

function buildUserDisplayName(row: Record<string, unknown>): string {
  const firstName = String(row.first_name ?? "").trim();
  const lastName = String(row.last_name ?? "").trim();
  const displayName = `${firstName} ${lastName}`.trim();
  if (displayName !== "") return displayName;
  const username = String(row.username ?? "").trim();
  if (username !== "") return username;
  const email = String(row.email ?? "").trim();
  if (email !== "") return email;
  return `User ${String(row.id ?? "")}`;
}

export async function countDraftDocumentsForAdmin(db: unknown): Promise<number> {
  const client = db as {
    from: (table: string) => {
      select: (cols: string, opts?: { count: string; head: boolean }) => {
        is: (col: string, val: unknown) => {
          eq: (col: string, val: string) => Promise<{ count: number | null; error: { message: string } | null }>;
        };
      };
    };
  };

  const result = await client
    .from("document_signatures")
    .select("id", { count: "exact", head: true })
    .is("user_id", "not.null")
    .eq("status", DRAFT_DOCUMENT_STATUS);
  if (result.error) {
    throw new Error(result.error.message || "Failed to count draft documents");
  }
  return result.count ?? 0;
}

/**
 * Fast local count of primary fund agreements awaiting Admin Signer.
 * Avoids PandaDoc API calls so the nav badge stays responsive.
 */
export async function countAwaitingAdminSignatureDocumentsForAdmin(db: unknown): Promise<number> {
  const client = db as {
    from: (table: string) => {
      select: (cols: string) => {
        is: (col: string, val: unknown) => {
          eq: (col: string, val: string) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
        };
      };
    };
  };

  const result = await client
    .from("document_signatures")
    .select("id,name,category,status")
    .is("user_id", "not.null")
    .eq("status", "document.in_progress");
  if (result.error) {
    throw new Error(result.error.message || "Failed to count documents awaiting admin signature");
  }

  return (result.data || []).filter((row) => {
    if (!isFundRequestDocumentRow(row)) return false;
    if (isFundRequestStep2DocumentName(row.name)) return false;
    return true;
  }).length;
}

export async function listDraftDocumentsForAdmin(db: unknown): Promise<AdminDraftDocument[]> {
  const client = db as {
    from: (table: string) => {
      select: (cols: string) => {
        is: (col: string, val: unknown) => {
          eq: (col: string, val: string) => {
            order: (
              col: string,
              opts: { ascending: boolean }
            ) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
          };
        };
      };
    };
  };

  const docsResult = await client
    .from("document_signatures")
    .select("*")
    .is("user_id", "not.null")
    .eq("status", DRAFT_DOCUMENT_STATUS)
    .order("created_at", { ascending: false });
  if (docsResult.error) {
    throw new Error(docsResult.error.message || "Failed to load draft documents");
  }

  const rows = docsResult.data || [];
  if (rows.length === 0) return [];

  // Draft list uses local DB status only — avoid parallel PandaDoc sync (sandbox: 10 req/min).
  const mapped = rows.map((row) => mapDocumentRow(row));
  const draftRows = rows
    .map((row, index) => ({ row, document: mapped[index] }))
    .filter(({ document }) => isDraftDocumentStatus(document.status));

  if (draftRows.length === 0) return [];

  const userIds = [...new Set(draftRows.map(({ row }) => Number(row.user_id)).filter((id) => Number.isFinite(id) && id > 0))];
  const usersClient = db as {
    from: (table: string) => {
      select: (cols: string) => {
        in: (col: string, vals: number[]) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
      };
    };
  };
  const usersResult = await usersClient.from("users").select("id,username,email,first_name,last_name").in("id", userIds);
  if (usersResult.error) {
    throw new Error(usersResult.error.message || "Failed to load users for draft documents");
  }

  const usersById = new Map<number, Record<string, unknown>>();
  for (const userRow of usersResult.data || []) {
    const id = Number(userRow.id);
    if (Number.isFinite(id) && id > 0) usersById.set(id, userRow);
  }

  return draftRows.map(({ row, document }) => {
    const userId = Number(row.user_id);
    const userRow = usersById.get(userId);
    const userDisplayName = userRow == null ? `User ${String(userId)}` : buildUserDisplayName(userRow);
    const userEmail = userRow == null ? "" : String(userRow.email ?? "").trim();
    return {
      ...document,
      userId,
      userDisplayName,
      userEmail,
    };
  });
}

const AWAITING_ADMIN_SIGNATURE_CANDIDATE_STATUSES = new Set([
  "document.in_progress",
  "document.viewed",
  "document.sent",
  "document.waiting_approval",
]);

/** Cap live PandaDoc repair calls so this admin list never hangs on rate limits. */
const AWAITING_ADMIN_PANDADOC_REPAIR_LIMIT = 3;
const AWAITING_ADMIN_PANDADOC_REPAIR_TIMEOUT_MS = 4000;

function isFundRequestDocumentRow(row: Record<string, unknown>): boolean {
  const category = String(row.category ?? "").trim().toLowerCase();
  if (category === "fund request") {
    return true;
  }
  const name = String(row.name ?? "").trim().toLowerCase();
  return name.includes("fund request agreement");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("PandaDoc details timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

/** Fund dual-signer docs waiting for Admin Signer after the investor finished. */
export async function listAwaitingAdminSignatureDocumentsForAdmin(db: unknown): Promise<AdminDraftDocument[]> {
  const client = db as {
    from: (table: string) => {
      select: (cols: string) => {
        is: (col: string, val: unknown) => {
          order: (
            col: string,
            opts: { ascending: boolean }
          ) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
        };
      };
    };
  };

  const docsResult = await client
    .from("document_signatures")
    .select("*")
    .is("user_id", "not.null")
    .order("updated_at", { ascending: false });
  if (docsResult.error) {
    throw new Error(docsResult.error.message || "Failed to load documents awaiting admin signature");
  }

  const candidates = (docsResult.data || []).filter((row) => {
    if (!isFundRequestDocumentRow(row)) return false;
    // Step 2 purchase docs are not Admin Signer countersign targets.
    if (isFundRequestStep2DocumentName(row.name)) return false;
    const status = String(row.status ?? "").trim().toLowerCase();
    return AWAITING_ADMIN_SIGNATURE_CANDIDATE_STATUSES.has(status);
  });
  if (candidates.length === 0) return [];

  const awaitingById = new Map<string, { row: Record<string, unknown>; document: ReturnType<typeof mapDocumentRow> }>();

  // Fast path: trust local in_progress (set when investor finished Client signing).
  for (const row of candidates) {
    const status = String(row.status ?? "").trim().toLowerCase();
    if (status !== "document.in_progress") continue;
    const id = String(row.id ?? "");
    if (id === "") continue;
    awaitingById.set(id, { row, document: mapDocumentRow(row, "document.in_progress") });
  }

  // Limited repair for recent sent/viewed rows that may still lag after Client finish.
  // Never block the admin page on a full PandaDoc walk of every candidate.
  // Skip live repair entirely when local in_progress rows already exist — keeps
  // this endpoint fast under polling.
  if (awaitingById.size > 0) {
    const awaitingRows = [...awaitingById.values()];
    const userIds = [
      ...new Set(awaitingRows.map(({ row }) => Number(row.user_id)).filter((id) => Number.isFinite(id) && id > 0)),
    ];
    const usersClient = db as {
      from: (table: string) => {
        select: (cols: string) => {
          in: (col: string, vals: number[]) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
        };
      };
    };
    const usersResult = await usersClient.from("users").select("id,username,email,first_name,last_name").in("id", userIds);
    if (usersResult.error) {
      throw new Error(usersResult.error.message || "Failed to load users for awaiting-admin documents");
    }

    const usersById = new Map<number, Record<string, unknown>>();
    for (const userRow of usersResult.data || []) {
      const id = Number(userRow.id);
      if (Number.isFinite(id) && id > 0) usersById.set(id, userRow);
    }

    return awaitingRows.map(({ row, document }) => {
      const userId = Number(row.user_id);
      const userRow = usersById.get(userId);
      const userDisplayName = userRow == null ? `User ${String(userId)}` : buildUserDisplayName(userRow);
      const userEmail = userRow == null ? "" : String(userRow.email ?? "").trim();
      return {
        ...document,
        userId,
        userDisplayName,
        userEmail,
      };
    });
  }

  const repairCandidates = candidates
    .filter((row) => {
      const status = String(row.status ?? "").trim().toLowerCase();
      if (status === "document.in_progress") return false;
      return String(row.pandadoc_document_id || "").trim() !== "";
    })
    .slice(0, AWAITING_ADMIN_PANDADOC_REPAIR_LIMIT);

  for (const row of repairCandidates) {
    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    try {
      const details = (await withTimeout(
        fetchPandaDocDocumentDetailsRateLimited(pandadocDocumentId),
        AWAITING_ADMIN_PANDADOC_REPAIR_TIMEOUT_MS,
      )) as PandaDocDocumentDetails;
      const effectiveStatus = derivePandaDocEffectiveStatus(String(details.status || ""), details.recipients);
      const include = effectiveStatus === "document.in_progress" || isPandaDocAwaitingAdminSigner(details);
      if (!include) continue;

      const previousStatus = String(row.status || "");
      const statusToPersist = "document.in_progress";
      if (
        statusToPersist !== previousStatus &&
        !shouldSkipPandaDocStatusOverwrite(previousStatus, statusToPersist)
      ) {
        const nowIso = new Date().toISOString();
        const updateClient = db as {
          from: (table: string) => {
            update: (payload: Record<string, unknown>) => {
              eq: (col: string, val: unknown) => Promise<unknown>;
            };
          };
        };
        await updateClient
          .from("document_signatures")
          .update({
            status: statusToPersist,
            signed_at: null,
            updated_at: nowIso,
          })
          .eq("id", row.id);
        row.status = statusToPersist;
        row.updated_at = nowIso;
      }

      const id = String(row.id ?? "");
      if (id !== "") {
        awaitingById.set(id, { row, document: mapDocumentRow(row, "document.in_progress") });
      }
    } catch {
      // Skip slow/failed PandaDoc lookups; local in_progress rows already included.
    }
  }

  const awaitingRows = [...awaitingById.values()];
  if (awaitingRows.length === 0) return [];

  const userIds = [
    ...new Set(awaitingRows.map(({ row }) => Number(row.user_id)).filter((id) => Number.isFinite(id) && id > 0)),
  ];
  const usersClient = db as {
    from: (table: string) => {
      select: (cols: string) => {
        in: (col: string, vals: number[]) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
      };
    };
  };
  const usersResult = await usersClient.from("users").select("id,username,email,first_name,last_name").in("id", userIds);
  if (usersResult.error) {
    throw new Error(usersResult.error.message || "Failed to load users for awaiting-admin documents");
  }

  const usersById = new Map<number, Record<string, unknown>>();
  for (const userRow of usersResult.data || []) {
    const id = Number(userRow.id);
    if (Number.isFinite(id) && id > 0) usersById.set(id, userRow);
  }

  return awaitingRows.map(({ row, document }) => {
    const userId = Number(row.user_id);
    const userRow = usersById.get(userId);
    const userDisplayName = userRow == null ? `User ${String(userId)}` : buildUserDisplayName(userRow);
    const userEmail = userRow == null ? "" : String(userRow.email ?? "").trim();
    return {
      ...document,
      userId,
      userDisplayName,
      userEmail,
    };
  });
}

export async function listDocumentsForUser(
  db: unknown,
  userId: number,
  options?: { includeSharedInvestorDocument?: boolean },
): Promise<MappedInvestorDocument[]> {
  if (!Number.isFinite(userId) || userId <= 0) {
    throw new Error("Valid userId is required");
  }

  const client = db as {
    from: (table: string) => {
      select: (cols: string) => {
        order: (col: string, opts: { ascending: boolean }) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
      };
    };
  };

  const docsResult = await client
    .from("document_signatures")
    .select("*")
    .order("created_at", { ascending: false });
  if (docsResult.error) {
    throw new Error(docsResult.error.message || "Failed to load documents");
  }

  const docs = (docsResult.data || []).filter((row) => documentVisibleToUser(row, userId));

  // Do not call PandaDoc from the per-user list path for personal docs — it serializes
  // behind sandbox rate limits. Status is updated on /sign, webhooks, and admin repair.
  const mapped = docs.map((row) => mapDocumentRow(row));

  // Portal-wide completed PandaDoc (PANDADOC_INVESTOR_DOCUMENT_ID) for investor /documents.
  if (options?.includeSharedInvestorDocument === true) {
    try {
      const shared = await getSharedInvestorDocumentForPortal();
      if (shared != null) {
        mapped.push(shared);
      }
    } catch (error) {
      console.warn("Failed to attach shared investor document to documents list.", error);
    }
  }

  return mapped;
}
