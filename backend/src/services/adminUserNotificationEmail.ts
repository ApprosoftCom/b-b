import nodemailer from "nodemailer";

const MAX_RECIPIENTS = 100;
const MAX_SUBJECT_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 10000;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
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

function buildNotificationHtml(displayName: string, message: string): string {
  const greetingName = displayName.trim() !== "" ? escapeHtml(displayName.trim()) : "there";
  const bodyHtml = escapeHtml(message).replaceAll("\n", "<br />");

  return `
    <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#222;">
      <p>Hi ${greetingName},</p>
      <div style="margin:16px 0;">${bodyHtml}</div>
      <p style="color:#666;font-size:12px;margin-top:24px;">— Bucket And Barrel</p>
    </div>
  `;
}

export type AdminUserNotificationRecipient = {
  userId: number;
  email: string;
  displayName: string;
};

export type AdminUserNotificationSendResult = {
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  failures: Array<{ userId: number; email: string; reason: string }>;
};

export function parseAdminUserNotificationPayload(body: unknown): {
  userIds: number[];
  subject: string;
  message: string;
} {
  const rawUserIds = (body as { userIds?: unknown })?.userIds;
  if (!Array.isArray(rawUserIds) || rawUserIds.length === 0) {
    throw new Error("Select at least one user");
  }

  const userIds = Array.from(
    new Set(
      rawUserIds
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );

  if (userIds.length === 0) {
    throw new Error("Select at least one valid user");
  }
  if (userIds.length > MAX_RECIPIENTS) {
    throw new Error(`You can notify at most ${MAX_RECIPIENTS} users at once`);
  }

  const subject = String((body as { subject?: unknown })?.subject ?? "").trim();
  const message = String((body as { message?: unknown })?.message ?? "").trim();

  if (subject === "") {
    throw new Error("Subject is required");
  }
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new Error(`Subject must be ${MAX_SUBJECT_LENGTH} characters or fewer`);
  }
  if (message === "") {
    throw new Error("Message is required");
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
  }

  return { userIds, subject, message };
}

export async function sendAdminUserNotifications(params: {
  recipients: AdminUserNotificationRecipient[];
  subject: string;
  message: string;
}): Promise<AdminUserNotificationSendResult> {
  const failures: AdminUserNotificationSendResult["failures"] = [];
  let sentCount = 0;
  let skippedCount = 0;

  for (const recipient of params.recipients) {
    const email = String(recipient.email || "").trim().toLowerCase();
    if (email === "" || !email.includes("@")) {
      skippedCount += 1;
      failures.push({
        userId: recipient.userId,
        email: recipient.email,
        reason: "User has no valid email address",
      });
      continue;
    }

    const html = buildNotificationHtml(recipient.displayName, params.message);
    try {
      await sendSmtpHtmlEmail({ to: email, subject: params.subject, html });
      sentCount += 1;
    } catch (error) {
      failures.push({
        userId: recipient.userId,
        email,
        reason: error instanceof Error ? error.message : "Failed to send email",
      });
    }
  }

  return {
    sentCount,
    failedCount: failures.length,
    skippedCount,
    failures,
  };
}
