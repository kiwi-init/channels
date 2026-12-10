import { compareVersions } from "@kiwi/core/versions.ts";

export type Track = "stable" | "rc";

const RELEASE_TAG = /^v\d{1,6}\.\d{1,6}\.\d{1,6}(?:-rc\.\d{1,6})?$/;

export const isTrack = (to: unknown): to is Track => to === "stable" || to === "rc";

export const trackOf = (saved: unknown, version: string): Track => (isTrack(saved) ? saved : version.includes("-") ? "rc" : "stable");

export function feedTags(repo: string, feed: string): string[] {
  const at = `https://github.com/${repo}/releases/tag/`;
  const tags: string[] = [];
  for (const m of feed.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)) if (m[1]?.startsWith(at)) tags.push(m[1].slice(at.length));
  return tags;
}

export function newestTag(tags: readonly string[]): string | null {
  let best: string | null = null;
  for (const tag of tags) if (RELEASE_TAG.test(tag) && (!best || compareVersions(tag.slice(1), best.slice(1)) > 0)) best = tag;
  return best;
}
