import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaScript } from "./media.ts";

test("presses the right media key the right number of times", () => {
  assert.equal(mediaScript("next", 1), "$shell = New-Object -ComObject WScript.Shell; 1..1 | ForEach-Object { $shell.SendKeys([char]176) }");
  assert.match(mediaScript("volume_up", 5), /1\.\.5 .*\[char\]175/);
});
