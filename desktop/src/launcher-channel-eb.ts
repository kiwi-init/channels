import { errorText } from "./guard.ts";
import type { KeySources } from "./launcher-key.ts";
import { keySources } from "./launcher-key-bun.ts";

export const launcherKeys: KeySources | Error = (() => {
  try {
    return keySources();
  } catch (e) {
    return new Error(errorText(e));
  }
})();
