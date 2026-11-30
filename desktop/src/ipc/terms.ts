import type { Serves } from "../calls.ts";
import type { Host } from "../host.ts";
import { termClose, termKeys, termOpen, termPaste, termScroll, termSize } from "../terms.ts";

export function termsCalls(host: Host): Serves<"termOpen" | "termKeys" | "termPaste" | "termSize" | "termScroll" | "termClose"> {
  return {
    termOpen: (pane, cols, rows) => termOpen(pane, cols, rows, (e) => host.push("term", e)),
    termKeys: (term, key) => termKeys(term, key),
    termPaste: (term, text) => termPaste(term, text),
    termSize: (term, cols, rows) => termSize(term, cols, rows),
    termScroll: (term, by) => termScroll(term, by),
    termClose: (term) => termClose(term),
  };
}
