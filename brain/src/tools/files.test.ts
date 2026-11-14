import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECLINED, type ApprovalAsk } from "../approvals.ts";
import { defaultPlaces } from "../files/places.ts";
import { fileTools } from "./files.ts";
import type { ToolContext } from "./registry.ts";

/** A home folder in a temp dir, the tools, and a log of what was asked and done. */
function setup(answer = true) {
  const home = mkdtempSync(join(tmpdir(), "jarvis-files-"));
  for (const f of ["Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"]) mkdirSync(join(home, f));
  const asked: ApprovalAsk[] = [];
  const opened: string[] = [];
  const recycled: string[] = [];
  const tools = fileTools({
    places: async () => defaultPlaces(home),
    open: async (t) => void opened.push(t),
    recycle: async (paths) => {
      for (const p of paths) rmSync(p, { recursive: true });
      recycled.push(...paths);
      return { recycled: paths, failed: [] };
    },
    drives: () => [],
  });
  const ctx: ToolContext = {
    signal: new AbortController().signal,
    requestApproval: async (ask) => {
      asked.push(ask);
      return answer;
    },
  };
  const run = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args, ctx);
  const file = (rel: string, text = "x") => {
    const path = join(home, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  return { home, asked, opened, recycled, run, file, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("finding and listing never ask for approval and return full paths", async () => {
  const t = setup();
  try {
    const cv = t.file("Documents\\CV 2026.pdf");
    t.file("Downloads\\setup.exe");
    const found = await t.run("find_files", { query: "cv" });
    assert.match(found, /Found 1 match in your usual folders/);
    assert.ok(found.includes(cv));

    const listed = await t.run("list_folder", { folder: "Downloads" });
    assert.match(listed, /^Downloads \(.+\) has 1 file/);
    assert.ok(listed.includes("setup.exe"));
    assert.equal(t.asked.length, 0);

    assert.match(await t.run("find_files", { query: "nothing-like-this" }), /^Nothing matched/);
    assert.match(await t.run("list_folder", { folder: "Nowhere" }), /^Error: I can't tell where/);
  } finally {
    t.cleanup();
  }
});

test("opens documents straight away but asks before running programs", async () => {
  const t = setup();
  try {
    const pdf = t.file("Documents\\a.pdf");
    const exe = t.file("Downloads\\tool.exe");
    assert.equal(await t.run("open_file", { path: pdf }), "Opened a.pdf.");
    assert.equal(t.asked.length, 0);
    await t.run("open_file", { path: exe });
    assert.equal(t.asked[0].title, "Run tool.exe");
    assert.deepEqual(t.opened, [pdf, exe]);
    assert.equal(await t.run("show_in_folder", { path: pdf }), "Showing a.pdf in File Explorer.");
    assert.equal(t.opened.at(-1), `/select,${pdf}`);
  } finally {
    t.cleanup();
  }
});

test("moves files after approval, creating the destination and listing every path", async () => {
  const t = setup();
  try {
    const a = t.file("Downloads\\a.pdf", "A");
    const b = t.file("Downloads\\b.pdf", "B");
    const result = await t.run("move_files", { paths: [a, b], destination: "Documents\\Archive" });
    const archive = join(t.home, "Documents", "Archive");
    assert.equal(result, `Moved 2 items to ${archive}.`);
    assert.equal(readFileSync(join(archive, "a.pdf"), "utf8"), "A");
    assert.ok(!existsSync(a));
    assert.equal(t.asked[0].title, "Move 2 items to Archive");
    assert.match(t.asked[0].detail, /will be created/);
    assert.deepEqual(t.asked[0].paths, [a, join(archive, "a.pdf"), b, join(archive, "b.pdf")]);
  } finally {
    t.cleanup();
  }
});

test("copies only after approval and never overwrites", async () => {
  const t = setup();
  try {
    const a = t.file("Downloads\\a.pdf", "new");
    t.file("Documents\\a.pdf", "old");
    const b = t.file("Downloads\\b.pdf", "B");
    const result = await t.run("copy_files", { paths: [a, b], destination: "Documents" });
    assert.match(result, /^Copied 1 item to .+ Not done: a\.pdf already exists in the destination\.$/);
    assert.equal(readFileSync(join(t.home, "Documents", "a.pdf"), "utf8"), "old");
    assert.ok(existsSync(a) && existsSync(b));
    assert.deepEqual(t.asked[0].paths, [join(t.home, "Documents", "b.pdf")]);
  } finally {
    t.cleanup();
  }
});

test("renames, and refuses names Windows doesn't allow", async () => {
  const t = setup();
  try {
    const a = t.file("Desktop\\draft.txt");
    assert.match(await t.run("rename_file", { path: a, new_name: "bad:name.txt" }), /^Error/);
    assert.equal(t.asked.length, 0);
    assert.match(await t.run("rename_file", { path: a, new_name: "final.txt" }), /^Renamed to .+final\.txt\.$/);
    assert.ok(existsSync(join(t.home, "Desktop", "final.txt")));
  } finally {
    t.cleanup();
  }
});

test("creates folders after approval", async () => {
  const t = setup();
  try {
    const result = await t.run("create_folder", { path: "Documents\\Taxes 2026" });
    assert.match(result, /^Created .+Taxes 2026\.$/);
    assert.equal(t.asked[0].title, "Create the folder Taxes 2026 in Documents");
    assert.equal(await t.run("create_folder", { path: "Documents\\Taxes 2026" }), `${join(t.home, "Documents", "Taxes 2026")} already exists.`);
  } finally {
    t.cleanup();
  }
});

test("deletes to the Recycle Bin after approval, with names and size on the card", async () => {
  const t = setup();
  try {
    const a = t.file("Downloads\\old-1.exe", "1234");
    const b = t.file("Downloads\\old-2.exe", "5678");
    const result = await t.run("delete_files", { paths: [a, b, join(t.home, "Downloads", "gone.exe")] });
    assert.equal(result, "Moved 2 items to the Recycle Bin. Skipped 1 path that didn't exist.");
    assert.deepEqual(t.recycled, [a, b]);
    assert.equal(t.asked[0].title, "Delete 2 files from Downloads (8 B)");
    assert.match(t.asked[0].detail, /Recycle Bin[\s\S]*old-1\.exe\nold-2\.exe/);
  } finally {
    t.cleanup();
  }
});

test("a folder's card shows what is inside it, not a folder size of zero", async () => {
  const t = setup();
  try {
    t.file("Downloads\\Old\\a.zip", "12345");
    t.file("Downloads\\Old\\deeper\\b.zip", "123");
    const one = t.file("Downloads\\one.txt", "1");
    await t.run("delete_files", { paths: ["Downloads\\Old"] });
    assert.equal(t.asked[0].title, "Delete the folder Old from Downloads (2 files, 8 B)");
    assert.match(t.asked[0].detail, /^It goes to the Recycle Bin/);

    t.file("Downloads\\Old2\\c.zip", "12");
    await t.run("delete_files", { paths: ["Downloads\\Old2", one] });
    assert.equal(t.asked[1].title, "Delete 1 folder and 1 file from Downloads (2 files, 3 B)");

    const single = t.file("Downloads\\holiday.jpg", "123");
    await t.run("delete_files", { paths: [single] });
    assert.equal(t.asked[2].title, "Delete holiday.jpg from Downloads (3 B)");
  } finally {
    t.cleanup();
  }
});

test("a no leaves everything as it was", async () => {
  const t = setup(false);
  try {
    const a = t.file("Downloads\\keep.pdf");
    assert.equal(await t.run("delete_files", { paths: [a] }), DECLINED);
    assert.equal(await t.run("move_files", { paths: [a], destination: "Documents" }), DECLINED);
    assert.equal(await t.run("rename_file", { path: a, new_name: "x.pdf" }), DECLINED);
    assert.ok(existsSync(a));
    assert.deepEqual(t.recycled, []);
  } finally {
    t.cleanup();
  }
});

test("won't move a folder into itself or touch paths it can't place", async () => {
  const t = setup();
  try {
    t.file("Documents\\Work\\a.txt");
    const work = join(t.home, "Documents", "Work");
    assert.match(await t.run("move_files", { paths: [work], destination: join(work, "Inner") }), /can't go inside itself/);
    assert.match(await t.run("delete_files", { paths: ["a.txt"] }), /^Error: I can't tell where "a\.txt" is/);
    assert.equal(t.asked.length, 0);
  } finally {
    t.cleanup();
  }
});
