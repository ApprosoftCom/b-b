import nodemailer from "nodemailer";
import { hasTransactionalConsent } from "./consentService";

/** Admin-editable template titles (optional; built-in HTML is used when missing). */
export const SHARE_PURCHASE_APPROVED_TEMPLATE_ID = 6;
export const SHARE_PURCHASE_REJECTED_TEMPLATE_ID = 7;
export const SHARE_PURCHASE_SUBMITTED_TEMPLATE_ID = 8;
export const SHARE_PURCHASE_ADMIN_NOTIFY_TEMPLATE_ID = 9;
export const WITHDRAWAL_SUBMITTED_TEMPLATE_ID = 10;
export const WITHDRAWAL_ADMIN_NOTIFY_TEMPLATE_ID = 11;
export const SHARE_PURCHASE_ADMIN_APPROVED_TEMPLATE_ID = 12;
export const SHARE_PURCHASE_ADMIN_REJECTED_TEMPLATE_ID = 13;
export const WITHDRAWAL_APPROVED_TEMPLATE_ID = 14;
export const WITHDRAWAL_ADMIN_APPROVED_TEMPLATE_ID = 15;
export const WITHDRAWAL_REJECTED_TEMPLATE_ID = 16;
export const WITHDRAWAL_ADMIN_REJECTED_TEMPLATE_ID = 17;

export type FundRequestEmailStatus = "approved" | "rejected" | "submitted";

export type FundRequestAdminNotifyParams = {
	investorEmail: string;
	investorFirstName: string;
	investorLastName: string;
	fundName: string;
	requestType: string;
	amount: string;
	shares: string | null;
	requestId: string;
	rejectionReason?: string | null;
};

/** @deprecated Use `FundRequestAdminNotifyParams`. Kept for backwards compatibility. */
export type SharePurchaseAdminNotifyParams = FundRequestAdminNotifyParams;

export type FundRequestStatusEmailParams = {
	status: FundRequestEmailStatus;
	toEmail: string;
	firstName: string;
	lastName: string;
	fundName: string;
	requestType: string;
	amount: string;
	shares: string | null;
	rejectionReason?: string | null;
	requestId: string;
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
	fund_name: string;
	request_type: string;
	request_type_label: string;
	amount: string;
	shares: string;
	rejection_reason: string;
	request_id: string;
	status: string;
	portal_url: string;
	transactions_url: string;
	investor_name: string;
	investor_email: string;
	admin_url: string;
};

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function formatRequestTypeLabel(requestType: string): string {
	const normalized = String(requestType || "").trim().toLowerCase();
	if (normalized === "add_funds") return "Purchase shares";
	if (normalized === "withdrawal") return "Withdrawal";
	return normalized.replace(/_/g, " ");
}

function formatCurrency(amount: string): string {
	const num = Number(amount);
	if (!Number.isFinite(num)) return amount;
	return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(num);
}

function formatSharesLabel(shares: string | null): string {
	if (shares == null || String(shares).trim() === "") return "—";
	const count = Number(shares);
	if (!Number.isFinite(count) || count <= 0) return "—";
	const rounded = Number(count.toFixed(2));
	return `${rounded.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} share${rounded === 1 ? "" : "s"}`;
}

function applyTemplateShortcodes(templateBody: string, user: TemplateShortcodeParams): string {
	return templateBody
		.replaceAll("{id}", user.id ?? "")
		.replaceAll("{username}", user.username)
		.replaceAll("{email}", user.email)
		.replaceAll("{firstname}", user.firstName)
		.replaceAll("{lastname}", user.lastName)
		.replaceAll("{phone}", user.phone ?? "")
		.replaceAll("{date_of_birth}", user.date_of_birth ?? "")
		.replaceAll("{address_one}", user.address_one ?? "")
		.replaceAll("{address_two}", user.address_two ?? "")
		.replaceAll("{city}", user.city ?? "")
		.replaceAll("{state}", user.state ?? "")
		.replaceAll("{zip_code}", user.zip_code ?? "")
		.replaceAll("{country}", user.country ?? "")
		.replaceAll("{record_email}", user.record_email ?? "")
		.replaceAll("{state_of_residence}", user.state_of_residence ?? "")
		.replaceAll("{reset_url}", user.reset_url ?? "")
		.replaceAll("{new_password}", user.new_password ?? "")
		.replaceAll("{fund_name}", user.fund_name)
		.replaceAll("{request_type}", user.request_type)
		.replaceAll("{request_type_label}", user.request_type_label)
		.replaceAll("{amount}", user.amount)
		.replaceAll("{shares}", user.shares)
		.replaceAll("{rejection_reason}", user.rejection_reason)
		.replaceAll("{request_id}", user.request_id)
		.replaceAll("{status}", user.status)
		.replaceAll("{portal_url}", user.portal_url)
		.replaceAll("{transactions_url}", user.transactions_url)
		.replaceAll("{investor_name}", user.investor_name)
		.replaceAll("{investor_email}", user.investor_email)
		.replaceAll("{admin_url}", user.admin_url);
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

function buildFallbackEmailHtml(params: FundRequestStatusEmailParams, portalUrl: string): string {
	const nameParts = [params.firstName, params.lastName]
		.map((part) => String(part).trim())
		.filter((part) => part !== "");
	const displayName = (nameParts.join(" ") || "Investor").trim();
	const fundName = escapeHtml(params.fundName || "Fund");
	const amount = escapeHtml(formatCurrency(params.amount));
	const shares = escapeHtml(formatSharesLabel(params.shares));
	const requestId = escapeHtml(params.requestId);
	const transactionsUrl = `${portalUrl}/transactions`;

	if (params.status === "approved") {
		const requestKind = String(params.requestType || "").trim().toLowerCase();
		if (requestKind === "withdrawal") {
			return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Your <strong>withdrawal request</strong> for <strong>${fundName}</strong> has been <strong>approved</strong>.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
</ul>
<p>The proceeds will be settled per fund redemption terms and will be reflected in your account ledger. You can review activity on your <a href="${escapeHtml(transactionsUrl)}">transactions page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
		}

		return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Your <strong>share purchase request</strong> for <strong>${fundName}</strong> has been <strong>approved</strong>.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
</ul>
<p>Your investment will be reflected in your account ledger. You can review activity on your <a href="${escapeHtml(transactionsUrl)}">transactions page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
	}

	if (params.status === "submitted") {
		const requestKind = String(params.requestType || "").trim().toLowerCase();
		if (requestKind === "withdrawal") {
			return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>We have received your <strong>withdrawal request</strong> for <strong>${fundName}</strong>. It is now pending review.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
</ul>
<p>Withdrawals are subject to fund redemption terms and typically process in 5–10 business days. You will receive a follow-up email once your request has been processed. You can track status on your <a href="${escapeHtml(transactionsUrl)}">transactions page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
		}

		return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>We have received your <strong>share purchase request</strong> for <strong>${fundName}</strong>. It is now pending review.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
</ul>
<p>You will receive a follow-up email once your request has been processed. You can track status on your <a href="${escapeHtml(transactionsUrl)}">transactions page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
	}

	const reason =
		params.rejectionReason != null && String(params.rejectionReason).trim() !== ""
			? escapeHtml(String(params.rejectionReason).trim())
			: "No additional reason was provided.";

	const requestKind = String(params.requestType || "").trim().toLowerCase();
	if (requestKind === "withdrawal") {
		return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Your <strong>withdrawal request</strong> for <strong>${fundName}</strong> has been <strong>declined</strong>.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
  <li><strong>Reason:</strong> ${reason}</li>
</ul>
<p>Your shares remain in the fund. If you have questions, please contact investor relations or submit a new request when ready.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
	}

	return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Your <strong>share purchase request</strong> for <strong>${fundName}</strong> has been <strong>declined</strong>.</p>
<ul>
  <li><strong>Amount:</strong> ${amount}</li>
  <li><strong>Shares:</strong> ${shares}</li>
  <li><strong>Reference:</strong> ${requestId}</li>
  <li><strong>Reason:</strong> ${reason}</li>
</ul>
<p>If you have questions, please contact investor relations or submit a new request when ready.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

function buildShortcodeParams(params: FundRequestStatusEmailParams, portalUrl: string): TemplateShortcodeParams {
	const transactionsUrl = `${portalUrl}/transactions`;
	return {
		id: null,
		username: "",
		email: params.toEmail,
		firstName: params.firstName,
		lastName: params.lastName,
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
		fund_name: params.fundName,
		request_type: params.requestType,
		request_type_label: formatRequestTypeLabel(params.requestType),
		amount: formatCurrency(params.amount),
		shares: formatSharesLabel(params.shares),
		rejection_reason: String(params.rejectionReason ?? "").trim(),
		request_id: params.requestId,
		status: params.status,
		portal_url: portalUrl,
		transactions_url: transactionsUrl,
		investor_name: [params.firstName, params.lastName]
			.map((part) => String(part).trim())
			.filter((part) => part !== "")
			.join(" "),
		investor_email: params.toEmail,
		admin_url: `${portalUrl}/admin/requests`,
	};
}

/**
 * Whether investor-facing fund-request emails may be sent. Requires granted
 * transactional communications consent and the profile email preference.
 */
async function shouldNotifyInvestor(db: unknown, toEmail: string): Promise<boolean> {
	const client = db as {
		from: (table: string) => {
			select: (cols: string) => {
				eq: (col: string, val: string) => {
					limit: (n: number) => {
						maybeSingle: () => Promise<{
							data: { id?: number | string; notify_request_updates?: boolean | null } | null;
							error: { message?: string } | null;
						}>;
					};
				};
			};
		};
	};

	try {
		const result = await client
			.from("users")
			.select("id,notify_request_updates")
			.eq("email", toEmail)
			.limit(1)
			.maybeSingle();
		if (result.error || !result.data?.id) return false;

		const userId = Number(result.data.id);
		if (!Number.isFinite(userId) || userId <= 0) return false;

		if (!(await hasTransactionalConsent(client as any, userId))) return false;

		const flag = result.data.notify_request_updates;
		if (flag === null || flag === undefined) return true;
		return Boolean(flag);
	} catch {
		return false;
	}
}

async function loadEmailTemplate(
	db: unknown,
	id: string
): Promise<{ subject: string; body: string } | null> {
	const client = db as {
		from: (table: string) => {
			select: (cols: string) => {
				eq: (col: string, val: string) => {
					limit: (n: number) => {
						maybeSingle: () => Promise<{
							data: { subject?: string; body?: string } | null;
							error: { message?: string } | null;
						}>;
					};
				};
			};
		};
	};

	const result = await client.from("email_templates").select("subject,body").eq("id", id).limit(1).maybeSingle();
	if (result.error || !result.data) return null;

	const subject = String(result.data.subject ?? "").trim();
	const body = String(result.data.body ?? "").trim();
	if (subject === "" || body === "") return null;

	return { subject, body };
}

/**
 * Sends share-purchase (add_funds) status email to the investor. Non-fatal: callers should catch/log failures.
 */
export async function sendFundRequestStatusEmail(db: unknown, params: FundRequestStatusEmailParams): Promise<void> {
	const toEmail = String(params.toEmail || "").trim().toLowerCase();
	if (toEmail === "") return;

	const requestType = String(params.requestType || "").trim().toLowerCase();
	const isWithdrawal = requestType === "withdrawal";
	const isSharePurchase = requestType === "add_funds";

	if (!isSharePurchase && !isWithdrawal) return;

	// Investor-facing fund-request emails require transactional communications
	// consent and the profile "Email on approved/rejected requests" preference.
	const optedIn = await shouldNotifyInvestor(db, toEmail);
	if (!optedIn) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);
		
	const shortcodes = buildShortcodeParams(params, portalUrl);

	const templateId = isWithdrawal
		? params.status === "approved"
			? WITHDRAWAL_APPROVED_TEMPLATE_ID
			: params.status === "rejected"
				? WITHDRAWAL_REJECTED_TEMPLATE_ID
				: WITHDRAWAL_SUBMITTED_TEMPLATE_ID
		: params.status === "approved"
			? SHARE_PURCHASE_APPROVED_TEMPLATE_ID
			: params.status === "submitted"
				? SHARE_PURCHASE_SUBMITTED_TEMPLATE_ID
				: SHARE_PURCHASE_REJECTED_TEMPLATE_ID;

	const template = await loadEmailTemplate(db, String(templateId));

	const defaultSubject = isWithdrawal
		? params.status === "approved"
			? `Withdrawal request approved — ${params.fundName}`
			: params.status === "rejected"
				? `Withdrawal request declined — ${params.fundName}`
				: `Withdrawal request received — ${params.fundName}`
		: params.status === "approved"
			? `Share purchase approved — ${params.fundName}`
			: params.status === "submitted"
				? `Share purchase request received — ${params.fundName}`
				: `Share purchase declined — ${params.fundName}`;

	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildFallbackEmailHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;
	
	await sendSmtpHtmlEmail({ to: toEmail, subject, html });
}

/**
 * Fire-and-forget wrapper for approve/reject handlers.
 */
export function notifyFundRequestStatusEmail(db: unknown, params: FundRequestStatusEmailParams): void {
	void sendFundRequestStatusEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(`Fund request ${params.status} email failed for request ${params.requestId}:`, message);
	});
}

async function loadAdminEmails(db: unknown): Promise<string[]> {
	const client = db as {
		from: (table: string) => {
			select: (cols: string) => {
				in: (
					col: string,
					values: string[]
				) => Promise<{
					data: Array<{ email?: string | null }> | null;
					error: { message?: string } | null;
				}>;
			};
		};
	};

	const result = await client.from("users").select("email").in("role", ["admin", "super_admin"]);
	if (result.error || !result.data) return [];

	const emails = result.data
		.map((row) => String(row.email ?? "").trim().toLowerCase())
		.filter((email) => email !== "");

	return Array.from(new Set<string>(emails));
}

function buildAdminFallbackHtml(params: FundRequestAdminNotifyParams, portalUrl: string): string {
	const adminUrl = `${portalUrl}/admin/requests`;
	const investorName =
		[params.investorFirstName, params.investorLastName]
			.map((part) => String(part).trim())
			.filter((part) => part !== "")
			.join(" ") || "Investor";

	const normalizedType = String(params.requestType || "").trim().toLowerCase();
	const requestLabel =
		normalizedType === "withdrawal" ? "withdrawal request" : "share purchase request";

	return `
<p>Hello Admin,</p>
<p>A new <strong>${escapeHtml(requestLabel)}</strong> has been submitted and is pending review.</p>
<ul>
  <li><strong>Investor:</strong> ${escapeHtml(investorName)} &lt;${escapeHtml(params.investorEmail)}&gt;</li>
  <li><strong>Fund:</strong> ${escapeHtml(params.fundName || "Fund")}</li>
  <li><strong>Amount:</strong> ${escapeHtml(formatCurrency(params.amount))}</li>
  <li><strong>Shares:</strong> ${escapeHtml(formatSharesLabel(params.shares))}</li>
  <li><strong>Reference:</strong> ${escapeHtml(params.requestId)}</li>
</ul>
<p>Please review and process this request from the <a href="${escapeHtml(adminUrl)}">admin requests page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

function buildAdminShortcodeParams(
	params: FundRequestAdminNotifyParams,
	portalUrl: string
): TemplateShortcodeParams {
	const transactionsUrl = `${portalUrl}/transactions`;
	const investorName =
		[params.investorFirstName, params.investorLastName]
			.map((part) => String(part).trim())
			.filter((part) => part !== "")
			.join(" ");

	return {
		id: null,
		username: "",
		email: params.investorEmail,
		firstName: params.investorFirstName,
		lastName: params.investorLastName,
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
		fund_name: params.fundName,
		request_type: params.requestType,
		request_type_label: formatRequestTypeLabel(params.requestType),
		amount: formatCurrency(params.amount),
		shares: formatSharesLabel(params.shares),
		rejection_reason: String(params.rejectionReason ?? "").trim(),
		request_id: params.requestId,
		status: "submitted",
		portal_url: portalUrl,
		transactions_url: transactionsUrl,
		investor_name: investorName,
		investor_email: params.investorEmail,
		admin_url: `${portalUrl}/admin/requests`,
	};
}

/**
 * Sends a new fund-request notification to all admins. Routes share-purchase
 * (add_funds) requests to template {@link SHARE_PURCHASE_ADMIN_NOTIFY_TEMPLATE_ID}
 * and withdrawal requests to template {@link WITHDRAWAL_ADMIN_NOTIFY_TEMPLATE_ID}.
 * Non-fatal: callers should catch/log failures.
 */
export async function sendFundRequestAdminEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	const requestType = String(params.requestType || "").trim().toLowerCase();
	const isSharePurchase = requestType === "add_funds";
	const isWithdrawal = requestType === "withdrawal";
	if (!isSharePurchase && !isWithdrawal) return;

	const recipients = await loadAdminEmails(db);
	if (recipients.length === 0) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);

	const shortcodes = buildAdminShortcodeParams(params, portalUrl);
	const templateId = isWithdrawal
		? WITHDRAWAL_ADMIN_NOTIFY_TEMPLATE_ID
		: SHARE_PURCHASE_ADMIN_NOTIFY_TEMPLATE_ID;
	const template = await loadEmailTemplate(db, String(templateId));

	const defaultSubject = isWithdrawal
		? `New withdrawal request — ${params.fundName}`
		: `New share purchase request — ${params.fundName}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildAdminFallbackHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	const logLabel = isWithdrawal ? "withdrawal" : "share-purchase";

	await Promise.all(
		recipients.map((to) =>
			sendSmtpHtmlEmail({ to, subject, html }).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "Unexpected error";
				console.warn(`Admin ${logLabel} notification failed for ${to}:`, message);
			})
		)
	);
}

/** @deprecated Use {@link sendFundRequestAdminEmail}. */
export async function sendSharePurchaseAdminEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	await sendFundRequestAdminEmail(db, params);
}

/**
 * Fire-and-forget wrapper for admin notifications on a new Purchase Share request.
 */
export function notifySharePurchaseAdmins(db: unknown, params: FundRequestAdminNotifyParams): void {
	void sendFundRequestAdminEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(`Admin share-purchase notification failed for request ${params.requestId}:`, message);
	});
}

/**
 * Fire-and-forget wrapper for admin notifications on a new Withdrawal request.
 */
export function notifyWithdrawalAdmins(db: unknown, params: FundRequestAdminNotifyParams): void {
	void sendFundRequestAdminEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(`Admin withdrawal notification failed for request ${params.requestId}:`, message);
	});
}

function buildAdminApprovedFallbackHtml(
	params: FundRequestAdminNotifyParams,
	portalUrl: string
): string {
	const adminUrl = `${portalUrl}/admin/requests`;
	const investorName =
		[params.investorFirstName, params.investorLastName]
			.map((part) => String(part).trim())
			.filter((part) => part !== "")
			.join(" ") || "Investor";

	const normalizedType = String(params.requestType || "").trim().toLowerCase();
	const requestLabel =
		normalizedType === "withdrawal" ? "withdrawal request" : "share purchase request";

	return `
<p>Hello Admin,</p>
<p>A <strong>${escapeHtml(requestLabel)}</strong> has been <strong>approved</strong>.</p>
<ul>
  <li><strong>Investor:</strong> ${escapeHtml(investorName)} &lt;${escapeHtml(params.investorEmail)}&gt;</li>
  <li><strong>Fund:</strong> ${escapeHtml(params.fundName || "Fund")}</li>
  <li><strong>Amount:</strong> ${escapeHtml(formatCurrency(params.amount))}</li>
  <li><strong>Shares:</strong> ${escapeHtml(formatSharesLabel(params.shares))}</li>
  <li><strong>Reference:</strong> ${escapeHtml(params.requestId)}</li>
</ul>
<p>You can review this and other requests on the <a href="${escapeHtml(adminUrl)}">admin requests page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

/**
 * Sends an admin notification after a share-purchase (add_funds) request has
 * been approved, using template {@link SHARE_PURCHASE_ADMIN_APPROVED_TEMPLATE_ID}.
 * Non-fatal: callers should catch/log failures.
 */
export async function sendSharePurchaseAdminApprovedEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	const requestType = String(params.requestType || "").trim().toLowerCase();
	if (requestType !== "add_funds") return;

	const recipients = await loadAdminEmails(db);
	if (recipients.length === 0) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);

	const shortcodes: TemplateShortcodeParams = {
		...buildAdminShortcodeParams(params, portalUrl),
		status: "approved",
	};
	const template = await loadEmailTemplate(db, String(SHARE_PURCHASE_ADMIN_APPROVED_TEMPLATE_ID));

	const defaultSubject = `Share purchase request approved — ${params.fundName}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildAdminApprovedFallbackHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await Promise.all(
		recipients.map((to) =>
			sendSmtpHtmlEmail({ to, subject, html }).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "Unexpected error";
				console.warn(`Admin share-purchase approved notification failed for ${to}:`, message);
			})
		)
	);
}

/**
 * Fire-and-forget wrapper: notify all admins that a share-purchase request was approved.
 */
export function notifySharePurchaseApprovedAdmins(
	db: unknown,
	params: FundRequestAdminNotifyParams
): void {
	void sendSharePurchaseAdminApprovedEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(
			`Admin share-purchase approved notification failed for request ${params.requestId}:`,
			message
		);
	});
}

/**
 * Sends an admin notification after a withdrawal request has been approved,
 * using template {@link WITHDRAWAL_ADMIN_APPROVED_TEMPLATE_ID}.
 * Non-fatal: callers should catch/log failures.
 */
export async function sendWithdrawalAdminApprovedEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	const requestType = String(params.requestType || "").trim().toLowerCase();
	if (requestType !== "withdrawal") return;

	const recipients = await loadAdminEmails(db);
	if (recipients.length === 0) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);

	const shortcodes: TemplateShortcodeParams = {
		...buildAdminShortcodeParams(params, portalUrl),
		status: "approved",
	};
	const template = await loadEmailTemplate(db, String(WITHDRAWAL_ADMIN_APPROVED_TEMPLATE_ID));

	const defaultSubject = `Withdrawal request approved — ${params.fundName}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildAdminApprovedFallbackHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await Promise.all(
		recipients.map((to) =>
			sendSmtpHtmlEmail({ to, subject, html }).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "Unexpected error";
				console.warn(`Admin withdrawal approved notification failed for ${to}:`, message);
			})
		)
	);
}

/**
 * Fire-and-forget wrapper: notify all admins that a withdrawal request was approved.
 */
export function notifyWithdrawalApprovedAdmins(
	db: unknown,
	params: FundRequestAdminNotifyParams
): void {
	void sendWithdrawalAdminApprovedEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(
			`Admin withdrawal approved notification failed for request ${params.requestId}:`,
			message
		);
	});
}

function buildAdminRejectedFallbackHtml(
	params: FundRequestAdminNotifyParams,
	portalUrl: string
): string {
	const adminUrl = `${portalUrl}/admin/requests`;
	const investorName =
		[params.investorFirstName, params.investorLastName]
			.map((part) => String(part).trim())
			.filter((part) => part !== "")
			.join(" ") || "Investor";

	const reason =
		params.rejectionReason != null && String(params.rejectionReason).trim() !== ""
			? escapeHtml(String(params.rejectionReason).trim())
			: "No additional reason was provided.";

	const normalizedType = String(params.requestType || "").trim().toLowerCase();
	const requestLabel =
		normalizedType === "withdrawal" ? "withdrawal request" : "share purchase request";

	return `
<p>Hello Admin,</p>
<p>A <strong>${escapeHtml(requestLabel)}</strong> has been <strong>declined</strong>.</p>
<ul>
  <li><strong>Investor:</strong> ${escapeHtml(investorName)} &lt;${escapeHtml(params.investorEmail)}&gt;</li>
  <li><strong>Fund:</strong> ${escapeHtml(params.fundName || "Fund")}</li>
  <li><strong>Amount:</strong> ${escapeHtml(formatCurrency(params.amount))}</li>
  <li><strong>Shares:</strong> ${escapeHtml(formatSharesLabel(params.shares))}</li>
  <li><strong>Reference:</strong> ${escapeHtml(params.requestId)}</li>
  <li><strong>Reason:</strong> ${reason}</li>
</ul>
<p>You can review this and other requests on the <a href="${escapeHtml(adminUrl)}">admin requests page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

/**
 * Sends an admin notification after a share-purchase (add_funds) request has
 * been declined, using template {@link SHARE_PURCHASE_ADMIN_REJECTED_TEMPLATE_ID}.
 * Non-fatal: callers should catch/log failures.
 */
export async function sendSharePurchaseAdminRejectedEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	const requestType = String(params.requestType || "").trim().toLowerCase();
	if (requestType !== "add_funds") return;

	const recipients = await loadAdminEmails(db);
	if (recipients.length === 0) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);

	const shortcodes: TemplateShortcodeParams = {
		...buildAdminShortcodeParams(params, portalUrl),
		status: "rejected",
	};
	const template = await loadEmailTemplate(db, String(SHARE_PURCHASE_ADMIN_REJECTED_TEMPLATE_ID));

	const defaultSubject = `Share purchase request declined — ${params.fundName}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildAdminRejectedFallbackHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await Promise.all(
		recipients.map((to) =>
			sendSmtpHtmlEmail({ to, subject, html }).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "Unexpected error";
				console.warn(`Admin share-purchase declined notification failed for ${to}:`, message);
			})
		)
	);
}

/**
 * Fire-and-forget wrapper: notify all admins that a share-purchase request was declined.
 */
export function notifySharePurchaseRejectedAdmins(
	db: unknown,
	params: FundRequestAdminNotifyParams
): void {
	void sendSharePurchaseAdminRejectedEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(
			`Admin share-purchase declined notification failed for request ${params.requestId}:`,
			message
		);
	});
}

/**
 * Sends an admin notification after a withdrawal request has been declined,
 * using template {@link WITHDRAWAL_ADMIN_REJECTED_TEMPLATE_ID}.
 * Non-fatal: callers should catch/log failures.
 */
export async function sendWithdrawalAdminRejectedEmail(
	db: unknown,
	params: FundRequestAdminNotifyParams
): Promise<void> {
	const requestType = String(params.requestType || "").trim().toLowerCase();
	if (requestType !== "withdrawal") return;

	const recipients = await loadAdminEmails(db);
	if (recipients.length === 0) return;

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);

	const shortcodes: TemplateShortcodeParams = {
		...buildAdminShortcodeParams(params, portalUrl),
		status: "rejected",
	};
	const template = await loadEmailTemplate(db, String(WITHDRAWAL_ADMIN_REJECTED_TEMPLATE_ID));

	const defaultSubject = `Withdrawal request declined — ${params.fundName}`;
	const subject = template != null ? applyTemplateShortcodes(template.subject, shortcodes) : defaultSubject;
	const html =
		template != null
			? applyTemplateShortcodes(template.body, shortcodes)
			: buildAdminRejectedFallbackHtml(params, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await Promise.all(
		recipients.map((to) =>
			sendSmtpHtmlEmail({ to, subject, html }).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "Unexpected error";
				console.warn(`Admin withdrawal declined notification failed for ${to}:`, message);
			})
		)
	);
}

/**
 * Fire-and-forget wrapper: notify all admins that a withdrawal request was declined.
 */
export function notifyWithdrawalRejectedAdmins(
	db: unknown,
	params: FundRequestAdminNotifyParams
): void {
	void sendWithdrawalAdminRejectedEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(
			`Admin withdrawal declined notification failed for request ${params.requestId}:`,
			message
		);
	});
}
