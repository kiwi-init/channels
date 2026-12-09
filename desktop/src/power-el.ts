import { powerMonitor, type WebContents } from "electron";

import { powerScript } from "./power-mark.ts";

export function followPower(wc: WebContents): void {
  if (process.platform !== "darwin") return;
  const mark = (thermal: string): void => {
    if (wc.isDestroyed()) return;
    wc.executeJavaScript(powerScript(thermal)).catch(() => {
      // The page is between loads: the next load marks it again.
    });
  };
  const changed = (details: { state: string }): void => mark(details.state);
  wc.on("did-finish-load", () => mark(powerMonitor.getCurrentThermalState()));
  powerMonitor.on("thermal-state-change", changed);
  wc.once("destroyed", () => powerMonitor.off("thermal-state-change", changed));
}
