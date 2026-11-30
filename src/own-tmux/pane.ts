import type { Pane } from "../tmux-pane.ts";
import type { OwnTmux } from "./server.ts";
import { hexKeys } from "./views.ts";

const enc = new TextEncoder();

async function all(own: OwnTmux, commands: readonly (readonly string[])[]): Promise<boolean> {
  for (const argv of commands) if (!(await own.command(argv)).ok) return false;
  return true;
}

export function ownPane(own: OwnTmux, pane: string): Pane | null {
  if (!own.vt(pane)) return null;
  return {
    screen: () => own.vt(pane)?.screen() ?? null,
    look: () => own.vt(pane)?.look() ?? null,
    type: (text) => {
      const vt = own.vt(pane);
      return vt ? all(own, hexKeys(pane, vt.paste(text))) : false;
    },
    enter: () => all(own, hexKeys(pane, enc.encode("\r"))),
    erase: (count) => all(own, hexKeys(pane, new Uint8Array(count).fill(0x7f))),
  };
}
