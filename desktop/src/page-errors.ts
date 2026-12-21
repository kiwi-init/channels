import { logMainError, logMainLine } from "./main-log.ts";
import { hearUi } from "./ui-signals.ts";

const WINDOW_MS = 60_000;
export const PAGE_ERRORS_PER_WINDOW = 20;

export function hearPageErrors(now: () => number = Date.now): void {
  const written = new Set<string>();
  let since = 0;
  let unwritten = 0;
  hearUi({
    ready: () => {},
    error: (message) => {
      const at = now();
      if (at - since >= WINDOW_MS) {
        if (unwritten) logMainLine(`page: ${unwritten} more errors weren't written, repeats or past ${PAGE_ERRORS_PER_WINDOW} a minute`);
        written.clear();
        since = at;
        unwritten = 0;
      }
      if (written.has(message) || written.size >= PAGE_ERRORS_PER_WINDOW) return void unwritten++;
      written.add(message);
      logMainError(`page: ${message}`);
    },
  });
}
