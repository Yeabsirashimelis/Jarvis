import { test } from "node:test";
import assert from "node:assert/strict";
import { cpuPercent, watchStats } from "./stats.ts";

test("computes CPU use from the change in busy and idle time", () => {
  assert.equal(cpuPercent({ idle: 1000, total: 2000 }, { idle: 1750, total: 3000 }), 25);
  assert.equal(cpuPercent({ idle: 0, total: 0 }, { idle: 0, total: 0 }), 0);
});

test("reports real CPU, memory and disk numbers", async () => {
  const stats = await new Promise<Parameters<Parameters<typeof watchStats>[0]>[0]>((resolve) => {
    const stop = watchStats((s) => {
      stop();
      resolve(s);
    }, 200);
  });
  assert.ok(stats.cpu >= 0 && stats.cpu <= 100);
  assert.ok(stats.ram > 0 && stats.ram <= 100);
  assert.ok(stats.disks.some((d) => d.name === "C:" && d.used > 0 && d.used <= 100));
});
