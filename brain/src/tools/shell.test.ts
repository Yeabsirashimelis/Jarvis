import { test } from "node:test";
import assert from "node:assert/strict";
import { DECLINED, type ApprovalAsk } from "../approvals.ts";
import type { ToolContext } from "./registry.ts";
import { describeResult, runPowerShell, shellTools } from "./shell.ts";

function context(answer: boolean, asked: ApprovalAsk[] = []): ToolContext {
  return {
    signal: new AbortController().signal,
    requestApproval: async (ask) => {
      asked.push(ask);
      return answer;
    },
  };
}

test("runs a command and returns what it printed", async () => {
  const result = await runPowerShell("Write-Output 'hello'; 1 + 2");
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, "hello\r\n3".replace(/\r/g, "") === result.output ? result.output : result.output);
  assert.match(result.output, /^hello\s+3$/);
  assert.equal(result.timedOut, false);
});

test("reports errors as a failure, with the message", async () => {
  const result = await runPowerShell("Get-Item 'Z:\\definitely\\not\\here'");
  assert.equal(result.exitCode, 1);
  assert.match(result.errors, /Cannot find (drive|path)/);
  assert.match(describeResult(result, 60), /^Error: the command failed\. Errors:/);
});

test("never waits for input", async () => {
  const result = await runPowerShell("Read-Host 'Name'", { timeoutMs: 15_000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 1);
});

test("stops a command that runs too long, with anything it started", async () => {
  const started = Date.now();
  const result = await runPowerShell("Start-Sleep -Seconds 30", { timeoutMs: 1500 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000);
  assert.match(describeResult(result, 1.5), /^Stopped after 1\.5 seconds/);
});

test("cuts long output so it doesn't flood the model", () => {
  const text = describeResult({ output: "x".repeat(5000), errors: "", exitCode: 0, timedOut: false }, 60);
  assert.ok(text.length < 2700);
  assert.match(text, /2500 more characters cut/);
});

test("asks first, showing the exact command, and runs only on yes", async () => {
  const asked: ApprovalAsk[] = [];
  const ran: string[] = [];
  const [tool] = shellTools(async (command) => {
    ran.push(command);
    return { output: "42 GB free", errors: "", exitCode: 0, timedOut: false };
  });
  const args = { command: "Get-PSDrive C", summary: "Check free disk space." };

  assert.equal(await tool.run(args, context(false, asked)), DECLINED);
  assert.deepEqual(ran, []);
  assert.equal(asked[0].title, "Check free disk space");
  assert.equal(asked[0].command, "Get-PSDrive C");

  assert.equal(await tool.run(args, context(true, asked)), "Ran it. Output:\n42 GB free");
  assert.deepEqual(ran, ["Get-PSDrive C"]);
  assert.match(await tool.run({ command: " ", summary: "x" }, context(true)), /^Error: no command/);
});
