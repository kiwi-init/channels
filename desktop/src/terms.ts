import { randomUUID } from "node:crypto";
import net from "node:net";

import { readTermKey, readTermMouse, termSide, type TermFrame } from "@kiwi/core/term-frame.ts";

import type { TermEvent, TermOpenView } from "./bridge.ts";
import { daemonSocketPath, daemonToken, kiwiHome } from "./daemon-client.ts";

const OPEN_MS = 10_000;
const PANE = /^%\d{1,10}$/;
const PASTE_MAX = 1_000_000;

interface Open {
  conn: net.Socket;
  pane: string;
  next: number;
  token: string | null;
}

const open = new Map<string, Open>();

export const openTerms = (): { term: string; pane: string }[] => [...open].map(([term, o]) => ({ term, pane: o.pane }));

const isFrame = (v: unknown): v is TermFrame => !!v && typeof v === "object" && Array.isArray((v as TermFrame).lines) && termSide((v as TermFrame).cols) > 0 && termSide((v as TermFrame).rows) > 0;

export function termOpen(pane: unknown, cols: unknown, rows: unknown, emit: (e: TermEvent) => void, home: string = kiwiHome()): Promise<TermOpenView> {
  if (typeof pane !== "string" || !PANE.test(pane) || !termSide(cols) || !termSide(rows))
    return Promise.resolve({ ok: false, detail: "termOpen takes a pane like %3, and a size of 1 to 1000 cells a side" });
  const term = randomUUID();
  const token = daemonToken(home);
  const conn = net.createConnection(daemonSocketPath(home));
  return new Promise((resolve) => {
    let answered = false;
    let buf = "";
    const answer = (view: TermOpenView): void => {
      if (answered) return;
      answered = true;
      clearTimeout(late);
      if (view.ok) open.set(term, { conn, pane, next: 2, token });
      else conn.destroy();
      resolve(view);
    };
    const late = setTimeout(() => answer({ ok: false, detail: "the daemon didn't open the terminal" }), OPEN_MS);
    const line = (raw: string): void => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // The daemon writes one JSON value per line; a line that isn't one carries nothing for the panel.
        return;
      }
      if (msg.id !== 1) return;
      if (!answered) {
        if (msg.ok === true && isFrame(msg.frame)) answer({ ok: true, term, pane, frame: msg.frame });
        else answer({ ok: false, detail: typeof msg.error === "string" ? msg.error : "the daemon refused the terminal" });
        return;
      }
      if (isFrame(msg.frame)) emit({ term, frame: msg.frame });
      else if (msg.ended === true) {
        emit({ term, ended: true });
        termClose(term);
      }
    };
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify({ id: 1, verb: "term", pane, cols, rows, ...(token ? { token } : {}) })}\n`));
    conn.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        line(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    conn.on("error", (err) => answer({ ok: false, detail: err.message }));
    conn.on("close", () => {
      answer({ ok: false, detail: "the daemon closed the connection" });
      if (open.delete(term)) emit({ term, ended: true });
    });
  });
}

function send(term: unknown, verb: string, params: object): void {
  const t = typeof term === "string" ? open.get(term) : undefined;
  if (!t || t.conn.destroyed) return;
  t.conn.write(`${JSON.stringify({ ...params, id: t.next++, verb, pane: t.pane, ...(t.token ? { token: t.token } : {}) })}\n`);
}

export function termKeys(term: unknown, key: unknown): void {
  const k = readTermKey(key);
  if (k) send(term, "term-keys", { key: k });
}

export function termPaste(term: unknown, text: unknown): void {
  if (typeof text === "string" && text.length > 0 && text.length <= PASTE_MAX) send(term, "term-paste", { text });
}

export function termMouse(term: unknown, mouse: unknown): void {
  const m = readTermMouse(mouse);
  if (m) send(term, "term-mouse", { mouse: m });
}

export function termSize(term: unknown, cols: unknown, rows: unknown): void {
  if (termSide(cols) && termSide(rows)) send(term, "term-size", { cols, rows });
}

export function termScroll(term: unknown, by: unknown): void {
  if (by === "top" || by === "bottom" || (typeof by === "number" && Number.isInteger(by) && Math.abs(by) <= 100_000)) send(term, "term-scroll", { by });
}

export function termClose(term: unknown): void {
  const t = typeof term === "string" ? open.get(term) : undefined;
  if (!t) return;
  open.delete(term as string);
  t.conn.destroy();
}
