/**
 * TCPA communication consent (FSC-87).
 *
 * Append-only ledger of grant/revoke decisions. The server owns the exact
 * consent language persisted with each row — never supplied by the client.
 */

export const CONSENT_TYPES = ["transactional", "sms", "automated_calls"] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

export const CONSENT_ACTION_GRANTED = "granted";
export const CONSENT_ACTION_REVOKED = "revoked";
export const CONSENT_SOURCE_REGISTRATION = "registration";
export const CONSENT_SOURCE_SETTINGS = "settings";

export const CONSENT_COPY_VERSION = "2026.1";

const CONSENT_COPY: Record<ConsentType, string> = {
  transactional:
    "I agree to receive transactional communications from Bucket And Barrel related to my account, " +
    "including service, security, and account-activity messages. These communications are required " +
    "to operate your account.",
  sms:
    "I consent to receive SMS/text messages from Bucket And Barrel, including alerts, account " +
    "information, and marketing. Message frequency varies. Message and data rates may apply. Reply " +
    "STOP to opt out, HELP for help. Consent is not a condition of any service.",
  automated_calls:
    "I consent to receive automated calls and prerecorded voice messages from Bucket And Barrel at the " +
    "phone number I provided, including for marketing. Consent is not a condition of any purchase or service.",
};

export interface ConsentDecision {
  consentType: ConsentType;
  granted: boolean;
}

export interface ConsentStateRow {
  consentType: ConsentType;
  granted: boolean;
  required: boolean;
  version: string;
  updatedAt: string | null;
}

type ConsentLedgerRow = {
  consent_type: string;
  action: string;
  version: string;
  created_at: string;
};

type ReactiveDb = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (
        column: string,
        value: unknown,
      ) => Promise<{ data: ConsentLedgerRow[] | ConsentLedgerRow | null; error: { message?: string } | null }>;
    };
    insert: (rows: Record<string, unknown>[]) => {
      select: (columns: string) => Promise<{ error: { message?: string } | null }>;
    };
  };
};

export function consentLanguage(consentType: ConsentType): string {
  return CONSENT_COPY[consentType];
}

export function consentActionFor(
  granted: boolean,
): typeof CONSENT_ACTION_GRANTED | typeof CONSENT_ACTION_REVOKED {
  return granted ? CONSENT_ACTION_GRANTED : CONSENT_ACTION_REVOKED;
}

export function isValidConsentType(type: string): type is ConsentType {
  return (CONSENT_TYPES as readonly string[]).includes(type);
}

export function isOptionalConsentType(type: ConsentType): boolean {
  return type !== "transactional";
}

function normalizeLedgerRows(
  data: ConsentLedgerRow[] | ConsentLedgerRow | null,
): ConsentLedgerRow[] {
  if (data === null) return [];
  return Array.isArray(data) ? data : [data];
}

/**
 * Parse and validate the consent block from a registration request.
 * Transactional consent is required. Missing optional types are recorded as revoked.
 */
export function parseAndValidateRegistrationConsents(raw: unknown): ConsentDecision[] {
  if (!Array.isArray(raw)) {
    throw new ConsentValidationError("Consent selections are required");
  }

  const granted: Partial<Record<ConsentType, boolean>> = {};
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      throw new ConsentValidationError("Invalid consent entry");
    }
    const consentType = String((entry as { consentType?: unknown }).consentType ?? "").trim();
    if (!isValidConsentType(consentType)) {
      throw new ConsentValidationError(`Unknown consent type "${consentType}"`);
    }
    granted[consentType] = Boolean((entry as { granted?: unknown }).granted);
  }

  if (granted.transactional !== true) {
    throw new ConsentValidationError(
      "You must agree to receive transactional communications to register.",
    );
  }

  return CONSENT_TYPES.map((consentType) => ({
    consentType,
    granted: granted[consentType] ?? false,
  }));
}

/**
 * Parse consent updates from the settings page. Only optional types may change.
 */
export function parseAndValidateSettingsConsents(raw: unknown): ConsentDecision[] {
  if (!Array.isArray(raw)) {
    throw new ConsentValidationError('Body must include a "consents" array.');
  }

  const out: ConsentDecision[] = [];
  raw.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object") {
      throw new ConsentValidationError(`consents[${index}] must be an object.`);
    }
    const consentTypeRaw = (entry as { consentType?: unknown }).consentType;
    if (typeof consentTypeRaw !== "string") {
      throw new ConsentValidationError(`consents[${index}].consentType must be a string.`);
    }
    if (!isValidConsentType(consentTypeRaw)) {
      throw new ConsentValidationError(`Unknown consent type "${consentTypeRaw}"`);
    }
    if (!isOptionalConsentType(consentTypeRaw)) {
      throw new ConsentValidationError(
        `consents[${index}].consentType "${consentTypeRaw}" cannot be changed here.`,
      );
    }
    if (typeof (entry as { granted?: unknown }).granted !== "boolean") {
      throw new ConsentValidationError(`consents[${index}].granted must be a boolean.`);
    }
    out.push({
      consentType: consentTypeRaw,
      granted: (entry as { granted: boolean }).granted,
    });
  });

  return out;
}

export class ConsentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsentValidationError";
  }
}

/**
 * Current consent state for every known type, defaulting unset types to not-granted.
 */
export async function getCurrentConsentsForUser(db: ReactiveDb, userId: number): Promise<ConsentStateRow[]> {
  const result = await db
    .from("latest_consent")
    .select("consent_type,action,version,created_at")
    .eq("user_id", userId);

  if (result.error) {
    throw new Error(result.error.message || "Failed to load consents");
  }

  const byType = new Map<string, ConsentLedgerRow>();
  for (const row of normalizeLedgerRows(result.data)) {
    byType.set(row.consent_type, row);
  }

  return CONSENT_TYPES.map((consentType) => {
    const record = byType.get(consentType);
    return {
      consentType,
      granted: record?.action === CONSENT_ACTION_GRANTED,
      required: consentType === "transactional",
      version: record?.version ?? CONSENT_COPY_VERSION,
      updatedAt: record?.created_at ?? null,
    };
  });
}

/**
 * Append ledger rows only when a decision changes the user's current state.
 */
export async function applyConsentDecisions(
  db: ReactiveDb,
  userId: number,
  decisions: ConsentDecision[],
  source: typeof CONSENT_SOURCE_REGISTRATION | typeof CONSENT_SOURCE_SETTINGS,
  ipAddress: string | null,
  userAgent: string | null,
): Promise<void> {
  const current = await getCurrentConsentsForUser(db, userId);
  const currentActions = new Map(
    current.map((row) => [row.consentType, row.granted ? CONSENT_ACTION_GRANTED : CONSENT_ACTION_REVOKED]),
  );

  const rows: Record<string, unknown>[] = [];
  for (const decision of decisions) {
    const action = consentActionFor(decision.granted);
    if (currentActions.get(decision.consentType) === action) {
      continue;
    }

    rows.push({
      user_id: userId,
      consent_type: decision.consentType,
      action,
      version: CONSENT_COPY_VERSION,
      language_shown: consentLanguage(decision.consentType),
      ip_address: ipAddress,
      user_agent: userAgent ? userAgent.slice(0, 500) : null,
      source,
    });
  }

  if (rows.length === 0) {
    return;
  }

  const insert = await db.from("consent_records").insert(rows).select("consent_id");
  if (insert.error) {
    throw new Error(insert.error.message || "Failed to record consent");
  }
}

/**
 * Append consent ledger rows for a new registration (no prior state).
 */
export async function recordRegistrationConsents(
  db: ReactiveDb,
  userId: number,
  decisions: ConsentDecision[],
  ipAddress: string | null,
  userAgent: string | null,
): Promise<void> {
  await applyConsentDecisions(db, userId, decisions, CONSENT_SOURCE_REGISTRATION, ipAddress, userAgent);
}

/**
 * Whether the user has granted required transactional communications consent.
 */
export async function hasTransactionalConsent(db: ReactiveDb, userId: number): Promise<boolean> {
  const consents = await getCurrentConsentsForUser(db, userId);
  return consents.find((row) => row.consentType === "transactional")?.granted === true;
}
