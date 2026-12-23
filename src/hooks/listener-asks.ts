import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "../config.ts";
import type { Here } from "../seats.ts";

export const LISTENER_ASKS = 3;

export function nextListenerAsk(mark: string | null): number | null {
  const asked = mark !== null && /^[0-9]{1,4}$/.test(mark) ? Number(mark) : 0;
  return asked < LISTENER_ASKS ? asked + 1 : null;
}

function markFile(alias: string, as: string, who: Here): string {
  const session = who.session || (who.pid ? `pid-${who.pid}` : "none");
  return join(home(), "hook-state", `${encodeURIComponent(alias)}.${encodeURIComponent(as)}.${encodeURIComponent(session)}.listener-asks`);
}

export function listenerAsked(alias: string, as: string, who: Here): string | null {
  try {
    return readFileSync(markFile(alias, as, who), "utf8");
  } catch {
    // No mark yet: this session wasn't asked since its listener was last heard.
    return null;
  }
}

export function noteListenerAsk(alias: string, as: string, who: Here, asked: number): boolean {
  try {
    mkdirSync(join(home(), "hook-state"), { recursive: true, mode: 0o700 });
    writeFileSync(markFile(alias, as, who), String(asked));
    return true;
  } catch {
    // An ask that can't be counted could repeat without end, so the caller doesn't ask.
    return false;
  }
}

export function noteListenerHeard(alias: string, as: string, who: Here): void {
  try {
    rmSync(markFile(alias, as, who), { force: true });
  } catch {
    // The old count stays, so fewer reminders come: never more.
  }
}
