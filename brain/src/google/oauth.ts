import { createHash, randomBytes } from "node:crypto";

/** What Jarvis may do in a connected account. */
export const SCOPES = [
  "openid",
  "email",
  // Read, label, archive and mark mail; never delete it permanently.
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];

/** The "Desktop app" OAuth client the user creates in Google Cloud. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface Endpoints {
  auth: string;
  token: string;
  revoke: string;
  userinfo: string;
}

export const GOOGLE: Endpoints = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
};

export interface Tokens {
  accessToken: string;
  /** Milliseconds since epoch. */
  expiresAt: number;
  refreshToken?: string;
  scope: string;
}

/**
 * Reads the credentials file Google offers for download ("client_secret_….json").
 * Accepts the "installed" (Desktop app) form, and "web" for good measure.
 */
export function parseClientFile(text: string): OAuthClient {
  let json: Record<string, { client_id?: string; client_secret?: string }>;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("That isn't the JSON file Google gives you.");
  }
  const section = json.installed ?? json.web;
  if (!section?.client_id || !section.client_secret) {
    throw new Error('The file has no client ID and secret. Download it from the OAuth client of type "Desktop app".');
  }
  if (!json.installed) throw new Error('This client is a "Web application". Create one of type "Desktop app" instead.');
  return { clientId: section.client_id, clientSecret: section.client_secret };
}

/** PKCE: proves the code exchange comes from whoever started the sign-in. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authUrl(client: OAuthClient, redirectUri: string, state: string, challenge: string, endpoints = GOOGLE): string {
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    // Offline + consent so Google returns a refresh token every time.
    access_type: "offline",
    prompt: "select_account consent",
  });
  return `${endpoints.auth}?${params}`;
}

/** Google's token endpoint now and then fails with a 5xx or "internal_failure"; one retry clears it. */
async function tokenRequest(endpoint: string, body: Record<string, string>): Promise<Tokens> {
  try {
    return await tokenRequestOnce(endpoint, body);
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    const transient = code === "internal_failure" || code === "temporarily_unavailable" || /^5\d\d$/.test(code) || err instanceof TypeError;
    if (!transient) throw err;
    await new Promise((r) => setTimeout(r, 1000));
    return tokenRequestOnce(endpoint, body);
  }
}

async function tokenRequestOnce(endpoint: string, body: Record<string, string>): Promise<Tokens> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, string | number>;
  if (!res.ok) {
    const error = new Error(`Google refused: ${json.error_description ?? json.error ?? res.status}`);
    (error as Error & { code?: string }).code = String(json.error ?? res.status);
    throw error;
  }
  return {
    accessToken: String(json.access_token),
    expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000,
    refreshToken: json.refresh_token ? String(json.refresh_token) : undefined,
    scope: String(json.scope ?? ""),
  };
}

export function exchangeCode(client: OAuthClient, code: string, verifier: string, redirectUri: string, endpoints = GOOGLE): Promise<Tokens> {
  return tokenRequest(endpoints.token, {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
}

export function refresh(client: OAuthClient, refreshToken: string, endpoints = GOOGLE): Promise<Tokens> {
  return tokenRequest(endpoints.token, {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
}

/** Tells Google to cancel the access; best effort, since the key is deleted anyway. */
export async function revoke(token: string, endpoints = GOOGLE): Promise<void> {
  await fetch(endpoints.revoke, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  }).catch(() => undefined);
}

export async function fetchEmail(accessToken: string, endpoints = GOOGLE): Promise<string> {
  const res = await fetch(endpoints.userinfo, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Couldn't read the account's address (${res.status}).`);
  const json = (await res.json()) as { email?: string };
  if (!json.email) throw new Error("Google didn't share the account's email address.");
  return json.email;
}
