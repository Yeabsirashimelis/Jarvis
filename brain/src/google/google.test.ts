import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer } from "../web/http.ts";
import { GoogleAccounts } from "./accounts.ts";
import { parseClientFile, SCOPES, type Endpoints } from "./oauth.ts";
import { CALLBACK_PATH, googleRoutes, START_PATH } from "./pages.ts";

const CLIENT_FILE = JSON.stringify({ installed: { client_id: "cid.apps.googleusercontent.com", client_secret: "secret", redirect_uris: ["http://localhost"] } });

/** Just enough of Google's OAuth server: codes, PKCE, refresh and revoke. */
async function fakeGoogle() {
  const codes = new Map<string, { challenge: string; email: string }>();
  const refreshTokens = new Map<string, string>(); // refresh token -> email
  const revoked: string[] = [];
  let nextEmail = "me@gmail.com";
  let n = 0;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let body = "";
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    const json = (status: number, value: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));

    if (url.pathname === "/auth") {
      // Pretend the user picked an account and allowed access.
      const code = `code-${++n}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, email: nextEmail });
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state")!);
      return res.writeHead(302, { Location: back.toString() }).end();
    }
    if (url.pathname === "/token") {
      if (form.get("client_secret") !== "secret") return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        const pending = codes.get(form.get("code")!);
        const proof = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!pending || proof !== pending.challenge) return json(400, { error: "invalid_grant" });
        codes.delete(form.get("code")!);
        const refresh = `refresh-${++n}`;
        refreshTokens.set(refresh, pending.email);
        return json(200, { access_token: `access:${pending.email}:${++n}`, expires_in: 3599, refresh_token: refresh, scope: SCOPES.join(" ") });
      }
      const email = refreshTokens.get(form.get("refresh_token")!);
      if (!email) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      return json(200, { access_token: `access:${email}:${++n}`, expires_in: 3599, scope: SCOPES.join(" ") });
    }
    if (url.pathname === "/userinfo") {
      const email = (req.headers.authorization ?? "").split(":")[1];
      return email ? json(200, { email }) : json(401, {});
    }
    if (url.pathname === "/revoke") {
      revoked.push(form.get("token")!);
      refreshTokens.delete(form.get("token")!);
      return json(200, {});
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoints: Endpoints = { auth: `${base}/auth`, token: `${base}/token`, revoke: `${base}/revoke`, userinfo: `${base}/userinfo` };
  return {
    endpoints,
    revoked,
    expire: (email: string) => {
      for (const [token, owner] of refreshTokens) if (owner === email) refreshTokens.delete(token);
    },
    signInAs: (email: string) => (nextEmail = email),
    close: () => new Promise((r) => server.close(r)),
  };
}

/** The brain's web server with the Google routes, as in index.ts. */
async function brain(endpoints: Endpoints) {
  const dataDir = mkdtempSync(join(tmpdir(), "jarvis-google-"));
  const connected: string[] = [];
  let google!: GoogleAccounts;
  const http = createHttpServer({}, { ...googleRoutesProxy() });
  function googleRoutesProxy() {
    return {
      [START_PATH]: (q: URLSearchParams) => googleRoutes(google, (email) => connected.push(email))[START_PATH](q),
      [CALLBACK_PATH]: (q: URLSearchParams) => googleRoutes(google, (email) => connected.push(email))[CALLBACK_PATH](q),
    };
  }
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  google = new GoogleAccounts(dataDir, `${base}${CALLBACK_PATH}`, endpoints);
  /** Follows redirects like a browser would, returning the final page. */
  const browse = async (url: string) => {
    for (let hops = 0; hops < 5; hops++) {
      const res = await fetch(url, { redirect: "manual" });
      const next = res.headers.get("location");
      if (!next) return { status: res.status, html: (await res.text()).replaceAll("&#39;", "'") };
      url = next;
    }
    throw new Error("too many redirects");
  };
  return {
    google: () => google,
    dataDir,
    base,
    connected,
    browse,
    close: async () => {
      await new Promise((r) => http.close(r));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("reads the Desktop app client file and rejects anything else", () => {
  assert.deepEqual(parseClientFile(CLIENT_FILE), { clientId: "cid.apps.googleusercontent.com", clientSecret: "secret" });
  assert.throws(() => parseClientFile("not json"), /isn't the JSON file/);
  assert.throws(() => parseClientFile(JSON.stringify({ web: { client_id: "a", client_secret: "b" } })), /Desktop app/);
  assert.throws(() => parseClientFile(JSON.stringify({ installed: {} })), /no client ID/);
});

test("connects accounts end to end, names them, and keeps keys out of the status", async () => {
  const g = await fakeGoogle();
  const b = await brain(g.endpoints);
  try {
    const start = await b.browse(`${b.base}${START_PATH}`);
    assert.match(start.html, /Google isn't set up yet/);

    b.google().setClient(parseClientFile(CLIENT_FILE));
    const first = await b.browse(`${b.base}${START_PATH}`);
    assert.equal(first.status, 200);
    assert.match(first.html, /me@gmail\.com<\/strong> is connected as “personal”/);

    g.signInAs("me@work.com");
    const second = await b.browse(`${b.base}${START_PATH}`);
    assert.match(second.html, /me@work\.com<\/strong> is connected as “work”/);
    assert.deepEqual(b.connected, ["me@gmail.com", "me@work.com"]);

    const status = b.google().status();
    assert.equal(status.configured, true);
    assert.deepEqual(status.accounts.map((a) => [a.label, a.email, a.mail, a.calendar]), [
      ["personal", "me@gmail.com", true, true],
      ["work", "me@work.com", true, true],
    ]);
    assert.ok(!JSON.stringify(status).includes("refresh"), "no key reaches the Command Center");
    // Keys are on disk, for the brain only.
    assert.match(readFileSync(join(b.dataDir, "google", "accounts.json"), "utf8"), /refresh-/);

    b.google().rename("me@work.com", "Office");
    assert.deepEqual(b.google().resolve("office").map((a) => a.email), ["me@work.com"]);
    assert.throws(() => b.google().rename("me@gmail.com", "office"), /already called/);
    assert.throws(() => b.google().rename("me@gmail.com", "<script>"), /short name/);
  } finally {
    await b.close();
    await g.close();
  }
});

test("refreshes access, flags an account Google stopped accepting, and disconnects cleanly", async () => {
  const g = await fakeGoogle();
  const b = await brain(g.endpoints);
  try {
    b.google().setClient(parseClientFile(CLIENT_FILE));
    await b.browse(`${b.base}${START_PATH}`);
    // A fresh process has no access token yet and must refresh.
    const again = new GoogleAccounts(b.dataDir, "http://unused", g.endpoints);
    assert.match(await again.token("me@gmail.com"), /^access:me@gmail\.com:/);

    g.expire("me@gmail.com");
    const later = new GoogleAccounts(b.dataDir, "http://unused", g.endpoints);
    await assert.rejects(later.token("me@gmail.com"), /Reconnect it from Accounts/);
    assert.equal(later.status().accounts[0].healthy, false);

    await later.disconnect("me@gmail.com");
    assert.equal(later.status().accounts.length, 0);
    assert.equal(g.revoked.length, 1);
    assert.ok(existsSync(join(b.dataDir, "google", "accounts.json")));
    assert.equal(readFileSync(join(b.dataDir, "google", "accounts.json"), "utf8").trim(), "[]");
  } finally {
    await b.close();
    await g.close();
  }
});

test("refuses a callback that this brain never started, and reports a denied sign-in", async () => {
  const g = await fakeGoogle();
  const b = await brain(g.endpoints);
  try {
    b.google().setClient(parseClientFile(CLIENT_FILE));
    const forged = await b.browse(`${b.base}${CALLBACK_PATH}?code=code-1&state=made-up`);
    assert.equal(forged.status, 400);
    assert.match(forged.html, /expired or didn't start here/);
    const denied = await b.browse(`${b.base}${CALLBACK_PATH}?error=access_denied&state=x`);
    assert.match(denied.html, /You didn't allow access/);
    assert.equal(b.google().status().accounts.length, 0);
  } finally {
    await b.close();
    await g.close();
  }
});

test("the voice tool opens sign-in, or the setup page until Google is set up", async () => {
  const { googleTools } = await import("../tools/google.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "jarvis-google-"));
  try {
    const google = new GoogleAccounts(dataDir, "http://127.0.0.1:7777/oauth/google/callback");
    const opened: string[] = [];
    const [connect, list] = googleTools(google, "http://127.0.0.1:7777", async (url) => void opened.push(url));
    const ctx = { signal: new AbortController().signal };
    assert.match(await connect.run({}, ctx), /isn't set up yet/);
    assert.match(await list.run({}, ctx), /isn't set up yet/);
    google.setClient(parseClientFile(CLIENT_FILE));
    assert.match(await connect.run({}, ctx), /Opened Google sign-in/);
    assert.deepEqual(opened, ["http://127.0.0.1:7777/accounts.html", `http://127.0.0.1:7777${START_PATH}`]);
    assert.equal(await list.run({}, ctx), "No Google accounts are connected yet.");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
