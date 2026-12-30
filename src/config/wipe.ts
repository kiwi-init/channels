import { rmSync } from "node:fs";
import { join } from "node:path";
import { docsDir, forgetCache, forgetFetched } from "./cache.ts";
import { cursorDir, cursorPath, seenPath } from "./cursors.ts";
import { changing, dropSeats, lastLook, updateConfig, type ChannelConfig, type Config } from "./file.ts";
import { dropKey, dropRoomKeys, keysIn, keyStays, type SeatKey } from "./identities.ts";
import { home } from "./paths.ts";

export const PRIVATE_LEFT = "Some older private messages from this channel are still on this computer, set aside.";

export function entryOf(cfg: Config, alias: string, roomId: string, so: string): ChannelConfig {
  const c = Object.hasOwn(cfg.channels, alias) ? cfg.channels[alias] : undefined;
  if (c?.roomId !== roomId) throw new Error(`"${alias}" is no longer the channel it was when this began, so ${so}`);
  return c;
}

function remove(path: string, recursive: boolean): void {
  try {
    changing(path, () => rmSync(path, { recursive }));
  } catch (err) {
    // Already gone is what was asked for. Anything else stops the removal.
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
  }
}

export function dropChannel(cfg: Config, alias: string, roomId: string, closed?: string): void {
  lastLook();
  dropRoomKeys(cfg, roomId, closed);
  dropEntry(cfg, alias);
}

function dropEntry(cfg: Config, alias: string): void {
  delete cfg.channels[alias];
  if (cfg.default === alias) delete cfg.default;
  dropSeats(cfg, (b) => b.alias === alias);
  remove(cursorDir(alias), true);
}

export function dropRoom(roomId: string): boolean {
  const kept = forgetCache(roomId);
  rmSync(join(home(), "downloads", roomId), { recursive: true, force: true });
  forgetFetched(roomId);
  rmSync(docsDir(roomId), { recursive: true, force: true });
  return kept;
}

export function wipeChannel(alias: string, roomId: string): boolean {
  updateConfig((cfg) => {
    entryOf(cfg, alias, roomId, "nothing was forgotten");
    dropChannel(cfg, alias, roomId, alias);
  });
  return dropRoom(roomId);
}

export function dropMember(cfg: Config, alias: string, name: string, seat: SeatKey): boolean {
  const c = entryOf(cfg, alias, seat.roomId, "nothing was forgotten");
  if (seat.pk === c.ownerPk) throw new Error(`${name}'s key owns "${alias}", so nothing was forgotten`);
  lastLook();
  const stays = keyStays(cfg, name, seat);
  if (!stays) dropKey(cfg, name, seat);
  remove(cursorPath(alias, name), false);
  remove(seenPath(alias, name), false);
  remove(docsDir(c.roomId, name), true);
  const { names: here, unread } = keysIn(c.roomId);
  const names = here.filter((n) => !stays || n !== name);
  if (!names.length && !unread.length) {
    if (stays) dropEntry(cfg, alias);
    else dropChannel(cfg, alias, c.roomId);
    return true;
  }
  dropSeats(cfg, (b) => b.alias === alias && b.as === name);
  const next = names.find((n) => n !== c.owner && n !== c.person) ?? c.owner;
  if (c.person === name) delete c.person;
  if (c.as === name) c.as = next;
  return false;
}

export function forgetMember(alias: string, name: string, seat: SeatKey): boolean {
  let wiped = false;
  updateConfig((cfg) => {
    wiped = dropMember(cfg, alias, name, seat);
  });
  return wiped && dropRoom(seat.roomId);
}

export function forgetSecretCopies(): void {
  rmSync(join(home(), "secrets"), { recursive: true, force: true });
}
