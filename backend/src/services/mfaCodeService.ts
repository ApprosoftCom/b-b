import crypto from "crypto";
import nodemailer from "nodemailer";

export const MFA_CODE_LENGTH = 6;
export const MFA_CODE_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
export const MFA_CODE_MAX_ATTEMPTS = 5;
export const MFA_CODE_RESEND_THROTTLE_MS = 30 * 1000; // 30 seconds

export type MfaCodePurpose = "enable" | "disable" | "login";

type DbClient = {
	from: (table: string) => any;
};

export type IssueMfaCodeResult =
	| { ok: true }
	| { ok: false; reason: "throttled"; retryAfterMs: number }
	| { ok: false; reason: "email_missing" | "db_error" | "smtp_error"; message: string };

export type VerifyMfaCodeResult =
	| { ok: true }
	| {
			ok: false;
			reason: "no_code" | "expired" | "max_attempts" | "mismatch" | "consumed" | "db_error";
			message: string;
	  };

function generateNumericCode(): string {
	const max = 10 ** MFA_CODE_LENGTH;
	const value = crypto.randomInt(0, max);
	return value.toString().padStart(MFA_CODE_LENGTH, "0");
}

function hashCode(code: string): string {
	return crypto.createHash("sha256").update(code).digest("hex");
}

function timingSafeStringEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(value: string): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function buildEmailHtml(displayName: string, code: string, purpose: MfaCodePurpose): string {
	const expiryMinutes = Math.max(1, Math.round(MFA_CODE_EXPIRY_MS / 60000));

	if (purpose === "login") {
		return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Use the verification code below to <strong>complete your sign-in</strong> to Bucket And Barrel.</p>
<p style="font-size:24px;font-weight:bold;letter-spacing:6px;margin:16px 0;">${escapeHtml(code)}</p>
<p>This code will expire in ${expiryMinutes} minutes. If you didn't attempt to sign in, you can safely ignore this email and we recommend changing your password.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
	}

	const action = purpose === "disable" ? "disable" : "enable";
	return `
<p>Hello ${escapeHtml(displayName)},</p>
<p>Use the verification code below to <strong>${escapeHtml(action)} Two-Factor Authentication</strong> on your account.</p>
<p style="font-size:24px;font-weight:bold;letter-spacing:6px;margin:16px 0;">${escapeHtml(code)}</p>
<p>This code will expire in ${expiryMinutes} minutes. If you didn't request this change, you can safely ignore this email and your account will remain unchanged.</p>
<p>Thank you,<br/>Bucket And Barrel</p>`;
}

export function maskEmailAddress(email: string): string {
	const trimmed = String(email ?? "").trim();
	const at = trimmed.indexOf("@");
	if (at <= 1) return trimmed;
	const local = trimmed.slice(0, at);
	const domain = trimmed.slice(at);
	const visible = local.slice(0, Math.min(2, local.length));
	return `${visible}${local.length > 2 ? "***" : ""}${domain}`;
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

/**
 * Generates a fresh MFA code for the given user/purpose, persists a hashed copy,
 * invalidates any earlier outstanding codes for the same purpose, and emails the
 * plaintext code to the user.
 *
 * Rate-limited: a new code cannot be issued for the same user+purpose within
 * `MFA_CODE_RESEND_THROTTLE_MS`.
 */
export async function issueMfaCode(
	db: DbClient,
	params: {
		userId: number;
		email: string;
		displayName: string;
		purpose: MfaCodePurpose;
	}
): Promise<IssueMfaCodeResult> {
	const userId = Number(params.userId);
	const recipient = String(params.email ?? "").trim().toLowerCase();
	if (!Number.isFinite(userId) || userId <= 0) {
		return { ok: false, reason: "db_error", message: "Invalid user" };
	}
	if (recipient === "") {
		return { ok: false, reason: "email_missing", message: "No verified email is on file for this account." };
	}

	try {
		const latest = await db
			.from("mfa_verification_codes")
			.select("created_at")
			.eq("user_id", userId)
			.eq("purpose", params.purpose)
			.order("created_at", { ascending: false })
			.limit(1)
			.maybeSingle();

		const latestCreated = latest?.data?.created_at as string | null | undefined;
		if (latestCreated) {
			const ageMs = Date.now() - new Date(String(latestCreated)).getTime();
			if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < MFA_CODE_RESEND_THROTTLE_MS) {
				return {
					ok: false,
					reason: "throttled",
					retryAfterMs: MFA_CODE_RESEND_THROTTLE_MS - ageMs,
				};
			}
		}
	} catch {
		// Throttle check is non-fatal.
	}

	try {
		await db
			.from("mfa_verification_codes")
			.update({ consumed_at: new Date().toISOString() })
			.eq("user_id", userId)
			.eq("purpose", params.purpose)
			.is("consumed_at", null);
	} catch {
		// Non-fatal: stale codes will be ignored by verify (we look up the newest non-consumed).
	}

	const code = generateNumericCode();
	const codeHash = hashCode(code);
	const expiresAt = new Date(Date.now() + MFA_CODE_EXPIRY_MS).toISOString();

	const insert = await db.from("mfa_verification_codes").insert([
		{
			user_id: userId,
			purpose: params.purpose,
			code_hash: codeHash,
			expires_at: expiresAt,
			attempts: 0,
		},
	]);
	if (insert.error) {
		return { ok: false, reason: "db_error", message: "Failed to store verification code" };
	}

	const subject =
		params.purpose === "login"
			? "Your sign-in verification code"
			: params.purpose === "disable"
				? "Your code to disable Two-Factor Authentication"
				: "Your code to enable Two-Factor Authentication";
	const html = buildEmailHtml(String(params.displayName || "there"), code, params.purpose);

	try {
		await sendSmtpHtmlEmail({ to: recipient, subject, html });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to send verification email";
		return { ok: false, reason: "smtp_error", message };
	}

	return { ok: true };
}

/**
 * Verifies a user-supplied MFA code for the given user/purpose. On success the
 * stored code row is marked consumed and cannot be reused.
 */
export async function verifyMfaCode(
	db: DbClient,
	params: { userId: number; purpose: MfaCodePurpose; code: string }
): Promise<VerifyMfaCodeResult> {
	const userId = Number(params.userId);
	if (!Number.isFinite(userId) || userId <= 0) {
		return { ok: false, reason: "db_error", message: "Invalid user" };
	}

	const submitted = String(params.code ?? "").trim();
	if (submitted === "") {
		return { ok: false, reason: "mismatch", message: "Verification code is required" };
	}

	const latest = await db
		.from("mfa_verification_codes")
		.select("code_id,code_hash,attempts,expires_at,consumed_at,created_at")
		.eq("user_id", userId)
		.eq("purpose", params.purpose)
		.is("consumed_at", null)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();

	if (latest.error) {
		return { ok: false, reason: "db_error", message: "Failed to verify code" };
	}
	if (!latest.data) {
		return {
			ok: false,
			reason: "no_code",
			message: "No active verification code. Please request a new one.",
		};
	}

	const row = latest.data;
	const codeId = Number(row.code_id);
	const attempts = Number(row.attempts ?? 0);
	const expiresAt = row.expires_at == null ? null : new Date(String(row.expires_at)).getTime();
	const isExpired = expiresAt == null ? false : Date.now() > expiresAt;

	if (isExpired) {
		await db.from("mfa_verification_codes").update({ consumed_at: new Date().toISOString() }).eq("code_id", codeId);
		return {
			ok: false,
			reason: "expired",
			message: "Verification code has expired. Please request a new one.",
		};
	}

	if (attempts >= MFA_CODE_MAX_ATTEMPTS) {
		await db.from("mfa_verification_codes").update({ consumed_at: new Date().toISOString() }).eq("code_id", codeId);
		return {
			ok: false,
			reason: "max_attempts",
			message: "Too many incorrect attempts. Please request a new code.",
		};
	}

	const submittedHash = hashCode(submitted);
	const storedHash = String(row.code_hash ?? "");
	if (!timingSafeStringEquals(submittedHash, storedHash)) {
		await db
			.from("mfa_verification_codes")
			.update({ attempts: attempts + 1 })
			.eq("code_id", codeId);
		const remaining = Math.max(0, MFA_CODE_MAX_ATTEMPTS - (attempts + 1));
		return {
			ok: false,
			reason: "mismatch",
			message:
				remaining > 0
					? `Incorrect code. ${remaining} ${remaining === 1 ? "attempt" : "attempts"} remaining.`
					: "Incorrect code. Please request a new code.",
		};
	}

	await db
		.from("mfa_verification_codes")
		.update({ consumed_at: new Date().toISOString(), attempts: attempts + 1 })
		.eq("code_id", codeId);

	return { ok: true };
}
