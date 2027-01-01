import { openAt } from "@kiwi/core/open-link.ts";
import { host } from "./host.ts";

export const JOIN_SCHEME = "kiwi";
export const MAX_PENDING_LINKS = 32;

const MAX_LINK = 2048;

const pending: string[] = [];

export const takeDeepLink = (): string | null => pending.shift() ?? null;

export const opensChannel = (link: unknown): string | null =>
  typeof link === "string" && link.length <= MAX_LINK && (link.startsWith(`${JOIN_SCHEME}://join/`) || openAt(link) !== null) ? link : null;

export function queueDeepLink(url: string): boolean {
  if (!opensChannel(url)) return false;
  if (pending.length === MAX_PENDING_LINKS) pending.shift();
  pending.push(url);
  host().push("deepLink", url);
  return true;
}
