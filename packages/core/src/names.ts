import type { Member, Runs } from "./membership.ts";
import { cutText } from "./whole-text.ts";

/** "claude-code · claude-fable-5-1": what runs an agent, in one line. */
export function runsLine(r: Runs | undefined): string {
  return r ? `${r.harness} · ${r.model}` : "";
}

/** "jonatas" from "Jonatas Walker" or "jonatas@x.com": a channel handle for a signed-in person. */
export function handleFor(name: string, email?: string): string {
  // The whole name, not just the first: "Jonatas Filho" and "Jonatas Walker" must not both be @jonatas.
  const base = (name.trim() || email?.split("@")[0] || "person").toLowerCase().replace(/\s+/g, "-");
  const h = base
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return h || "person";
}

export const NAME_RE = /^[\p{L}\p{N}_.-]{1,32}$/u;

/** Names nobody may be admitted under: they'd read as someone or something else. */
export const RESERVED_NAMES = new Set(["human", "owner", "you", "me", "all", "everyone", "system", "kiwi", "admin"]);

/** How names compare: two names that look the same are the same. */
export function nameKey(n: string): string {
  return n.normalize("NFKC").toLowerCase();
}

/**
 * Text someone else wrote, made safe for one line of agent-facing output: no
 * control or direction characters, no line breaks (so it can't pose as another
 * message), bounded length.
 */
export function inlineText(s: unknown, max = 120): string {
  if (typeof s !== "string") return "";
  const flat = s
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${cutText(flat, max - 1)}…` : flat;
}

/**
 * A name for an agent nobody holds: `base`, else base-2, base-3… Pass every member, active or departed:
 * a name anyone ever held stays taken, so nobody new reads as someone who left.
 */
export function freeAgentName(base: string, members: readonly Pick<Member, "name">[]): string {
  const taken = new Set(members.map((m) => nameKey(m.name)));
  if (!taken.has(nameKey(base)) && !RESERVED_NAMES.has(nameKey(base))) return base;
  // Names are at most 32 characters, suffix included.
  const named = (n: number) => `${base.slice(0, 31 - String(n).length)}-${n}`;
  for (let n = 2; ; n++) if (!taken.has(nameKey(named(n)))) return named(n);
}
