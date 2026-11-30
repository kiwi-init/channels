import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TermFrame } from "@kiwi/core/term-frame.ts";
import type { TermEvent } from "../desktop/src/bridge.ts";
import { daemonTermTheme } from "../desktop/src/daemon-client.ts";
import { termClose, termKeys, termMouse, termOpen, termPaste, termScroll, termSize } from "../desktop/src/terms.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-dt-"));
writeFileSync(join(home, "daemon.token"), "tok\n");

const frame = (full: boolean, text: string): TermFrame => ({ cols: 10, rows: 2, full, fg: 0xffffff, bg: 0, cursor: null, mouse: false, lines: [{ y: 0, spans: [[null, null, 0, text]] }] });

const got: Record<string, unknown>[] = [];
let client: net.Socket | null = null;
const server = net.createServer((c) => {
  client = c;
  let buf = "";
  c.setEncoding("utf8");
  c.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      buf = buf.slice(nl + 1);
      got.push(msg);
      if (msg.verb === "term-theme") c.write(`${JSON.stringify({ id: msg.id, ok: true })}\n`);
      else if (msg.verb === "term" && msg.pane === "%9") c.write(`${JSON.stringify({ id: 1, ok: false, error: "no such pane" })}\n`);
      else if (msg.verb === "term") c.write(`${JSON.stringify({ id: 1, ok: true, stream: true, frame: frame(true, "hello") })}\n`);
    }
  });
});
await new Promise<void>((resolve) => server.listen(join(home, "daemon.sock"), resolve));

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function until<T>(check: () => T | null | undefined | false): Promise<T> {
  const end = Date.now() + 3_000;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

describe("the app's terminals, relayed from the daemon", () => {
  test("termOpen asks the daemon with its token, answers with the first frame, then relays the rest until the end", async () => {
    const events: TermEvent[] = [];
    const view = await termOpen("%3", 80, 24, (e) => events.push(e), home);
    if (!view.ok) throw new Error(view.detail);
    expect(view.frame.lines[0]!.spans[0]![3]).toBe("hello");
    expect(got.at(-1)).toEqual({ id: 1, verb: "term", pane: "%3", cols: 80, rows: 24, token: "tok" });
    client!.write(`${JSON.stringify({ id: 1, frame: frame(false, "world") })}\n`);
    await until(() => events.length === 1);
    expect(events[0]).toEqual({ term: view.term, frame: frame(false, "world") });

    termKeys(view.term, { code: "KeyA", text: "a" });
    termKeys(view.term, { code: "not a code!" });
    termPaste(view.term, "pasted\ntext");
    termSize(view.term, 100, 30);
    termSize(view.term, 0, 30);
    termScroll(view.term, -5);
    termScroll(view.term, "sideways");
    termMouse(view.term, { action: "press", button: "left", x: 2, y: 1 });
    termMouse(view.term, { action: "press", x: 2, y: 1 });
    await until(() => got.length >= 6);
    expect(got.slice(1).map(({ verb, id, pane, token, ...rest }) => ({ verb, id, pane, token, rest }))).toEqual([
      { verb: "term-keys", id: 2, pane: "%3", token: "tok", rest: { key: { code: "KeyA", text: "a", shift: false, ctrl: false, alt: false, meta: false, action: "press" } } },
      { verb: "term-paste", id: 3, pane: "%3", token: "tok", rest: { text: "pasted\ntext" } },
      { verb: "term-size", id: 4, pane: "%3", token: "tok", rest: { cols: 100, rows: 30 } },
      { verb: "term-scroll", id: 5, pane: "%3", token: "tok", rest: { by: -5 } },
      { verb: "term-mouse", id: 6, pane: "%3", token: "tok", rest: { mouse: { action: "press", button: "left", x: 2, y: 1, held: false, shift: false, ctrl: false, alt: false, meta: false } } },
    ]);

    client!.write(`${JSON.stringify({ id: 1, ended: true })}\n`);
    await until(() => events.length === 2);
    expect(events[1]).toEqual({ term: view.term, ended: true });
    got.length = 0;
    termKeys(view.term, { code: "KeyA" });
    await Bun.sleep(50);
    expect(got).toEqual([]);
  });

  test("closing from the page ends the connection, and says so once", async () => {
    const events: TermEvent[] = [];
    const view = await termOpen("%4", 80, 24, (e) => events.push(e), home);
    if (!view.ok) throw new Error(view.detail);
    termClose(view.term);
    termClose(view.term);
    await Bun.sleep(50);
    expect(events).toEqual([]);
  });

  test("the theme goes to the daemon on its own connection, with the token", async () => {
    got.length = 0;
    await daemonTermTheme({ fg: "#18181b", bg: "#ffffff", cursor: "#18181b" }, home);
    expect(got).toEqual([{ id: 1, verb: "term-theme", theme: { fg: "#18181b", bg: "#ffffff", cursor: "#18181b" }, token: "tok" }]);
  });

  test("a refusal or bad arguments come back as a reason, never a throw", async () => {
    expect(await termOpen("%9", 80, 24, () => {}, home)).toEqual({ ok: false, detail: "no such pane" });
    expect(await termOpen("3", 80, 24, () => {}, home)).toMatchObject({ ok: false });
    expect(await termOpen("%3", 0, 24, () => {}, home)).toMatchObject({ ok: false });
    expect(await termOpen("%3", 80, 24, () => {}, join(home, "nowhere"))).toMatchObject({ ok: false });
  });
});
