import { Router, type Request } from "express";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import { getReactiveClient } from "../../reactive";
import {
  addJiraCommentForSupportReply,
  createJiraIssueForSupportTicket,
  syncJiraIssueStatus,
  type SupportTicketForJira,
} from "../../services/jiraSupport";

export const supportRoutes = Router();

type AccessJwtPayload = { sub: string; type?: string };

const VALID_CATEGORIES = new Set(["general", "account", "funds", "documents", "technical", "other"]);
const VALID_STATUSES = new Set(["open", "in_progress", "resolved", "closed"]);

function accessSecret(): string {
  const value = process.env.JWT_ACCESS_SECRET?.trim().replace(/^"|"$/g, "");
  if (!value) throw new Error("Missing JWT_ACCESS_SECRET");
  return value;
}

function getAccessToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  const c = req.cookies?.access_token;
  return typeof c === "string" && c ? c : null;
}

function verifyAccessUserId(req: Request): number | null {
  try {
    const token = getAccessToken(req);
    if (!token) return null;
    const payload = jwt.verify(token, accessSecret()) as AccessJwtPayload;
    if (payload.type !== "access") return null;
    const userId = Number(payload.sub);
    return Number.isFinite(userId) ? userId : null;
  } catch {
    return null;
  }
}

async function verifyAdminUserId(req: Request): Promise<number | null> {
  const userId = verifyAccessUserId(req);
  if (userId === null) return null;
  const db = getReactiveClient() as any;
  const { data, error } = await db.from("users").select("id,role").eq("id", userId).maybeSingle();
  if (error || !data?.id) return null;
  const role = String(data.role || "");
  if (role !== "admin" && role !== "super_admin") return null;
  return userId;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function mapTicketRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: row.user_id != null ? Number(row.user_id) : null,
    subject: String(row.subject ?? ""),
    message: String(row.message ?? ""),
    category: String(row.category ?? "general"),
    status: String(row.status ?? "open"),
    contactName: String(row.contact_name ?? ""),
    contactEmail: String(row.contact_email ?? ""),
    adminNotes: row.admin_notes != null ? String(row.admin_notes) : null,
    jiraIssueKey: row.jira_issue_key != null ? String(row.jira_issue_key) : null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

const SUPPORT_TICKET_COLUMNS =
  "id,user_id,subject,message,category,status,contact_name,contact_email,admin_notes,jira_issue_key,created_at,updated_at";

async function persistJiraIssueKey(ticketId: number, issueKey: string): Promise<void> {
  const db = getReactiveClient() as any;
  await db
    .from("support_tickets")
    .update({ jira_issue_key: issueKey, updated_at: new Date().toISOString() })
    .eq("id", ticketId);
}

function toJiraTicketPayload(
  ticket: ReturnType<typeof mapTicketRow>,
  reporter: { email: string; name: string },
): SupportTicketForJira {
  return {
    id: ticket.id,
    userId: ticket.userId,
    subject: ticket.subject,
    message: ticket.message,
    category: ticket.category,
    status: ticket.status,
    contactName: ticket.contactName,
    contactEmail: ticket.contactEmail,
    reporterEmail: reporter.email,
    reporterName: reporter.name,
    createdAt: ticket.createdAt != null ? String(ticket.createdAt) : null,
  };
}

async function linkTicketToJira(
  ticket: ReturnType<typeof mapTicketRow>,
  source: "support" | "contact",
  reporter: { email: string; name: string },
): Promise<void> {
  try {
    const issueKey = await createJiraIssueForSupportTicket(toJiraTicketPayload(ticket, reporter), source);
    if (issueKey == null || issueKey.trim() === "") {
      return;
    }
    await persistJiraIssueKey(ticket.id, issueKey);
    ticket.jiraIssueKey = issueKey;
  } catch (error) {
    console.error(
      `[jira] Failed to create issue for support ticket #${ticket.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

async function syncReplyToJira(params: {
  ticket: ReturnType<typeof mapTicketRow>;
  senderType: "user" | "admin";
  senderName: string;
  senderEmail?: string;
  senderUserId?: number | null;
  message: string;
}): Promise<void> {
  const issueKey = params.ticket.jiraIssueKey?.trim() ?? "";
  if (issueKey === "") {
    return;
  }

  try {
    await addJiraCommentForSupportReply({
      issueKey,
      senderType: params.senderType,
      senderName: params.senderName,
      senderEmail: params.senderEmail,
      senderUserId: params.senderUserId,
      message: params.message,
      ticketId: params.ticket.id,
    });
  } catch (error) {
    console.error(
      `[jira] Failed to add comment on ${issueKey} for ticket #${params.ticket.id}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

function mapReplyRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    ticketId: Number(row.ticket_id),
    senderType: String(row.sender_type ?? "user"),
    senderUserId: row.sender_user_id != null ? Number(row.sender_user_id) : null,
    senderName: String(row.sender_name ?? ""),
    message: String(row.message ?? ""),
    createdAt: row.created_at ?? null,
  };
}

type TicketThreadMessage = {
  id: number | null;
  senderType: "user" | "admin";
  senderName: string;
  message: string;
  createdAt: string | null;
};

function toTimestamp(value: unknown): number {
  if (value == null) return 0;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortRepliesChronologically(replies: ReturnType<typeof mapReplyRow>[]) {
  return [...replies].sort((a, b) => {
    const timeDiff = toTimestamp(a.createdAt) - toTimestamp(b.createdAt);
    if (timeDiff !== 0) return timeDiff;
    if (a.senderType !== b.senderType) {
      return a.senderType === "admin" ? -1 : 1;
    }
    return a.id - b.id;
  });
}

function buildTicketThread(
  ticket: ReturnType<typeof mapTicketRow>,
  replies: ReturnType<typeof mapReplyRow>[],
): TicketThreadMessage[] {
  const thread: TicketThreadMessage[] = [
    {
      id: null,
      senderType: "user",
      senderName: ticket.contactName,
      message: ticket.message,
      createdAt: ticket.createdAt != null ? String(ticket.createdAt) : null,
    },
  ];

  const sortedReplies = sortRepliesChronologically(replies);
  const legacyAdminNotes = ticket.adminNotes?.trim() ?? "";
  const hasAdminReplyInTable = sortedReplies.some((reply) => reply.senderType === "admin");
  const legacyAlreadyStored = sortedReplies.some(
    (reply) => reply.senderType === "admin" && reply.message.trim() === legacyAdminNotes,
  );

  const mergedReplies = [...sortedReplies];

  if (legacyAdminNotes !== "" && !hasAdminReplyInTable && !legacyAlreadyStored) {
    const firstUserFollowUpIndex = mergedReplies.findIndex((reply) => reply.senderType === "user");
    const legacyReply: ReturnType<typeof mapReplyRow> = {
      id: 0,
      ticketId: ticket.id,
      senderType: "admin",
      senderUserId: null,
      senderName: "Support Team",
      message: legacyAdminNotes,
      createdAt:
        firstUserFollowUpIndex >= 0
          ? mergedReplies[firstUserFollowUpIndex].createdAt
          : ticket.updatedAt != null
            ? String(ticket.updatedAt)
            : null,
    };

    if (firstUserFollowUpIndex >= 0) {
      mergedReplies.splice(firstUserFollowUpIndex, 0, legacyReply);
    } else {
      mergedReplies.push(legacyReply);
    }
  }

  const orderedReplies = sortRepliesChronologically(mergedReplies);

  for (const reply of orderedReplies) {
    thread.push({
      id: reply.id > 0 ? reply.id : null,
      senderType: reply.senderType === "admin" ? "admin" : "user",
      senderName: reply.senderName,
      message: reply.message,
      createdAt: reply.createdAt != null ? String(reply.createdAt) : null,
    });
  }

  return thread;
}

async function loadTicketReplies(db: any, ticketId: number) {
  const result = await db
    .from("support_ticket_replies")
    .select("id,ticket_id,sender_type,sender_user_id,sender_name,message,created_at")
    .eq("ticket_id", ticketId)
    .order("created_at", { ascending: true });

  if (result.error) {
    throw new Error(result.error.message || "Failed to load ticket replies");
  }

  return (result.data || []).map((row: Record<string, unknown>) => mapReplyRow(row));
}

async function insertTicketReply(params: {
  ticketId: number;
  senderType: "user" | "admin";
  senderUserId: number | null;
  senderName: string;
  message: string;
}) {
  const db = getReactiveClient() as any;
  const insertResult = await db
    .from("support_ticket_replies")
    .insert([{
      ticket_id: params.ticketId,
      sender_type: params.senderType,
      sender_user_id: params.senderUserId,
      sender_name: params.senderName,
      message: params.message,
      created_at: new Date().toISOString(),
    }])
    .select("id,ticket_id,sender_type,sender_user_id,sender_name,message,created_at")
    .limit(1)
    .maybeSingle();

  if (insertResult.error || !insertResult.data) {
    throw new Error(insertResult.error?.message || "Failed to save ticket reply");
  }

  return mapReplyRow(insertResult.data as Record<string, unknown>);
}

async function userOwnsTicket(db: any, ticketRow: Record<string, unknown>, userId: number): Promise<boolean> {
  if (Number(ticketRow.user_id) === userId) return true;

  const userResult = await db.from("users").select("email").eq("id", userId).maybeSingle();
  if (userResult.error || !userResult.data?.email) return false;

  const userEmail = String(userResult.data.email).trim().toLowerCase();
  const ticketEmail = String(ticketRow.contact_email || "").trim().toLowerCase();
  return userEmail !== "" && userEmail === ticketEmail;
}

async function getUserEmail(db: any, userId: number): Promise<string | null> {
  const reporter = await resolveLoggedInUserReporter(db, userId);
  return reporter?.email ?? null;
}

/** Profile email/name for logged-in investors (matches /profile). */
async function resolveLoggedInUserReporter(
  db: any,
  userId: number,
): Promise<{ email: string; name: string } | null> {
  const userResult = await db
    .from("users")
    .select("id,email,first_name,last_name,investor_id")
    .eq("id", userId)
    .maybeSingle();

  if (userResult.error || !userResult.data?.id) {
    return null;
  }

  const user = userResult.data;
  let email = String(user.email ?? "").trim().toLowerCase();
  let firstName = String(user.first_name ?? "").trim();
  let lastName = String(user.last_name ?? "").trim();

  const investorId = Number(user.investor_id ?? userId);
  if (Number.isFinite(investorId)) {
    const investorResult = await db
      .from("investors")
      .select("email,first_name,last_name")
      .eq("investor_id", investorId)
      .maybeSingle();

    if (!investorResult.error && investorResult.data) {
      const investorEmail = String(investorResult.data.email ?? "").trim().toLowerCase();
      if (investorEmail !== "") {
        email = investorEmail;
      }
      const investorFirst = String(investorResult.data.first_name ?? "").trim();
      const investorLast = String(investorResult.data.last_name ?? "").trim();
      if (investorFirst !== "") firstName = investorFirst;
      if (investorLast !== "") lastName = investorLast;
    }
  }

  if (email === "") {
    return null;
  }

  const name =
    [firstName, lastName].filter((part) => part !== "").join(" ") || email;

  return { email, name };
}

async function linkGuestTicketsToUser(db: any, userId: number, userEmail: string): Promise<void> {
  await db
    .from("support_tickets")
    .update({ user_id: userId, updated_at: new Date().toISOString() })
    .eq("contact_email", userEmail)
    .is("user_id", null);
}

async function loadTicketsForUser(db: any, userId: number) {
  const userEmail = await getUserEmail(db, userId);
  if (userEmail !== null) {
    await linkGuestTicketsToUser(db, userId, userEmail);
  }

  const result = await db
    .from("support_tickets")
    .select(SUPPORT_TICKET_COLUMNS)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (result.error) {
    throw new Error(result.error.message || "Failed to load support tickets");
  }

  return (result.data || []).map((row: Record<string, unknown>) => mapTicketRow(row));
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
    auth: { user: smtpUsername, pass: smtpPassword },
  });

  await transport.sendMail({
    from: smtpFrom,
    to: params.to,
    subject: params.subject,
    html: params.html,
  });
}

function buildTicketEmailHtml(ticket: ReturnType<typeof mapTicketRow>): string {
  return `
    <h2>New Support Ticket #${ticket.id}</h2>
    <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;">
      <tr><td><strong>Subject</strong></td><td>${escapeHtml(ticket.subject)}</td></tr>
      <tr><td><strong>Category</strong></td><td>${escapeHtml(ticket.category)}</td></tr>
      <tr><td><strong>From</strong></td><td>${escapeHtml(ticket.contactName)} &lt;${escapeHtml(ticket.contactEmail)}&gt;</td></tr>
      <tr><td><strong>User ID</strong></td><td>${ticket.userId != null ? String(ticket.userId) : "Guest"}</td></tr>
      <tr><td valign="top"><strong>Message</strong></td><td style="white-space:pre-wrap;">${escapeHtml(ticket.message)}</td></tr>
    </table>
    <p style="color:#666;font-size:12px;">Submitted at ${escapeHtml(String(ticket.createdAt ?? ""))}</p>
  `;
}

function buildReplyEmailHtml(
  ticket: ReturnType<typeof mapTicketRow>,
  replyMessage: string,
  adminName: string,
): string {
  const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
  const supportUrl = ticket.userId != null ? `${frontendUrl}/support` : `${frontendUrl}/contact`;

  return `
    <h2>Reply to your support ticket #${ticket.id}</h2>
    <p>Hi ${escapeHtml(ticket.contactName)},</p>
    <p>Our support team has replied to your ticket <strong>${escapeHtml(ticket.subject)}</strong>.</p>
    <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;margin:16px 0;">
      <tr><td valign="top"><strong>Your message</strong></td><td style="white-space:pre-wrap;">${escapeHtml(ticket.message)}</td></tr>
      <tr><td valign="top"><strong>Support reply</strong></td><td style="white-space:pre-wrap;">${escapeHtml(replyMessage)}</td></tr>
      <tr><td><strong>Status</strong></td><td>${escapeHtml(ticket.status.replace("_", " "))}</td></tr>
    </table>
    <p>
      <a href="${escapeHtml(supportUrl)}">View your tickets</a>
    </p>
    <p style="color:#666;font-size:12px;">— ${escapeHtml(adminName)}, Bucket And Barrel Support</p>
  `;
}

async function notifyUserOfReply(
  ticket: ReturnType<typeof mapTicketRow>,
  replyMessage: string,
  adminName: string,
): Promise<void> {
  const to = String(ticket.contactEmail || "").trim().toLowerCase();
  if (!to) return;

  const html = buildReplyEmailHtml(ticket, replyMessage, adminName);
  const subject = `Re: [Support] #${ticket.id}: ${ticket.subject}`;

  await sendSmtpHtmlEmail({ to, subject, html });
}

async function notifyAdminUsers(ticket: ReturnType<typeof mapTicketRow>): Promise<void> {
  const db = getReactiveClient() as any;
  const adminsResult = await db
    .from("users")
    .select("email,first_name,last_name,role")
    .in("role", ["admin", "super_admin"]);

  if (adminsResult.error) return;

  const recipients = (adminsResult.data || [])
    .map((row: { email?: string }) => String(row.email || "").trim().toLowerCase())
    .filter((email: string) => email !== "");

  const uniqueRecipients = Array.from(new Set<string>(recipients));
  if (uniqueRecipients.length === 0) return;

  const html = buildTicketEmailHtml(ticket);
  const subject = `[Support] #${ticket.id}: ${ticket.subject}`;

  await Promise.all(
    uniqueRecipients.map((to) => sendSmtpHtmlEmail({ to, subject, html }))
  );
}

function buildUserReplyEmailHtml(
  ticket: ReturnType<typeof mapTicketRow>,
  replyMessage: string,
  userName: string,
): string {
  const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
  const adminUrl = `${frontendUrl}/admin/support-tickets`;

  return `
    <h2>User replied to support ticket #${ticket.id}</h2>
    <p><strong>${escapeHtml(userName)}</strong> sent a new reply on ticket <strong>${escapeHtml(ticket.subject)}</strong>.</p>
    <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;margin:16px 0;">
      <tr><td><strong>Contact</strong></td><td>${escapeHtml(ticket.contactName)} &lt;${escapeHtml(ticket.contactEmail)}&gt;</td></tr>
      <tr><td><strong>Status</strong></td><td>${escapeHtml(ticket.status.replace("_", " "))}</td></tr>
      <tr><td valign="top"><strong>User reply</strong></td><td style="white-space:pre-wrap;">${escapeHtml(replyMessage)}</td></tr>
    </table>
    <p><a href="${escapeHtml(adminUrl)}">Open support tickets</a></p>
  `;
}

async function notifyAdminsOfUserReply(
  ticket: ReturnType<typeof mapTicketRow>,
  replyMessage: string,
  userName: string,
): Promise<void> {
  const db = getReactiveClient() as any;
  const adminsResult = await db
    .from("users")
    .select("email")
    .in("role", ["admin", "super_admin"]);

  if (adminsResult.error) return;

  const uniqueRecipients = Array.from(
    new Set<string>(
      (adminsResult.data || [])
        .map((row: { email?: string }) => String(row.email || "").trim().toLowerCase())
        .filter((email: string) => email !== ""),
    ),
  );
  if (uniqueRecipients.length === 0) return;

  const html = buildUserReplyEmailHtml(ticket, replyMessage, userName);
  const subject = `[Support Reply] #${ticket.id}: ${ticket.subject}`;

  await Promise.all(uniqueRecipients.map((to) => sendSmtpHtmlEmail({ to, subject, html })));
}

async function insertTicket(params: {
  userId: number | null;
  subject: string;
  message: string;
  category: string;
  contactName: string;
  contactEmail: string;
}) {
  const db = getReactiveClient() as any;
  const now = new Date().toISOString();
  const insertResult = await db
    .from("support_tickets")
    .insert([{
      user_id: params.userId,
      subject: params.subject,
      message: params.message,
      category: params.category,
      status: "open",
      contact_name: params.contactName,
      contact_email: params.contactEmail,
      created_at: now,
      updated_at: now,
    }])
    .select(SUPPORT_TICKET_COLUMNS)
    .limit(1)
    .maybeSingle();

  if (insertResult.error || !insertResult.data) {
    throw new Error(insertResult.error?.message || "Failed to create support ticket");
  }

  return mapTicketRow(insertResult.data as Record<string, unknown>);
}

supportRoutes.post("/api/public/support-tickets", async (req, res) => {
  try {
    const subject = String(req.body?.subject || "").trim();
    const message = String(req.body?.message || "").trim();
    const category = String(req.body?.category || "general").trim().toLowerCase();
    const contactName = String(req.body?.contactName || req.body?.name || "").trim();
    const contactEmail = String(req.body?.contactEmail || req.body?.email || "").trim().toLowerCase();

    if (!subject || !message || !contactName || !contactEmail) {
      return res.status(400).json({
        success: false,
        message: "Name, email, subject, and message are required.",
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      return res.status(400).json({ success: false, message: "A valid email address is required." });
    }

    if (!VALID_CATEGORIES.has(category)) {
      return res.status(400).json({ success: false, message: "Invalid category." });
    }

    const optionalUserId = verifyAccessUserId(req);
    const ticket = await insertTicket({
      userId: optionalUserId,
      subject,
      message,
      category,
      contactName,
      contactEmail,
    });

    try {
      await notifyAdminUsers(ticket);
    } catch {
      // Ticket is saved; email failure should not block the user response.
    }

    void linkTicketToJira(ticket, "contact", {
      email: contactEmail,
      name: contactName,
    });

    return res.json({
      success: true,
      message: "Your support request has been submitted. We will get back to you soon.",
      data: { ticket },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.post("/api/support/tickets", async (req, res) => {
  try {
    const userId = verifyAccessUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const subject = String(req.body?.subject || "").trim();
    const message = String(req.body?.message || "").trim();
    const category = String(req.body?.category || "general").trim().toLowerCase();

    if (!subject || !message) {
      return res.status(400).json({ success: false, message: "Subject and message are required." });
    }

    if (!VALID_CATEGORIES.has(category)) {
      return res.status(400).json({ success: false, message: "Invalid category." });
    }

    const db = getReactiveClient() as any;
    const reporter = await resolveLoggedInUserReporter(db, userId);

    if (reporter == null) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const ticket = await insertTicket({
      userId,
      subject,
      message,
      category,
      contactName: reporter.name,
      contactEmail: reporter.email,
    });

    try {
      await notifyAdminUsers(ticket);
    } catch {
      // Ticket is saved; email failure should not block the user response.
    }

    void linkTicketToJira(ticket, "support", reporter);

    return res.json({
      success: true,
      message: "Your support request has been submitted.",
      data: { ticket },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.get("/api/support/tickets", async (req, res) => {
  try {
    const userId = verifyAccessUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const db = getReactiveClient() as any;
    const tickets = await loadTicketsForUser(db, userId);
    return res.json({ success: true, data: { tickets } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.get("/api/support/tickets/:id/replies", async (req, res) => {
  try {
    const userId = verifyAccessUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const ticketId = Number(req.params.id);
    if (!Number.isFinite(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket id" });
    }

    const db = getReactiveClient() as any;
    const ticketResult = await db
      .from("support_tickets")
      .select(SUPPORT_TICKET_COLUMNS)
      .eq("id", ticketId)
      .maybeSingle();

    if (ticketResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load support ticket" });
    }
    if (!ticketResult.data?.id) {
      return res.status(404).json({ success: false, message: "Support ticket not found" });
    }
    if (!(await userOwnsTicket(db, ticketResult.data, userId))) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const ticket = mapTicketRow(ticketResult.data as Record<string, unknown>);
    const replies = await loadTicketReplies(db, ticketId);

    return res.json({
      success: true,
      data: {
        ticket,
        thread: buildTicketThread(ticket, replies),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.post("/api/support/tickets/:id/replies", async (req, res) => {
  try {
    const userId = verifyAccessUserId(req);
    if (userId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const ticketId = Number(req.params.id);
    if (!Number.isFinite(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket id" });
    }

    const message = String(req.body?.message || "").trim();
    if (!message) {
      return res.status(400).json({ success: false, message: "Reply message is required." });
    }

    const db = getReactiveClient() as any;
    const ticketResult = await db
      .from("support_tickets")
      .select(SUPPORT_TICKET_COLUMNS)
      .eq("id", ticketId)
      .maybeSingle();

    if (ticketResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load support ticket" });
    }
    if (!ticketResult.data?.id) {
      return res.status(404).json({ success: false, message: "Support ticket not found" });
    }
    if (!(await userOwnsTicket(db, ticketResult.data, userId))) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const reporter = await resolveLoggedInUserReporter(db, userId);
    if (reporter == null) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const senderName = reporter.name;

    const reply = await insertTicketReply({
      ticketId,
      senderType: "user",
      senderUserId: userId,
      senderName,
      message,
    });

    const currentStatus = String(ticketResult.data.status || "open");
    const nextStatus = currentStatus === "resolved" || currentStatus === "closed" ? "open" : currentStatus;
    const now = new Date().toISOString();

    const updateResult = await db
      .from("support_tickets")
      .update({ status: nextStatus, updated_at: now })
      .eq("id", ticketId)
      .select(SUPPORT_TICKET_COLUMNS)
      .limit(1)
      .maybeSingle();

    const ticket = mapTicketRow((updateResult.data ?? ticketResult.data) as Record<string, unknown>);

    try {
      await notifyAdminsOfUserReply(ticket, message, senderName);
    } catch {
      // Reply is saved; email failure should not block the user response.
    }

    void syncReplyToJira({
      ticket,
      senderType: "user",
      senderName,
      senderEmail: reporter.email,
      senderUserId: userId,
      message,
    });

    return res.json({
      success: true,
      message: "Your reply has been sent to support.",
      data: { ticket, reply },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.get("/api/admin/support-tickets", async (req, res) => {
  try {
    const adminId = await verifyAdminUserId(req);
    if (adminId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const db = getReactiveClient() as any;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const status = String(req.query.status || "").trim();
    const search = String(req.query.search || "").trim().toLowerCase();

    let query = db
      .from("support_tickets")
      .select(SUPPORT_TICKET_COLUMNS)
      .order("created_at", { ascending: false });

    if (status && status !== "all") {
      query = query.eq("status", status);
    }

    const result = await query;
    if (result.error) {
      return res.status(500).json({ success: false, message: "Failed to load support tickets" });
    }

    let rows = (result.data || []).map((row: Record<string, unknown>) => mapTicketRow(row));

    if (search) {
      rows = rows.filter((ticket: ReturnType<typeof mapTicketRow>) => {
        const haystack = [
          ticket.subject,
          ticket.message,
          ticket.contactName,
          ticket.contactEmail,
          ticket.category,
          String(ticket.id),
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(search);
      });
    }

    const total = rows.length;
    const offset = (page - 1) * limit;
    const tickets = rows.slice(offset, offset + limit);

    return res.json({
      success: true,
      data: {
        tickets,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.get("/api/admin/support-tickets/:id/replies", async (req, res) => {
  try {
    const adminId = await verifyAdminUserId(req);
    if (adminId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const ticketId = Number(req.params.id);
    if (!Number.isFinite(ticketId)) {
      return res.status(400).json({ success: false, message: "Invalid ticket id" });
    }

    const db = getReactiveClient() as any;
    const ticketResult = await db
      .from("support_tickets")
      .select(SUPPORT_TICKET_COLUMNS)
      .eq("id", ticketId)
      .maybeSingle();

    if (ticketResult.error) {
      return res.status(500).json({ success: false, message: "Failed to load support ticket" });
    }
    if (!ticketResult.data?.id) {
      return res.status(404).json({ success: false, message: "Support ticket not found" });
    }

    const ticket = mapTicketRow(ticketResult.data as Record<string, unknown>);
    const replies = await loadTicketReplies(db, ticketId);

    return res.json({
      success: true,
      data: {
        ticket,
        thread: buildTicketThread(ticket, replies),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});

supportRoutes.patch("/api/admin/support-tickets/:id", async (req, res) => {
  try {
    const adminId = await verifyAdminUserId(req);
    if (adminId === null) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ success: false, message: "Ticket id is required" });
    }

    const statusRaw = req.body?.status != null ? String(req.body.status).trim().toLowerCase() : null;
    const adminNotes = req.body?.adminNotes != null ? String(req.body.adminNotes).trim() : null;

    if (statusRaw !== null && !VALID_STATUSES.has(statusRaw)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }

    const db = getReactiveClient() as any;
    const existing = await db
      .from("support_tickets")
      .select(SUPPORT_TICKET_COLUMNS)
      .eq("id", id)
      .maybeSingle();

    if (existing.error) {
      return res.status(500).json({ success: false, message: "Failed to load support ticket" });
    }
    if (!existing.data?.id) {
      return res.status(404).json({ success: false, message: "Support ticket not found" });
    }

    const previousStatus = String(existing.data.status ?? "open");
    const previousNotes = existing.data.admin_notes != null ? String(existing.data.admin_notes).trim() : "";
    const replyChanged = adminNotes !== null && adminNotes.trim() !== "" && adminNotes.trim() !== previousNotes;

    const updatePayload: Record<string, string> = { updated_at: new Date().toISOString() };
    if (statusRaw !== null) updatePayload.status = statusRaw;
    if (adminNotes !== null) updatePayload.admin_notes = adminNotes;

    const updateResult = await db
      .from("support_tickets")
      .update(updatePayload)
      .eq("id", id)
      .select(SUPPORT_TICKET_COLUMNS)
      .limit(1)
      .maybeSingle();

    if (updateResult.error || !updateResult.data) {
      return res.status(500).json({ success: false, message: "Failed to update support ticket" });
    }

    const ticket = mapTicketRow(updateResult.data as Record<string, unknown>);

    if (replyChanged) {
      try {
        const adminResult = await db
          .from("users")
          .select("first_name,last_name,email")
          .eq("id", adminId)
          .maybeSingle();

        const adminName = adminResult.data
          ? [adminResult.data.first_name, adminResult.data.last_name]
              .map((v: unknown) => String(v || "").trim())
              .filter((v: string) => v !== "")
              .join(" ") || String(adminResult.data.email || "Support Team")
          : "Support Team";
        const adminEmail = adminResult.data
          ? String(adminResult.data.email ?? "").trim().toLowerCase()
          : "";

        await insertTicketReply({
          ticketId: Number(id),
          senderType: "admin",
          senderUserId: adminId,
          senderName: adminName,
          message: adminNotes.trim(),
        });

        await notifyUserOfReply(ticket, adminNotes.trim(), adminName);

        void syncReplyToJira({
          ticket,
          senderType: "admin",
          senderName: adminName,
          senderEmail: adminEmail,
          senderUserId: adminId,
          message: adminNotes.trim(),
        });
      } catch {
        // Reply is saved; email failure should not block the admin response.
      }
    }

    if (statusRaw !== null && statusRaw !== previousStatus && ticket.jiraIssueKey) {
      void syncJiraIssueStatus(ticket.jiraIssueKey, statusRaw).catch((error) => {
        console.error(
          `[jira] Failed to sync status on ${ticket.jiraIssueKey}:`,
          error instanceof Error ? error.message : error,
        );
      });
    }

    return res.json({
      success: true,
      message: replyChanged ? "Ticket updated and reply sent to the user." : "Ticket updated.",
      data: { ticket },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error";
    return res.status(500).json({ success: false, message: msg });
  }
});
