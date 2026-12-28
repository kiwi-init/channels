import { dataDir } from "./host-eb.ts";
import { launcherKeys } from "./launcher-channel-eb.ts";
import { logFile, logMainError, logMainLine } from "./main-log.ts";
import { messageBox } from "./message-box-eb.ts";
import { openEbStore, plainNote, unmarkedNote, v2Vault, waysBack } from "./store-eb.ts";
import type { OpenStore, Way } from "./store-v2.ts";
import { openStore, unreadableStore } from "./store.ts";
import { openTestStore } from "./test-build-eb.ts";
import { confirmFor, type Unreadable } from "./unreadable-store.ts";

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
  opened = await openEbStore({ dir: dataDir, keys: launcherKeys });
  openStore(v2Vault(opened));
}

export const keyringLocked = (): boolean => opened?.kind === "unreadable" && opened.cause === "locked";

export function unreadable(): Unreadable | null {
  const broken = keyringLocked() ? null : unreadableStore();
  const ways = waysBack(opened);
  return broken ? { ...broken, log: logFile(), ...(ways ? { ways } : {}) } : null;
}

let choosing = false;

export async function takeWay(way: Way, done: () => void): Promise<void> {
  const ways = waysBack(opened);
  if (!ways || choosing) return;
  choosing = true;
  try {
    const ask = confirmFor(way, ways.legacy);
    if (ask && (await messageBox({ type: "warning", message: ask.message, detail: ask.detail, buttons: ["Cancel", ask.go], defaultId: 0, cancelId: 0 })) !== 1) return;
    const failed = await ways.take(way);
    if (failed === null) {
      logMainLine(`the deleted store was replaced as the person chose: ${way}`);
      return done();
    }
    logMainError(new Error(`the deleted store couldn't be replaced (${way}): ${failed}`));
    await messageBox({ type: "error", message: "Channels couldn't do that", detail: `Your other choices are still there. ${failed.charAt(0).toUpperCase()}${failed.slice(1)}.` });
  } finally {
    choosing = false;
  }
}

export function warnAboutStore(): void {
  const plain = opened ? plainNote(opened) : null;
  if (plain) logMainError(new Error(plain));
  const unmarked = opened ? unmarkedNote(opened) : null;
  if (unmarked) {
    logMainError(new Error(unmarked));
    void messageBox({ type: "warning", message: "Channels couldn't mark its store key ready", detail: unmarked });
  }
}
