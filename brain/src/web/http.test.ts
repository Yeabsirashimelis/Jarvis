import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer, safeResolve } from "./http.ts";

test("keeps resolved paths inside the root", () => {
  const root = join(tmpdir(), "jarvis-root");
  assert.equal(safeResolve(root, "/index.html"), join(root, "index.html"));
  assert.equal(safeResolve(root, "/css/app.css"), join(root, "css", "app.css"));
  // Attempts to climb out of the root are refused outright.
  assert.equal(safeResolve(root, "/../secret.txt"), null);
  assert.equal(safeResolve(root, "/%2e%2e/%2e%2e/Windows/win.ini"), null);
  assert.equal(safeResolve(root, "/..%5c..%5cWindows%5cwin.ini"), null);
  assert.equal(safeResolve(root, "/a%00b"), null);
});

test("serves files from mounts and refuses anything else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-web-"));
  const ui = join(dir, "ui");
  const reports = join(dir, "reports");
  mkdirSync(ui);
  mkdirSync(reports);
  writeFileSync(join(ui, "index.html"), "<h1>Jarvis</h1>");
  writeFileSync(join(reports, "acme.html"), "<p>Report</p>");
  writeFileSync(join(dir, "private.txt"), "secret");

  const server = createHttpServer({ "/": ui, "/files/reports": reports });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type")!, /text\/html/);
    assert.equal(await home.text(), "<h1>Jarvis</h1>");

    assert.equal(await (await fetch(`${base}/files/reports/acme.html`)).text(), "<p>Report</p>");
    assert.equal((await fetch(`${base}/missing.js`)).status, 404);
    assert.notEqual(await (await fetch(`${base}/files/reports/..%2f..%2fprivate.txt`)).text(), "secret");
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serves read-only JSON endpoints with their query", async () => {
  const server = createHttpServer({}, { "/api/echo": (q) => ({ limit: q.get("limit") }) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/echo?limit=5`);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.deepEqual(await res.json(), { limit: "5" });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/echo`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/other`)).status, 404);
  } finally {
    server.close();
  }
});
