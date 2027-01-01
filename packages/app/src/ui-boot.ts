import { noteSignInGone } from "@kiwi/channel/session.ts";
import { bridge } from "@kiwi/secrets/secrets.ts";

let booted = false;

const describe = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}\n${(error.stack ?? "").replace(`${error.name}: ${error.message}\n`, "")}` : String(error));

function report(call: "uiError" | "pageError", error: unknown, before = "", after = ""): void {
  try {
    void bridge()
      ?.[call]?.(before + describe(error) + after)
      .catch(() => {});
  } catch {
    // A report that can't be written or sent is dropped: reporting an error must not raise another.
  }
}

export function uiBooted(): void {
  booted = true;
}

export function pageDrawn(): void {
  void bridge()
    ?.pageDrawn()
    .catch(() => {
      // The window still shows by itself: when Chromium says the page is painted, or after its limit.
    });
}

export const uiFailed = (error: unknown): void => report("uiError", error);

export const pageFailed = (error: unknown, before?: string, after?: string): void => report("pageError", error, before, after);

export function watchUiBoot(): void {
  window.addEventListener("error", (e) => (booted ? pageFailed : uiFailed)(e.error ?? e.message));
}

export function watchRejections(): void {
  window.addEventListener("unhandledrejection", (e) => {
    if (noteSignInGone(e.reason)) e.preventDefault();
    else pageFailed(e.reason, "unhandled rejection: ");
  });
}
