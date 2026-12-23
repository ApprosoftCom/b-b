import { Router } from "express";
import jwt from "jsonwebtoken";
import { getReactiveClient } from "../../reactive";
import {
  coalescePandaDocStatus,
  createSignupPandaDoc,
  derivePandaDocEffectiveStatus,
  fetchPandaDocDocumentDetailsRateLimited,
  fetchPandaDocDocumentStatus,
  getPandaDocConnection,
  getPandaDocInvestorDocumentId,
  isSharedInvestorDocumentClientId,
  resolvePandaDocSigningRecipientEmail,
  resolvePandaDocStatusAfterRecipientSign,
  shouldSkipPandaDocStatusOverwrite,
} from "../../services/pandaDocSignup";
import { listDocumentsForUser } from "../../services/investorDocumentsService";
import { notifyDocumentChange } from "../../services/documentNotificationEmail";
import {
  extractFundRequestIdFromDocumentName,
  findNextFundRequestStep2DocumentForUser,
  isFundRequestPrimaryDocumentName,
  isFundRequestStep2DocumentName,
} from "../../services/fundRequestDocuments";

export const documentsRoutes = Router();

type AccessJwtPayload = { sub: string; type?: string };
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

const PANDADOC_FALLBACK_STATUS = "document.draft";

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function getAccessToken(req: any): string | null {
  const auth = req.headers?.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const c = req.cookies?.access_token;
  return typeof c === "string" && c ? c : null;
}

function getAuthenticatedUserId(req: any): number | null {
  try {
    const token = getAccessToken(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    const id = Number(payload.sub);
    return Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

function mapDocumentRow(row: any, signatureStatusOverride?: string | null) {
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

function isSignupRegistrationDocument(row: any): boolean {
  const category = String(row?.category || "").trim().toLowerCase();
  const name = String(row?.name || "").trim().toLowerCase();
  return category === "registration" || name.includes("signup agreement");
}

async function activateInvestorAfterSignupCompletion(db: any, userId: number, atIso: string): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) return;
  await db
    .from("investors")
    .update({ kyc_status: "verified", status: "active", updated_at: atIso })
    .eq("investor_id", userId);
  await db
    .from("accounts")
    .update({ status: "active", updated_at: atIso })
    .eq("investor_id", userId);
}

/**
 * After an embedded recipient finishes signing, resolve status quickly.
 * Primary dual-signer fund agreements skip PandaDoc polling entirely.
 */
async function resolveStatusAfterEmbeddedSign(
  pandadocDocumentId: string,
  options: { isPrimaryFundAgreement: boolean; isFundStep2: boolean; isSignup: boolean },
): Promise<string> {
  if (options.isPrimaryFundAgreement) {
    // Client just finished; Admin Signer is still pending. Avoid multi-minute sandbox polls.
    return "document.in_progress";
  }

  return resolvePandaDocStatusAfterRecipientSign(pandadocDocumentId, {
    preferCompletedOnLag: options.isFundStep2 || options.isSignup,
    forceInProgress: false,
  });
}

async function fetchPandaDocDocumentDetails(pandadocDocumentId: string): Promise<PandaDocDocumentDetails> {
  const { apiKey, baseUrl } = getPandaDocConnection();
  const detailsRes = await fetch(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/details`, {
    method: "GET",
    headers: {
      Authorization: `API-Key ${apiKey}`,
      "Content-Type": "application/json",
      accept: "application/json",
    },
  });
  if (!detailsRes.ok) throw new Error(`PandaDoc details failed (${detailsRes.status})`);
  return (await detailsRes.json()) as PandaDocDocumentDetails;
}

function mapDocumentWithPandaDoc(row: any, details?: PandaDocDocumentDetails | null) {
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

async function listDocuments(req: any, res: any) {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const documents = await listDocumentsForUser(db, userId, { includeSharedInvestorDocument: true });
    return res.json({ success: true, data: { documents } });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load documents",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

documentsRoutes.get("/api/documents", listDocuments);

async function getDocumentById(req: any, res: any) {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: "Invalid document id" });

    const doc = await db.from("document_signatures").select("*").eq("id", id).limit(1).maybeSingle();
    if (doc.error) return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    if (!doc.data) return res.status(404).json({ success: false, message: "Document not found" });

    const row = doc.data;
    if (row.user_id != null && Number(row.user_id) !== userId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const pandadocDocumentId = String(row.pandadoc_document_id || "").trim();
    if (pandadocDocumentId !== "") {
      try {
        const details = await fetchPandaDocDocumentDetails(pandadocDocumentId);
        const derivedStatus = derivePandaDocEffectiveStatus(String(details.status || "").trim(), details.recipients);
        const previousStatus = String(row.status || "");
        const newStatus = coalescePandaDocStatus(previousStatus, derivedStatus);
        // Hard terminal statuses must not be overwritten by transient PandaDoc
        // noise. Allow correcting a premature local `document.completed` back to
        // `document.in_progress` when Admin Signer has not finished yet.
        // Also allow promoting stale local `document.viewed` / `document.sent`
        // to `document.in_progress` after the Client has signed — and never
        // downgrade local in_progress back to viewed/sent while PandaDoc lags.
        if (
          newStatus !== "" &&
          newStatus !== previousStatus &&
          !shouldSkipPandaDocStatusOverwrite(previousStatus, derivedStatus)
        ) {
          const nowIso = new Date().toISOString();
          await db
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
          if (row.user_id != null) {
            notifyDocumentChange(db, {
              userId: Number(row.user_id),
              documentId: row.id,
              name: String(row.name ?? ""),
              status: newStatus,
              previousStatus,
              category: row.category == null ? null : String(row.category),
              eventType: "status_changed",
            });
          }
        }
        return res.json({
          success: true,
          data: { document: mapDocumentWithPandaDoc(row, details) },
        });
      } catch {
        // Fallback to stored row if PandaDoc is unavailable.
      }
    }

    const signature =
      row.user_id != null && Number(row.user_id) === userId
        ? {
            status: String(row.status ?? "Pending"),
            signedAt: row.signed_at ?? null,
            signedFileUrl: row.signed_file_url ?? null,
          }
        : null;

    return res.json({
      success: true,
      data: { document: mapDocumentRow(row), signature },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to load document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

documentsRoutes.get("/api/documents/:id", getDocumentById);

documentsRoutes.post("/api/documents/:id/sign", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: "Invalid document id" });

    const doc = await db
      .from("document_signatures")
      .select("id,user_id,requires_signature,pandadoc_document_id,category,name,status")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (doc.error) return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    if (!doc.data) return res.status(404).json({ success: false, message: "Document not found" });
    if (doc.data.user_id == null || Number(doc.data.user_id) !== userId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    if (!doc.data.requires_signature) return res.status(422).json({ success: false, message: "Document does not require signature" });

    const previousStatus = String(doc.data.status ?? "");
    const pandadocDocumentId = String(doc.data.pandadoc_document_id || "").trim();
    const documentName = String(doc.data.name || "");
    const category = String(doc.data.category || "").trim().toLowerCase();
    const nameLower = documentName.trim().toLowerCase();
    const isFundRequest = category === "fund request" || nameLower.includes("fund request agreement");
    const isPrimaryFundAgreement = isFundRequest && isFundRequestPrimaryDocumentName(documentName);
    const isFundStep2 = isFundRequestStep2DocumentName(documentName);
    const isSignup = isSignupRegistrationDocument(doc.data);

    let nextStatus = "document.completed";
    if (pandadocDocumentId !== "") {
      nextStatus = await resolveStatusAfterEmbeddedSign(pandadocDocumentId, {
        isPrimaryFundAgreement,
        isFundStep2,
        isSignup,
      });
      // Safety: never leave primary dual-signer as completed after Client Finish alone.
      if (
        isPrimaryFundAgreement &&
        nextStatus !== "document.declined" &&
        nextStatus !== "document.expired" &&
        nextStatus !== "document.voided"
      ) {
        nextStatus = "document.in_progress";
      }
    }

    const nowIso = new Date().toISOString();
    const payload = {
      status: nextStatus,
      signed_at: nextStatus === "document.completed" ? nowIso : null,
      updated_at: nowIso,
    };

    const result = await db.from("document_signatures").update(payload).eq("id", id).eq("user_id", userId).select("*").limit(1).maybeSingle();
    if (result.error || !result.data) {
      return res.status(500).json({
        success: false,
        message: "Failed to sign document",
        error: result.error?.message || "Unknown error",
      });
    }
    if (nextStatus === "document.completed" && isSignupRegistrationDocument(result.data)) {
      await activateInvestorAfterSignupCompletion(db, userId, nowIso);
    }

    if (previousStatus !== nextStatus) {
      notifyDocumentChange(db, {
        userId,
        documentId: result.data.id,
        name: String(result.data.name ?? ""),
        status: nextStatus,
        previousStatus: previousStatus !== "" ? previousStatus : null,
        category: result.data.category == null ? null : String(result.data.category),
        eventType: "status_changed",
      });
    }

    let nextDocumentToSign: { id: string; name: string } | null = null;
    if (
      !isFundRequestStep2DocumentName(documentName) &&
      isFundRequestPrimaryDocumentName(documentName) &&
      (nextStatus === "document.in_progress" || nextStatus === "document.completed")
    ) {
      try {
        nextDocumentToSign = await findNextFundRequestStep2DocumentForUser(db, {
          userId,
          primaryDocumentName: documentName,
        });
      } catch (followUpError) {
        console.warn("Failed to resolve purchase step-2 document after primary sign.", followUpError);
      }
    }

    return res.json({
      success: true,
      message:
        nextStatus === "document.completed"
          ? "Document signed successfully"
          : "Signature recorded; waiting for remaining signers",
      data: {
        status: result.data.status,
        signedAt: result.data.signed_at,
        nextDocumentToSign,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to sign document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

async function createSigningSession(req: any, res: any) {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: "Invalid document id" });

    const doc = await db
      .from("document_signatures")
      .select("id,user_id,requires_signature,pandadoc_document_id,pandadoc_recipient_email,signing_url,updated_at,name,category,status")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (doc.error) return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    if (!doc.data) return res.status(404).json({ success: false, message: "Document not found" });
    if (!doc.data.requires_signature) return res.status(422).json({ success: false, message: "Document does not require signature" });

    const ownerId = doc.data.user_id == null ? null : Number(doc.data.user_id);
    if (ownerId !== null && ownerId !== userId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    if (ownerId === null) {
      return res.status(404).json({ success: false, message: "Signature record not found for user" });
    }

    // Purchase step 2 may only be signed after the investor finishes the primary agreement.
    if (isFundRequestStep2DocumentName(doc.data.name)) {
      const requestId = extractFundRequestIdFromDocumentName(doc.data.name);
      if (requestId != null) {
        const siblings = await db
          .from("document_signatures")
          .select("id,name,status")
          .eq("user_id", userId)
          .eq("category", "Fund Request")
          .order("created_at", { ascending: true });
        if (!siblings.error) {
          const suffix = `#${requestId}`;
          const primary = (siblings.data || []).find(
            (row: { name?: unknown; status?: unknown }) =>
              isFundRequestPrimaryDocumentName(row.name) && String(row.name ?? "").includes(suffix),
          );
          const primaryStatus = String(primary?.status ?? "")
            .trim()
            .toLowerCase();
          if (
            primary != null &&
            primaryStatus !== "document.in_progress" &&
            primaryStatus !== "document.completed"
          ) {
            return res.status(422).json({
              success: false,
              message: "Complete the primary fund agreement before signing step 2",
            });
          }
        }
      }
    }

    // Always create a fresh short-lived PandaDoc session URL.
    // Reusing previously stored URLs can fail after expiry or if legacy data
    // contains non-embed links.
    const pandadocDocumentId = String(doc.data.pandadoc_document_id || "").trim();
    const userRow = await db.from("users").select("email").eq("id", userId).limit(1).maybeSingle();
    const authEmail = String(userRow.data?.email || "").trim().toLowerCase();
    const recipientEmail = resolvePandaDocSigningRecipientEmail(
      String(doc.data.pandadoc_recipient_email || ""),
      authEmail,
    );
    if (!pandadocDocumentId || !recipientEmail) {
      return res.status(422).json({ success: false, message: "Document is not linked to PandaDoc signing metadata" });
    }

    const { apiKey, baseUrl } = getPandaDocConnection();
    const sessionRes = await fetch(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/session`, {
      method: "POST",
      headers: {
        Authorization: `API-Key ${apiKey}`,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        recipient: recipientEmail,
        lifetime: 900,
      }),
    });

    if (!sessionRes.ok) {
      const bodyText = await sessionRes.text();
      return res.status(502).json({
        success: false,
        message: "Failed to create PandaDoc signing session",
        error: bodyText,
      });
    }

    const sessionPayload = (await sessionRes.json()) as {
      id?: string;
      session_url?: string;
      session_view_url?: string;
      redirect_url?: string;
      url?: string;
      expires_at?: string;
    };
    const rawSessionUrl = String(
      sessionPayload.session_url
      || sessionPayload.session_view_url
      || sessionPayload.redirect_url
      || sessionPayload.url
      || ""
    ).trim();
    const sessionId = String(sessionPayload.id || "").trim();
    const sessionUrl = rawSessionUrl !== ""
      ? rawSessionUrl
      : (sessionId !== "" ? `https://app.pandadoc.com/s/${sessionId}` : "");
    const expiresAt = String(sessionPayload.expires_at || "").trim();
	
    if (!sessionUrl) {
      return res.status(502).json({ success: false, message: "PandaDoc did not return a signing session URL" });
    }

    await db
      .from("document_signatures")
      .update({ signing_url: sessionUrl, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId);

    return res.json({
      success: true,
      data: {
        sessionUrl,
        expiresAt: expiresAt || new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to create signing session",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

documentsRoutes.post("/api/documents/:id/session", createSigningSession);

async function downloadDocument(req: any, res: any) {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const rawId = String(req.params.id ?? "").trim();

    // Shared portal document (PANDADOC_INVESTOR_DOCUMENT_ID) — any authenticated user.
    if (isSharedInvestorDocumentClientId(rawId)) {
      const pandadocDocumentId = getPandaDocInvestorDocumentId();
      if (pandadocDocumentId == null) {
        return res.status(404).json({ success: false, message: "Shared investor document is not configured" });
      }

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
        return res.status(502).json({ success: false, message: "Failed to download document", error: text });
      }

      let fileBaseName = "Investor Document";
      try {
        const detailsRes = await fetch(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/details`, {
          method: "GET",
          headers: {
            Authorization: `API-Key ${apiKey}`,
            "Content-Type": "application/json",
            accept: "application/json",
          },
        });
        if (detailsRes.ok) {
          const details = (await detailsRes.json()) as { name?: string };
          const liveName = String(details.name || "").trim();
          if (liveName !== "") fileBaseName = liveName;
        }
      } catch {
        // Filename fallback is fine.
      }

      const pdfBuffer = Buffer.from(await downloadRes.arrayBuffer());
      const fileName = `${fileBaseName.replace(/[^A-Za-z0-9 ._\-]/g, "_")}.pdf`;
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      res.setHeader("Cache-Control", "private, no-store");
      return res.status(200).send(pdfBuffer);
    }

    const id = Number(rawId);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: "Invalid document id" });

    const doc = await db
      .from("document_signatures")
      .select("id,user_id,name,pandadoc_document_id,pandadoc_recipient_email")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (doc.error) return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    if (!doc.data) return res.status(404).json({ success: false, message: "Document not found" });
    const ownerId = doc.data.user_id == null ? null : Number(doc.data.user_id);
    const userResult = await db.from("users").select("id,email,investor_id").eq("id", userId).limit(1).maybeSingle();
    const currentUserEmail = String(userResult.data?.email || "").trim().toLowerCase();
    const currentInvestorId = Number(userResult.data?.investor_id ?? NaN);
    const recipientEmail = String(doc.data.pandadoc_recipient_email || "").trim().toLowerCase();

    let allowed =
      (ownerId !== null && ownerId === userId)
      || (ownerId !== null && Number.isFinite(currentInvestorId) && ownerId === currentInvestorId);

    if (!allowed) {
      allowed = currentUserEmail !== "" && recipientEmail !== "" && currentUserEmail === recipientEmail;
    }
    if (!allowed) return res.status(403).json({ success: false, message: "Forbidden" });

    const pandadocDocumentId = String(doc.data.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({ success: false, message: "Document is not linked to PandaDoc" });
    }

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
      return res.status(502).json({ success: false, message: "Failed to download document", error: text });
    }

    const pdfBuffer = Buffer.from(await downloadRes.arrayBuffer());
    const fileName = `${String(doc.data.name || "document").replace(/[^A-Za-z0-9 ._\-]/g, "_")}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to download document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

async function resendDocument(req: any, res: any) {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, message: "Invalid document id" });

    const doc = await db
      .from("document_signatures")
      .select("id,user_id,pandadoc_document_id,name,category,status")
      .eq("id", id)
      .limit(1)
      .maybeSingle();
    if (doc.error) return res.status(500).json({ success: false, message: "Failed to load document", error: doc.error.message });
    if (!doc.data) return res.status(404).json({ success: false, message: "Document not found" });
    if (doc.data.user_id == null || Number(doc.data.user_id) !== userId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const pandadocDocumentId = String(doc.data.pandadoc_document_id || "").trim();
    if (pandadocDocumentId === "") {
      return res.status(422).json({ success: false, message: "Document is not linked to PandaDoc" });
    }

    const previousStatus = String(doc.data.status ?? "");

    const { apiKey, baseUrl } = getPandaDocConnection();
    const resendRes = await fetch(`${baseUrl}/public/v1/documents/${pandadocDocumentId}/send`, {
      method: "POST",
      headers: {
        Authorization: `API-Key ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        silent: false,
        message: typeof req.body?.message === "string" && req.body.message.trim() !== "" ? req.body.message.trim() : "Please review and sign this document.",
      }),
    });
    if (!resendRes.ok) {
      const text = await resendRes.text();
      return res.status(502).json({ success: false, message: "Failed to resend document", error: text });
    }

    const nextStatus = "document.sent";
    await db
      .from("document_signatures")
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId);
    if (previousStatus !== nextStatus) {
      notifyDocumentChange(db, {
        userId,
        documentId: id,
        name: String(doc.data.name ?? ""),
        status: nextStatus,
        previousStatus,
        category: doc.data.category == null ? null : String(doc.data.category),
        eventType: "status_changed",
      });
    }
    return res.json({ success: true, message: "Document resent" });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to resend document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
}

documentsRoutes.post("/api/investor/documents", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const userId = getAuthenticatedUserId(req);
    if (userId == null) return res.status(401).json({ success: false, message: "Unauthorized" });

    const existingSignatureRows = await db
      .from("document_signatures")
      .select("id,status,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (existingSignatureRows.error) {
      return res.status(500).json({
        success: false,
        message: "Failed to check existing registration documents",
        error: existingSignatureRows.error.message,
      });
    }
    const existingSignature = (existingSignatureRows.data || []).find(
      (row: any) => String(row.status || "") !== "document.completed"
    );
    if (existingSignature?.id) {
      return res.json({
        success: true,
        data: {
          documentId: String(existingSignature.id),
          status: String(existingSignature.status || PANDADOC_FALLBACK_STATUS),
        },
      });
    }

    const userResult = await db
      .from("users")
      .select("id,email,username,first_name,last_name,role")
      .eq("id", userId)
      .limit(1)
      .maybeSingle();
    if (userResult.error || !userResult.data?.id) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const role = String(userResult.data.role || "investor").toLowerCase();
    if (role === "admin" || role === "super_admin") {
      return res.status(403).json({ success: false, message: "Registration documents are only for investors" });
    }

    const email = String(userResult.data.email || "").trim().toLowerCase();
    const username = String(userResult.data.username || "").trim();
    const firstName = String(userResult.data.first_name || "").trim();
    const lastName = String(userResult.data.last_name || "").trim();
    if (!email) return res.status(422).json({ success: false, message: "User email is required" });

    try {
      const pandaDoc = await createSignupPandaDoc({
        userId,
        email,
        firstName,
        lastName,
        username,
      });

      const signatureInsert = await db
        .from("document_signatures")
        .insert([
          {
            user_id: userId,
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
      if (signatureInsert.error || !signatureInsert.data?.id) {
        throw new Error(signatureInsert.error?.message || "Failed to create registration signature record");
      }

      notifyDocumentChange(db, {
        userId,
        documentId: signatureInsert.data.id,
        name: pandaDoc.name,
        status: pandaDoc.status,
        category: "Registration",
        eventType: "created",
      });

      return res.json({
        success: true,
        data: { documentId: String(signatureInsert.data.id), status: pandaDoc.status },
      });
    } catch (pandaError) {
      const fallbackName = `Signup Agreement - ${firstName || username || "Investor"} ${lastName || ""}`.trim();
      const fallbackInsert = await db
        .from("document_signatures")
        .insert([
          {
            user_id: userId,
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

      if (fallbackInsert.error || !fallbackInsert.data?.id) {
        return res.status(500).json({
          success: false,
          message: "Failed to create fallback registration document",
          error: fallbackInsert.error?.message || "Unknown error",
        });
      }

      notifyDocumentChange(db, {
        userId,
        documentId: fallbackInsert.data.id,
        name: fallbackName,
        status: PANDADOC_FALLBACK_STATUS,
        category: "Registration",
        eventType: "created",
      });

      console.warn("PandaDoc provisioning failed during /api/investor/documents, fallback used.", pandaError);
      return res.json({
        success: true,
        data: { documentId: String(fallbackInsert.data.id), status: PANDADOC_FALLBACK_STATUS },
      });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to create registration document",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

documentsRoutes.post("/api/webhooks/pandadoc", async (req, res) => {
  try {
    const db = getReactiveClient() as any;
    const event = String(req.body?.event || "");
    const payload = req.body?.data || req.body || {};
    const pandadocDocumentId = String(payload?.id || payload?.document_id || payload?.document?.id || "").trim();
    const statusFromPayload = String(payload?.status || payload?.document?.status || "").trim();

    if (!pandadocDocumentId) {
      return res.status(202).json({ success: true, message: "Ignored: no document id" });
    }

    const eventLower = event.toLowerCase();
    // `recipient_completed` must NOT be treated as full document completion —
    // dual-signer templates remain `document.in_progress` until Admin Signer finishes.
    let normalizedStatus = statusFromPayload.toLowerCase();
    if (normalizedStatus === "") {
      if (
        eventLower.includes("document_completed") ||
        eventLower.includes("document.completed") ||
        eventLower.endsWith(".document.completed")
      ) {
        normalizedStatus = "document.completed";
      } else if (eventLower.includes("declined")) {
        normalizedStatus = "document.declined";
      } else if (eventLower.includes("expired")) {
        normalizedStatus = "document.expired";
      } else if (
        eventLower.includes("recipient_completed") ||
        eventLower.includes("recipient.completed") ||
        eventLower.includes("state_changed") ||
        eventLower.includes("status_changed")
      ) {
        try {
          const details = await fetchPandaDocDocumentDetailsRateLimited(pandadocDocumentId);
          normalizedStatus = derivePandaDocEffectiveStatus(String(details.status || ""), details.recipients);
        } catch {
          try {
            normalizedStatus = await fetchPandaDocDocumentStatus(pandadocDocumentId);
          } catch {
            normalizedStatus = "document.in_progress";
          }
        }
      } else {
        normalizedStatus = "document.sent";
      }
    } else if (
      eventLower.includes("recipient_completed") ||
      eventLower.includes("recipient.completed") ||
      normalizedStatus === "document.viewed" ||
      normalizedStatus === "document.sent" ||
      normalizedStatus === "document.waiting_approval"
    ) {
      // Prefer recipient completion over a lagging top-level status from the payload.
      try {
        const details = await fetchPandaDocDocumentDetailsRateLimited(pandadocDocumentId);
        const derived = derivePandaDocEffectiveStatus(String(details.status || normalizedStatus), details.recipients);
        if (derived !== "") {
          normalizedStatus = derived;
        }
      } catch {
        // Keep payload status when details are unavailable.
      }
    }

    const sigRows = await db
      .from("document_signatures")
      .select("id,user_id,category,name,status")
      .eq("pandadoc_document_id", pandadocDocumentId);

    if (!sigRows.error) {
      const nowIso = new Date().toISOString();
      for (const sig of sigRows.data || []) {
        const previousStatus = String(sig.status ?? "");
        if (shouldSkipPandaDocStatusOverwrite(previousStatus, normalizedStatus)) {
          continue;
        }

        await db
          .from("document_signatures")
          .update({
            status: normalizedStatus,
            signed_at: normalizedStatus === "document.completed" ? nowIso : null,
            updated_at: nowIso,
          })
          .eq("id", sig.id);

        if (normalizedStatus === "document.completed") {
          const uid = Number(sig.user_id);
          if (Number.isFinite(uid) && uid > 0) {
            if (isSignupRegistrationDocument(sig)) {
              await activateInvestorAfterSignupCompletion(db, uid, nowIso);
            } else {
              await db.from("investors").update({ status: "active", updated_at: nowIso }).eq("investor_id", uid);
            }
          }
        }

        if (previousStatus !== normalizedStatus) {
          const uidForEmail = Number(sig.user_id);
          if (Number.isFinite(uidForEmail) && uidForEmail > 0) {
            notifyDocumentChange(db, {
              userId: uidForEmail,
              documentId: sig.id,
              name: String(sig.name ?? ""),
              status: normalizedStatus,
              previousStatus,
              category: sig.category == null ? null : String(sig.category),
              eventType: "status_changed",
            });
          }
        }
      }
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to process PandaDoc webhook",
      error: error instanceof Error ? error.message : "Unexpected error",
    });
  }
});

documentsRoutes.get("/api/investor/documents", listDocuments);
documentsRoutes.get("/api/investor/documents/:id", getDocumentById);
documentsRoutes.post("/api/investor/documents/:id/session", createSigningSession);
documentsRoutes.get("/api/documents/:id/download", downloadDocument);
documentsRoutes.post("/api/documents/:id/resend", resendDocument);
documentsRoutes.get("/api/investor/documents/:id/download", downloadDocument);
documentsRoutes.post("/api/investor/documents/:id/resend", resendDocument);
