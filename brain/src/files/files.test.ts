import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPlaces, friendlyName, resolvePath } from "./places.ts";
import { formatSize, listFolder, nameMatcher, searchFiles } from "./search.ts";

const places = defaultPlaces("C:\\Users\\hp");

test("resolves folder names, home shortcuts and full paths", () => {
  assert.equal(resolvePath("Downloads", places), "C:\\Users\\hp\\Downloads");
  assert.equal(resolvePath("downloads/old/setup.exe", places), "C:\\Users\\hp\\Downloads\\old\\setup.exe");
  assert.equal(resolvePath("Desktop\\notes.txt", places), "C:\\Users\\hp\\Desktop\\notes.txt");
  assert.equal(resolvePath("photos", places), "C:\\Users\\hp\\Pictures");
  assert.equal(resolvePath("~\\Projects", places), "C:\\Users\\hp\\Projects");
  assert.equal(resolvePath("%USERPROFILE%\\x.txt", places), "C:\\Users\\hp\\x.txt");
  assert.equal(resolvePath('"D:\\Projects\\a b"', places), "D:\\Projects\\a b");
  assert.equal(resolvePath("D:", places), "D:\\");
  assert.equal(resolvePath("notes.txt", places), null);
  assert.equal(resolvePath("", places), null);
});

test("names the main folders the way people say them", () => {
  assert.equal(friendlyName("C:\\Users\\hp\\Downloads", places), "Downloads");
  assert.equal(friendlyName("c:\\users\\hp\\downloads\\", places), "Downloads");
  assert.equal(friendlyName("D:\\Projects\\Archive", places), "Archive");
});

test("matches names by words, whole names and patterns", () => {
  const cv = nameMatcher("cv");
  assert.ok(cv("My CV 2026.pdf"));
  assert.ok(cv("cv.docx") > cv("old-cv-draft.docx"));
  assert.equal(cv("receipt.pdf"), 0);
  assert.ok(nameMatcher("tax 2025")("Tax_Return-2025.pdf"));
  assert.equal(nameMatcher("tax 2025")("Tax_Return-2024.pdf"), 0);
  assert.ok(nameMatcher("*.pdf")("report.PDF"));
  assert.equal(nameMatcher("*.pdf")("report.pdf.txt"), 0);
  assert.ok(nameMatcher("")("anything"));
});

test("formats sizes the way people read them", () => {
  assert.equal(formatSize(512), "512 B");
  assert.equal(formatSize(1536), "1.5 KB");
  assert.equal(formatSize(2.1 * 1024 ** 3), "2.1 GB");
  assert.equal(formatSize(150 * 1024 ** 2), "150 MB");
});

test("searches folders with filters, skipping clutter and system folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-search-"));
  try {
    const day = 86_400;
    const now = Date.now() / 1000;
    const file = (rel: string, bytes = 10, ageDays = 0) => {
      const path = join(root, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, Buffer.alloc(bytes));
      utimesSync(path, now - ageDays * day, now - ageDays * day);
    };
    file("Downloads\\setup-old.exe", 3 * 1024 * 1024, 90);
    file("Downloads\\setup-new.exe", 10, 2);
    file("Downloads\\photo.jpg", 10, 1);
    file("Documents\\CV 2026.pdf", 10, 5);
    file("Documents\\deep\\a\\b\\cv-old.pdf", 10, 400);
    file("Projects\\app\\node_modules\\cv\\index.js");
    file("AppData\\cv.txt");

    const cv = await searchFiles([root], { query: "cv" });
    assert.deepEqual(cv.files.map((f) => f.name), ["CV 2026.pdf", "cv-old.pdf"]);

    const oldInstallers = await searchFiles([root], { kind: "installer", olderThanDays: 30 });
    assert.deepEqual(oldInstallers.files.map((f) => f.name), ["setup-old.exe"]);

    const big = await searchFiles([root], { largerThanMb: 1 });
    assert.deepEqual(big.files.map((f) => f.name), ["setup-old.exe"]);

    const recent = await searchFiles([join(root, "Downloads")], { newerThanDays: 3 });
    assert.deepEqual(recent.files.map((f) => f.name).sort(), ["photo.jpg", "setup-new.exe"]);

    const folders = await searchFiles([root], { query: "deep", foldersOnly: true });
    assert.deepEqual(folders.files.map((f) => f.name), ["deep"]);

    const limited = await searchFiles([root], { limit: 2 });
    assert.equal(limited.files.length, 2);
    assert.ok(limited.matched > 2);

    const largest = await listFolder(join(root, "Downloads"), "largest");
    assert.equal(largest[0].name, "setup-old.exe");
    const byName = await listFolder(root, "name");
    assert.ok(byName.every((f) => f.isFolder));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stops when the time budget runs out and says so", async () => {
  const root = mkdtempSync(join(tmpdir(), "jarvis-search-"));
  try {
    for (let i = 0; i < 30; i++) mkdirSync(join(root, `d${i}`, "x"), { recursive: true });
    const result = await searchFiles([root], { budgetMs: -1 });
    assert.equal(result.partial, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
