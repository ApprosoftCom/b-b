import nodemailer from "nodemailer";
import { hasTransactionalConsent } from "./consentService";

export const DOCUMENT_NOTIFICATION_TEMPLATE_ID = 18;

export type DocumentEventType = "created" | "status_changed";

export type DocumentChangeNotifyParams = {
	userId: number;
	documentId: string | number;
	name: string;
	status: string | null;
	eventType: DocumentEventType;
	previousStatus?: string | null;
	category?: string | null;
};

type DbClient = {
	from: (table: string) => any;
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
	document_id: string;
	document_name: string;
	document_status: string;
	document_status_label: string;
	document_category: string;
	event_type: string;
	event_label: string;
	event_text: string;
	previous_status: string;
	portal_url: string;
	documents_url: string;
	investor_name: string;
	investor_email: string;
};

function escapeHtml(value: string): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function normalizeStatus(status: string | null | undefined): string {
	return String(status ?? "").trim();
}

export function formatDocumentStatusLabel(status: string | null | undefined): string {
	const normalized = normalizeStatus(status).toLowerCase();
	switch (normalized) {
		case "document.draft":
			return "Draft";
		case "document.sent":
			return "Sent";
		case "document.viewed":
			return "Viewed";
		case "document.completed":
			return "Completed";
		case "document.signed":
			return "Signed";
		case "document.declined":
			return "Declined";
		case "document.expired":
			return "Expired";
		case "document.uploaded":
			return "Uploaded";
		case "document.waiting_signature":
			return "Waiting for signature";
		case "":
			return "Pending";
		default:
			return normalized.replace(/^document\./, "").replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
	}
}

function applyTemplateShortcodes(template: string, params: TemplateShortcodeParams): string {
	return template
		.replaceAll("{id}", params.id ?? "")
		.replaceAll("{username}", params.username)
		.replaceAll("{email}", params.email)
		.replaceAll("{firstname}", params.firstName)
		.replaceAll("{lastname}", params.lastName)
		.replaceAll("{phone}", params.phone ?? "")
		.replaceAll("{date_of_birth}", params.date_of_birth ?? "")
		.replaceAll("{address_one}", params.address_one ?? "")
		.replaceAll("{address_two}", params.address_two ?? "")
		.replaceAll("{city}", params.city ?? "")
		.replaceAll("{state}", params.state ?? "")
		.replaceAll("{zip_code}", params.zip_code ?? "")
		.replaceAll("{country}", params.country ?? "")
		.replaceAll("{record_email}", params.record_email ?? "")
		.replaceAll("{state_of_residence}", params.state_of_residence ?? "")
		.replaceAll("{reset_url}", params.reset_url ?? "")
		.replaceAll("{new_password}", params.new_password ?? "")
		.replaceAll("{document_id}", params.document_id)
		.replaceAll("{document_name}", params.document_name)
		.replaceAll("{document_status}", params.document_status)
		.replaceAll("{document_status_label}", params.document_status_label)
		.replaceAll("{document_category}", params.document_category)
		.replaceAll("{event_type}", params.event_type)
		.replaceAll("{event_label}", params.event_label)
		.replaceAll("{event_text}", params.event_text)
		.replaceAll("{previous_status}", params.previous_status)
		.replaceAll("{portal_url}", params.portal_url)
		.replaceAll("{documents_url}", params.documents_url)
		.replaceAll("{investor_name}", params.investor_name)
		.replaceAll("{investor_email}", params.investor_email);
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

async function loadEmailTemplate(
	db: DbClient,
	id: string
): Promise<{ subject: string; body: string } | null> {
	const result = await db
		.from("email_templates")
		.select("subject,body")
		.eq("id", id)
		.limit(1)
		.maybeSingle();
	if (result.error || !result.data) return null;

	const subject = String(result.data.subject ?? "").trim();
	const body = String(result.data.body ?? "").trim();
	if (subject === "" || body === "") return null;

	return { subject, body };
}

function buildFallbackHtml(
	params: DocumentChangeNotifyParams,
	user: { firstName: string; lastName: string },
	portalUrl: string
): string {
	const documentsUrl = `${portalUrl}/documents`;
	const displayName =
		[user.firstName, user.lastName]
			.map((p) => String(p ?? "").trim())
			.filter((p) => p !== "")
			.join(" ") || "Investor";
	const statusLabel = formatDocumentStatusLabel(params.status);
	const docName = String(params.name || "").trim() || "Document";

	if (params.eventType === "created") {
		return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>A new document, <strong>${escapeHtml(docName)}</strong>, is available on your Bucket And Barrel portal.</p>
<ul>
  <li><strong>Status:</strong> ${escapeHtml(statusLabel)}</li>
</ul>
<p>You can review it on your <a href="${escapeHtml(documentsUrl)}">documents page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
	}

	return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>The status of your document <strong>${escapeHtml(docName)}</strong> has been updated.</p>
<ul>
  <li><strong>New status:</strong> ${escapeHtml(statusLabel)}</li>
</ul>
<p>You can review the latest status on your <a href="${escapeHtml(documentsUrl)}">documents page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

/**
 * Sends an investor-facing email when a document is newly created or its
 * status changes. Uses template {@link DOCUMENT_NOTIFICATION_TEMPLATE_ID} when
 * present and falls back to built-in HTML otherwise.
 *
 * Requires granted transactional communications consent and the profile
 * "Email on new document available" preference.
 *
 * Non-fatal: callers should treat all failures as warnings and never block the
 * triggering request on this email.
 */
export async function sendDocumentChangeEmail(
	db: DbClient,
	params: DocumentChangeNotifyParams
): Promise<void> {
	const userId = Number(params.userId);
	if (!Number.isFinite(userId) || userId <= 0) return;

	const hasConsent = await hasTransactionalConsent(db, userId);
	if (!hasConsent) {
		console.info(
			`Document notification email skipped (event=${params.eventType}, doc=${String(params.documentId)}): user ${userId} has not granted transactional communications consent`
		);
		return;
	}

	const userRow = await db
		.from("users")
		.select("id,email,username,first_name,last_name,notify_new_document")
		.eq("id", userId)
		.limit(1)
		.maybeSingle();
	if (userRow.error || !userRow.data) {
		console.warn(
			`Document notification email skipped (event=${params.eventType}, doc=${String(params.documentId)}): user ${userId} not found`,
			userRow.error?.message ?? ""
		);
		return;
	}

	const optIn = userRow.data.notify_new_document;
	if (optIn === false) {
		console.info(
			`Document notification email skipped (event=${params.eventType}, doc=${String(params.documentId)}): user ${userId} opted out of new-document emails`
		);
		return;
	}

	const email = String(userRow.data.email ?? "").trim().toLowerCase();
	if (email === "") {
		console.warn(
			`Document notification email skipped (event=${params.eventType}, doc=${String(params.documentId)}): user ${userId} has no email on record`
		);
		return;
	}

	const firstName = String(userRow.data.first_name ?? "").trim();
	const lastName = String(userRow.data.last_name ?? "").trim();
	const username = String(userRow.data.username ?? "").trim();
	const investorName = [firstName, lastName].filter((p) => p !== "").join(" ") || username || "Investor";

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);
	const documentsUrl = `${portalUrl}/documents`;
	const statusLabel = formatDocumentStatusLabel(params.status);
	const previousStatusLabel = formatDocumentStatusLabel(params.previousStatus ?? "");

	const shortcodes: TemplateShortcodeParams = {
		id: null,
		username,
		email,
		firstName,
		lastName,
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
		new_password: null,
		document_id: String(params.documentId ?? ""),
		document_name: String(params.name ?? ""),
		document_status: normalizeStatus(params.status),
		document_status_label: statusLabel,
		document_category: String(params.category ?? ""),
		event_type: params.eventType,
		event_label: params.eventType === "created" ? "New document available" : "Document status updated",
		event_text:
			statusLabel === "Draft"
				? "your document will available after admin review on"
				: "is available on",
		previous_status: previousStatusLabel,
		portal_url: portalUrl,
		documents_url: documentsUrl,
		investor_name: investorName,
		investor_email: email,
	};

	const template = await loadEmailTemplate(db, String(DOCUMENT_NOTIFICATION_TEMPLATE_ID));

	const defaultSubject =
		params.eventType === "created"
			? `New document available — ${params.name || "Document"}`
			: `Document status updated — ${params.name || "Document"}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildFallbackHtml(params, { firstName, lastName }, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await sendSmtpHtmlEmail({ to: email, subject, html });
	console.info(
		`Document notification email sent (event=${params.eventType}, doc=${String(params.documentId)}, to=${email}, status=${normalizeStatus(params.status)})`
	);
}

/**
 * Fire-and-forget wrapper. Never throws; logs failures as warnings.
 */
export function notifyDocumentChange(db: DbClient, params: DocumentChangeNotifyParams): void {
	void sendDocumentChangeEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(
			`Document notification email failed (event=${params.eventType}, doc=${String(params.documentId)}):`,
			message
		);
	});
}
