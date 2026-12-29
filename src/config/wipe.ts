import { rmSync } from "node:fs";
import { join } from "node:path";
import { docsDir, forgetCache, forgetFetched } from "./cache.ts";
import { cursorDir, cursorPath, seenPath } from "./cursors.ts";
import { dropSeats, loadConfig, updateConfig, type ChannelConfig } from "./file.ts";
import { forgetIdentity, identityDir, keysIn } from "./identities.ts";
import { home } from "./paths.ts";

export const PRIVATE_LEFT = "Some older private messages from this channel are still on this computer, set aside.";

export function wipeChannel(alias: string): boolean {
  let c: ChannelConfig | undefined;
  updateConfig((cfg) => {
    c = cfg.channels[alias];
    delete cfg.channels[alias];
    if (cfg.default === alias) delete cfg.default;
    dropSeats(cfg, (b) => b.alias === alias);
  });
  let kept = false;
  if (c) {
    rmSync(identityDir(c.roomId), { recursive: true, force: true });
    kept = forgetCache(c.roomId);
    rmSync(join(home(), "downloads", c.roomId), { recursive: true, force: true });
    forgetFetched(c.roomId);
    rmSync(docsDir(c.roomId), { recursive: true, force: true });
  }
  rmSync(cursorDir(alias), { recursive: true, force: true });
  return kept;
}

export function forgetMember(alias: string, name: string): boolean {
  const c = loadConfig().channels[alias];
  if (!c) return false;
  forgetIdentity(name, c.roomId);
  rmSync(cursorPath(alias, name), { force: true });
  rmSync(seenPath(alias, name), { force: true });
  rmSync(docsDir(c.roomId, name), { recursive: true, force: true });
  const { names, unread } = keysIn(c.roomId);
  const left = names.filter((n) => n !== c.owner && n !== c.person);
  const ownerHere = !!c.owner && names.includes(c.owner);
  const personHere = !!c.person && names.includes(c.person);
  if (!left.length && !ownerHere && !personHere && !unread.length) return wipeChannel(alias);
  updateConfig((cfg) => {
    dropSeats(cfg, (b) => b.alias === alias && b.as === name);
    const ch = cfg.channels[alias];
    if (ch?.person === name) delete ch.person;
    if (ch?.as === name) ch.as = left[0] ?? ch.owner;
  });
  return false;
}

export function forgetSecretCopies(): void {
  rmSync(join(home(), "secrets"), { recursive: true, force: true });
}
