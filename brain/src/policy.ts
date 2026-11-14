import { homedir } from "node:os";
import { win32 } from "node:path";

/**
 * Things Jarvis refuses to do no matter who approves them: anything that could
 * wreck Windows, wipe a drive, switch off protection, or expose credentials.
 * Approval exists for everything else; this list is for what a slip of the
 * tongue ("yes") must never be able to unlock.
 */
export class SafetyPolicy {
  /** Folders that can't be changed at all, nor anything inside them. */
  private sealed: { key: string; name: string }[];
  /** Folders whose contents may change but which can't themselves be removed or moved. */
  private pinned: string[];
  private env: NodeJS.ProcessEnv;
  private home: string;

  constructor(options: { protect?: string[]; env?: NodeJS.ProcessEnv; home?: string } = {}) {
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    this.env = env;
    this.home = home;
    const systemDrive = `${(env.SystemDrive ?? "C:").replace(/\\$/, "")}\\`;
    this.sealed = [
      env.SystemRoot ?? env.windir ?? `${systemDrive}Windows`,
      env.ProgramFiles ?? `${systemDrive}Program Files`,
      env["ProgramFiles(x86)"] ?? `${systemDrive}Program Files (x86)`,
      env.ProgramData ?? `${systemDrive}ProgramData`,
      `${systemDrive}Recovery`,
      `${systemDrive}Boot`,
      ...(options.protect ?? []),
    ].map((dir) => ({ key: normalize(dir), name: win32.resolve(dir) }));
    this.pinned = [
      `${systemDrive}Users`,
      home,
      ...["Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos", "AppData", "OneDrive"].map((f) => win32.join(home, f)),
    ].map(normalize);
  }

  /** Why changing this path is off limits, or null if approval may allow it. */
  checkPath(path: string): string | null {
    const why = this.why(path);
    return why && `${path} ${why}`;
  }

  /** Why this command is off limits, or null if approval may allow it. */
  checkCommand(command: string): string | null {
    const c = command.toLowerCase().replace(/[`^]/g, "");
    for (const [pattern, reason] of BLOCKED_COMMANDS) {
      if (pattern.test(c)) return reason;
    }
    if (DESTRUCTIVE_VERB.test(c)) {
      for (const path of pathsIn(command)) {
        const why = this.why(path);
        if (why) return `it would change ${path}, which ${why}`;
      }
    }
    return null;
  }

  /** "is a whole drive", "is inside the protected folder C:\Windows", and so on. */
  private why(path: string): string | null {
    const p = normalize(expandEnv(path, this.env, this.home));
    if (/^[a-z]:\\?$/.test(p)) return "is a whole drive";
    if (/\\(system volume information|\$recycle\.bin)(\\|$)/.test(p)) return "is a Windows system area";
    if (/^[a-z]:\\(pagefile|hiberfil|swapfile)\.sys$|^[a-z]:\\bootmgr$/.test(p)) return "is a Windows system file";
    for (const root of this.sealed) {
      if (p === root.key || p.startsWith(`${root.key}\\`)) return `is inside the protected folder ${root.name}`;
    }
    if (this.pinned.includes(p)) return "is one of your main folders";
    return null;
  }
}

const BLOCKED_COMMANDS: [RegExp, string][] = [
  // Drives and partitions
  [/\b(format-volume|clear-disk|initialize-disk|remove-partition|resize-partition|set-partition)\b/, "it would erase or repartition a drive"],
  [/\bformat(\.com)?\s+[a-z]:/, "it would format a drive"],
  [/\bdiskpart\b/, "disk partitioning is off limits"],
  [/\bcipher(\.exe)?\b[^|;]*\/w\b/, "it would wipe free space on a drive"],
  [/\b(vssadmin|wbadmin)\b[^|;]*\bdelete\b/, "it would delete backups or restore points"],
  [/\bbcdedit\b|\bbootrec\b|\bbcdboot\b/, "it would change how Windows boots"],
  // Protection
  [/\bset-mppreference\b[^|;]*-disable\w*/, "it would switch off Windows Defender protection"],
  [/\badd-mppreference\b[^|;]*-exclusion/, "it would hide files from Windows Defender"],
  [/\b(stop|disable|remove)-service\b[^|;]*\b(windefend|mpssvc|wscsvc|sense|wdnissvc|bfe)\b/, "it would stop a security service"],
  [/\bsc(\.exe)?\s+(stop|config|delete)\s+(windefend|mpssvc|wscsvc|sense|wdnissvc|bfe)\b/, "it would stop a security service"],
  [/\bnetsh\b[^|;]*firewall\b[^|;]*\b(off|disable)\b/, "it would switch off the firewall"],
  [/\bset-netfirewallprofile\b[^|;]*-enabled\s*:?\s*(\$?false|0)\b/, "it would switch off the firewall"],
  [/\benablelua\b|\bconsentpromptbehavioradmin\b/, "it would weaken User Account Control"],
  // Credentials and secrets
  [/\bcmdkey\b|\bvaultcmd\b|\bget-storedcredential\b/, "it would read saved Windows credentials"],
  [/\bmimikatz\b|\bsekurlsa\b|\blsass\b|\bprocdump\b/, "it would dump credentials from memory"],
  [/\breg(\.exe)?\s+(save|export)\b[^|;]*\b(sam|security|system)\b/, "it would copy the Windows password database"],
  [/\bnetsh\s+wlan\b[^|;]*key\s*=\s*clear/, "it would reveal saved Wi-Fi passwords"],
  [/login data|\blocal state\b|\bkey[34]\.db\b|\blogins\.json\b|\.kdbx\b/, "it would touch saved browser or password-manager passwords"],
  [/\bconvertfrom-securestring\b|\bgetnetworkcredential\b/, "it would decrypt a stored password"],
  // Registry hives and code that can't be inspected
  [/\b(remove-item|reg(\.exe)?\s+delete)\b[^|;]*\b(hklm|hkey_local_machine)\b/, "it would delete system registry keys"],
  [/(^|\s)-(e|en|enc|encodedcommand|ec)\s+[a-z0-9+/=]{16,}/, "it hides its real command in encoded form"],
  [/\b(iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget)\b[^;]*\|\s*(iex|invoke-expression)\b/, "it would run code downloaded from the internet"],
];

const DESTRUCTIVE_VERB =
  /\b(remove-item|rm|rmdir|rd|del|erase|move-item|mv|move|rename-item|ren|clear-content|set-content|out-file|copy-item|robocopy|takeown|icacls|set-acl)\b/;

/** Absolute Windows paths mentioned in a command, quoted or not. */
function pathsIn(command: string): string[] {
  const found: string[] = [];
  for (const m of command.matchAll(/(['"])((?:[a-z]:|%\w+%|\$env:\w+|~)[^'"]*)\1/gi)) found.push(m[2]);
  for (const m of command.matchAll(/(?:^|[\s=(,])((?:[a-z]:|%\w+%|\$env:\w+|~)[^\s'";|,)]*)/gi)) found.push(m[1]);
  return found.map((p) => p.replace(/[\\/]\*.*$/, ""));
}

function expandEnv(path: string, env: NodeJS.ProcessEnv, home: string): string {
  // Windows variable names ignore case.
  const lookup = (name: string) => {
    if (name.toLowerCase() === "userprofile") return home;
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : undefined;
  };
  return path
    .replace(/%(\w+(?:\(x86\))?)%/gi, (all, name) => lookup(name) ?? all)
    .replace(/\$env:(\w+)/gi, (all, name) => lookup(name) ?? all)
    .replace(/^~(?=[\\/]|$)/, home);
}

function normalize(path: string): string {
  // "C:" on its own means the current folder on C:, but in a command it means the drive.
  const resolved = win32.resolve(/^[a-z]:$/i.test(path) ? `${path}\\` : path).toLowerCase();
  return /^[a-z]:\\$/.test(resolved) ? resolved : resolved.replace(/\\+$/, "");
}
