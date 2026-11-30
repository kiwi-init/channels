import type { Serves } from "../calls.ts";
import type { Host } from "../host.ts";
import { daemonTermTheme } from "../daemon-client.ts";
import { termClose, termKeys, termMouse, termOpen, termPaste, termScroll, termSize } from "../terms.ts";

const HEX = /^#[0-9a-f]{6}$/i;

export function termsCalls(host: Host): Serves<"termOpen" | "termKeys" | "termPaste" | "termMouse" | "termTheme" | "termSize" | "termScroll" | "termClose"> {
  return {
    termOpen: (pane, cols, rows) => termOpen(pane, cols, rows, (e) => host.push("term", e)),
    termKeys: (term, key) => termKeys(term, key),
    termPaste: (term, text) => termPaste(term, text),
    termMouse: (term, mouse) => termMouse(term, mouse),
    termTheme: async (theme) => {
      if (!theme || typeof theme !== "object" || !HEX.test(String(theme.fg)) || !HEX.test(String(theme.bg)) || !HEX.test(String(theme.cursor))) return;
      await daemonTermTheme({ fg: theme.fg, bg: theme.bg, cursor: theme.cursor }).catch(() => {
        // A daemon that isn't up, or older than term-theme: programs keep the last theme it had.
      });
    },
    termSize: (term, cols, rows) => termSize(term, cols, rows),
    termScroll: (term, by) => termScroll(term, by),
    termClose: (term) => termClose(term),
  };
}
