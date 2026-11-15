import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { authUrl, exchangeCode, fetchEmail, GOOGLE, pkce, refresh, revoke, SCOPES, type Endpoints, type OAuthClient } from "./oauth.ts";

/** A connected Google account as the Command Center sees it (no secrets). */
export interface AccountInfo {
  email: string;
  /** What the user calls it: "personal", "work"… */
  label: string;
  addedAt: string;
  /** False when Google stopped accepting the key; the user must reconnect. */
  healthy: boolean;
  mail: boolean;
  calendar: boolean;
}

interface StoredAccount extends AccountInfo {
  refreshToken: string;
}

export interface GoogleStatus {
  /** Whether the one-time Google Cloud setup has been done. */
  configured: boolean;
  redirectUri: string;
  accounts: AccountInfo[];
}

/** How long a started sign-in may take before its state is forgotten. */
const PENDING_MS = 10 * 60_000;
const LABEL = /^[\p{L}\p{N} _-]{1,24}$/u;

/**
 * The user's connected Google accounts. Refresh tokens are kept in
 * data/google/accounts.json (never in git); access tokens only in memory.
 */
export class GoogleAccounts extends EventEmitter<{ changed: [status: GoogleStatus] }> {
  private dir: string;
  private redirectUri: string;
  private endpoints: Endpoints;
  private client: OAuthClient | null = null;
  private accounts: StoredAccount[] = [];
  private pending = new Map<string, { verifier: string; at: number }>();
  private access = new Map<string, { token: string; expiresAt: number }>();

  constructor(dataDir: string, redirectUri: string, endpoints: Endpoints = GOOGLE) {
    super();
    this.dir = join(dataDir, "google");
    this.redirectUri = redirectUri;
    this.endpoints = endpoints;
    this.client = this.read<OAuthClient>("client.json");
    this.accounts = this.read<StoredAccount[]>("accounts.json") ?? [];
  }

  status(): GoogleStatus {
    return {
      configured: this.client !== null,
      redirectUri: this.redirectUri,
      accounts: this.accounts.map(({ refreshToken: _, ...info }) => info),
    };
  }

  setClient(client: OAuthClient): void {
    this.client = client;
    this.write("client.json", client);
    this.changed();
  }

  /** Where to send the browser to connect an account. */
  startSignIn(): string {
    if (!this.client) throw new Error("Google isn't set up yet. Open Accounts in the Command Center to do the one-time setup.");
    const now = Date.now();
    for (const [state, p] of this.pending) if (now - p.at > PENDING_MS) this.pending.delete(state);
    const state = randomBytes(16).toString("base64url");
    const { verifier, challenge } = pkce();
    this.pending.set(state, { verifier, at: now });
    return authUrl(this.client, this.redirectUri, state, challenge, this.endpoints);
  }

  /** Completes a sign-in from Google's redirect. Returns the account's address. */
  async finishSignIn(code: string, state: string): Promise<{ email: string; isNew: boolean }> {
    const pending = this.pending.get(state);
    if (!pending || !this.client) throw new Error("This sign-in has expired or didn't start here. Please try again.");
    this.pending.delete(state);
    const tokens = await exchangeCode(this.client, code, pending.verifier, this.redirectUri, this.endpoints);
    if (!tokens.refreshToken) throw new Error("Google didn't grant lasting access. Please try again.");
    const email = await fetchEmail(tokens.accessToken, this.endpoints);
    const granted = tokens.scope.split(" ");
    const existing = this.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    const account: StoredAccount = {
      email,
      label: existing?.label ?? this.defaultLabel(),
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      healthy: true,
      mail: granted.some((s) => s.includes("gmail")),
      calendar: granted.some((s) => s.includes("calendar")),
      refreshToken: tokens.refreshToken,
    };
    this.accounts = existing ? this.accounts.map((a) => (a === existing ? account : a)) : [...this.accounts, account];
    this.access.set(email, { token: tokens.accessToken, expiresAt: tokens.expiresAt });
    this.save();
    return { email, isNew: !existing };
  }

  rename(email: string, label: string): void {
    const clean = label.trim();
    if (!LABEL.test(clean)) throw new Error("Use a short name: letters, numbers, spaces or dashes, up to 24 characters.");
    const account = this.find(email);
    if (this.accounts.some((a) => a !== account && a.label.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`Another account is already called "${clean}".`);
    }
    account.label = clean;
    this.save();
  }

  async disconnect(email: string): Promise<void> {
    const account = this.find(email);
    this.accounts = this.accounts.filter((a) => a !== account);
    this.access.delete(account.email);
    this.save();
    await revoke(account.refreshToken, this.endpoints);
  }

  /** Finds an account by address or by the user's name for it. */
  resolve(nameOrEmail?: string): AccountInfo[] {
    if (!nameOrEmail) return this.status().accounts;
    const key = nameOrEmail.trim().toLowerCase();
    return this.status().accounts.filter((a) => a.email.toLowerCase() === key || a.label.toLowerCase() === key);
  }

  /** A valid access token, refreshed when needed. */
  async token(email: string): Promise<string> {
    const cached = this.access.get(email);
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
    const account = this.find(email);
    if (!this.client) throw new Error("Google isn't set up.");
    try {
      const tokens = await refresh(this.client, account.refreshToken, this.endpoints);
      this.access.set(account.email, { token: tokens.accessToken, expiresAt: tokens.expiresAt });
      if (!account.healthy) {
        account.healthy = true;
        this.save();
      }
      return tokens.accessToken;
    } catch (err) {
      if ((err as { code?: string }).code === "invalid_grant") {
        account.healthy = false;
        this.save();
        throw new Error(`Google no longer accepts the key for ${account.label} (${account.email}). Reconnect it from Accounts in the Command Center.`);
      }
      throw err;
    }
  }

  private defaultLabel(): string {
    const used = new Set(this.accounts.map((a) => a.label));
    for (const name of ["personal", "work", "other"]) if (!used.has(name)) return name;
    return `account ${this.accounts.length + 1}`;
  }

  private find(email: string): StoredAccount {
    const account = this.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (!account) throw new Error(`No connected account ${email}.`);
    return account;
  }

  private save(): void {
    this.write("accounts.json", this.accounts);
    this.changed();
  }

  private changed(): void {
    this.emit("changed", this.status());
  }

  private read<T>(name: string): T | null {
    const path = join(this.dir, name);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return null;
    }
  }

  /** Writes via a temp file so a crash never leaves half a key file. */
  private write(name: string, value: unknown): void {
    const path = join(this.dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}

export { SCOPES };
