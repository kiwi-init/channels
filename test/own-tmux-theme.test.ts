import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findVtLibrary } from "../src/own-tools.ts";
import { OWN_SESSION, OwnTmux } from "../src/own-tmux/server.ts";
import { loadTheme, readTermTheme, themeFile } from "../src/own-tmux/theme.ts";
import { ownTmuxBin } from "./own-tmux-bin.ts";

setDefaultTimeout(30_000);

const tmux = ownTmuxBin();
const lib = findVtLibrary();
const DARK = { fg: "#ececef", bg: "#111113", cursor: "#ececef" };
const LIGHT = { fg: "#18181b", bg: "#ffffff", cursor: "#18181b" };

async function until<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + 8_000;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

describe("a theme from the app", () => {
  test("is three #rrggbb colours, the cursor taking the ink when it's missing", () => {
    expect(readTermTheme({ fg: "#ECECEF", bg: "#111113" })).toEqual({ fg: "#ececef", bg: "#111113", cursor: "#ececef" });
    expect(readTermTheme({ fg: "#ececef", bg: "white" })).toBeNull();
    expect(readTermTheme({ fg: "#ececef", bg: "#111113;kill-server" })).toBeNull();
    expect(readTermTheme(null)).toBeNull();
  });
});

const ASK = `
import os, sys, termios, tty, select, time
fd = sys.stdin.fileno()
tty.setraw(fd)
def ask(q):
    os.write(1, q)
    out = b""
    end = time.time() + 1.5
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            out += os.read(fd, 1024)
            if out.endswith(b"\\x1b\\\\") or out.endswith(b"n"): break
    return out
open(sys.argv[1], "w").write(repr([ask(b"\\x1b]10;?\\x1b\\\\"), ask(b"\\x1b]11;?\\x1b\\\\"), ask(b"\\x1b]12;?\\x1b\\\\"), ask(b"\\x1b[?996n")]))
time.sleep(30)
`;

const WATCH = `
import os, sys, tty, select, time
fd = sys.stdin.fileno()
tty.setraw(fd)
os.write(1, b"\\x1b[?2031h")
out = b""
end = time.time() + 30
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        out += os.read(fd, 1024)
        open(sys.argv[1], "w").write(repr(out))
`;

describe.skipIf(!tmux || !lib || !Bun.which("python3"))("programs in Channels' tmux hear the app's theme", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-th-"));
  writeFileSync(join(home, "ask.py"), ASK);
  writeFileSync(join(home, "watch.py"), WATCH);
  let own = new OwnTmux(home, tmux!);
  const run = async (script: string, out: string): Promise<string> => {
    const r = await own.tmux(["new-window", "-d", "-t", `=${OWN_SESSION}:`, "-P", "-F", "#{pane_id}", "python3", join(home, script), join(home, out)]);
    return r.stdout.trim();
  };
  const said = (out: string): string | null => (existsSync(join(home, out)) ? readFileSync(join(home, out), "utf8") : null);

  beforeAll(async () => {
    await own.ensure();
  });
  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("before the app says, tmux answers black and dark (its control client has no colours); after, the theme's colours and scheme", async () => {
    await run("ask.py", "none.txt");
    const before = await until("the first answers", () => said("none.txt"));
    expect(before).toContain("]11;rgb:0000/0000/0000");
    expect(before).toContain("[?997;1n");
    expect(await own.setTheme(LIGHT)).toBe(true);
    await run("ask.py", "light.txt");
    const light = await until("the light answers", () => said("light.txt"));
    expect(light).toContain("]10;rgb:1818/1818/1b1b");
    expect(light).toContain("]11;rgb:ffff/ffff/ffff");
    expect(light).toContain("]12;rgb:1818/1818/1b1b");
    expect(light).toContain("[?997;2n");
  });

  test("a switch reaches a program that asked for theme reports, as dark", async () => {
    await run("watch.py", "switch.txt");
    await Bun.sleep(400);
    await own.setTheme(DARK);
    expect(await until("the dark report", () => said("switch.txt")?.includes("[?997;1n") && said("switch.txt"))).toContain("[?997;1n");
  });

  test("a Vt draws its default cells in the theme, so frames carry what the panel shows", async () => {
    const pane = await run("watch.py", "vt.txt");
    const vt = await until("the pane's Vt", () => own.vt(pane));
    const f = vt.fullFrame();
    expect([f.fg, f.bg]).toEqual([0xececef, 0x111113]);
  });

  test("the theme is kept, so a new daemon gives it to tmux again", async () => {
    expect(loadTheme(join(home, "tmux"))).toEqual(DARK);
    expect(existsSync(themeFile(join(home, "tmux")))).toBe(true);
    await own.tmux(["set-option", "-gu", "window-style"]);
    await own.detach();
    own = new OwnTmux(home, tmux!);
    expect(await own.resume()).toBe(true);
    expect((await own.tmux(["show-options", "-gv", "window-style"])).stdout.trim()).toBe("fg=#ececef,bg=#111113");
  });
});
