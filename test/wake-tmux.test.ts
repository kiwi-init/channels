import { spawnOwnedSync } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tmuxPastesFlag } from "../src/loop/kimi.ts";
import { processStart } from "../src/pid.ts";
import { paneServer, PLACE_FORMAT, placeFacts, type PaneAddress } from "../src/tmux-pane.ts";
import { wakeHarness } from "./wake-harness.ts";

setDefaultTimeout(60_000);

const tmuxPastes = !!Bun.which("tmux") && tmuxPastesFlag(new TextDecoder().decode(spawnOwnedSync(["tmux", "-V"]).stdout));

const IDLE = ["  Antigravity CLI 1.4.12", "─".repeat(60), ">", "─".repeat(60), "? for shortcuts                       auto · Gemini 3.8 Flash · low"].join("\r\n");
const BUSY = ["  ⣻  Running command...", "─".repeat(60), ">", "─".repeat(60), "esc to cancel                         auto · Gemini 3.8 Flash · low"].join("\r\n");

const FAKE_AGY = (state: string, got: string) => `
import { appendFileSync, readFileSync } from "node:fs";
const screens = { idle: ${JSON.stringify(IDLE)}, busy: ${JSON.stringify(BUSY)} };
let shown = "";
const draw = () => {
  let want = "idle";
  try { want = readFileSync(${JSON.stringify(state)}, "utf8").trim(); } catch {}
  if (want === shown) return;
  shown = want;
  process.stdout.write("\\x1b[2J\\x1b[H" + (screens[want] ?? screens.idle));
};
draw();
setInterval(draw, 100);
process.stdout.write("\\x1b[?2004h");
process.stdin.setRawMode(true);
process.stdin.resume();
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  const open = buf.indexOf("\\x1b[200~");
  const close = buf.indexOf("\\x1b[201~");
  if (open >= 0 && close > open && /[\\r\\n]/.test(buf.slice(close + 6))) {
    appendFileSync(${JSON.stringify(got)}, JSON.stringify({ at: Date.now(), screen: shown, prompt: buf.slice(open + 6, close) }) + "\\n");
    buf = "";
  }
});
`;

const w = wakeHarness();
const { bindAs, until, seat, quiet } = w;

describe.skipIf(!tmuxPastes)("waking an idle agy agent by typing into its own tmux pane", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-wake-tmux-"));
  const sock = join("/tmp", `kiwi-wt-${process.pid}.sock`);
  const state = join(dir, "state");
  const got = join(dir, "got.jsonl");
  const tmux = (...args: string[]) => spawnOwnedSync(["tmux", "-S", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  let pane = "";
  let where: PaneAddress | undefined;
  let livePid = 0;

  const typed = (): { at: number; screen: string; prompt: string }[] =>
    (existsSync(got) ? readFileSync(got, "utf8") : "")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { at: number; screen: string; prompt: string });

  const wakeRows = (): string[] => (existsSync(join(w.home, "wake.log")) ? readFileSync(join(w.home, "wake.log"), "utf8") : "").split("\n").filter(Boolean);

  beforeAll(() => {
    writeFileSync(state, "idle");
    const script = join(dir, "agy.ts");
    writeFileSync(script, FAKE_AGY(state, got));
    expect(tmux("new-session", "-d", "-s", "agy", "-x", "120", "-y", "30", `${process.execPath} ${script}`).exitCode).toBe(0);
    pane = new TextDecoder().decode(tmux("display", "-p", "-t", "agy", "#{pane_id}").stdout).trim();
    const facts = placeFacts(new TextDecoder().decode(tmux("display", "-p", "-t", "agy", PLACE_FORMAT).stdout));
    livePid = facts.pid;
    where = facts.where;
    expect(where).toBeDefined();
    const started = processStart(livePid) ?? undefined;
    bindAs({
      harness: "agy",
      session: "conv-1",
      pid: livePid,
      ...(started ? { started } : {}),
      tmux: { socket: sock, pane, ...(where ? { where } : {}) },
    });
  });

  afterAll(() => {
    tmux("kill-server");
    rmSync(sock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  test("a message for it is typed into its pane once its prompt is idle, and never while a turn runs", async () => {
    await quiet();
    writeFileSync(state, "busy");
    await Bun.sleep(300);
    const sent = Date.now();
    await w.ownerCh.send("a message for the agy agent", { to: ["claude"] });
    await Bun.sleep(3_000);
    expect(typed()).toEqual([]);

    writeFileSync(state, "idle");
    await until("the wake typed into its pane", () => typed().length === 1, 20_000);
    const [wake] = typed();
    expect(wake!.screen).toBe("idle");
    expect(wake!.prompt).toContain("kiwi");
    expect(wake!.at).toBeGreaterThan(sent);
    await until("the wake's record", async () => (await seat())?.wake.last?.via === "tmux-typing");
    expect((await seat())?.wake.last?.ok).toBe(true);
  });

  test("a reused pane id on a new tmux server is refused, types nothing, and doesn't retry", async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), "kiwi-wake-reused-"));
    const typedLog = join(fakeDir, "typed.log");
    const fakeTmux = join(fakeDir, "tmux");
    const prevTmux = process.env.KIWI_TMUX;
    writeFileSync(
      fakeTmux,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  case "$a" in',
        "    display-message) printf '%s\\t%s\\n' '%41' '1700000999'; exit 0 ;;",
        `    capture-pane) printf '%s\\n' ${JSON.stringify(IDLE)}; exit 0 ;;`,
        `    paste-buffer) echo pasted >> ${JSON.stringify(typedLog)}; exit 0 ;;`,
        "  esac",
        "done",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      await quiet();
      const before = wakeRows().length;
      process.env.KIWI_TMUX = fakeTmux;
      bindAs({
        harness: "agy",
        session: "conv-1",
        tmux: { socket: "/tmp/fake-reused.sock", pane: "%41", where: { server: "1700000000", address: "agy:0.0" } },
      });
      await w.ownerCh.send("wake for server A", { to: ["claude"] });
      await until("the wake attempt is logged", () => wakeRows().length > before, 15_000);
      const row = wakeRows().at(-1) ?? "";
      expect(existsSync(typedLog) ? readFileSync(typedLog, "utf8") : "").toBe("");
      expect(row).toContain("\tfailed\tits tmux pane is gone\t");
      expect((await seat())?.wake.last?.ok).toBe(false);
      const afterFirst = wakeRows().length;
      await Bun.sleep(2_000);
      expect(wakeRows().length).toBe(afterFirst);
    } finally {
      if (prevTmux === undefined) delete process.env.KIWI_TMUX;
      else process.env.KIWI_TMUX = prevTmux;
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  test("same server with a gone recorded pid is refused, types nothing, and doesn't retry", async () => {
    const gone = spawnOwnedSync(["true"]);
    await quiet();
    const beforeRows = wakeRows().length;
    const beforeTyped = typed().length;
    bindAs({
      harness: "agy",
      session: "conv-1",
      pid: gone.pid,
      tmux: { socket: sock, pane, ...(where ? { where } : {}) },
    });
    await w.ownerCh.send("wake for exited process", { to: ["claude"] });
    await until("the wake refusal is logged", () => wakeRows().length > beforeRows, 15_000);
    expect(typed().length).toBe(beforeTyped);
    expect(wakeRows().at(-1)).toContain("\tfailed\tits tmux pane is gone\t");
    expect((await seat())?.wake.last?.ok).toBe(false);
    const afterFirst = wakeRows().length;
    await Bun.sleep(2_000);
    expect(wakeRows().length).toBe(afterFirst);
  });

  test("same server with a live pid whose start time changed is refused, and a missing pane id probes as null", async () => {
    expect(paneServer(sock, pane, "tmux")).toEqual({ server: where!.server });
    expect(paneServer(sock, "%999", "tmux")).toBeNull();

    await quiet();
    const beforeRows = wakeRows().length;
    const beforeTyped = typed().length;
    bindAs({
      harness: "agy",
      session: "conv-1",
      pid: livePid,
      started: "0",
      tmux: { socket: sock, pane, ...(where ? { where } : {}) },
    });
    await w.ownerCh.send("wake for reused pid", { to: ["claude"] });
    await until("the reused-pid refusal is logged", () => wakeRows().length > beforeRows, 15_000);
    expect(typed().length).toBe(beforeTyped);
    expect(wakeRows().at(-1)).toContain("\tfailed\tits tmux pane is gone\t");
    expect((await seat())?.wake.last?.ok).toBe(false);
    const afterFirst = wakeRows().length;
    await Bun.sleep(2_000);
    expect(wakeRows().length).toBe(afterFirst);
  });

  test("an older record with no where is refused with a rejoin hint and types nothing", async () => {
    await quiet();
    const beforeRows = wakeRows().length;
    const beforeTyped = typed().length;
    bindAs({
      harness: "agy",
      session: "conv-1",
      tmux: { socket: sock, pane },
    });
    await w.ownerCh.send("wake for older record", { to: ["claude"] });
    await until("the older-record refusal is logged", () => wakeRows().length > beforeRows, 15_000);
    expect(typed().length).toBe(beforeTyped);
    const row = wakeRows().at(-1) ?? "";
    expect(row).toContain("\tfailed\t");
    expect(row).toContain("recorded by an older Kiwi");
    expect(row).toContain("rejoin");
    expect((await seat())?.wake.last?.ok).toBe(false);
    const afterFirst = wakeRows().length;
    await Bun.sleep(2_000);
    expect(wakeRows().length).toBe(afterFirst);
  });
});
