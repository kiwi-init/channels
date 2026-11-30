import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followOwnTmux } from "../src/own-tmux/follow.ts";
import { OWN_SESSION, OwnTmux, ownTmuxRuns, ownTmuxSocket, type OwnTmuxEvent } from "../src/own-tmux/server.ts";
import { ownTmuxBin } from "./own-tmux-bin.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import type { Frame } from "../src/vt/vt.ts";

const tmux = ownTmuxBin();
const lib = findVtLibrary();
const ESC = "\x1b";

setDefaultTimeout(20_000);

async function until<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const row = (f: Frame, y: number): string =>
  (f.lines.find((l) => l.y === y)?.cells ?? [])
    .map((c) => (c.width === 0 ? "" : c.text || " "))
    .join("")
    .trimEnd();

describe.skipIf(!tmux || !lib)("Channels' own tmux, followed in control mode", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-ot-"));
  const script = join(home, "agent.sh");
  writeFileSync(script, `printf 'ready \\033[1;31mred\\033[0m\\n> '; exec cat\n`, { mode: 0o755 });
  const events: OwnTmuxEvent[] = [];
  const watched = (): OwnTmux => {
    const o = new OwnTmux(home, tmux!, { reattachMs: 50 });
    o.on((e) => events.push(e));
    return o;
  };
  let own = watched();
  const window = async (name: string, ...argv: string[]): Promise<string> => {
    const r = await own.tmux(["new-window", "-d", "-t", `=${OWN_SESSION}:`, "-n", name, "-P", "-F", "#{pane_id}", ...argv]);
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };
  const screen = (o: OwnTmux, pane: string): string | null => o.vt(pane)?.text() ?? null;

  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("starts its server on a private socket, with Kiwi's config and no one else's", async () => {
    await own.ensure();
    expect(own.attached()).toBe(true);
    expect(own.socket).toBe(ownTmuxSocket(home));
    expect(statSync(join(home, "tmux")).mode & 0o777).toBe(0o700);
    const opts = await own.tmux(["show-options", "-g", "-v", "window-size"]);
    expect(opts.stdout.trim()).toBe("manual");
    expect(own.panes()).toEqual([]);
  });

  test("a tmux older than 3.7 is refused in plain words: it crashes under window-size manual", async () => {
    expect(["tmux 3.6a", "tmux 3.4", "tmux 2.9"].map(ownTmuxRuns)).toEqual([false, false, false]);
    expect(["tmux 3.7", "tmux 3.8", "tmux 4.0", "tmux next-3.9", "tmux master"].map(ownTmuxRuns)).toEqual([true, true, true, true, true]);
    const fake = join(home, "old-tmux");
    writeFileSync(fake, "#!/bin/sh\necho 'tmux 3.6a'\n", { mode: 0o755 });
    await expect(new OwnTmux(join(home, "old"), fake).ensure()).rejects.toThrow(/tmux 3\.7 or newer, and .* is tmux 3\.6a/);
  });

  test("a home too deep for a Unix socket path is refused in plain words", async () => {
    const deep = new OwnTmux(join(home, "x".repeat(120)), tmux!);
    await expect(deep.ensure()).rejects.toThrow(/longer than the 103 bytes/);
  });

  test("a window opened after attaching is followed: its output lands in its own Vt", async () => {
    const pane = await window("agent", "sh", script);
    await until("the agent's screen", () => screen(own, pane)?.includes("ready red"));
    expect(events).toContainEqual({ type: "pane", pane, window: expect.stringMatching(/^@\d+$/) });
    await own.command(["send-keys", "-t", pane, "-l", "hello"]);
    await until("the typed echo", () => screen(own, pane)?.includes("> hello"));
    const f = own.vt(pane)!.fullFrame();
    expect(row(f, 0)).toBe("ready red");
    expect(f.lines[0]!.cells[6]!.fg).not.toBeNull();
    expect(f.cursor).toMatchObject({ x: 7, y: 1 });
  });

  test("detaching leaves the server and its agents running; a new daemon resumes onto the same screen", async () => {
    const [pane] = own.panes().map((p) => p.pane);
    const before = screen(own, pane!);
    await own.detach();
    expect(own.attached()).toBe(false);
    expect(own.vt(pane!)).toBeNull();
    expect(await own.alive()).toBe(true);
    own = watched();
    expect(await own.resume()).toBe(true);
    await until("the seeded pane", () => own.vt(pane!));
    expect(screen(own, pane!)).toBe(before);
    expect(own.vt(pane!)!.fullFrame().cursor).toMatchObject({ x: 7, y: 1 });
  });

  test("a pane on the alternate screen is seeded on it, with the main screen kept underneath", async () => {
    const alt = join(home, "alt.sh");
    writeFileSync(alt, `printf 'main line\\n'; printf '${ESC}[?1049h${ESC}[Hfull screen app'; read x; printf '${ESC}[?1049l'; exec cat\n`, { mode: 0o755 });
    const pane = await window("alt", "sh", alt);
    await until("the alternate screen", async () => (await own.tmux(["display-message", "-p", "-t", pane, "#{alternate_on}"])).stdout.trim() === "1");
    const fresh = new OwnTmux(home, tmux!);
    await fresh.resume();
    await until("the alt pane", () => fresh.vt(pane));
    expect(screen(fresh, pane)).toContain("full screen app");
    expect(screen(fresh, pane)).not.toContain("main line");
    await fresh.command(["send-keys", "-t", pane, "Enter"]);
    await until("the main screen back", () => screen(fresh, pane)?.includes("main line"));
    expect(screen(fresh, pane)).not.toContain("full screen app");
    await fresh.detach();
  });

  test("resizing a window reseeds its pane at the new size", async () => {
    const [pane] = own.panes().map((p) => p.pane);
    const r = await own.resize(pane!, 60, 15);
    expect(r.ok).toBe(true);
    await until("the new size", () => own.vt(pane!)?.cols === 60 && own.vt(pane!)?.rows === 15);
    expect(screen(own, pane!)).toContain("ready red");
  });

  test("a window that closes takes its pane with it", async () => {
    const pane = await window("short", "sh", "-c", "printf bye; sleep 0.3");
    await until("the short pane", () => own.vt(pane));
    await until("the short pane gone", () => !own.vt(pane) && events.some((e) => e.type === "gone" && e.pane === pane));
  });

  test("if its control client dies, it reattaches and follows again", async () => {
    const [pane] = own.panes().map((p) => p.pane);
    const clients = await own.tmux(["list-clients", "-F", "#{client_name}\t#{client_control_mode}"]);
    const control = clients.stdout
      .split("\n")
      .find((l) => l.endsWith("\t1"))!
      .split("\t")[0]!;
    await own.tmux(["detach-client", "-t", control]);
    await until("the detach", () => events.some((e) => e.type === "detached"));
    await until("the reattach", () => own.attached() && own.vt(pane!));
    expect(screen(own, pane!)).toContain("ready red");
  });

  test("the daemon follows a server that's already running, and leaves it running when it stops", async () => {
    const [pane] = own.panes().map((p) => p.pane);
    const notes: string[] = [];
    const following = followOwnTmux(
      home,
      (l) => notes.push(l),
      () => ({ path: tmux!, from: "path" }),
    );
    await until("the daemon's view of the pane", () => following.tmux?.vt(pane!));
    expect(following.tmux!.vt(pane!)!.text()).toContain("ready red");
    await following.stop();
    expect(following.tmux!.attached()).toBe(false);
    expect(await own.alive()).toBe(true);
    expect(notes).toEqual([]);
  });

  test("with no server of its own, the daemon starts none", async () => {
    const empty = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-ot-"));
    const following = followOwnTmux(
      empty,
      () => {},
      () => ({ path: tmux!, from: "path" }),
    );
    await following.stop();
    expect(existsSync(ownTmuxSocket(empty))).toBe(false);
    expect(
      followOwnTmux(
        empty,
        () => {},
        () => null,
      ).tmux,
    ).toBeNull();
    rmSync(empty, { recursive: true, force: true });
  });

  test("a pane printing while it's seeded ends on tmux's own screen, cursor included", async () => {
    const busy = join(home, "busy.sh");
    writeFileSync(busy, `end=$(( $(date +%s) + 2 )); i=0; while [ $(date +%s) -lt $end ]; do printf 'r%d ' $i; [ $((i % 9)) -eq 0 ] && printf '\\n'; i=$((i+1)); done; printf '\\nend> '; exec cat\n`, {
      mode: 0o755,
    });
    const pane = await window("busy", "sh", busy);
    const seeded: OwnTmux[] = [];
    for (let round = 0; round < 12; round++) {
      const fresh = new OwnTmux(home, tmux!);
      await fresh.resume();
      seeded.push(fresh);
      await Bun.sleep(40);
    }
    for (const fresh of seeded) await until("the end prompt", () => screen(fresh, pane)?.includes("end>"));
    await own.command(["send-keys", "-t", pane, "-l", "typed"]);
    const theirs = (await own.tmux(["capture-pane", "-p", "-t", pane])).stdout.trimEnd();
    const [x, y] = (await own.tmux(["display-message", "-p", "-t", pane, "#{cursor_x} #{cursor_y}"])).stdout.trim().split(" ").map(Number);
    for (const fresh of seeded) {
      await until("the typed echo", () => screen(fresh, pane)?.includes("end> typed"));
      const f = fresh.vt(pane)!.fullFrame();
      expect(
        f.lines
          .map((_, r) => row(f, r))
          .join("\n")
          .trimEnd(),
      ).toBe(theirs);
      expect(f.cursor).toMatchObject({ x, y });
      await fresh.detach();
    }
    await own.tmux(["kill-window", "-t", pane]);
  });

  test("arguments with quotes, $ and backslashes reach tmux as they are", async () => {
    const r = await own.command(["display-message", "-p", `a "b" $HOME \\ ; c`]);
    expect(r).toEqual({ ok: true, lines: [`a "b" $HOME \\ ; c`] });
    expect((await own.command(["no-such-command"])).ok).toBe(false);
  });
});
