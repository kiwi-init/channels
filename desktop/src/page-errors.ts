import { logMainError, logMainLine } from "./main-log.ts";
import { hearUi } from "./ui-signals.ts";

const WINDOW_MS = 60_000;
export const PAGE_ERRORS_PER_WINDOW = 20;

export interface PageErrors {
  page(message: string): void;
  ui(message: string): void;
}

export function pageErrorLog(now: () => number = () => performance.now()): PageErrors {
  const pages = new Set<string>();
  const uis = new Set<string>();
  let since = now();
  let unwritten = 0;
  const write = (written: Set<string>, limit: number, message: string): void => {
    const at = now();
    if (at < since || at - since >= WINDOW_MS) {
      if (unwritten) logMainLine(`page: ${unwritten} more errors weren't written, repeats or past ${PAGE_ERRORS_PER_WINDOW} a minute`);
      pages.clear();
      uis.clear();
      since = at;
      unwritten = 0;
    }
    if (written.has(message) || written.size >= limit) return void unwritten++;
    written.add(message);
    logMainError(`page: ${message}`);
  };
  return {
    page: (message) => write(pages, PAGE_ERRORS_PER_WINDOW, message),
    ui: (message) => write(uis, Infinity, message),
  };
}

export const pageErrors = pageErrorLog();

export const hearPageErrors = (errors: PageErrors = pageErrors): void => hearUi({ ready: () => {}, error: errors.ui });
