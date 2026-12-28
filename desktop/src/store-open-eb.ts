import { dataDir } from "./host-eb.ts";
import { launcherKeys } from "./launcher-channel-eb.ts";
import { logFile, logMainLine } from "./main-log.ts";
import { messageBox } from "./message-box-eb.ts";
import { openSealedStore, plainNote, unmarkedNote, v2Vault, waysBack } from "./store-sealed.ts";
import type { OpenStore } from "./store-v2.ts";
import { wayTaker } from "./store-ways.ts";
import { openStore, unreadableStore } from "./store.ts";
import { openTestStore } from "./test-build-eb.ts";
import type { Unreadable } from "./unreadable-store.ts";

let opened: OpenStore | null = null;

function endKeySession(): void {
  if (launcherKeys instanceof Error) return;
  const keys = launcherKeys;
  void (async () => {
    try {
      await keys.done();
    } catch {
      // A test build may start without the launcher in front, and then there's no session to end.
    }
  })();
}

export async function openStoreForThisBuild(): Promise<void> {
  if (openTestStore(endKeySession)) return;
  opened = await openSealedStore({ dir: dataDir, keys: launcherKeys });
  openStore(v2Vault(opened));
}

export const keyringLocked = (): boolean => opened?.kind === "unreadable" && opened.cause === "locked";

export function unreadable(): Unreadable | null {
  const broken = keyringLocked() ? null : unreadableStore();
  const ways = waysBack(opened);
  return broken ? { ...broken, log: logFile(), ...(ways ? { ways } : {}) } : null;
}

export const takeWay = wayTaker(() => waysBack(opened), messageBox);

export function warnAboutStore(): void {
  const plain = opened ? plainNote(opened) : null;
  if (plain) logMainLine(plain);
  const unmarked = opened ? unmarkedNote(opened) : null;
  if (unmarked) {
    logMainLine(unmarked);
    void messageBox({ type: "warning", message: "Channels couldn't mark its store key ready", detail: unmarked });
  }
}
