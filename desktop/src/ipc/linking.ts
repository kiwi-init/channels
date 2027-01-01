import type { Serves } from "../calls.ts";
import { mutate } from "../store.ts";

export function linkingCalls(): Serves<"forgetPhone"> {
  return {
    forgetPhone: (at: number) =>
      mutate((s) => {
        s.phones = (s.phones ?? []).filter((p) => p.at !== at);
      }),
  };
}
