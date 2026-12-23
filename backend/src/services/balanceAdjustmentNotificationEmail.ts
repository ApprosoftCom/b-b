import nodemailer from "nodemailer";
import { hasTransactionalConsent } from "./consentService";

export type BalanceAdjustmentNotifyType = "gain" | "loss" | "fee";

export type BalanceAdjustmentNotifyParams = {
	userId: number;
	fundName: string;
	transactionType: BalanceAdjustmentNotifyType;
	amount: string;
	reinvestedShares: string | null;
	sharePrice: string | null;
	effectiveDate: string;
	internalNote: string | null;
};

type DbClient = {
	from: (table: string) => any;
};

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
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

function formatTransactionTypeLabel(type: BalanceAdjustmentNotifyType): string {
	if (type === "gain") return "Gain";
	if (type === "loss") return "Loss";
	return "Fee";
}

function buildFallbackHtml(
	params: BalanceAdjustmentNotifyParams,
	displayName: string,
	portalUrl: string
): string {
	const transactionsUrl = `${portalUrl}/transactions`;
	const typeLabel = formatTransactionTypeLabel(params.transactionType);
	const sharesLine =
		params.reinvestedShares != null && params.reinvestedShares.trim() !== ""
			? `<li><strong>Shares:</strong> ${escapeHtml(formatSharesLabel(params.reinvestedShares))}</li>`
			: "";
	const priceLine =
		params.sharePrice != null && params.sharePrice.trim() !== ""
			? `<li><strong>Share price:</strong> ${escapeHtml(formatCurrency(params.sharePrice))}</li>`
			: "";

	return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>A <strong>${escapeHtml(typeLabel)}</strong> has been posted to your <strong>${escapeHtml(params.fundName || "fund")}</strong> investment.</p>
<ul>
  <li><strong>Amount:</strong> ${escapeHtml(formatCurrency(params.amount))}</li>
  ${sharesLine}
  ${priceLine}
  <li><strong>Effective date:</strong> ${escapeHtml(params.effectiveDate)}</li>
</ul>
<p>You can review this activity on your <a href="${escapeHtml(transactionsUrl)}">transactions page</a>.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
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

export async function sendBalanceAdjustmentNotificationEmail(
	db: DbClient,
	params: BalanceAdjustmentNotifyParams
): Promise<void> {
	const userId = Number(params.userId);
	if (!Number.isFinite(userId) || userId <= 0) return;

	const hasConsent = await hasTransactionalConsent(db, userId);
	if (!hasConsent) {
		console.info(
			`Balance adjustment email skipped (${params.transactionType}, user ${userId}): transactional communications consent not granted`
		);
		return;
	}

	const userRow = await db
		.from("users")
		.select("id,email,username,first_name,last_name")
		.eq("id", userId)
		.limit(1)
		.maybeSingle();
	if (userRow.error || !userRow.data) {
		console.warn(
			`Balance adjustment email skipped (${params.transactionType}, user ${userId}): user not found`,
			userRow.error?.message ?? ""
		);
		return;
	}

	const email = String(userRow.data.email ?? "").trim().toLowerCase();
	if (email === "") {
		console.warn(`Balance adjustment email skipped (${params.transactionType}, user ${userId}): no email on record`);
		return;
	}

	const firstName = String(userRow.data.first_name ?? "").trim();
	const lastName = String(userRow.data.last_name ?? "").trim();
	const username = String(userRow.data.username ?? "").trim();
	const displayName = [firstName, lastName].filter((p) => p !== "").join(" ") || username || "Investor";

	const portalUrl = String(process.env.FRONTEND_URL || process.env.APP_URL || "http://localhost:3000").replace(
		/\/$/,
		""
	);
	const typeLabel = formatTransactionTypeLabel(params.transactionType);
	const subject = `${typeLabel} posted — ${params.fundName || "Fund"}`;
	const html = buildFallbackHtml(params, displayName, portalUrl);

	if (subject.trim() === "" || html.trim() === "") return;

	await sendSmtpHtmlEmail({ to: email, subject, html });
	console.info(`Balance adjustment email sent (${params.transactionType}, user ${userId}, to=${email})`);
}

export function notifyBalanceAdjustmentEmail(db: DbClient, params: BalanceAdjustmentNotifyParams): void {
	void sendBalanceAdjustmentNotificationEmail(db, params).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "Unexpected error";
		console.warn(`Balance adjustment email failed (${params.transactionType}, user ${params.userId}):`, message);
	});
}
