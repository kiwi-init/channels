import type { Serves } from "../calls.ts";
import { mark } from "../eb-startup.ts";
import { logPageError } from "../page-errors.ts";
import { applyWaitingUi, uiSignals, uiWaiting } from "../ui-signals.ts";

const MAX_MESSAGE = 2_000;

function messageOf(message: unknown): string {
  if (typeof message !== "string") throw new Error("a UI error is a message");
  return message.slice(0, MAX_MESSAGE);
}

export function uiCalls(): Serves<"uiReady" | "uiError" | "pageError" | "getUiUpdate" | "applyUi"> {
  return {
    uiReady: () => {
      mark("uiReady");
      uiSignals.ready();
    },
    uiError: (message: string) => uiSignals.error(messageOf(message)),
    pageError: (message: string) => logPageError(messageOf(message)),
    getUiUpdate: () => uiWaiting(),
    applyUi: () => applyWaitingUi(),
  };
}
