import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "../config.ts";
import type { Here } from "../seats.ts";
import type { Reminder } from "./answer.ts";

export const LISTENER_ASKS = 3;

export function nextListenerAsk(mark: string | null): number | "enough" | "uncounted" {
  if (mark === null) return 1;
  if (!/^[0-9]{1,4}$/.test(mark)) return "uncounted";
  const asked = Number(mark);
  return asked < LISTENER_ASKS ? asked + 1 : "enough";
}

const LAST_ASK = "This is the last time Kiwi asks in this session. Without a listener you won't hear the channel by yourself from now on: messages wait until something else starts your next turn.";

export const lastReminder = (r: Reminder): Reminder => ({ full: `${r.full}\n${LAST_ASK}`, short: `${r.short} ${LAST_ASK}` });

function markFile(alias: string, as: string, who: Here): string {
  const session = who.session || (who.pid ? `pid-${who.pid}` : "none");
  return join(home(), "hook-state", `${encodeURIComponent(alias)}.${encodeURIComponent(as)}.${encodeURIComponent(session)}.listener-asks`);
}

export function listenerAsked(alias: string, as: string, who: Here): string | null {
  try {
    return readFileSync(markFile(alias, as, who), "utf8");
  } catch (e) {
    // Only a missing mark means no ask yet. One that can't be read counts as an empty one, which is no count.
    return e instanceof Error && "code" in e && e.code === "ENOENT" ? null : "";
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
