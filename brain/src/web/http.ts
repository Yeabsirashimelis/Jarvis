import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, relative, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".woff2": "font/woff2",
};

/**
 * Resolves a URL path inside `root`, or null if it would escape it
 * ("/../../Windows" and the like). Only files under the mounted folders can
 * ever be served.
 */
export function safeResolve(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = resolve(root, normalize(`.${sep}${decoded}`));
  const rel = relative(resolve(root), target);
  return rel.startsWith("..") || rel.includes(`..${sep}`) || resolve(root, rel) !== target ? null : target;
}

/** `prefix` → folder. "/" serves the UI; others expose reports and documents. */
export type Mounts = Record<string, string>;

/** Read-only JSON endpoints: exact path → handler given the query string. */
export type Api = Record<string, (query: URLSearchParams) => unknown>;

export function createHttpServer(mounts: Mounts, api: Api = {}): Server {
  const prefixes = Object.keys(mounts).sort((a, b) => b.length - a.length);
  return createServer((req, res) => void serve(req, res, mounts, prefixes, api));
}

async function serve(req: IncomingMessage, res: ServerResponse, mounts: Mounts, prefixes: string[], api: Api): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const handler = Object.hasOwn(api, path) ? api[path] : undefined;
  if (handler) {
    const body = JSON.stringify(handler(url.searchParams));
    res.writeHead(200, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  const prefix = prefixes.find((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`));
  if (!prefix) {
    res.writeHead(404).end("Not found");
    return;
  }

  let file = safeResolve(mounts[prefix], path.slice(prefix.length) || "/");
  if (!file) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  const info = await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    file = join(file, "index.html");
  }
  const fileInfo = info?.isDirectory() ? await stat(file).catch(() => null) : info;
  if (!fileInfo?.isFile()) {
    res.writeHead(404).end("Not found");
    return;
  }

  res.writeHead(200, {
    "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": fileInfo.size,
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") res.end();
  else createReadStream(file).pipe(res);
}
