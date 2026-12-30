// Cached channel icons. Members read them through the sealed API; everyone else sees a letter.

import { useEffect, useState } from "react";

import type { ChannelIcon } from "@kiwi/core/protocol.ts";

import { loadMember, type StoredMember } from "@kiwi/channel/store.ts";
import { linkOf } from "@kiwi/channel/channel-ops.ts";
import { ICON_LIVE } from "@kiwi/channel/icon-event.ts";

const CHANGED = "mc-icons";
const keyOf = (room: string) => `mc.icon.${room}`;

interface Stored {
  at: number | null;
  icon: ChannelIcon | null;
}

function read(room: string): Stored | null {
  try {
    return JSON.parse(localStorage.getItem(keyOf(room)) ?? "null") as Stored | null;
  } catch {
    // Private or sandboxed storage, or a damaged entry: no cached icon for this room.
    return null;
  }
}

export function cacheIcon(room: string, stored: Stored): void {
  try {
    localStorage.setItem(keyOf(room), JSON.stringify(stored));
  } catch {
    // Private or sandboxed storage, or a full disk: the icon isn't cached, and nothing throws.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** Refetch when iconAt moved. A channel that never had an icon stays a letter. */
async function refreshIcon(member: StoredMember): Promise<void> {
  const room = member.access.roomId;
  const ch = linkOf(member);
  const at = (await ch.info()).iconAt ?? null;
  const prev = read(room);
  if (prev && prev.at === at) return;
  cacheIcon(room, { at, icon: at === null ? null : await ch.icon() });
}

export function cachedIcons(): Map<string, ChannelIcon | null> {
  const icons = new Map<string, ChannelIcon | null>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith("mc.icon.")) continue;
      const room = key.slice("mc.icon.".length);
      icons.set(room, read(room)?.icon ?? null);
    }
  } catch {
    // Private or sandboxed storage: no saved icons are read.
  }
  return icons;
}

/** Icons for the rooms this browser has cached, updating when one is refetched. */
export function useIcons(): Map<string, ChannelIcon | null> {
  const [icons, setIcons] = useState(cachedIcons);
  useEffect(() => {
    const bump = () => setIcons(cachedIcons());
    window.addEventListener(CHANGED, bump);
    return () => window.removeEventListener(CHANGED, bump);
  }, []);
  return icons;
}

export function followIcons(codes: readonly string[], refresh: (code: string) => void): () => void {
  const listed = new Set(codes);
  for (const code of listed) refresh(code);
  const on = (e: Event) => {
    const code = (e as CustomEvent<string>).detail;
    if (listed.has(code)) refresh(code);
  };
  window.addEventListener(ICON_LIVE, on);
  return () => window.removeEventListener(ICON_LIVE, on);
}

const refreshCode = (code: string): void => {
  const member = loadMember(code);
  if (member) void refreshIcon(member).catch(() => {});
};

export function useMemberIcons(codes: string[]): void {
  const list = codes.join("\n");
  useEffect(() => followIcons(list.split("\n").filter(Boolean), refreshCode), [list]);
}
