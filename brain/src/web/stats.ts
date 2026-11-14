import { existsSync, statfsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import type { SystemStats } from "./ui-hub.ts";

type CpuTimes = { idle: number; total: number };

function cpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

/** Percent of CPU time spent busy between two samples. */
export function cpuPercent(before: CpuTimes, after: CpuTimes): number {
  const total = after.total - before.total;
  if (total <= 0) return 0;
  return Math.round(100 * (1 - (after.idle - before.idle) / total));
}

function diskPercent(root: string): number | null {
  try {
    const s = statfsSync(root);
    return Math.round(100 * (1 - s.bavail / s.blocks));
  } catch {
    return null;
  }
}

/** Samples CPU, memory and fixed-drive usage every few seconds. */
export function watchStats(onStats: (stats: SystemStats) => void, intervalMs = 3000): () => void {
  const drives = ["C:\\", "D:\\", "E:\\"].filter((d) => existsSync(d));
  let last = cpuTimes();
  const timer = setInterval(() => {
    const now = cpuTimes();
    const disks = drives
      .map((d) => ({ name: d.slice(0, 2), used: diskPercent(d) }))
      .filter((d): d is { name: string; used: number } => d.used !== null);
    onStats({ cpu: cpuPercent(last, now), ram: Math.round(100 * (1 - freemem() / totalmem())), disks });
    last = now;
  }, intervalMs);
  return () => clearInterval(timer);
}
