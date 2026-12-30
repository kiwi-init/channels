import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { spawnOwnedSync } from "./owned.ts";
import { briefText, nudge } from "../src/headless/brief.ts";
import { agentEnv, backoff, kiwiShim, renudgeDelay } from "../src/headless/runner.ts";
import { oneCase } from "../src/headless/process.ts";
import { howMessagesReachYou, listenMode } from "../src/hooks/reach.ts";

setDefaultTimeout(60_000);

const ids: Record<string, Identity> = {};
let seq = 0;
async function ev(from: string, e: Event): Promise<Message> {
  seq++;
  const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "event" as const, body: "", ts: seq, ev: e });
  return { ...p, seq, rts: seq, sigOk: await verify(p) };
}

let roster: Roster;
beforeAll(async () => {
  for (const n of ["jon", "ana"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "ana", pk: ids.ana!.pk, owner: false, at: 1, active: true, kind: "agent" },
  ];
});

describe("a headless agent is told what's new as its next message", () => {
  test("unread messages make one nudge, and the same unread count doesn't repeat it", () => {
    const state = fold([], roster);
    const first = nudge({ state, forMe: 2 }, "ana", null);
    expect(first.text).toContain("2 messages wait for you");
    expect(first.text).toContain("kiwi listen --now --for-me");
    expect(nudge({ state, forMe: 2 }, "ana", first.key).text).toBeNull();
    expect(nudge({ state, forMe: 3 }, "ana", first.key).text).toContain("3 messages wait");
    expect(nudge({ state, forMe: 0 }, "ana", first.key)).toEqual({ key: null, text: null });
    const one = nudge({ state, forMe: 1, latest: 6 }, "ana", null);
    expect(nudge({ state, forMe: 1, latest: 8 }, "ana", one.key).text).toContain("A message waits");
  });

  test("a task that's theirs names how to start and finish it", async () => {
    const add = await ev("jon", { op: "task.add", title: "Fix the login", owner: "ana" });
    const state = fold([add], roster);
    const n = nudge({ state, forMe: 0 }, "ana", null);
    expect(n.text).toContain(`T${add.seq} “Fix the login” is yours`);
    expect(n.text).toContain(`kiwi task done T${add.seq}`);
    expect(nudge({ state, forMe: 0 }, "ana", n.key).text).toBeNull();
  });

  test("the brief says the session stays open, and the coordinator learns to spawn agents", () => {
    const state = fold([], roster);
    const plain = briefText(state, "ana", "app", null);
    expect(plain).toContain(`You're ana in the Kiwi Channels project "app"`);
    expect(plain).toContain("This session stays open");
    expect(plain).not.toContain("kiwi spawn");
    const lead = briefText({ ...state, lead: "ana" } as typeof state, "ana", "app", "First thing.");
    expect(lead).toContain("You're the project's orchestrator");
    expect(lead).toContain("kiwi spawn --role coder");
    expect(lead).toContain("never ask a person to approve them");
    expect(lead.endsWith("First thing.")).toBe(true);
  });
});

describe("the runner's process plumbing", () => {
  test("the agent's env drops other sessions' markers and carries the seat", () => {
    const env = agentEnv({ CLAUDECODE: "1", CODEX_THREAD_ID: "x", HOME: "/h", KIWI_HOME: "/k" }, { alias: "app", me: "ana", token: "tok", path: "/usr/bin" }, "/k/bin");
    expect(env).toEqual({ HOME: "/h", KIWI_HOME: "/k", PATH: "/k/bin:/usr/bin", KIWI_CHANNEL: "app", KIWI_AS: "ana", KIWI_SEAT_TOKEN: "tok", KIWI_HEADLESS: "1" });
  });

  test("an agent under kiwi run is told its messages come as its next turn, not to keep a listener", () => {
    const was = { headless: process.env.KIWI_HEADLESS, token: process.env.KIWI_SEAT_TOKEN };
    try {
      Object.assign(process.env, agentEnv({}, { alias: "app", me: "ana", token: "tok", path: "/usr/bin" }, "/k/bin"));
      expect(howMessagesReachYou("kiwi", true, { harness: "agy" })).toContain("headless under kiwi run");
      expect(listenMode(true, { harness: "agy" })).toBe("read");
    } finally {
      for (const [k, v] of [
        ["KIWI_HEADLESS", was.headless],
        ["KIWI_SEAT_TOKEN", was.token],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("an agent started from inside another tool's session leaves that session's variables behind", () => {
    const host = {
      REX_SERVER: "unix:///rex.sock",
      REX_BLOCK: "block:1",
      CLAUDE_CODE_BRIDGE_CHILD_HELD_TO_AUTO: "1",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_CHILD_NOTES_DIR: "/notes",
      CLAUDE_CODE_MESSAGING_SOCKET: "/sock",
      CLAUDE_CODE_SESSION_ATTENDED: "1",
      CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: "1",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "oat",
      CLAUDE_CODE_SESSION_ACCESS_TOKEN: "sat",
      ANTHROPIC_API_KEY: "sk",
      HOME: "/h",
    };
    const env = agentEnv(host, { alias: "app", me: "ana", token: "tok", path: "/usr/bin" }, "/k/bin");
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "HOME",
      "KIWI_AS",
      "KIWI_CHANNEL",
      "KIWI_HEADLESS",
      "KIWI_SEAT_TOKEN",
      "PATH",
    ]);
  });

  test("restarts back off, capped", () => {
    expect([0, 1, 2, 3, 20].map(backoff)).toEqual([5_000, 5_000, 10_000, 20_000, 300_000]);
  });

  test("a kiwi shim puts this kiwi on the agent's PATH, and falls back to the installed kiwi once this one is gone", () => {
    const dir = kiwiShim(join(mkdtempSync(join(tmpdir(), "kiwi-shim-")), "agents", "bin"), ["/opt/bun", "/src/main.ts"], "/home/me/.kiwi/bin/kiwi");
    expect(readFileSync(join(dir, "kiwi"), "utf8")).toBe('#!/bin/sh\nif [ -x /opt/bun ]; then exec /opt/bun /src/main.ts "$@"; fi\nexec /home/me/.kiwi/bin/kiwi "$@"\n');
    expect(statSync(join(dir, "kiwi")).mode & 0o111).toBeTruthy();
  });

  test("on Windows a kiwi.cmd sits beside the sh shim, for cmd.exe and PowerShell", () => {
    const dir = kiwiShim(join(mkdtempSync(join(tmpdir(), "kiwi-shim-")), "agents", "bin"), ["C:\\Program Files\\kiwi\\kiwi.exe"], "C:\\Users\\me\\.kiwi\\bin\\kiwi.exe", "win32");
    expect(readFileSync(join(dir, "kiwi.cmd"), "utf8")).toBe(
      '@echo off\r\nif not exist "C:\\Program Files\\kiwi\\kiwi.exe" goto installed\r\n"C:\\Program Files\\kiwi\\kiwi.exe" %*\r\nexit /b %errorlevel%\r\n:installed\r\n"C:\\Users\\me\\.kiwi\\bin\\kiwi.exe" %*\r\n',
    );
    expect(readFileSync(join(dir, "kiwi"), "utf8")).toStartWith("#!/bin/sh\n");
  });

  test("on Windows a harness gets one PATH: the agent's, not the inherited Path beside it", () => {
    expect(oneCase({ Path: "C:\\old", HOME: "h", PATH: "C:\\shim;C:\\old" }, "win32")).toEqual({ HOME: "h", PATH: "C:\\shim;C:\\old" });
    expect(oneCase({ Path: "a", PATH: "b" }, "linux")).toEqual({ Path: "a", PATH: "b" });
  });

  test("the shim never takes the installed kiwi's place", () => {
    const root = mkdtempSync(join(tmpdir(), "kiwi-shim-"));
    expect(() => kiwiShim(join(root, "bin"), ["/x/kiwi-2026.12.10-rc.1"], join(root, "bin", "kiwi"))).toThrow("installed kiwi");
  });

  test("an agent whose kiwi binary was removed by an update still reaches kiwi", () => {
    const root = mkdtempSync(join(tmpdir(), "kiwi-shim-"));
    const installed = join(root, "installed-kiwi");
    writeFileSync(installed, '#!/bin/sh\necho installed "$@"\n', { mode: 0o755 });
    const dir = kiwiShim(join(root, "agents", "bin"), [join(root, "gone", "kiwi-2026.12.10-rc.1")], installed);
    expect(spawnOwnedSync([join(dir, "kiwi"), "--version"]).stdout.toString()).toBe("installed --version\n");
  });
});

describe("a turn that left work unread is nudged again, backing off", () => {
  test("30s, then doubling up to 10 minutes", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => renudgeDelay(n))).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
    expect(renudgeDelay(2, 1_000)).toBe(4_000);
  });
});
