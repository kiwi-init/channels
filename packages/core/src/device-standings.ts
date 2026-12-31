import type { DeviceLink, ListSet } from "./devices.ts";

export type Standing = "removed" | "paused" | null;

export type Links = readonly DeviceLink[];

interface Indexed {
  links: Links;
  revokes: ReadonlyMap<string, number>;
}

export function sharedLength(a: Links, b: Links): number {
  const i = a.findIndex((l, at) => l.sig !== b[at]?.sig);
  return i < 0 ? a.length : i;
}

export function addersPast(links: Links, shared: number): Map<string, string> {
  const by = new Map<string, string>();
  for (const l of links.slice(shared)) if (l.op === "add") by.set(l.device, by.get(l.pk) ?? l.pk);
  return by;
}

const indexed = (links: Links): Indexed => ({ links, revokes: new Map(links.flatMap((l, at) => (l.op === "revoke" ? [[l.device, at] as const] : []))) });

function disputedIn(list: Indexed, other: Indexed): string[] {
  const shared = sharedLength(list.links, other.links);
  const adders = addersPast(list.links, shared);
  return [...list.revokes].flatMap(([device, at]) => {
    if (at < shared) return [];
    const signer = list.links[at]!.pk;
    return (other.revokes.get(adders.get(signer) ?? signer) ?? -1) >= shared ? [device] : [];
  });
}

export function standingsIn(lists: readonly Links[]): Map<string, "removed" | "paused"> {
  const all = lists.map(indexed);
  const out = new Map<string, "removed" | "paused">();
  for (const list of all) {
    const disputed = new Set(all.flatMap((other) => (other === list ? [] : disputedIn(list, other))));
    for (const device of list.revokes.keys()) if (!disputed.has(device) || !out.has(device)) out.set(device, disputed.has(device) ? "paused" : "removed");
  }
  return out;
}

export const standingIn = (lists: readonly Links[], pk: string): Standing => standingsIn(lists).get(pk) ?? null;

export interface Held {
  devices: ReadonlyMap<string, string>;
  approvals: ReadonlyMap<string, string>;
}

function answersFrom(kept: Links, branches: readonly Links[]): Map<string, number> {
  const from = new Map<string, number>();
  for (const b of branches) {
    const shared = sharedLength(kept, b);
    for (const l of b.slice(shared)) if (l.op === "revoke") from.set(l.device, Math.min(shared, from.get(l.device) ?? shared));
  }
  return from;
}

export function heldIn(kept: Links, branches: readonly Links[]): Held {
  const from = answersFrom(kept, branches);
  const devices = new Map<string, string>();
  const approvals = new Map<string, string>();
  const roots = new Map<string, string>();
  const approvers = new Set<string>();
  for (const [at, l] of kept.entries()) {
    const root = roots.get(l.pk) ?? ((from.get(l.pk) ?? Infinity) <= at ? l.pk : null);
    if (l.op === "add") {
      if (root) devices.set(l.device, root);
      if (root) roots.set(l.device, root);
      if (l.approve) approvers.add(l.device);
    } else if (l.op === "approve") {
      if (root && !approvers.has(l.device)) {
        approvals.set(l.device, root);
        if (!roots.has(l.device)) roots.set(l.device, root);
      } else if (!root && approvals.delete(l.device) && !devices.has(l.device)) roots.delete(l.device);
      approvers.add(l.device);
    } else if (l.op === "revoke") {
      devices.delete(l.device);
      approvals.delete(l.device);
      if (root || (from.get(l.device) ?? Infinity) > at) continue;
      from.delete(l.device);
      for (const m of [devices, approvals, roots]) for (const [device, by] of m) if (by === l.device) m.delete(device);
    }
  }
  return { devices, approvals };
}

export const deniedIn = (set: ListSet, pk: string): boolean => standingIn([set.links, ...set.branches], pk) !== null || heldIn(set.links, set.branches).devices.has(pk);
