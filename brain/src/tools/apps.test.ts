import { test } from "node:test";
import assert from "node:assert/strict";
import { matchApps, type StartApp } from "./apps.ts";

const apps: StartApp[] = [
  "Visual Studio Code",
  "Google Chrome",
  "Microsoft Edge",
  "Calculator",
  "Spotify",
  "Settings",
  "WSL Settings",
  "Microsoft Word",
  "Microsoft Excel",
  "File Explorer",
].map((name) => ({ name, appId: name.replace(/ /g, "") }));

const names = (query: string) => matchApps(query, apps).map((a) => a.name);

test("finds apps by full or partial name", () => {
  assert.deepEqual(names("spotify"), ["Spotify"]);
  assert.deepEqual(names("Calc"), ["Calculator"]);
  assert.deepEqual(names("word"), ["Microsoft Word"]);
});

test("understands common nicknames", () => {
  assert.deepEqual(names("VS Code"), ["Visual Studio Code"]);
  assert.deepEqual(names("vscode"), ["Visual Studio Code"]);
  assert.deepEqual(names("chrome"), ["Google Chrome"]);
  assert.deepEqual(names("explorer"), ["File Explorer"]);
});

test("prefers the exact name over longer ones containing it", () => {
  assert.deepEqual(names("settings"), ["Settings"]);
});

test("returns every tied candidate so the user can choose", () => {
  assert.deepEqual(names("microsoft"), ["Microsoft Edge", "Microsoft Word", "Microsoft Excel"]);
});

test("returns nothing for unknown apps", () => {
  assert.deepEqual(names("photoshop"), []);
});
