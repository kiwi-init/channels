import type { Serves } from "../calls.ts";
import { pageErrors, type PageErrors } from "../page-errors.ts";

const MAX_MESSAGE = 2_000;

function messageOf(message: unknown): string {
  if (typeof message !== "string") throw new Error("a UI error is a message");
  return message.slice(0, MAX_MESSAGE);
}

export function uiCalls(errors: PageErrors = pageErrors): Serves<"uiError" | "pageError"> {
  return {
    uiError: (message: string) => errors.ui(messageOf(message)),
    pageError: (message: string) => errors.page(messageOf(message)),
  };
}
