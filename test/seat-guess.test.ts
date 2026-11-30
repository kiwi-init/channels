import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { created, joinSeats, youAre } from "./join-seats-setup.ts";

setDefaultTimeout(90_000);

const { scratch, run, ok, join_, spawn } = joinSeats();

type Seat = { alias: string; as: string; session?: string; at?: number; seen?: number };

const codex = (thread: string) => ({ CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", CODEX_THREAD_ID: thread });

function seatsIn(home: string): Seat[] {
  const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { bindings?: Record<string, Seat | Seat[]> };
  return Object.values(cfg.bindings ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
}

function goneQuiet(home: string, as: string): void {
  const path = join(home, "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8")) as { bindings: Record<string, Seat | Seat[]> };
  const old = Date.now() - 13 * 3600_000;
  for (const [dir, v] of Object.entries(cfg.bindings)) {
    const quiet = (b: Seat) => (b.as === as ? { ...b, at: old, seen: old } : b);
    cfg.bindings[dir] = Array.isArray(v) ? v.map(quiet) : quiet(v);
  }
  writeFileSync(path, JSON.stringify(cfg, null, 2));
}

function cursorFiles(home: string): Record<string, string> {
  const root = join(home, "cursors");
  if (!existsSync(root)) return {};
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [[join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), "utf8")]] : [])),
  );
}

const prompt = (home: string, thread: string) =>
  run(home, ["--harness", "codex", "hook", "prompt"], codex(thread), home, JSON.stringify({ session_id: thread, cwd: home, hook_event_name: "UserPromptSubmit" }));

describe("a fresh session never becomes another agent on a guess (#20477)", () => {
  test("a stranger's hook hears of the stale seat once and takes none of its work; the same session gets it; claiming on purpose works", async () => {
    const owner = scratch("guess-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("guess");
    const lemur = youAre((await join_(owner, h, code, codex("old-thread"))).out);
    try {
      goneQuiet(h, lemur);
      await ok(owner, ["send", "--to", lemur, "work waiting for lemur"]);
      const seatsBefore = seatsIn(h);
      const cursorsBefore = cursorFiles(h);

      const stranger = await prompt(h, "new-thread");
      expect(stranger.code).toBe(0);
      expect(stranger.out).not.toContain("work waiting for lemur");
      expect(stranger.out).toContain(`has a seat as ${lemur} in alpha that no session holds now`);
      expect(stranger.out).toContain(`join ${code} --as ${lemur}`);
      expect(seatsIn(h)).toEqual(seatsBefore);
      expect(cursorFiles(h)).toEqual(cursorsBefore);
      const unnamed = await run(h, ["--harness", "codex", "hook", "prompt"], codex(""), h, JSON.stringify({ cwd: h, hook_event_name: "UserPromptSubmit" }));
      expect(unnamed.code).toBe(0);
      expect(unnamed.out).not.toContain("work waiting for lemur");
      expect(seatsIn(h)).toEqual(seatsBefore);
      expect(cursorFiles(h)).toEqual(cursorsBefore);
      const again = await prompt(h, "new-thread");
      expect(again.out).not.toContain(`has a seat as ${lemur}`);
      expect(seatsIn(h)).toEqual(seatsBefore);

      const resumed = await prompt(h, "old-thread");
      expect(resumed.out).toContain("work waiting for lemur");

      goneQuiet(h, lemur);
      await ok(owner, ["send", "--to", lemur, "second job for lemur"]);
      expect((await prompt(h, "third-thread")).out).not.toContain("second job for lemur");
      const claimed = await run(h, ["join", code, "--as", lemur, "--timeout", "10s"], codex("third-thread"));
      expect(claimed.code).toBe(0);
      expect(claimed.out).toContain("resumed");
      expect(seatsIn(h).find((b) => b.as === lemur)?.session).toBe("third-thread");
      expect((await prompt(h, "third-thread")).out).toContain("second job for lemur");
    } finally {
      await stopDaemon(daemonSock(h));
    }
  });

  test("a session already an agent of another channel in the folder joins a second one only with --also", async () => {
    const ownerA = scratch("also-own-a");
    const ownerB = scratch("also-own-b");
    const codeA = created(await ok(ownerA, ["create", "alpha", "--as", "boss"]));
    const codeB = created(await ok(ownerB, ["create", "beta", "--as", "boss"]));
    const h = scratch("also");
    const heron = youAre((await join_(ownerB, h, codeB, codex("one-thread"))).out);
    try {
      const before = readFileSync(join(h, "config.json"), "utf8");
      const refused = await run(h, ["join", codeA, "--timeout", "5s"], codex("one-thread"));
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain(`not joined: this session is already ${heron} in beta`);
      expect(refused.err).toContain(`kiwi join ${codeA} --also`);
      expect(readFileSync(join(h, "config.json"), "utf8")).toBe(before);
      expect(await ok(ownerA, ["--as", "human", "requests"])).not.toMatch(/\d{3}-\d{3}/);

      const second = youAre((await join_(ownerA, h, codeA, codex("one-thread"), h, ["--also"])).out);
      expect(
        seatsIn(h)
          .map((b) => `${b.alias}/${b.as}:${b.session}`)
          .sort(),
      ).toEqual([`alpha/${second}:one-thread`, `beta/${heron}:one-thread`].sort());
      expect(await ok(h, ["seat", "shared"], codex("one-thread"))).toContain(`runs in one session with @${heron} in "beta"`);
      const rejoined = await run(h, ["join", codeA, "--timeout", "10s"], codex("one-thread"));
      expect(rejoined.code).toBe(0);
      expect(rejoined.out).toContain("resumed");
      expect(youAre(rejoined.out)).toBe(second);
    } finally {
      await stopDaemon(daemonSock(h));
    }
  });
});

describe("a join resumes a seat only when it is that agent's (#20527)", () => {
  test("a free seat of the same harness and model gets a new request from a new session; --as or the same session resumes it", async () => {
    const owner = scratch("resume-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("resume");
    const lemur = youAre((await join_(owner, h, code, codex("old-thread"))).out);
    try {
      goneQuiet(h, lemur);
      const seatsBefore = seatsIn(h);
      const fresh = await run(h, ["join", code, "--timeout", "2s"], codex("new-thread"));
      expect(fresh.code).toBe(3);
      const asked = /asked to join as (\S+)\./.exec(fresh.out)?.[1];
      expect(asked).toBeDefined();
      expect(asked).not.toBe(lemur);
      expect(fresh.out).not.toContain("resumed");
      expect(seatsIn(h)).toEqual(seatsBefore);
      expect(await ok(owner, ["--as", "human", "requests"])).toContain(` ${asked} `);

      const same = await run(h, ["join", code, "--timeout", "10s"], codex("old-thread"));
      expect(same.code).toBe(0);
      expect(same.out).toContain("resumed");
      expect(youAre(same.out)).toBe(lemur);

      goneQuiet(h, lemur);
      const named = await run(h, ["join", code, "--as", lemur, "--timeout", "10s"], codex("third-thread"));
      expect(named.code).toBe(0);
      expect(named.out).toContain("resumed");
      expect(seatsIn(h).find((b) => b.as === lemur)?.session).toBe("third-thread");
    } finally {
      await stopDaemon(daemonSock(h));
    }
  });

  test("with no session id, a retry from the same shell reuses its request, and two shells make two", async () => {
    const owner = scratch("shell-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("shell");
    const bare = { CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", CODEX_THREAD_ID: "" };
    const asking = async (via: string[] = []) => {
      const p = spawn(h, ["join", code, "--timeout", "2s"], bare, h, undefined, via);
      const out = await new Response(p.stdout).text();
      expect(await p.exited).toBe(3);
      return /asked to join as (\S+)\./.exec(out)![1]!;
    };
    const shell = ["sh", "-c", '"$@"; exit $?', "sh"];
    const first = await asking();
    expect(await asking()).toBe(first);
    const other = await asking(shell);
    const third = await asking(shell);
    expect(new Set([first, other, third]).size).toBe(3);
    const listed = await ok(owner, ["--as", "human", "requests"]);
    expect(listed.match(/^\S+\s+[a-z]+-[a-z]+ /gm)?.length).toBe(3);
  });
});

describe("a join that can't prove a seat asks for a new one and keeps the old one (#20527)", () => {
  test("a harness with no session: the second join is admitted as a new seat, and both seats stay bound", async () => {
    const owner = scratch("gem-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("gem");
    const gemini = { CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", CODEX_THREAD_ID: "", GEMINI_CLI: "1" };
    try {
      const first = youAre((await join_(owner, h, code, gemini)).out);
      const again = await join_(owner, h, code, gemini);
      const second = youAre(again.out);
      expect(second).not.toBe(first);
      expect(again.out).not.toContain("resumed");
      expect(again.err).toContain(`not resuming ${first}'s seat in alpha`);
      expect(
        seatsIn(h)
          .map((b) => b.as)
          .sort(),
      ).toEqual([first, second].sort());
    } finally {
      await stopDaemon(daemonSock(h));
    }
  });

  test("a bare shell with a seat already in the folder asks for a new seat instead of stopping, and leaves that seat alone", async () => {
    const owner = scratch("bare-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("bare");
    const bare = { CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", CODEX_THREAD_ID: "" };
    try {
      const first = youAre((await join_(owner, h, code, bare)).out);
      const before = seatsIn(h);
      const again = await run(h, ["join", code, "--timeout", "2s"], bare);
      expect(again.code).toBe(3);
      const asked = /asked to join as (\S+)\./.exec(again.out)?.[1];
      expect(asked).toBeDefined();
      expect(asked).not.toBe(first);
      expect(again.err).toContain(`kiwi join ${code} --as ${first}`);
      expect(seatsIn(h)).toEqual(before);
    } finally {
      await stopDaemon(daemonSock(h));
    }
  });
});

describe("the retry a pending join asks for finds the same request (#20527)", () => {
  test("a process whose start can't be read is told to add --as, and doing so waits on the same request; an ordinary join is told to repeat itself", async () => {
    const owner = scratch("retry-own");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"]));
    const h = scratch("retry");
    const unknownStart = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: String(2 ** 22 + 4343), CODEX_THREAD_ID: "" };
    const first = await run(h, ["join", code, "--timeout", "2s"], unknownStart);
    expect(first.code).toBe(3);
    const name = /asked to join as (\S+)\./.exec(first.out)![1]!;
    const told = `run the same command again with --as ${name} added`;
    expect(first.out).toContain(`If your shell stops it first, ${told} (same request;`);
    expect(first.err).toContain(`This isn't an error: ${told} to keep waiting`);
    expect(first.out + first.err).not.toContain("run exactly the same command again");
    const retried = await run(h, ["join", code, "--as", name, "--timeout", "2s"], unknownStart);
    expect(retried.code).toBe(3);
    expect(retried.out).toContain(`asked to join as ${name}.`);
    expect((await ok(owner, ["--as", "human", "requests"])).match(/^\S+\s+[a-z]+-[a-z]+ /gm)?.length).toBe(1);

    const plain = scratch("retry-plain");
    const bare = { CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", CODEX_THREAD_ID: "" };
    const ordinary = await run(plain, ["join", code, "--timeout", "2s"], bare);
    expect(ordinary.code).toBe(3);
    expect(ordinary.out).toContain("If your shell stops it first, run exactly the same command again (same request;");
    expect(ordinary.err).toContain("This isn't an error: run exactly the same command again to keep waiting");
  });
});
