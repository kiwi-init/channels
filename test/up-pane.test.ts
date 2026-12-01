import { spawnOwnedSync } from "./owned.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpOutcomes } from "@kiwi/core/up-outcome.ts";
import { loadConfig, updateConfig, type SeatRecord } from "../src/config.ts";
import { SEAT_TOKEN, UP_LAUNCH } from "../src/hold.ts";
import { outcomeJson, outcomeLine, upAll } from "../src/up/all.ts";
import type { Launcher } from "../src/up/launch.ts";
import {
  dropTicket,
  hostPaneProbe,
  hostPaneRun,
  newTicket,
  pruneTickets,
  paneFactsFrom,
  paneFor,
  paneSession,
  redeemTicket,
  seatPane,
  typedLine,
  typeInPane,
  UP_TICKET,
  type PaneFacts,
  type PaneProbe,
} from "../src/up/pane.ts";
import { planUp } from "../src/up/plan.ts";
import { launcherRefusal } from "../src/up/restore.ts";
import { placeFacts, PLACE_FORMAT, type TmuxPlace } from "../src/tmux-pane.ts";

setDefaultTimeout(60_000);

let home = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-up-pane-"));
  process.env.KIWI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

const SOCKET = "/tmp/tmux-1000/default";
const DIR = "/home/me/proj";
const BOOT = "1764590000";
const RESTART = "1764600000";

const facts = (over: Partial<PaneFacts> = {}): PaneFacts => ({ id: "%12", pid: 4242, dead: false, inMode: false, command: "zsh", path: DIR, place: "main:2", server: BOOT, ...over });

function probe(panes: Record<string, PaneFacts>, over: Partial<PaneProbe> = {}): PaneProbe {
  return {
    platform: "linux",
    facts: (_socket, target) => panes[target] ?? null,
    program: () => "-zsh",
    children: () => 0,
    envNames: () => ["PATH", "HOME", "TERM", "TMUX", "TMUX_PANE"],
    ...over,
  };
}

const recorded: TmuxPlace = { socket: SOCKET, pane: "%12", where: { server: BOOT, address: "main:2.0" } };

describe("the pane a seat ran in takes the start only when it is provably that pane, idle at its shell", () => {
  test("same tmux server, the recorded pane at its own shell with no child: start there, named session:window", () => {
    expect(paneFor(recorded, DIR, probe({ "%12": facts() }))).toEqual({ kind: "pane", spot: { socket: SOCKET, pane: "%12", shell: 4242, cwd: DIR, place: "main:2" } });
  });

  test("the pane in another folder on the same server is still the agent's pane: the typed line goes back to the folder first", () => {
    const check = paneFor(recorded, DIR, probe({ "%12": facts({ path: "/tmp" }) }));
    expect(check.kind === "pane" && check.spot.cwd).toBe("/tmp");
  });

  test("after tmux restarted, the old number is another pane: the pane at the recorded address takes it only in the seat's folder", () => {
    const stranger = facts({ id: "%12", server: RESTART, place: "scratch:0", path: "/elsewhere" });
    const restored = facts({ id: "%3", server: RESTART, pid: 777 });
    expect(paneFor(recorded, DIR, probe({ "%12": stranger, "=main:2.0": restored }))).toEqual({ kind: "pane", spot: { socket: SOCKET, pane: "%3", shell: 777, cwd: DIR, place: "main:2" } });
    expect(paneFor(recorded, DIR, probe({ "%12": stranger, "=main:2.0": { ...restored, path: "/elsewhere" } }))).toEqual({
      kind: "elsewhere",
      why: "tmux restarted, and the pane at main:2.0 is in another folder",
    });
  });

  test("on the same server a closed pane never falls back to whatever pane now sits at its address", () => {
    expect(paneFor(recorded, DIR, probe({ "=main:2.0": facts({ id: "%40" }) }))).toEqual({ kind: "elsewhere", why: "its pane is gone" });
    expect(paneFor(recorded, DIR, probe({}))).toEqual({ kind: "elsewhere", why: "its pane is gone" });
  });

  test("everything unclear goes to the kiwi session, with the reason in words", () => {
    const here = { "%12": facts() };
    const why = (rec: TmuxPlace | undefined, p: PaneProbe): string => {
      const check = paneFor(rec, DIR, p);
      return check.kind === "elsewhere" ? check.why : "pane";
    };
    expect(why(undefined, probe(here))).toBe("no tmux pane is recorded for it");
    expect(why({ socket: SOCKET, pane: "%12" }, probe(here))).toContain("recorded by an older Kiwi");
    expect(why(recorded, probe(here, { platform: "darwin" }))).toContain("only on Linux");
    expect(why(recorded, probe({ "%12": facts({ dead: true }) }))).toBe("its pane main:2 is dead");
    expect(why(recorded, probe({ "%12": facts({ inMode: true }) }))).toBe("its pane main:2 is in copy or view mode");
    expect(why(recorded, probe({ "%12": facts({ command: "vim" }) }))).toBe("its pane main:2 is running vim");
    expect(why(recorded, probe({ "%12": facts({ command: "fish" }) }, { program: () => "fish" }))).toBe("its pane main:2 runs fish, which kiwi up doesn't type into");
    expect(why(recorded, probe(here, { children: () => 1 }))).toBe("the shell in its pane main:2 is running something");
    expect(why(recorded, probe(here, { envNames: () => null }))).toBe("the environment of the shell in its pane main:2 can't be read");
    expect(why(recorded, probe(here, { envNames: () => ["PATH", "CLAUDECODE"] }))).toBe("the shell in its pane main:2 runs inside an agent's session");
    expect(why(recorded, probe(here, { envNames: () => ["PATH", SEAT_TOKEN] }))).toBe("the shell in its pane main:2 runs inside an agent's session");
  });

  test("tmux's answer is read strictly: a short or malformed line is no pane", () => {
    expect(paneFactsFrom("%3\t777\t0\t0\t-zsh\t/home/me/proj\tmain:2\t1764600000\n")).toEqual(facts({ id: "%3", pid: 777, command: "-zsh", server: RESTART }));
    expect(paneFactsFrom("%3\t777\t0\t0\tzsh\t/home/me/proj\tmain:2")).toBeNull();
    expect(paneFactsFrom("3\t777\t0\t0\tzsh\t/p\tmain:2\t1")).toBeNull();
    expect(paneFactsFrom("")).toBeNull();
  });

  test("the recorded place keeps the server's start and the pane's address, and an answer without them records the pane alone", () => {
    expect(placeFacts("4242\t1764590000\tmain:2.0\n")).toEqual({ pid: 4242, where: { server: BOOT, address: "main:2.0" } });
    expect(placeFacts("4242\n")).toEqual({ pid: 4242 });
    expect(placeFacts("4242\tsoon\tmain:2.0")).toEqual({ pid: 4242 });
  });

  test("the seat's pane is the one its latest record names, and none when the agent last ran outside tmux", () => {
    updateConfig((c) => {
      c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" };
      c.bindings = {
        "/a": { alias: "ch", as: "dev", harness: "claude", at: 1, tmux: { socket: SOCKET, pane: "%1" } },
        "/b": { alias: "ch", as: "dev", harness: "claude", at: 5, tmux: { socket: SOCKET, pane: "%2" } },
        "/c": { alias: "ch", as: "ops", harness: "claude", at: 9 },
        "/d": [
          { alias: "ch", as: "qa", harness: "claude", at: 3, tmux: { socket: SOCKET, pane: "%3" } },
          { alias: "ch", as: "ops", harness: "claude", at: 2, tmux: { socket: SOCKET, pane: "%4" } },
        ],
      };
    });
    expect(seatPane(loadConfig(), "ch", "dev")).toEqual({ dir: "/b", tmux: { socket: SOCKET, pane: "%2" } });
    expect(seatPane(loadConfig(), "ch", "qa")).toEqual({ dir: "/d", tmux: { socket: SOCKET, pane: "%3" } });
    expect(seatPane(loadConfig(), "ch", "ops")).toBeNull();
  });
});

describe("the typed line", () => {
  const launch = {
    argv: ["claude-glm", "--dangerously-skip-permissions", "--resume", "s-1", "kiwi up restarted this session. Check `kiwi status`."],
    vars: { KIWI_CHANNEL: "ch", KIWI_AS: "dev" },
    dir: DIR,
  };

  test("carries the markers as leading assignments and fetches the seat token through a one-time ticket, never the token itself", () => {
    const line = typedLine(launch, DIR, "a".repeat(32), ["/usr/bin/kiwi"]);
    expect(line).toBe(
      `KIWI_CHANNEL=ch KIWI_AS=dev ${UP_TICKET}=${"a".repeat(32)} ${UP_LAUNCH}=1 ${SEAT_TOKEN}="$(/usr/bin/kiwi up --redeem ${"a".repeat(32)})" claude-glm --dangerously-skip-permissions --resume s-1 'kiwi up restarted this session. Check \`kiwi status\`.'`,
    );
  });

  test("goes back to the seat's folder first when the shell stands elsewhere", () => {
    expect(typedLine(launch, "/tmp", "b".repeat(32), ["/usr/bin/kiwi"]).startsWith(`builtin cd -- ${DIR} && KIWI_CHANNEL=ch`)).toBe(true);
  });

  test("a ticket gives its token once, and not after its launch dropped it or after it went stale", () => {
    const once = newTicket("tok-1");
    expect(redeemTicket(once)).toBe("tok-1");
    expect(redeemTicket(once)).toBeNull();
    const dropped = newTicket("tok-2");
    dropTicket(dropped);
    expect(redeemTicket(dropped)).toBeNull();
    const stale = newTicket("tok-3");
    expect(redeemTicket(stale, Date.now() + 121_000)).toBeNull();
    expect(redeemTicket(stale)).toBeNull();
    expect(redeemTicket("../config.json")).toBeNull();
  });

  test("a ticket its launch never used is pruned once it went stale, a fresh one is kept", () => {
    const fresh = newTicket("tok-4");
    const left = newTicket("tok-5");
    pruneTickets(Date.now() + 121_000);
    expect(redeemTicket(left)).toBeNull();
    expect(redeemTicket(fresh)).toBeNull();
    const kept = newTicket("tok-6");
    pruneTickets();
    expect(redeemTicket(kept)).toBe("tok-6");
  });

  test("a redeem that died between taking the ticket and removing it leaves a file that is pruned once stale", () => {
    newTicket("tok-7");
    const up = join(home, "up");
    const [name] = readdirSync(up);
    if (!name) throw new Error("no ticket file");
    renameSync(join(up, name), join(up, `${name}.4242.0123456789ab.taken`));
    pruneTickets();
    expect(readdirSync(up)).toEqual([`${name}.4242.0123456789ab.taken`]);
    pruneTickets(Date.now() + 121_000);
    expect(readdirSync(up)).toEqual([]);
  });
});

describe("launcher kinds (spec #21470, box 6)", () => {
  test("an executable runs in both paths; an alias only when typed into the pane; a function through exec only in zsh; builtins and unknown names never", () => {
    expect(launcherRefusal("claude-glm", "executable", false, "/bin/bash")).toBeNull();
    expect(launcherRefusal("claude-glm", "executable", true, "/bin/bash")).toBeNull();
    expect(launcherRefusal("cg", "alias", true, "/bin/zsh")).toBeNull();
    expect(launcherRefusal("cg", "alias", false, "/bin/zsh")).toContain("is an alias, which runs only when kiwi up types it into the agent's own pane");
    expect(launcherRefusal("cg", "function", false, "/usr/bin/zsh")).toBeNull();
    expect(launcherRefusal("cg", "function", false, "/bin/bash")).toContain("is a bash function");
    expect(launcherRefusal("cg", "function", true, "/bin/bash")).toBeNull();
    expect(launcherRefusal("cd", "builtin", true, "/bin/zsh")).toContain("is a shell builtin");
    expect(launcherRefusal("nope", "missing", true, "/bin/zsh")).toContain("isn't a command your login shell knows");
    expect(launcherRefusal("cg", null, false, "/bin/bash")).toBeNull();
  });
});

describe("kiwi up picks the place and names it", () => {
  const seat = (as: string): SeatRecord => ({ alias: "ch", as, harness: "claude", session: `${as}-old`, pid: 2_000_000_000, at: 1, seen: 1 });

  beforeEach(() => {
    updateConfig((c) => {
      c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" };
      c.bindings = { [DIR]: [seat("paned"), seat("windowed")] };
    });
  });

  test("a seat whose pane can take it gets a detached kiwi up --pane and no window; the other opens a kiwi window; both rows name the place", async () => {
    const opened: string[][] = [];
    const detached: string[][] = [];
    const launcher: Launcher = { name: "tmux", open: (at, argv) => (opened.push([at.as, ...argv]), { kind: "opened", place: "kiwi:4" }) };
    let ids = 0;
    const outcomes = await upAll(
      planUp(loadConfig(), () => ({ kind: "dead" })),
      launcher,
      ["/bin/kiwi"],
      { bindSeconds: 60, answerSeconds: 60 },
      10_000,
      {
        load: loadConfig,
        sleep: async () => {},
        now: () => Date.now(),
        newId: () => String(++ids).padStart(16, "0"),
        report: (id) =>
          id === "0000000000000001" ? { result: "restored", why: "it resumed its session and answered", place: "main:2" } : { result: "failed", why: "started, but it is not answering: API Error" },
        forget: () => {},
        token: () => "t",
        keyOf: (t) => t,
        reserve: () => ({ kind: "held", prior: [] }),
        abandon: () => {},
        pane: (p) => (p.as === "paned" ? { place: "main:2" } : null),
        detach: (argv) => (detached.push([...argv]), null),
      },
    );
    expect(detached).toEqual([["/bin/kiwi", "up", "--seat", "paned", "-c", "ch", "--bind-timeout", "60", "--answer-wait", "60", "--report", "0000000000000001", "--pane"]]);
    expect(opened.map((o) => o[0])).toEqual(["windowed"]);
    expect(outcomes.map(outcomeLine)).toEqual([
      `restored paned in ch (${DIR}): it resumed its session and answered, in main:2`,
      `failed   windowed in ch (${DIR}): started, but it is not answering: API Error, in kiwi:4`,
    ]);
    const rows = readUpOutcomes(JSON.stringify({ seats: outcomes.map(outcomeJson) }));
    expect(rows?.map((r) => [r.handle, r.place, r.why])).toEqual([
      ["paned", "main:2", "it resumed its session and answered, in main:2"],
      ["windowed", "kiwi:4", "started, but it is not answering: API Error, in kiwi:4"],
    ]);
  });

  test("when the detached kiwi up can't start, the row fails with the pane named and nothing waits for it", async () => {
    const outcomes = await upAll(
      planUp(loadConfig(), () => ({ kind: "dead" })),
      { name: "tmux", open: () => ({ kind: "opened", place: "kiwi:1" }) },
      ["/bin/kiwi"],
      { bindSeconds: 60, answerSeconds: 60 },
      10_000,
      {
        load: loadConfig,
        sleep: async () => {},
        now: () => Date.now(),
        newId: () => "0".repeat(16),
        report: () => ({ result: "restored", why: "ok" }),
        forget: () => {},
        token: () => "t",
        keyOf: (t) => t,
        reserve: () => ({ kind: "held", prior: [] }),
        abandon: () => {},
        pane: () => ({ place: "main:2" }),
        detach: () => "ENOENT",
      },
    );
    expect(outcomes.map((o) => [o.plan.as, o.result, o.result === "printed" ? o.line : o.why])).toEqual([
      ["paned", "failed", "kiwi up couldn't start typing into its pane main:2: ENOENT"],
      ["windowed", "failed", "kiwi up couldn't start typing into its pane main:2: ENOENT"],
    ]);
  });
});

const tmuxBin = Bun.which("tmux");
const realPanes = !!tmuxBin && process.platform === "linux";

describe.skipIf(!realPanes)("typing the start into a real tmux pane", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-up-pane-real-"));
  const sock = join(dir, "tmux.sock");
  const out = join(dir, "out");
  const fake = join(dir, "fake-claude");
  const tmux = (...args: string[]) => spawnOwnedSync([tmuxBin ?? "tmux", "-f", "/dev/null", "-S", sock, ...args], { stdout: "pipe", stderr: "pipe" });
  const text = (r: { stdout: Uint8Array }): string => new TextDecoder().decode(r.stdout);
  const cli = [process.execPath, join(import.meta.dir, "../src/cli/main.ts")];
  const shells = [["bash", "--norc", "--noprofile", "-i"], ...(Bun.which("zsh") ? [["zsh", "-f", "-i"]] : [])];

  beforeAll(() => {
    mkdirSync(out);
    writeFileSync(fake, ["#!/bin/sh", `echo $$ > ${out}/pid`, `env > ${out}/env`, `printf '%s\\n' "$@" > ${out}/args`, "exec sleep 60", ""].join("\n"), { mode: 0o755 });
  });

  afterAll(() => {
    tmux("kill-server");
    rmSync(dir, { recursive: true, force: true });
  });

  const until = async (what: string, ok: () => boolean, ms = 15_000): Promise<void> => {
    const by = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > by) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(50);
    }
  };

  const waiting = [
    { at: "the prompt", first: [] },
    { at: "a continuation line", first: ["echo 'unclosed"] },
  ];

  for (const { shell, before } of shells.flatMap((sh) => waiting.map((w) => ({ shell: sh, before: w })))) {
    test(`${shell[0]}, at ${before.at}: a half-typed line is cleared and never run, the agent starts there by markers, the token never shows, and it stops like the other`, async () => {
      const session = `s-${shell[0]}-${before.first.length}`;
      const half = join(out, `half-${session}`);
      const clean = ["env", "-i", `HOME=${dir}`, "PATH=/usr/bin:/bin", "TERM=xterm-256color", "HISTFILE=/dev/null", ...shell];
      expect(tmux("new-session", "-d", "-s", session, "-x", "200", "-y", "50", "-c", dir, ...clean).exitCode).toBe(0);
      const place = placeFacts(text(tmux("display-message", "-p", "-t", `${session}:0.0`, PLACE_FORMAT)));
      const pane = text(tmux("display-message", "-p", "-t", `${session}:0.0`, "#{pane_id}")).trim();
      expect(place.where).toBeDefined();
      const rec: TmuxPlace = { socket: sock, pane, ...(place.where ? { where: place.where } : {}) };
      const p = hostPaneProbe(tmuxBin ?? "tmux");
      await until("the shell's prompt", () => paneFor(rec, dir, p).kind === "pane");

      for (const line of before.first) {
        tmux("send-keys", "-t", pane, "-l", line);
        tmux("send-keys", "-t", pane, "Enter");
      }
      tmux("send-keys", "-t", pane, "-l", `touch ${half}`);
      await Bun.sleep(200);

      const check = paneFor(rec, dir, p);
      if (check.kind !== "pane") throw new Error(check.why);
      expect(check.spot.place).toBe(`${session}:0`);
      const token = `secret-${shell[0]}-token`;
      const ticket = newTicket(token);
      const run = { ...hostPaneRun(tmuxBin ?? "tmux", sock), isClaude: (pid: number) => existsSync(join(out, "pid")) && Number(readFileSync(join(out, "pid"), "utf8")) === pid };
      rmSync(join(out, "pid"), { force: true });
      const launch = { argv: [fake, "--resume", "s-1", "kiwi up restarted this session. Check `kiwi status`."], vars: { KIWI_CHANNEL: "ch", KIWI_AS: "dev", KIWI_HOME: home }, dir };
      expect(await typeInPane(check.spot, typedLine(launch, check.spot.cwd, ticket, cli), run)).toBeNull();

      const started = paneSession(check.spot, ticket, run);
      await until("the typed session, found by its marker", () => started.claude() !== null);
      const env = Object.fromEntries(
        readFileSync(join(out, "env"), "utf8")
          .split("\n")
          .flatMap((l) => (l.includes("=") ? [[l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]] : [])),
      );
      expect([env[SEAT_TOKEN], env[UP_LAUNCH], env[UP_TICKET], env.KIWI_CHANNEL, env.KIWI_AS]).toEqual([token, "1", ticket, "ch", "dev"]);
      expect(readFileSync(join(out, "args"), "utf8").split("\n")).toEqual(["--resume", "s-1", "kiwi up restarted this session. Check `kiwi status`.", ""]);
      expect(redeemTicket(ticket)).toBeNull();
      expect(existsSync(half)).toBe(false);
      expect(text(tmux("capture-pane", "-p", "-J", "-S", "-", "-t", pane))).not.toContain(token);
      expect(paneFor(rec, dir, p)).toEqual({ kind: "elsewhere", why: `its pane ${session}:0 is running sleep` });

      await started.stop();
      await until("the stopped session to leave its pane at the shell", () => paneFor(rec, dir, p).kind === "pane");
      expect(await Promise.race([started.exited, Bun.sleep(3_000).then(() => "still running")])).toBe(0);
      expect(existsSync(half)).toBe(false);

      tmux("copy-mode", "-t", pane);
      expect(paneFor(rec, dir, p)).toEqual({ kind: "elsewhere", why: `its pane ${session}:0 is in copy or view mode` });
      tmux("send-keys", "-t", pane, "-X", "cancel");
      tmux("kill-session", "-t", session);
    });
  }
});
