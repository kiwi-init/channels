import type { Serves } from "../calls.ts";
import type { Host } from "../host.ts";
import { termClose, termKeys, termMouse, termOpen, termPaste, termScroll, termSize } from "../terms.ts";

export function termsCalls(host: Host): Serves<"termOpen" | "termKeys" | "termPaste" | "termMouse" | "termSize" | "termScroll" | "termClose"> {
  return {
    termOpen: (pane, cols, rows) => termOpen(pane, cols, rows, (e) => host.push("term", e)),
    termKeys: (term, key) => termKeys(term, key),
    termPaste: (term, text) => termPaste(term, text),
    termMouse: (term, mouse) => termMouse(term, mouse),
    termSize: (term, cols, rows) => termSize(term, cols, rows),
    termScroll: (term, by) => termScroll(term, by),
    termClose: (term) => termClose(term),
  };
}
