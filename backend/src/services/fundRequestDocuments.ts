import { declinePandaDocDocument } from "./pandaDocSignup";
import { notifyDocumentChange } from "./documentNotificationEmail";

const FUND_REQUEST_CATEGORY = "Fund Request";

const TERMINAL_DOCUMENT_STATUSES = new Set([
  "document.completed",
  "document.declined",
  "document.expired",
]);

const SIGNABLE_FOLLOW_UP_STATUSES = new Set([
  "document.sent",
  "document.viewed",
  "document.waiting_approval",
  "document.in_progress",
]);

type FundRequestDocumentRow = {
  id: unknown;
  pandadoc_document_id?: unknown;
  name?: unknown;
  status?: unknown;
  category?: unknown;
  user_id?: unknown;
  fund_id?: unknown;
};

export function fundRequestDocNameSuffix(requestId: string): string {
  return `#${String(requestId).trim()}`;
}

export function extractFundRequestIdFromDocumentName(name: unknown): string | null {
  const match = String(name ?? "").match(/#(\d+)\s*$/);
  if (match == null) return null;
  const id = String(match[1] ?? "").trim();
  return id !== "" ? id : null;
}

export function isFundRequestStep2DocumentName(name: unknown): boolean {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .includes("step 2");
}

export function isFundRequestPrimaryDocumentName(name: unknown): boolean {
  const normalized = String(name ?? "")
    .trim()
    .toLowerCase();
  if (!normalized.includes("fund request agreement")) {
    return false;
  }
  return !normalized.includes("step 2");
}

export function matchFundRequestDocument(
  docs: FundRequestDocumentRow[],
  requestId: string,
  userId: number,
  fundId: string | number,
): FundRequestDocumentRow | null {
  const matches = matchAllFundRequestDocuments(docs, requestId, userId, fundId);
  if (matches.length === 0) return null;
  // Prefer the primary (step 1) agreement when multiple docs share a request id.
  const primary = matches.find((doc) => isFundRequestPrimaryDocumentName(doc.name));
  return primary ?? matches[0] ?? null;
}

export function matchAllFundRequestDocuments(
  docs: FundRequestDocumentRow[],
  requestId: string,
  userId: number,
  fundId: string | number,
): FundRequestDocumentRow[] {
  if (docs.length === 0) return [];

  const suffix = fundRequestDocNameSuffix(requestId);
  const byRequestId = docs.filter((doc) => String(doc.name ?? "").includes(suffix));
  if (byRequestId.length > 0) {
    return byRequestId;
  }

  const fundIdStr = String(fundId);
  return docs.filter(
    (doc) => Number(doc.user_id) === userId && String(doc.fund_id ?? "") === fundIdStr,
  );
}

export async function findFundRequestDocumentSignature(
  db: any,
  params: { requestId: string; userId: number; fundId: string | number },
): Promise<FundRequestDocumentRow | null> {
  const docs = await listFundRequestDocumentSignatures(db, params);
  return matchFundRequestDocument(docs, params.requestId, params.userId, params.fundId);
}

export async function listFundRequestDocumentSignatures(
  db: any,
  params: { requestId: string; userId: number; fundId: string | number },
): Promise<FundRequestDocumentRow[]> {
  const result = await db
    .from("document_signatures")
    .select("id,pandadoc_document_id,name,status,category,user_id,fund_id")
    .eq("category", FUND_REQUEST_CATEGORY)
    .eq("user_id", params.userId)
    .eq("fund_id", params.fundId)
    .order("created_at", { ascending: true });

  if (result.error) {
    throw new Error(result.error.message || "Failed to load fund request document");
  }

  return matchAllFundRequestDocuments(result.data || [], params.requestId, params.userId, params.fundId);
}

/**
 * After the investor finishes the primary purchase agreement, find the step-2
 * document that should open next (if still signable).
 */
export async function findNextFundRequestStep2DocumentForUser(
  db: any,
  params: { userId: number; primaryDocumentName: string },
): Promise<{ id: string; name: string } | null> {
  if (!isFundRequestPrimaryDocumentName(params.primaryDocumentName)) {
    return null;
  }

  const requestId = extractFundRequestIdFromDocumentName(params.primaryDocumentName);
  if (requestId == null) {
    return null;
  }

  const suffix = fundRequestDocNameSuffix(requestId);
  const result = await db
    .from("document_signatures")
    .select("id,name,status,category,user_id")
    .eq("user_id", params.userId)
    .eq("category", FUND_REQUEST_CATEGORY)
    .order("created_at", { ascending: true });

  if (result.error) {
    throw new Error(result.error.message || "Failed to load follow-up fund documents");
  }

  const step2 = (result.data || []).find((row: FundRequestDocumentRow) => {
    const name = String(row.name ?? "");
    if (!name.includes(suffix)) return false;
    if (!isFundRequestStep2DocumentName(name)) return false;
    const status = String(row.status ?? "")
      .trim()
      .toLowerCase();
    return SIGNABLE_FOLLOW_UP_STATUSES.has(status);
  });

  if (step2 == null) {
    return null;
  }

  const id = String(step2.id ?? "").trim();
  const name = String(step2.name ?? "").trim();
  if (id === "" || name === "") {
    return null;
  }

  return { id, name };
}

/**
 * When an admin rejects a fund cashflow request, mark all linked PandaDoc
 * agreements for that request as declined (step 1 and step 2).
 */
export async function declineFundRequestDocumentOnReject(
  db: any,
  params: { requestId: string; userId: number; fundId: string | number; rejectionReason: string },
): Promise<void> {
  const docs = await listFundRequestDocumentSignatures(db, params);
  if (docs.length === 0) return;

  for (const doc of docs) {
    const signatureId = String(doc.id ?? "").trim();
    if (signatureId === "") continue;

    const currentStatus = String(doc.status ?? "").trim().toLowerCase();
    if (TERMINAL_DOCUMENT_STATUSES.has(currentStatus)) continue;

    const pandadocDocumentId = String(doc.pandadoc_document_id ?? "").trim();
    if (pandadocDocumentId !== "") {
      try {
        await declinePandaDocDocument(pandadocDocumentId, params.rejectionReason);
      } catch (error) {
        console.warn(
          `PandaDoc decline failed for fund request ${params.requestId} (document ${pandadocDocumentId}).`,
          error,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const updateResult = await db
      .from("document_signatures")
      .update({ status: "document.declined", updated_at: nowIso })
      .eq("id", signatureId);

    if (updateResult.error) {
      console.warn(
        `Failed to update local document status for fund request ${params.requestId}:`,
        updateResult.error.message,
      );
      continue;
    }

    const userIdForEmail = Number(doc.user_id);
    if (Number.isFinite(userIdForEmail) && userIdForEmail > 0) {
      notifyDocumentChange(db, {
        userId: userIdForEmail,
        documentId: signatureId,
        name: String(doc.name ?? ""),
        status: "document.declined",
        previousStatus: currentStatus !== "" ? currentStatus : null,
        category: "Fund Request",
        eventType: "status_changed",
      });
    }
  }
}
