import { existsSync } from "node:fs";
import { powershell, psQuote } from "../tools/windows.ts";

// SHFileOperation is what Explorer uses for "Delete": with FOF_ALLOWUNDO the
// items go to the Recycle Bin. The other flags keep it from showing any
// confirmation, progress or error dialog, since nobody may be at the screen.
const RECYCLER = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class JarvisRecycler {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct SHFILEOPSTRUCT {
    public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo;
    public ushort fFlags; public bool fAnyOperationsAborted; public IntPtr hNameMappings; public string lpszProgressTitle;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHFileOperation(ref SHFILEOPSTRUCT op);
  public static int Recycle(string path) {
    var op = new SHFILEOPSTRUCT();
    op.wFunc = 3; // FO_DELETE
    op.pFrom = path + "\\0\\0";
    op.fFlags = 0x0040 | 0x0010 | 0x0004 | 0x0400; // ALLOWUNDO | NOCONFIRMATION | SILENT | NOERRORUI
    return SHFileOperation(ref op);
  }
}
'@
`;

export interface RecycleResult {
  recycled: string[];
  failed: { path: string; reason: string }[];
}

/** Sends files and folders to the Recycle Bin, never deleting them outright. */
export async function recycle(paths: string[], signal?: AbortSignal): Promise<RecycleResult> {
  const result: RecycleResult = { recycled: [], failed: [] };
  const missing = paths.filter((p) => !existsSync(p));
  for (const path of missing) result.failed.push({ path, reason: "it doesn't exist" });
  paths = paths.filter((p) => !missing.includes(p));
  if (paths.length === 0) return result;
  const script = `${RECYCLER}
foreach ($p in @(${paths.map(psQuote).join(", ")})) { '{0}|{1}' -f [JarvisRecycler]::Recycle($p), $p }`;
  const out = await powershell(script, signal);
  const codes = new Map<string, number>();
  for (const line of out.split(/\r?\n/)) {
    const bar = line.indexOf("|");
    if (bar > 0) codes.set(line.slice(bar + 1).trim(), Number(line.slice(0, bar)));
  }
  for (const path of paths) {
    // Trust what is on disk, not just the return code.
    if (!existsSync(path)) result.recycled.push(path);
    else result.failed.push({ path, reason: codes.has(path) ? `Windows refused (code ${codes.get(path)}); it may be open in another program` : "it could not be removed" });
  }
  return result;
}
