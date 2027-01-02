import { errorText, logMainError, logMainLine } from "./main-log.ts";
import type { Way, Ways } from "./store-v2.ts";
import { confirmFor } from "./unreadable-store.ts";

interface Ask {
  type: "warning" | "error";
  message: string;
  detail: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
}

export function wayTaker(waysNow: () => Ways | null, ask: (box: Ask) => Promise<number>): (way: Way, done: () => void) => Promise<void> {
  let choosing = false;
  return async (way, done) => {
    const ways = waysNow();
    if (!ways || choosing) return;
    choosing = true;
    try {
      const sure = confirmFor(way, ways.legacy);
      if (sure && (await ask({ type: "warning", message: sure.message, detail: sure.detail, buttons: ["Cancel", sure.go], defaultId: 0, cancelId: 0 })) !== 1) return;
      const failed = await ways.take(way);
      if (failed === null) {
        logMainLine(`the missing store was replaced as the person chose: ${way}`);
        return done();
      }
      logMainError(new Error(`the missing store couldn't be replaced (${way}): ${failed}`));
      await ask({ type: "error", message: "Channels couldn't do that", detail: `Your other choices are still there. ${failed.charAt(0).toUpperCase()}${failed.slice(1)}.` });
    } catch (e) {
      // No box could show: main.log says why, and the page keeps its choices.
      logMainError(new Error(`the choice for the missing store stopped: ${errorText(e)}`));
    } finally {
      choosing = false;
    }
  };
}
