import path from "node:path";

import type { WindowManager } from "./compositor.ts";
import { csp } from "./guard.ts";

export const PAGE_SCHEME = "app";

const PAGE_HOST = "channels";

export const PAGE_URL = `${PAGE_SCHEME}://${PAGE_HOST}/index.html`;

const INDEX = "/index.html";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function ours(url: string): URL | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    // Not a URL at all, so not our page.
    return null;
  }
  return u.protocol === `${PAGE_SCHEME}:` && u.host === PAGE_HOST && !u.username && !u.password && !u.port ? u : null;
}

export const isPageUrl = (url: string): boolean => ours(url)?.pathname === INDEX;

export const pageUrl = (search = ""): string => (search ? `${PAGE_URL}?${search.replace(/^\?/, "")}` : PAGE_URL);

export const pageSearch = (v2: boolean, wm: WindowManager | null): string => new URLSearchParams({ v2: v2 ? "1" : "0", ...(wm ? { wm } : {}) }).toString();

export type Served = { kind: "page" } | { kind: "file"; file: string; type: string } | { kind: "missing" };

export function served(root: string, url: string): Served {
  const u = ours(url);
  if (!u) return { kind: "missing" };
  if (u.pathname === INDEX || u.pathname === "/") return { kind: "page" };
  let rel: string;
  try {
    rel = decodeURIComponent(u.pathname);
  } catch {
    // A path that doesn't decode names no file of ours.
    return { kind: "missing" };
  }
  if (rel.includes("\0") || rel.includes("\\")) return { kind: "missing" };
  const file = path.resolve(root, `.${rel}`);
  const inside = path.relative(root, file);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return { kind: "missing" };
  const type = TYPES[path.extname(file).toLowerCase()];
  return type ? { kind: "file", file, type } : { kind: "missing" };
}

export const pageHeaders = (relay: string): Record<string, string> => ({
  "content-type": TYPES[".html"]!,
  "content-security-policy": csp(relay),
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
});

export const fileHeaders = (type: string): Record<string, string> => ({ "content-type": type, "x-content-type-options": "nosniff" });

export type Navigation = { kind: "page" } | { kind: "outside"; url: string };

export const navigation = (url: string): Navigation => (isPageUrl(url) ? { kind: "page" } : { kind: "outside", url });

const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write"]);

export const permitted = (permission: string, origin: string): boolean => ALLOWED_PERMISSIONS.has(permission) && ours(origin) !== null;
