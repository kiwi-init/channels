import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame, lineText, type TermFrame } from "@kiwi/core/term-frame.ts";
import { daemonSock, daemonToken } from "../src/daemon/protocol.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import { OWN_SESSION, OwnTmux } from "../src/own-tmux/server.ts";
import { Views, type ViewOut } from "../src/own-tmux/views.ts";
import { ownTmuxBin } from "./own-tmux-bin.ts";

setDefaultTimeout(30_000);

const tmux = ownTmuxBin();
const lib = findVtLibrary();

async function until<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

class Screen {
  readonly rows = new Map<number, string>();
  readonly frames: TermFrame[] = [];
  ended = false;
  take = (out: ViewOut): void => {
    if ("ended" in out) {
      this.ended = true;
      return;
    }
    this.apply(out.frame);
  };
  apply(f: TermFrame): void {
    this.frames.push(f);
    if (f.full) this.rows.clear();
    for (const l of f.lines) this.rows.set(l.y, lineText(l));
  }
  text(): string {
    return [...this.rows.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, t]) => t)
      .join("\n")
      .trimEnd();
  }
}

const KEYS_JS = `
process.stdin.setRawMode(true);
const modes = process.argv[2] ?? "";
if (modes.includes("app")) process.stdout.write("\\x1b[?1h");
if (modes.includes("paste")) process.stdout.write("\\x1b[?2004h");
if (modes.includes("mouse")) process.stdout.write("\\x1b[?1000h\\x1b[?1006h");
process.stdout.write("keys>\\r\\n");
process.stdin.on("data", (d) => process.stdout.write("[" + [...d].map((b) => b.toString(16).padStart(2, "0")).join(" ") + "]\\r\\n"));
`;

describe.skipIf(!tmux || !lib)("terminal frames and input, from Channels' own tmux", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-tv-"));
  const keysJs = join(home, "keys.js");
  writeFileSync(keysJs, KEYS_JS);
  const own = new OwnTmux(home, tmux!);
  let views: Views;
  const window = async (...argv: string[]): Promise<string> => {
    const r = await own.tmux(["new-window", "-d", "-t", `=${OWN_SESSION}:`, "-P", "-F", "#{pane_id}", ...argv]);
    expect(r.status).toBe(0);
    const pane = r.stdout.trim();
    await until(`${pane}'s screen`, () => own.vt(pane));
    return pane;
  };
  const keysPane = async (modes = ""): Promise<string> => {
    const pane = await window(process.execPath, keysJs, modes);
    await until("the keys prompt", () => own.vt(pane)?.text().includes("keys>"));
    return pane;
  };
  const size = async (pane: string): Promise<string> => (await own.tmux(["display-message", "-p", "-t", pane, "#{pane_width}x#{pane_height}"])).stdout.trim();

  beforeAll(async () => {
    await own.ensure();
    views = new Views(own, 16);
  });
  afterAll(async () => {
    views.stop();
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("a panel opens on a full frame of the pane's screen, then gets only the rows that changed", async () => {
    const pane = await keysPane();
    const s = new Screen();
    const opened = await views.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    expect(opened.frame.full).toBe(true);
    expect(opened.frame.lines).toHaveLength(40);
    expect(s.text()).toBe("keys>");
    expect(opened.frame.cursor).toMatchObject({ x: 0, y: 1 });
    expect(await opened.view.keys({ code: "ArrowUp" })).toBe(true);
    await until("the arrow's bytes", () => s.text().includes("[1b 5b 41]"));
    const diff = s.frames.at(-1)!;
    expect(diff.full).toBe(false);
    expect(diff.lines.length).toBeLessThan(5);
    opened.view.close();
  });

  test("keys are encoded against the program's modes: arrows in application cursor mode, ctrl and alt", async () => {
    const pane = await keysPane("app");
    const s = new Screen();
    const opened = await views.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    await opened.view.keys({ code: "ArrowUp" });
    await until("the application-mode arrow", () => s.text().includes("[1b 4f 41]"));
    await opened.view.keys({ code: "KeyC", text: "c", ctrl: true });
    await until("ctrl-c", () => s.text().includes("[03]"));
    await opened.view.keys({ code: "KeyX", text: "x", alt: true });
    await until("alt-x", () => s.text().includes("[1b 78]"));
    await opened.view.keys({ code: "KeyA", text: "é" });
    await until("typed text", () => s.text().includes("[c3 a9]"));
    opened.view.close();
  });

  test("a paste is bracketed when the program asked for it, and plain with \\r otherwise", async () => {
    const bracketed = await keysPane("paste");
    const plain = await keysPane();
    const [b, p] = [new Screen(), new Screen()];
    const ob = await views.open(bracketed, 120, 40, b.take);
    const op = await views.open(plain, 120, 40, p.take);
    if ("error" in ob || "error" in op) throw new Error("didn't open");
    b.apply(ob.frame);
    p.apply(op.frame);
    await ob.view.paste("a\nb");
    await until("the bracketed paste", () =>
      b
        .text()
        .replace(/\]\n\[/g, " ")
        .includes("1b 5b 32 30 30 7e 61 0a 62 1b 5b 32 30 31 7e"),
    );
    await op.view.paste("a\nb");
    await until("the plain paste", () =>
      p
        .text()
        .replace(/\]\n\[/g, " ")
        .includes("61 0d 62"),
    );
    ob.view.close();
    op.view.close();
  });

  test("a click reaches a program that asked for the mouse, and the frame says it asked; a program that didn't gets nothing", async () => {
    const asked = await keysPane("mouse");
    const plain = await keysPane();
    const [a, p] = [new Screen(), new Screen()];
    const oa = await views.open(asked, 120, 40, a.take);
    const op = await views.open(plain, 120, 40, p.take);
    if ("error" in oa || "error" in op) throw new Error("didn't open");
    a.apply(oa.frame);
    p.apply(op.frame);
    expect([oa.frame.mouse, op.frame.mouse]).toEqual([true, false]);
    expect(await oa.view.mouse({ action: "press", button: "left", x: 4, y: 2 })).toBe(true);
    await until("the click's bytes", () => a.text().includes("[1b 5b 3c 30 3b 35 3b 33 4d]"));
    expect(await op.view.mouse({ action: "press", button: "left", x: 4, y: 2 })).toBe(true);
    await op.view.keys({ code: "KeyZ", text: "z" });
    await until("the z after it", () => p.text().includes("[7a]"));
    expect(p.text()).not.toContain("[1b 5b");
    oa.view.close();
    op.view.close();
  });

  test("a burst of output reaches a viewer as a few frames, not one per write", async () => {
    const pane = await window("sh", "-c", "sleep 0.3; i=0; while [ $i -lt 200 ]; do echo line $i; i=$((i+1)); done; exec cat");
    const s = new Screen();
    const opened = await views.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    await until("the last line", () => s.text().includes("line 199"));
    expect(s.frames.length).toBeLessThan(40);
    const now = new Screen();
    now.apply(encodeFrame(own.vt(pane)!.fullFrame()));
    expect(s.text()).toBe(now.text());
    opened.view.close();
  });

  test("a second viewer gets a full frame without taking the first one's changes, and the smallest size wins", async () => {
    const pane = await keysPane();
    const [a, b] = [new Screen(), new Screen()];
    const oa = await views.open(pane, 100, 30, a.take);
    if ("error" in oa) throw new Error(oa.error);
    a.apply(oa.frame);
    await until("100x30", async () => (await size(pane)) === "100x30");
    await oa.view.keys({ code: "KeyQ", text: "q" });
    const ob = await views.open(pane, 80, 20, b.take);
    if ("error" in ob) throw new Error(ob.error);
    b.apply(ob.frame);
    await until("the first viewer's q", () => a.text().includes("[71]"));
    await until("80x20", async () => (await size(pane)) === "80x20");
    await until("both on the same screen", () => a.text() === b.text() && a.frames.at(-1)!.cols === 80);
    ob.view.close();
    await until("back to 100x30", async () => (await size(pane)) === "100x30");
    expect(views.viewers(pane)).toBe(1);
    oa.view.close();
    expect(views.viewers(pane)).toBe(0);
  });

  test("a panel opened, and keys typed, while a resize reseeds the pane's screen wait for the new screen", async () => {
    const pane = await keysPane();
    const reseeding = async (cols: number, rows: number): Promise<void> => {
      void own.resize(pane, cols, rows);
      const end = Date.now() + 8_000;
      while (own.vt(pane) && Date.now() < end) await new Promise((resolve) => setImmediate(resolve));
      expect(own.vt(pane)).toBeNull();
    };
    await reseeding(90, 25);
    const s = new Screen();
    const opened = await views.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    expect(s.text()).toBe("keys>");
    await reseeding(100, 30);
    expect(await opened.view.keys({ code: "Enter" })).toBe(true);
    await until("Enter's byte", () => s.text().includes("[0d]"));
    opened.view.close();
  });

  test("a panel opened on a pane tmux made before Channels heard of it waits for its screen", async () => {
    const made = spawnSync(tmux!, ["-u", "-S", own.socket, "new-window", "-d", "-t", `=${OWN_SESSION}:`, "-P", "-F", "#{pane_id}", process.execPath, keysJs], { encoding: "utf8" });
    expect(made.status).toBe(0);
    const pane = made.stdout.trim();
    expect(own.vt(pane)).toBeNull();
    const s = new Screen();
    const opened = await views.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    await until("the keys prompt", () => s.text().includes("keys>"));
    opened.view.close();
  });

  test("a panel opened while Channels is still attaching to its tmux waits for it", async () => {
    const pane = await keysPane();
    const fresh = new OwnTmux(home, tmux!);
    const late = new Views(fresh, 16);
    const resumed = fresh.resume();
    expect(fresh.attached()).toBe(false);
    const s = new Screen();
    const opened = await late.open(pane, 120, 40, s.take);
    if ("error" in opened) throw new Error(opened.error);
    s.apply(opened.frame);
    expect(s.text()).toBe("keys>");
    expect(await resumed).toBe(true);
    opened.view.close();
    late.stop();
    await fresh.detach();
  });

  test("a pane that goes away ends its viewers", async () => {
    const pane = await window("sh", "-c", "sleep 0.5");
    const s = new Screen();
    const opened = await views.open(pane, 80, 24, s.take);
    if ("error" in opened) throw new Error(opened.error);
    await until("the end", () => s.ended);
    expect("error" in (await views.open("%99999", 80, 24, () => {}))).toBe(true);
  });

  describe("through the daemon's socket", () => {
    let daemon: Daemon;
    const had = process.env.KIWI_TMUX;
    beforeAll(async () => {
      process.env.KIWI_TMUX = tmux!;
      daemon = await startDaemon(home);
    });
    afterAll(async () => {
      await daemon.stop();
      if (had === undefined) delete process.env.KIWI_TMUX;
      else process.env.KIWI_TMUX = had;
    });

    test("term streams frames on its connection; keys and sizes go back on it", async () => {
      const pane = await keysPane();
      const token = readFileSync(daemonToken(home), "utf8").trim();
      const conn = net.createConnection(daemonSock(home));
      const replies: Record<string, unknown>[] = [];
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          replies.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          buf = buf.slice(nl + 1);
        }
      });
      const send = (msg: object): boolean => conn.write(`${JSON.stringify({ ...msg, token })}\n`);
      await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
      const s = new Screen();
      send({ id: 1, verb: "term", pane, cols: 90, rows: 25 });
      const first = await until("the open reply", () => replies.find((r) => r.id === 1 && "ok" in r));
      expect(first).toMatchObject({ ok: true });
      s.apply(first.frame as TermFrame);
      expect(s.text()).toBe("keys>");
      send({ id: 2, verb: "term-keys", pane, key: { code: "Enter" } });
      expect(await until("the keys reply", () => replies.find((r) => r.id === 2))).toMatchObject({ ok: true });
      await until("Enter's byte", () => {
        for (const r of replies.filter((x) => x.id === 1 && x.frame && !x.ok)) s.apply(r.frame as TermFrame);
        replies.splice(0, replies.length, ...replies.filter((x) => !(x.id === 1 && x.frame && !x.ok)));
        return s.text().includes("[0d]");
      });
      send({ id: 3, verb: "term-size", pane, cols: 70, rows: 20 });
      await until("70x20", async () => (await size(pane)) === "70x20");
      send({ id: 4, verb: "term-keys", pane: "%424242", key: { code: "Enter" } });
      const refused = await until("the refusal", () => replies.find((r) => r.id === 4));
      expect(refused.ok).toBe(false);
      send({ id: 5, verb: "term", pane: "nope", cols: 90, rows: 25 });
      expect((await until("the bad pane", () => replies.find((r) => r.id === 5))).ok).toBe(false);
      conn.destroy();
      await until("the viewer gone", () => views.viewers(pane) === 0);
    });
  });
});
