/**
 * Jira / Jira Service Management integration for support tickets.
 * Failures are non-fatal — callers should catch and log without blocking ticket saves.
 */

import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";

export type SupportTicketForJira = {
  id: number;
  userId: number | null;
  subject: string;
  message: string;
  category: string;
  status: string;
  contactName: string;
  contactEmail: string;
  /** Email used as Jira reporter (profile email for /support, form email for /contact). */
  reporterEmail: string;
  reporterName: string;
  createdAt: string | null;
};

type JiraAuthCredentials = {
  email: string;
  apiToken: string;
};

type JiraSupportConfig = {
  baseUrl: string;
  email: string;
  apiToken: string;
  projectKey: string;
  issueTypeId: string;
  requestTypeId: string;
  assigneeAccountId: string;
  serviceDeskId: string | null;
  /** Optional global-admin credentials used only to provision new JSM customers. */
  adminCredentials: JiraAuthCredentials | null;
  /** Optional Connect app (ACT_AS_USER) — posts customer replies as the customer, not JIRA_EMAIL. */
  connectOAuthClientId: string | null;
  connectSharedSecret: string | null;
  /** Optional JSM inbound email — customer replies sent here are attributed to the customer From address. */
  inboundEmail: string | null;
};

let cachedServiceDeskId: string | null | undefined;

type JiraAdfTextNode = {
  type: "text";
  text: string;
  marks?: Array<{ type: "strong" }>;
};

type JiraAdfBlockNode = {
  type: string;
  content?: JiraAdfTextNode[];
};

type JiraAdfDoc = {
  type: "doc";
  version: 1;
  content: JiraAdfBlockNode[];
};

type JiraUserSearchHit = {
  accountId?: string;
  emailAddress?: string;
};

function trimEnv(name: string): string {
  return process.env[name]?.trim().replace(/^"|"$/g, "") ?? "";
}

function isEnabled(): boolean {
  const flag = trimEnv("JIRA_ENABLED");
  return flag === "" || flag.toLowerCase() === "true" || flag === "1";
}

function getConfig(): JiraSupportConfig | null {
  if (!isEnabled()) {
    return null;
  }

  const baseUrl = trimEnv("JIRA_BASE_URL").replace(/\/$/, "");
  const email = trimEnv("JIRA_EMAIL");
  const apiToken = trimEnv("JIRA_API_TOKEN");
  const projectKey = trimEnv("JIRA_PROJECT_KEY");
  const issueTypeId = trimEnv("JIRA_ISSUE_TYPE_ID");
  const requestTypeId = trimEnv("JIRA_REQUEST_TYPE_ID");
  const assigneeAccountId = trimEnv("JIRA_ASSIGNEE_ACCOUNT_ID");

  if (!baseUrl || !email || !apiToken || !projectKey || !issueTypeId) {
    return null;
  }

  const serviceDeskIdRaw = trimEnv("JIRA_SERVICE_DESK_ID");
  const adminEmail = trimEnv("JIRA_ADMIN_EMAIL");
  const adminApiToken = trimEnv("JIRA_ADMIN_API_TOKEN");
  const connectOAuthClientId = trimEnv("JIRA_CONNECT_OAUTH_CLIENT_ID");
  const connectSharedSecret = trimEnv("JIRA_CONNECT_SHARED_SECRET");
  const inboundEmail = trimEnv("JIRA_INBOUND_EMAIL").toLowerCase();

  return {
    baseUrl,
    email,
    apiToken,
    projectKey,
    issueTypeId,
    requestTypeId: requestTypeId || "193",
    assigneeAccountId,
    serviceDeskId: serviceDeskIdRaw !== "" ? serviceDeskIdRaw : null,
    adminCredentials:
      adminEmail !== "" && adminApiToken !== ""
        ? { email: adminEmail, apiToken: adminApiToken }
        : null,
    connectOAuthClientId: connectOAuthClientId !== "" ? connectOAuthClientId : null,
    connectSharedSecret: connectSharedSecret !== "" ? connectSharedSecret : null,
    inboundEmail: inboundEmail !== "" ? inboundEmail : null,
  };
}

function authHeader(credentials: JiraAuthCredentials): string {
  const encoded = Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString("base64");
  return `Basic ${encoded}`;
}

function mainCredentials(config: JiraSupportConfig): JiraAuthCredentials {
  return { email: config.email, apiToken: config.apiToken };
}

function provisioningCredentials(config: JiraSupportConfig): JiraAuthCredentials[] {
  const creds: JiraAuthCredentials[] = [mainCredentials(config)];
  if (config.adminCredentials != null) {
    creds.push(config.adminCredentials);
  }
  return creds;
}

function adfBoldText(text: string): JiraAdfTextNode {
  return { type: "text", text, marks: [{ type: "strong" }] };
}

function adfPlainText(text: string): JiraAdfTextNode {
  return { type: "text", text };
}

function adfParagraph(...nodes: JiraAdfTextNode[]): JiraAdfBlockNode {
  return { type: "paragraph", content: nodes };
}

function adfBlankParagraph(): JiraAdfBlockNode {
  return { type: "paragraph", content: [] };
}

function textToAdf(text: string): JiraAdfDoc {
  const lines = text.split(/\r?\n/);
  return {
    type: "doc",
    version: 1,
    content: lines.map((line) => ({
      type: "paragraph",
      content: line.trim() !== "" ? [adfPlainText(line)] : [],
    })),
  };
}

function adfMessageParagraphs(message: string): JiraAdfBlockNode[] {
  return message.split(/\r?\n/).map((line) => ({
    type: "paragraph",
    content: line.trim() !== "" ? [adfPlainText(line)] : [],
  }));
}

async function jiraFetch(
  config: JiraSupportConfig,
  path: string,
  init?: RequestInit,
  credentials?: JiraAuthCredentials,
): Promise<Response> {
  const url = `${config.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const auth = credentials ?? mainCredentials(config);
  return fetch(url, {
    ...init,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: authHeader(auth),
      ...(init?.headers ?? {}),
    },
  });
}

function serviceDeskHeaders(): Record<string, string> {
  return { "X-ExperimentalApi": "opt-in" };
}

async function parseJiraError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      errorMessages?: string[];
      errors?: Record<string, string>;
      message?: string;
    };
    const parts: string[] = [];
    if (Array.isArray(body.errorMessages)) {
      parts.push(...body.errorMessages);
    }
    if (body.errors) {
      parts.push(...Object.values(body.errors));
    }
    if (body.message) {
      parts.push(body.message);
    }
    if (parts.length > 0) {
      return parts.join("; ");
    }
  } catch {
    // ignore JSON parse errors
  }
  return `Jira API error (${response.status})`;
}

async function resolveServiceDeskId(config: JiraSupportConfig): Promise<string | null> {
  if (config.serviceDeskId != null) {
    return config.serviceDeskId;
  }

  if (cachedServiceDeskId !== undefined) {
    return cachedServiceDeskId;
  }

  const projectResponse = await jiraFetch(
    config,
    `/rest/servicedeskapi/servicedesk/project/${encodeURIComponent(config.projectKey)}`,
  );
  if (projectResponse.ok) {
    const body = (await projectResponse.json()) as { id?: string | number };
    const id = body.id != null ? String(body.id) : "";
    if (id !== "") {
      cachedServiceDeskId = id;
      return id;
    }
  }

  const listResponse = await jiraFetch(config, "/rest/servicedeskapi/servicedesk");
  if (!listResponse.ok) {
    cachedServiceDeskId = null;
    return null;
  }

  const listBody = (await listResponse.json()) as {
    values?: Array<{ id?: string | number; projectKey?: string }>;
  };
  const match = (listBody.values ?? []).find(
    (desk) => String(desk.projectKey ?? "").toUpperCase() === config.projectKey.toUpperCase(),
  );
  const resolvedId = match?.id != null ? String(match.id) : "";
  cachedServiceDeskId = resolvedId !== "" ? resolvedId : null;
  return cachedServiceDeskId;
}

function isEmailQuery(value: string): boolean {
  return value.includes("@");
}

/**
 * Picks a Jira accountId from user-search results.
 * Matches the legacy TOTS site: search by email, then use the first hit's accountId
 * when Jira does not expose emailAddress on the result.
 */
function pickReporterAccountIdFromSearchResults(
  users: JiraUserSearchHit[],
  queryEmail: string,
): string | null {
  const normalized = queryEmail.trim().toLowerCase();
  if (normalized === "") {
    return null;
  }

  for (const user of users) {
    const accountId = String(user.accountId ?? "").trim();
    const userEmail = String(user.emailAddress ?? "").trim().toLowerCase();
    if (accountId !== "" && userEmail !== "" && userEmail === normalized) {
      return accountId;
    }
  }

  if (isEmailQuery(normalized) && users.length > 0) {
    const firstAccountId = String(users[0]?.accountId ?? "").trim();
    if (firstAccountId !== "") {
      return firstAccountId;
    }
  }

  return null;
}

async function searchJiraUsers(config: JiraSupportConfig, path: string): Promise<JiraUserSearchHit[]> {
  const response = await jiraFetch(config, path);
  if (!response.ok) {
    return [];
  }

  const users = (await response.json()) as JiraUserSearchHit[];
  return Array.isArray(users) ? users : [];
}

/** Users assignable (and visible) in the configured Jira project. */
async function findAccountIdInProject(config: JiraSupportConfig, email: string): Promise<string | null> {
  const query = encodeURIComponent(email);
  const project = encodeURIComponent(config.projectKey);
  const users = await searchJiraUsers(
    config,
    `/rest/api/3/user/assignable/search?project=${project}&query=${query}&maxResults=10`,
  );
  return pickReporterAccountIdFromSearchResults(users, email);
}

/** Global Jira user search (legacy site: /rest/api/3/user/search?query={email}). */
async function findAccountIdGlobally(config: JiraSupportConfig, email: string): Promise<string | null> {
  const users = await searchJiraUsers(
    config,
    `/rest/api/3/user/search?query=${encodeURIComponent(email)}&maxResults=10`,
  );
  return pickReporterAccountIdFromSearchResults(users, email);
}

async function findServiceDeskCustomerAccountId(
  config: JiraSupportConfig,
  email: string,
): Promise<string | null> {
  const serviceDeskId = await resolveServiceDeskId(config);
  if (serviceDeskId == null) {
    return null;
  }

  const response = await jiraFetch(
    config,
    `/rest/servicedeskapi/servicedesk/${encodeURIComponent(serviceDeskId)}/customer?query=${encodeURIComponent(email)}&limit=10`,
    { headers: serviceDeskHeaders() },
  );
  if (!response.ok) {
    return null;
  }

  const body = (await response.json()) as { values?: JiraUserSearchHit[] };
  return pickReporterAccountIdFromSearchResults(body.values ?? [], email);
}

async function addCustomerToServiceDesk(
  config: JiraSupportConfig,
  email: string,
): Promise<void> {
  const serviceDeskId = await resolveServiceDeskId(config);
  if (serviceDeskId == null) {
    return;
  }

  const response = await jiraFetch(
    config,
    `/rest/servicedeskapi/servicedesk/${encodeURIComponent(serviceDeskId)}/customer`,
    {
      method: "POST",
      headers: serviceDeskHeaders(),
      body: JSON.stringify({ usernames: [email] }),
    },
  );

  if (!response.ok && response.status !== 204) {
    console.warn(
      `[jira] Could not add ${email} to service desk ${serviceDeskId}:`,
      await parseJiraError(response),
    );
  }
}

async function createServiceDeskCustomerWithCredentials(
  config: JiraSupportConfig,
  credentials: JiraAuthCredentials,
  email: string,
  displayName: string,
): Promise<string | null> {
  const response = await jiraFetch(
    config,
    "/rest/servicedeskapi/customer",
    {
      method: "POST",
      body: JSON.stringify({
        email,
        fullName: displayName.trim() !== "" ? displayName : email,
      }),
    },
    credentials,
  );

  if (response.ok) {
    const body = (await response.json()) as { accountId?: string };
    const accountId = String(body.accountId ?? "").trim();
    if (accountId !== "") {
      return accountId;
    }
  } else if (response.status === 400) {
    return findAccountIdGlobally(config, email);
  } else {
    console.warn(
      `[jira] Customer create failed for ${email} via ${credentials.email}:`,
      await parseJiraError(response),
    );
  }

  return null;
}

async function inviteCustomerToServiceDeskWithCredentials(
  config: JiraSupportConfig,
  credentials: JiraAuthCredentials,
  email: string,
  displayName: string,
): Promise<string | null> {
  const serviceDeskId = await resolveServiceDeskId(config);
  if (serviceDeskId == null) {
    return null;
  }

  const response = await jiraFetch(
    config,
    `/rest/servicedeskapi/servicedesk/${encodeURIComponent(serviceDeskId)}/customer/invite`,
    {
      method: "POST",
      headers: serviceDeskHeaders(),
      body: JSON.stringify({
        email,
        displayName: displayName.trim() !== "" ? displayName : email,
      }),
    },
    credentials,
  );

  if (response.ok || response.status === 201) {
    const body = (await response.json()) as { accountId?: string };
    const accountId = String(body.accountId ?? "").trim();
    if (accountId !== "") {
      return accountId;
    }
  } else if (response.status !== 400 && response.status !== 409) {
    console.warn(
      `[jira] Customer invite failed for ${email} via ${credentials.email}:`,
      await parseJiraError(response),
    );
  }

  return null;
}

async function provisionReporterInJira(
  config: JiraSupportConfig,
  email: string,
  displayName: string,
): Promise<string | null> {
  for (const credentials of provisioningCredentials(config)) {
    const created = await createServiceDeskCustomerWithCredentials(
      config,
      credentials,
      email,
      displayName,
    );
    if (created != null) {
      await addCustomerToServiceDesk(config, email);
      return created;
    }

    const invited = await inviteCustomerToServiceDeskWithCredentials(
      config,
      credentials,
      email,
      displayName,
    );
    if (invited != null) {
      await addCustomerToServiceDesk(config, email);
      return invited;
    }
  }

  await addCustomerToServiceDesk(config, email);
  return findAccountIdGlobally(config, email);
}

async function resolveReporterAccountId(
  config: JiraSupportConfig,
  email: string,
  displayName: string,
): Promise<string | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (normalizedEmail === "") {
    return null;
  }

  const fromGlobal = await findAccountIdGlobally(config, normalizedEmail);
  if (fromGlobal != null) {
    return fromGlobal;
  }

  const fromProject = await findAccountIdInProject(config, normalizedEmail);
  if (fromProject != null) {
    return fromProject;
  }

  const fromCustomers = await findServiceDeskCustomerAccountId(config, normalizedEmail);
  if (fromCustomers != null) {
    return fromCustomers;
  }

  const provisioned = await provisionReporterInJira(config, normalizedEmail, displayName);
  if (provisioned != null) {
    return provisioned;
  }

  console.warn(
    `[jira] Could not resolve reporter account for ${normalizedEmail}. ` +
      "The email is not in Jira yet and customer provisioning failed. " +
      "Grant Jira Administrator to JIRA_EMAIL or set JIRA_ADMIN_EMAIL/JIRA_ADMIN_API_TOKEN.",
  );
  return null;
}

function buildTicketDescription(ticket: SupportTicketForJira, source: string): JiraAdfDoc {
  const lines = [
    `Support ticket #${ticket.id} from ${source}`,
    "",
    `Reporter: ${ticket.reporterName} <${ticket.reporterEmail}>`,
    `Category: ${ticket.category}`,
    ticket.userId != null ? `Portal user ID: ${ticket.userId}` : "Portal user: Guest",
    `Status: ${ticket.status}`,
    "",
    "Message:",
    ticket.message,
  ];
  return textToAdf(lines.join("\n"));
}

/** Service desk request create does not accept assignee; apply env assignee via REST. */
async function applyConfiguredAssignee(config: JiraSupportConfig, issueKey: string): Promise<void> {
  const assigneeAccountId = config.assigneeAccountId.trim();
  if (assigneeAccountId === "") {
    return;
  }

  const response = await jiraFetch(config, `/rest/api/3/issue/${encodeURIComponent(issueKey)}`, {
    method: "PUT",
    body: JSON.stringify({
      fields: {
        assignee: { id: assigneeAccountId },
      },
    }),
  });

  if (!response.ok) {
    console.warn(
      `[jira] Failed to set assignee on ${issueKey}:`,
      await parseJiraError(response),
    );
  }
}

async function createIssueViaServiceDesk(
  config: JiraSupportConfig,
  ticket: SupportTicketForJira,
  source: string,
  reporterAccountId: string | null,
): Promise<string | null> {
  const serviceDeskId = await resolveServiceDeskId(config);
  if (serviceDeskId == null) {
    return null;
  }

  const descriptionLines = [
    `Support ticket #${ticket.id} from ${source}`,
    "",
    `Reporter: ${ticket.reporterName} <${ticket.reporterEmail}>`,
    `Category: ${ticket.category}`,
    ticket.userId != null ? `Portal user ID: ${ticket.userId}` : "Portal user: Guest",
    "",
    ticket.message,
  ];

  const reporterEmail = ticket.reporterEmail.trim().toLowerCase();

  const payload: Record<string, unknown> = {
    serviceDeskId,
    requestTypeId: config.requestTypeId,
    requestFieldValues: {
      summary: `[Support #${ticket.id}] ${ticket.subject}`,
      description: descriptionLines.join("\n"),
    },
  };

  // JSM accepts portal email directly and provisions the customer when needed.
  if (reporterEmail !== "") {
    payload.raiseOnBehalfOf = reporterAccountId ?? reporterEmail;
  }

  const response = await jiraFetch(config, "/rest/servicedeskapi/request", {
    method: "POST",
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(await parseJiraError(response));
  }

  const body = (await response.json()) as { issueKey?: string; issueId?: string };
  const issueKey = String(body.issueKey ?? "").trim();
  if (issueKey === "") {
    return null;
  }

  await applyConfiguredAssignee(config, issueKey);
  return issueKey;
}

async function createIssueViaRestApi(
  config: JiraSupportConfig,
  ticket: SupportTicketForJira,
  source: string,
  reporterAccountId: string | null,
): Promise<string> {
  const fields: Record<string, unknown> = {
    project: { key: config.projectKey },
    issuetype: { id: config.issueTypeId },
    summary: `[Support #${ticket.id}] ${ticket.subject}`,
    description: buildTicketDescription(ticket, source),
  };

  if (config.assigneeAccountId !== "") {
    fields.assignee = { id: config.assigneeAccountId };
  }
  if (reporterAccountId != null) {
    fields.reporter = { id: reporterAccountId };
  }
  if (config.requestTypeId !== "") {
    fields.customfield_10010 = config.requestTypeId;
  }

  const response = await jiraFetch(config, "/rest/api/3/issue", {
    method: "POST",
    body: JSON.stringify({ fields }),
  });

  if (!response.ok) {
    throw new Error(await parseJiraError(response));
  }

  const body = (await response.json()) as { key?: string };
  const issueKey = String(body.key ?? "").trim();
  if (issueKey === "") {
    throw new Error("Jira issue created but no issue key returned");
  }
  return issueKey;
}

/** Creates a Jira issue for a new support ticket. Returns issue key (e.g. BBS-123). */
export async function createJiraIssueForSupportTicket(
  ticket: SupportTicketForJira,
  source: "support" | "contact",
): Promise<string | null> {
  const config = getConfig();
  if (config == null) {
    return null;
  }

  const reporterEmail = ticket.reporterEmail.trim().toLowerCase();
  const sourceLabel = source === "contact" ? "Contact form" : "Investor support";

  try {
    const serviceDeskKey = await createIssueViaServiceDesk(config, ticket, sourceLabel, null);
    if (serviceDeskKey != null) {
      return serviceDeskKey;
    }
  } catch (serviceDeskError) {
    console.warn(
      "[jira] Service desk create failed, falling back to standard issue API:",
      serviceDeskError instanceof Error ? serviceDeskError.message : serviceDeskError,
    );
  }

  const reporterAccountId = await resolveReporterAccountId(config, reporterEmail, ticket.reporterName);
  return createIssueViaRestApi(config, ticket, sourceLabel, reporterAccountId);
}

const CONNECT_TOKEN_AUDIENCE = "https://oauth-2-authorization-server.services.atlassian.com";
const CONNECT_TOKEN_URL = `${CONNECT_TOKEN_AUDIENCE}/oauth2/token`;

async function getConnectImpersonationAccessToken(
  config: JiraSupportConfig,
  accountId: string,
): Promise<string | null> {
  if (config.connectOAuthClientId == null || config.connectSharedSecret == null) {
    return null;
  }

  const normalizedAccountId = accountId.trim();
  if (normalizedAccountId === "") {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    {
      iss: `urn:atlassian:connect:clientid:${config.connectOAuthClientId}`,
      sub: `urn:atlassian:connect:useraccountid:${normalizedAccountId}`,
      tnt: config.baseUrl,
      aud: CONNECT_TOKEN_AUDIENCE,
      iat: now,
      exp: now + 60,
    },
    config.connectSharedSecret,
    { algorithm: "HS256" },
  );

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
    scope: "WRITE",
  });

  const response = await fetch(CONNECT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!response.ok) {
    console.warn(
      "[jira] Connect impersonation token request failed:",
      await response.text(),
    );
    return null;
  }

  const payload = (await response.json()) as { access_token?: string };
  const accessToken = payload.access_token?.trim() ?? "";
  return accessToken !== "" ? accessToken : null;
}

async function postServiceDeskRequestComment(
  config: JiraSupportConfig,
  issueKey: string,
  bodyText: string,
  options: { public: boolean; accessToken?: string },
): Promise<void> {
  const path = `/rest/servicedeskapi/request/${encodeURIComponent(issueKey)}/comment`;
  const payload = JSON.stringify({ body: bodyText, public: options.public });
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(options.accessToken != null ? { Authorization: `Bearer ${options.accessToken}` } : {}),
  };

  const response =
    options.accessToken != null
      ? await fetch(`${config.baseUrl}${path}`, { method: "POST", headers, body: payload })
      : await jiraFetch(config, path, {
          method: "POST",
          headers: serviceDeskHeaders(),
          body: payload,
        });

  if (!response.ok) {
    throw new Error(await parseJiraError(response));
  }
}

async function sendInboundEmailCustomerComment(params: {
  inboundEmail: string;
  issueKey: string;
  customerEmail: string;
  customerName: string;
  message: string;
}): Promise<boolean> {
  const smtpHost = trimEnv("SMTP_HOST");
  const smtpUsername = trimEnv("SMTP_USERNAME");
  const smtpPassword = trimEnv("SMTP_PASSWORD");
  const smtpPort = Number(process.env.SMTP_PORT || 587);

  if (!smtpHost || !smtpUsername || !smtpPassword) {
    return false;
  }

  const transport = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: { user: smtpUsername, pass: smtpPassword },
  });

  try {
    await transport.sendMail({
      from: {
        name: params.customerName.trim() !== "" ? params.customerName : params.customerEmail,
        address: params.customerEmail,
      },
      to: params.inboundEmail,
      subject: `[JIRA] (${params.issueKey}) Portal reply`,
      text: params.message,
    });
    return true;
  } catch (error) {
    console.warn(
      "[jira] Inbound email comment failed:",
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

function buildFallbackCommentAdf(params: {
  senderType: "user" | "admin";
  senderName: string;
  senderEmail: string;
  senderUserId: number | null | undefined;
  message: string;
  ticketId: number;
}): JiraAdfDoc {
  const headerText =
    params.senderType === "admin"
      ? `Support team reply on portal ticket #${params.ticketId}`
      : `Customer reply on portal ticket #${params.ticketId}`;

  const content: JiraAdfBlockNode[] = [adfParagraph(adfBoldText(headerText))];

  if (params.senderType === "user" && params.senderEmail !== "") {
    content.push(
      adfParagraph(
        adfBoldText("Reporter:"),
        adfPlainText(` ${params.senderName} <${params.senderEmail}>`),
      ),
    );
  } else if (params.senderType === "admin") {
    const emailSuffix = params.senderEmail !== "" ? ` <${params.senderEmail}>` : "";
    content.push(
      adfParagraph(adfBoldText("Admin:"), adfPlainText(` ${params.senderName}${emailSuffix}`)),
    );
  }

  if (params.senderUserId != null) {
    content.push(
      adfParagraph(adfBoldText("Portal user ID:"), adfPlainText(` ${params.senderUserId}`)),
    );
  }

  content.push(adfBlankParagraph());
  content.push(adfParagraph(adfBoldText("Comment:")));
  content.push(...adfMessageParagraphs(params.message));

  return { type: "doc", version: 1, content };
}

async function postIssueCommentAdf(
  config: JiraSupportConfig,
  issueKey: string,
  body: JiraAdfDoc,
): Promise<void> {
  const response = await jiraFetch(
    config,
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
    {
      method: "POST",
      body: JSON.stringify({
        body,
        properties: [
          {
            key: "sd.public.comment",
            value: { internal: false },
          },
        ],
      }),
    },
  );

  if (!response.ok) {
    throw new Error(await parseJiraError(response));
  }
}

async function addCustomerJiraComment(params: {
  config: JiraSupportConfig;
  issueKey: string;
  senderName: string;
  senderEmail: string;
  message: string;
}): Promise<boolean> {
  const accountId = await resolveReporterAccountId(
    params.config,
    params.senderEmail,
    params.senderName,
  );

  if (accountId != null) {
    const accessToken = await getConnectImpersonationAccessToken(params.config, accountId);
    if (accessToken != null) {
      try {
        await postServiceDeskRequestComment(params.config, params.issueKey, params.message, {
          public: true,
          accessToken,
        });
        return true;
      } catch (error) {
        console.warn(
          `[jira] Connect impersonation comment failed on ${params.issueKey}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  if (params.config.inboundEmail != null) {
    const emailed = await sendInboundEmailCustomerComment({
      inboundEmail: params.config.inboundEmail,
      issueKey: params.issueKey,
      customerEmail: params.senderEmail,
      customerName: params.senderName,
      message: params.message,
    });
    if (emailed) {
      return true;
    }
  }

  return false;
}

/** Adds a comment to the linked Jira issue when a user or admin replies. */
export async function addJiraCommentForSupportReply(params: {
  issueKey: string;
  senderType: "user" | "admin";
  senderName: string;
  senderEmail?: string;
  senderUserId?: number | null;
  message: string;
  ticketId: number;
}): Promise<void> {
  const config = getConfig();
  if (config == null) {
    return;
  }

  const senderEmail = params.senderEmail?.trim().toLowerCase() ?? "";

  if (params.senderType === "user" && senderEmail !== "") {
    const postedAsCustomer = await addCustomerJiraComment({
      config,
      issueKey: params.issueKey,
      senderName: params.senderName,
      senderEmail,
      message: params.message,
    });
    if (postedAsCustomer) {
      return;
    }

    console.warn(
      `[jira] Posting customer reply on ${params.issueKey} as integration user (${config.email}). ` +
        "Configure JIRA_CONNECT_OAUTH_CLIENT_ID + JIRA_CONNECT_SHARED_SECRET (Connect ACT_AS_USER) " +
        "or JIRA_INBOUND_EMAIL (JSM email channel) so comments show the customer as author.",
    );
  }

  const body = buildFallbackCommentAdf({
    senderType: params.senderType,
    senderName: params.senderName,
    senderEmail,
    senderUserId: params.senderUserId,
    message: params.message,
    ticketId: params.ticketId,
  });

  await postIssueCommentAdf(config, params.issueKey, body);
}

const STATUS_TRANSITION_NAMES: Record<string, string[]> = {
  open: ["Open", "To Do", "Backlog", "Reopened"],
  in_progress: ["In Progress", "In progress", "Start Progress"],
  resolved: ["Resolved", "Done", "Complete", "Close"],
  closed: ["Closed", "Done", "Complete", "Close"],
};

/** Best-effort status sync when an admin updates ticket status. */
export async function syncJiraIssueStatus(issueKey: string, appStatus: string): Promise<void> {
  const config = getConfig();
  if (config == null) {
    return;
  }

  const targets = STATUS_TRANSITION_NAMES[appStatus] ?? [];
  if (targets.length === 0) {
    return;
  }

  const transitionsResponse = await jiraFetch(
    config,
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
  );
  if (!transitionsResponse.ok) {
    throw new Error(await parseJiraError(transitionsResponse));
  }

  const body = (await transitionsResponse.json()) as {
    transitions?: Array<{ id?: string; name?: string }>;
  };
  const transitions = body.transitions ?? [];
  const normalizedTargets = new Set(targets.map((name) => name.toLowerCase()));

  const match = transitions.find((transition) =>
    normalizedTargets.has(String(transition.name ?? "").toLowerCase()),
  );
  if (match?.id == null) {
    return;
  }

  const applyResponse = await jiraFetch(
    config,
    `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
    {
      method: "POST",
      body: JSON.stringify({ transition: { id: match.id } }),
    },
  );

  if (!applyResponse.ok) {
    throw new Error(await parseJiraError(applyResponse));
  }
}

export function isJiraSupportConfigured(): boolean {
  return getConfig() != null;
}
