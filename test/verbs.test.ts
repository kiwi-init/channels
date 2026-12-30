// The agent CLI in about ten verbs: listen, send, show, status, note (plus join, log, task, leave, help).
// The older names stay as aliases, so agents and hooks already running keep working.
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { messageLink } from "@kiwi/core/message-link.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-verbs-relay-"));
const made: string[] = [dataDir];
let server: ReturnType<typeof startRelay> | undefined;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  server?.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-verbs-${tag}-`));
  made.push(d);
  return d;
};

function spawn(home: string, args: string[], stdin: "ignore" | Blob = "ignore", cmd = kiwiCmd(args)) {
  return spawnOwned(cmd, {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1" },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function run(home: string, ...args: string[]) {
  const p = spawn(home, args);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function piped(home: string, input: string, ...args: string[]) {
  const p = spawn(home, args, new Blob([input]));
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function ok(home: string, ...args: string[]): Promise<string> {
  const r = await run(home, ...args);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

async function until(pred: () => boolean | Promise<boolean>, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(50);
  }
}

const seqOf = (out: string) => /#(\d+)/.exec(out)![1]!;

function taskNo(out: string): string {
  const m = /T(\d+)/.exec(out);
  expect(m).not.toBeNull();
  return m?.[1] ?? "";
}

describe("ten verbs", () => {
  const owner = scratch("owner");
  const agent = scratch("agent");
  let code = "";

  beforeAll(async () => {
    code = /join code: (\S+)/.exec(await ok(owner, "create", "verbs", "--as", "lead", "--open"))![1]!;
    const p = spawn(agent, ["join", code, "--as", "dev"]);
    let listed = "";
    await until(async () => {
      listed = await ok(owner, "--as", "human", "requests");
      return /\d{3}-\d{3}/.test(listed);
    }, "request");
    await ok(owner, "--as", "human", "approve", /(\d{3}-\d{3})/.exec(listed)![1]!, "--yes");
    expect(await p.exited).toBe(0);
    await ok(agent, "listen", "--now");
  });

  test("kiwi lock status lists the leases, and lock release is refused with how to let one go: neither takes a lease by that name", async () => {
    expect(await ok(agent, "lock", "status")).toContain("no leases");
    expect(await ok(agent, "lock", "build", "--note", "the tests")).toContain("build: you");
    for (const word of ["status", "list", "ls"]) expect(await ok(agent, "lock", word)).toMatch(/^build: you, .*: the tests\n$/);
    const release = await run(agent, "lock", "release", "build");
    if (process.env["KIWI_PARITY_BIN"]) {
      // The Rust CLI's verb tree spells unlock as `lock release` (it tells `kiwi unlock` users so):
      // there it lets the lease go, and still takes none named "release".
      expect([release.code, release.out]).toEqual([0, "let go of build\n"]);
      expect(await ok(agent, "lock")).not.toMatch(/^(status|release|list):/m);
      return;
    }
    expect(release.code).toBe(1);
    expect(release.err).toContain('kiwi lock release takes no lease named "release": let one go with kiwi unlock build');
    expect(await ok(agent, "lock")).not.toMatch(/^(status|release|list):/m);
    expect(await ok(agent, "unlock", "build")).toBe("let go of build\n");
  });

  test("kiwi lock exits 3 while you're only in line, --wait blocks until the lease is yours, and a --wait that runs out leaves the line with exit 2", async () => {
    expect(await ok(owner, "lock", "heavy", "--note", "a build")).toContain("heavy: you");
    const queued = await run(agent, "lock", "heavy");
    expect(queued.code).toBe(3);
    expect(queued.out).toContain("heavy: lead");
    expect(queued.err).toContain("you're next for heavy, not holding it: you'll be told when it's yours (kiwi lock heavy --wait 30m waits for it)");
    const waiting = spawn(agent, ["lock", "heavy", "--wait", "30s"]);
    await Bun.sleep(1_000);
    await ok(owner, "unlock", "heavy");
    expect(await waiting.exited).toBe(0);
    expect(await new Response(waiting.stdout).text()).toMatch(/heavy: you, /);
    await ok(agent, "unlock", "heavy");
    await ok(owner, "lock", "heavy");
    const late = await run(agent, "lock", "heavy", "--wait", "3s");
    expect(late.code).toBe(2);
    expect(late.err).toContain("heavy wasn't yours within 3s: you left the line");
    expect(await ok(owner, "lock")).not.toContain("next: dev");
    await ok(owner, "unlock", "heavy");
  });

  test("help shows the verbs and says the old names are gone", async () => {
    const help = await ok(agent, "help", "all");
    for (const v of ["kiwi join", "kiwi listen", "kiwi send", "kiwi reply", "kiwi show", "kiwi log", "kiwi status", "kiwi task", "kiwi note", "kiwi leave"]) expect(help).toContain(v);
    expect(help).not.toContain("kiwi tail [");
    expect(help).toContain("task cancel T7");
    expect(help).toContain("Older names (tail, read,");
    expect(help).toContain("are gone: each one says what replaced it.");
    expect(help).toMatch(/kiwi log [^\n]*\n[^\n]*\n\s+--json\s+JSON Lines/);
  });

  test("send: a message, in a thread (--re), a question (--ask --wait), to a person (--escalate); reply answers the sender", async () => {
    const asked = await ok(owner, "send", "--to", "all", "what port?");
    // reply N answers its sender.
    expect(await ok(agent, "reply", seqOf(asked), "8080")).toMatch(/^sent #\d+/);
    expect(await ok(owner, "log")).toMatch(new RegExp(`dev → lead.* re #${seqOf(asked)}: 8080`));
    // send --re N goes in its thread, to the same recipients as ever (here: everyone).
    await ok(agent, "send", "--to", "all", "--re", seqOf(asked), "or 9090");
    expect(await ok(owner, "log")).toMatch(new RegExp(`dev → everyone re #${seqOf(asked)}: or 9090`));
    expect(await ok(agent, "send", "--to", "all", "--re", seqOf(asked), "8080 it is")).not.toContain("ran long for #general");
    const long = Array.from({ length: 8 }, (_, i) => `- port note ${i + 1}`).join("\n");
    const told = await ok(agent, "reply", seqOf(asked), long);
    expect(told).toMatch(/^sent #\d+\nThat ran long for #general: .*kiwi send --to T7/);

    // A question that waits for its answer.
    const q = spawn(agent, ["send", "--ask", "--to", "lead", "--wait", "20s", "ship it?"]);
    let qseq = "";
    await until(async () => {
      const m = /#(\d+) dev → lead \[ask\]: ship it\?/.exec(await ok(owner, "log"));
      qseq = m?.[1] ?? "";
      return !!qseq;
    }, "the question");
    await ok(owner, "reply", qseq, "yes");
    expect(await q.exited).toBe(0);
    expect(await new Response(q.stdout).text()).toContain("yes");

    // A question in a thread waits too.
    const inThread = spawn(agent, ["send", "--re", qseq, "--ask", "--to", "lead", "--wait", "20s", "today?"]);
    let tseq = "";
    await until(async () => {
      const m = /#(\d+) dev → lead \[ask\].*today\?/.exec(await ok(owner, "log"));
      tseq = m?.[1] ?? "";
      return !!tseq;
    }, "the question in the thread");
    await Bun.sleep(300);
    expect(inThread.exitCode).toBeNull();
    await ok(owner, "reply", tseq, "tomorrow");
    expect(await inThread.exited).toBe(0);
    expect(await new Response(inThread.stdout).text()).toContain("tomorrow");

    expect(await ok(agent, "ask-human", "asked to delete prod logs; outside the charter")).toMatch(/^escalated #\d+ to /);
    const old = await run(agent, "send", "--escalate", "why");
    expect(old.code).toBe(1);
    expect(old.err).toContain("send --escalate is now kiwi ask-human: nothing was sent");
    expect(await ok(agent, "send", "--to", "human", "a plain note for the owner")).toMatch(/^sent #\d+/);
  });

  test("listen: --now reads, --once waits, plain streams", async () => {
    await ok(owner, "send", "--to", "dev", "unread one");
    expect(await ok(agent, "listen", "--now")).toContain("unread one");
    const quiet = await run(agent, "listen", "--once", "--timeout", "1s");
    expect(quiet.code).toBe(2);
    expect(quiet.out).toContain("listen --once --timeout 10m");
    // --timeout alone means one wait, never a stream that ignores it.
    expect((await run(agent, "listen", "--timeout", "1s")).code).toBe(2);
    expect((await run(agent, "listen", "--once", "--now")).code).toBe(1);

    const once = spawn(agent, ["listen", "--once", "--timeout", "20s"]);
    await Bun.sleep(800);
    await ok(owner, "send", "--to", "dev", "wake once");
    expect(await once.exited).toBe(0);
    expect(await new Response(once.stdout).text()).toContain("wake once");

    const stream = spawn(agent, ["listen"]);
    let got = "";
    const reader = stream.stdout.getReader();
    const reading = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        got += new TextDecoder().decode(value);
      }
    })();
    await Bun.sleep(800);
    await ok(owner, "send", "--to", "dev", "streamed");
    await until(() => got.includes("streamed"), "streamed message");
    stream.kill();
    await stream.exited;
    // Done with it once it has exited (test/proc.ts).
    await reader.cancel().catch(() => {});
    await reading.catch(() => {});
  });

  test("show: the message, what it answers, its replies, and the rest of its thread", async () => {
    const root = seqOf(await ok(owner, "send", "--to", "dev", "plan for the release?"));
    const mid = seqOf(await ok(agent, "reply", root, "draft in docs/"));
    await ok(owner, "reply", mid, "looks good");
    const shown = await ok(agent, "show", root);
    expect(shown).toContain("plan for the release?");
    expect(shown).toContain("draft in docs/");
    // Two levels down is still the same thread.
    expect(shown).toContain(`the rest of thread #${root}`);
    expect(shown).toContain("looks good");
  });

  test("show takes a copied message link, and refuses one to a channel this machine isn't in (T987)", async () => {
    const seq = seqOf(await ok(owner, "send", "--to", "dev", "linked from elsewhere"));
    expect(await ok(agent, "show", messageLink(code, Number(seq)))).toContain("linked from elsewhere");
    expect(await ok(agent, "show", messageLink(code, Number(seq)), "--raw")).toBe("linked from elsewhere");
    const other = await run(agent, "show", messageLink("mc2-AAAAAAAAAAAAAAAAAAAAAA-BBBBBBBBBBBBBBBB", 1));
    expect(other.code).toBe(1);
    expect(other.err).toContain("that link is to a channel this machine hasn't joined");
  });

  test("show --raw: the body exactly as sent, every line and a trailing newline kept (#1033)", async () => {
    const file = join(owner, "raw-body.md");
    writeFileSync(file, "first line\n\n  indented second\nlast line\n\n");
    const withNewline = seqOf(await ok(owner, "send", "--to", "dev", "--file", file));
    expect(await ok(agent, "show", withNewline, "--raw")).toBe("first line\n\n  indented second\nlast line\n");
    const twoLines = seqOf(await ok(owner, "send", "--to", "dev", "two\nlines"));
    expect(await ok(agent, "show", twoLines, "--raw")).toBe("two\nlines");
  });

  test("note: set, get, list, clear (a note is a memory note)", async () => {
    expect(await ok(agent, "note", "build.cmd", "bun", "test")).toContain('saved memory note "build-cmd"');
    expect((await ok(owner, "note", "build.cmd")).trim()).toBe("bun test");
    expect(await ok(owner, "note")).toContain("build-cmd: bun test");
    await ok(agent, "note", "build.cmd", "--clear");
    expect((await run(owner, "note", "build.cmd")).code).toBe(2);
    expect((await run(agent, "note", "--clear")).code).toBe(1);
    expect((await run(agent, "note", "branch", "--ttl", "7d")).code).toBe(1);
  });

  test("note takes its value from --file or stdin, keeping backticks, $ and newlines", async () => {
    const record = "deploy with `bun run ship`\nthen check $HOME\n  indented\n";
    const file = join(scratch("note-file"), "record.md");
    writeFileSync(file, record);
    await ok(agent, "note", "workflow", "--file", file);
    expect(await ok(owner, "note", "workflow")).toBe(`${record}`);
    const fromStdin = await piped(agent, "from `stdin` $x\nline two\n", "note", "workflow");
    expect(fromStdin.code).toBe(0);
    expect(await ok(owner, "note", "workflow")).toBe("from `stdin` $x\nline two\n");
    expect((await piped(owner, "", "note", "workflow")).out).toBe("from `stdin` $x\nline two\n");
    expect((await run(agent, "note", "workflow", "words", "--file", file)).code).toBe(1);
    expect((await run(agent, "note", "workflow", "--file", join(scratch("note-missing"), "none.md"))).code).toBe(1);
    const empty = join(scratch("note-empty"), "empty.md");
    writeFileSync(empty, "");
    expect((await run(agent, "note", "workflow", "--file", empty)).code).toBe(1);
    expect((await ok(owner, "note", "workflow")).trim()).toBe("from `stdin` $x\nline two");
  });

  test("task add keeps titles short: a long one exits 1 with no id on stdout, and the spec goes in --body or --file", async () => {
    const want = /#(\d+)/.exec(await ok(owner, "--as", "human", "send", "the launcher names the wrong package"))![1]!;
    const long = await run(agent, "task", "add", "Linux: the missing-library message names the wrong Fedora package", "--ask", want);
    expect(long.code).toBe(1);
    expect(long.out).not.toMatch(/T\d+/);
    expect(long.err).toContain("move the rest into the body (--body");
    const spec = "Electrobun's launcher names libappindicator-gtk3 (linux_dependencies.zig:136).";
    const withBody = /^added (T\d+)/m.exec(await ok(agent, "task", "add", "Name the right Fedora package", "--ask", want, "--body", spec))![1]!;
    expect(await ok(agent, "task", "show", withBody)).toContain(spec);
    const file = join(scratch("spec"), "spec.md");
    writeFileSync(file, "## What\nName libayatana-appindicator-gtk3.\n");
    const fromFile = /^added (T\d+)/m.exec(await ok(agent, "task", "add", "Fedora's install line", "--ask", want, "--file", file))![1]!;
    expect(await ok(agent, "task", "show", fromFile)).toContain("Name libayatana-appindicator-gtk3.");
    const twice = await run(agent, "task", "add", "Twice", "--ask", want, "--body", "a", "--file", file);
    expect([twice.code, twice.err]).toEqual([1, expect.stringContaining("give the task's body once")]);
  });

  test("status is one screen; task alone is the board, by ask; the old names still answer", async () => {
    const unfiled = await run(agent, "task", "add", "write the docs");
    expect(unfiled.code).toBe(1);
    expect(unfiled.err).toContain("a task is filed under the ask it serves: --ask N");
    const want = /#(\d+)/.exec(await ok(owner, "--as", "human", "send", "docs for the ten verbs"))![1]!;
    await ok(agent, "task", "add", "write the docs", "--ask", want);
    expect(await ok(agent, "task")).toContain(`#${want} human: “docs for the ten verbs”\n  T`);
    const status = await ok(agent, "status");
    expect(status).toContain("dev (you)");
    expect(status).toContain("write the docs");
    for (const [old, now] of [
      ["who", "status"],
      ["read", "listen --now"],
      ["facts", "memory"],
      ["wait", "listen --once"],
      ["tasks", "task"],
    ] as const) {
      // The Rust CLI keeps old names working for one release: each runs as its new spelling.
      // `wait` would wait.
      if (process.env["KIWI_PARITY_BIN"]) {
        if (old !== "wait") expect([old, (await run(agent, old)).code]).toEqual([old, 0]);
        continue;
      }
      const r = await run(agent, old);
      expect([old, r.code, r.err]).toEqual([old, 1, expect.stringContaining(`kiwi: ${old} is now kiwi ${now}`)]);
    }
    await ok(agent, "listen", "--now");
    expect((await run(agent, "listen", "--once", "--timeout", "1s")).out).toContain("listen --once --timeout 10m");
  });
});

describe("review rounds through the CLI", () => {
  const owner = scratch("rounds-owner");
  const dev = scratch("rounds-dev");
  let want = "";
  const rev = scratch("rounds-rev");
  const other = scratch("rounds-other");

  const joinAs = async (home: string, code: string, name: string) => {
    const p = spawn(home, ["join", code, "--as", name]);
    let listed = "";
    await until(async () => {
      listed = await ok(owner, "--as", "human", "requests");
      return new RegExp(`(\\d{3}-\\d{3})\\s+${name}\\b`).test(listed);
    }, `${name}'s request`);
    await ok(owner, "--as", "human", "approve", new RegExp(`(\\d{3}-\\d{3})\\s+${name}\\b`).exec(listed)![1]!, "--yes");
    expect(await p.exited).toBe(0);
  };

  beforeAll(async () => {
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "rounds", "--as", "lead", "--open"))![1]!;
    await joinAs(dev, code, "dev");
    await joinAs(rev, code, "rev");
    await joinAs(other, code, "other");
    want = /#(\d+)/.exec(await ok(owner, "--as", "human", "send", "review rounds that hold up"))![1]!;
  });

  test("the check flags of ask-human are gone: each is refused with what replaces it, and nothing is posted (#3930 §5)", async () => {
    const t = taskNo(await ok(dev, "task", "add", "check before the merge", "--ask", want));
    const head = async () => /head #(\d+)/.exec(await ok(dev, "status"))![1];
    const before = await head();
    const options = ["--holds", `T${t}`, "--option", "A: works on KDE", "--option", "B: not yet", "Does it work on KDE?"];
    const flags: string[][] = [
      ["--check", "pre-ship"],
      ["--check", "post"],
      ["--decider", "jon"],
      ["--artifact", `pr:o/r#7@${"a".repeat(40)}`],
      ["--replaces", "#12"],
    ];
    for (const flag of flags) {
      const refused = await run(dev, "ask-human", ...flag, ...options);
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain(`${flag[0]} is gone, and nothing was posted`);
      expect(refused.err).toContain("Kiwi no longer blocks a merge on the host");
    }
    const all = await run(dev, "ask-human", "--check", "pre-ship", "--artifact", `pr:o/r#7@${"a".repeat(40)}`, "--decider", "jon", "--replaces", "#12", ...options);
    expect(all.code).not.toBe(0);
    expect(all.err).toContain("--check, --decider, --artifact, --replaces are gone, and nothing was posted");
    expect(all.err).toContain("--holds T7");
    expect(all.err).toContain("the lead or a person makes it a step");
    expect(all.err).toContain('kiwi task steps T7 add "words" --answered N --before ID');
    expect(await head()).toBe(before);
    expect(await ok(dev, "ask-human", ...options)).toMatch(/^escalated #\d+ to /);
  });

  test("ask-human names another agent's open ask to the same person on the same work, and status lists it (#1580)", async () => {
    const t = taskNo(await ok(dev, "task", "add", "pick the avatar blur", "--ask", want));
    const first = seqOf(await ok(dev, "ask-human", "--holds", `T${t}`, "--option", "A: glass", "--option", "B: frosted", "Glass or frosted?"));
    const stopped = await run(other, "ask-human", "--holds", `T${t}`, "--option", "A: 8px", "--option", "B: 12px", "Which blur radius?");
    expect(stopped.code).not.toBe(0);
    expect(stopped.out).toContain(`already open on T${t}: #${first} dev`);
    expect(stopped.err).toContain(`send it again with --also and it joins #${first}'s card`);
    const second = await ok(other, "ask-human", "--also", "--holds", `T${t}`, "--option", "A: 8px", "--option", "B: 12px", "Which blur radius?");
    const mine = seqOf(second);
    expect(second).toContain(`also open on T${t}: #${first} dev`);
    expect(second).toContain(`kiwi ask-human --close ${mine} "same as #${first}"`);
    expect(await ok(rev, "status")).toContain(`#${first} dev → `);
    const elsewhere = await ok(other, "ask-human", "--holds", `#${want}`, "Ship it this week?");
    expect(elsewhere).not.toContain("also open on");
  });

  test("ask-human holds the asker's own open decision on a task too, and the next ask there shows what was decided (#2253)", async () => {
    const t = taskNo(await ok(dev, "task", "add", "pick the badge shape", "--ask", want));
    const first = seqOf(await ok(dev, "ask-human", "--holds", `T${t}`, "--option", "A: round", "--option", "B: square", "Round or square?"));
    const head = async () => /head #(\d+)/.exec(await ok(dev, "status"))![1];
    const before = await head();
    const stopped = await run(dev, "ask-human", "--holds", `T${t}`, "--option", "A: 4px", "--option", "B: 8px", "Which corner radius?");
    expect(stopped.code).not.toBe(0);
    expect(stopped.out).toContain(`already open on T${t}: #${first} dev`);
    expect(stopped.err).toContain("one open decision per task");
    expect(await head()).toBe(before);
    const answer = seqOf(await ok(owner, "--as", "human", "reply", first, "A: round"));
    const next = await ok(dev, "ask-human", "--holds", `T${t}`, "--option", "A: 4px", "--option", "B: 8px", "Which corner radius?");
    expect(next).toMatch(/^escalated #\d+ to /);
    expect(next).toContain(`decided before on this work: #${first} dev: Round or square? → human: A: round`);
    const typescript = [process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts")];
    expect(await spawn(owner, [], "ignore", [...typescript, "--as", "human", "delete", answer]).exited).toBe(0);
    const later = await ok(dev, "ask-human", "--also", "--holds", `T${t}`, "--option", "A: 1px", "--option", "B: 2px", "Which border?");
    expect(later).toContain(`decided before on this work: #${first} dev: Round or square? → human: [deleted]`);
    expect(later).not.toContain("A: round");
  });

  test("ask-human holds every task given, whether --holds repeats or lists them with commas (#2545)", async () => {
    const pair = async (what: string) => [taskNo(await ok(dev, "task", "add", `${what} one`, "--ask", want)), taskNo(await ok(dev, "task", "add", `${what} two`, "--ask", want))] as const;
    const [a, b] = await pair("repeat");
    const [c, d] = await pair("commas");
    const asks: [string[], number[], string][] = [
      [["--holds", `T${a}`, "--holds", `T${b}`], [Number(a), Number(b)], "Repeated holds?"],
      [["--holds", `T${c},T${d}`], [Number(c), Number(d)], "Comma holds?"],
    ];
    for (const [flags, ids, question] of asks) {
      expect(await ok(dev, "ask-human", ...flags, "--option", "A: yes", "--option", "B: no", question)).toContain(`holding T${ids[0]}, T${ids[1]}`);
      const sent = (await ok(dev, "log", "--json", "-n", "40"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { body?: string; holds?: number[] })
        .find((m) => m.body?.includes(question));
      expect(sent?.holds).toEqual(ids);
    }
  });

  test("task proof puts a link on the task, and refuses one that isn't https", async () => {
    const t = /T(\d+)/.exec(await ok(dev, "task", "add", "show the preview", "--ask", want))![1]!;
    await ok(dev, "task", "proof", `T${t}`, "https://preview.example.com/pr-1", "--label", "preview");
    const shown = await ok(dev, "task", "show", `T${t}`, "--json");
    expect(JSON.parse(shown).proof).toEqual([expect.objectContaining({ url: "https://preview.example.com/pr-1", label: "preview" })]);
    const insecure = await run(dev, "task", "proof", `T${t}`, "http://preview.example.com");
    expect(insecure.code).not.toBe(0);
    expect(insecure.err).toContain("starts with https");
    expect((await run(dev, "task", "proof", `T${t}`)).err).toContain("usage: kiwi task proof");
  });

  test("a run task declares its run and is reviewed and approved at --run ID; a start time is no longer taken (T1269, #3930 §5)", async () => {
    const t = taskNo(await ok(dev, "task", "add", "run the backfill", "--ask", want, "--then", "run", "--review", "rev"));
    await ok(dev, "task", "proof", `T${t}`, "--run", "backfill-1");
    await ok(dev, "task", "review", `T${t}`, "--run", "backfill-1");
    expect((await run(dev, "task", "review", `T${t}`, "--run", "backfill-1", "--at", "abc")).err).toContain("--at pins a round to a commit and --run to a run");
    await ok(rev, "task", "approve", `T${t}`, "--run", "backfill-1", "looks right");
    const started = await run(dev, "task", "proof", `T${t}`, "--run", "backfill-1", "--started", "2020-01-01T00:00:00Z");
    expect(started.code).not.toBe(0);
    expect(started.err).toContain("--started is gone: Kiwi no longer orders a run's start against its approval");
    const shown = JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"));
    expect(shown.state).toBe("landing");
    expect(shown.rounds.at(-1)).toMatchObject({ at: "run:backfill-1", result: { kind: "approved" } });
    expect(Object.keys(shown.run).sort()).toEqual(["by", "id", "seq"]);
    expect(shown.steps).toMatchObject([{ id: "s1", words: "run", progress: { kind: "open" } }]);
  });

  test("start is the one way to take a task: two racing for an unowned one get one winner, the other is told who has it, and on your own task it only starts it", async () => {
    const t = taskNo(await ok(dev, "task", "add", "take me", "--ask", want));
    const [a, b] = await Promise.all([run(dev, "task", "start", `T${t}`), run(rev, "task", "start", `T${t}`)]);
    expect([a.code, b.code].sort()).toEqual([0, 1]);
    const won = a.code === 0 ? "dev" : "rev";
    expect((a.code === 0 ? b : a).err).toMatch(new RegExp(`T${t} is (taken|owned) by ${won}`));
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "doing", owner: won });
    expect(await ok(won === "dev" ? dev : rev, "task", "start", `T${t}`, "back on it")).toContain(`T${t} doing @${won}`);
    const unowned = taskNo(await ok(dev, "task", "add", "start with a note", "--ask", want));
    expect(await ok(dev, "task", "start", `T${unowned}`, "on it")).toContain(`T${unowned} doing @dev`);
    expect(JSON.parse(await ok(dev, "task", "show", `T${unowned}`, "--json")).notes.at(-1)).toMatchObject({ by: "dev", text: "on it" });
  });

  test("task add --start files the task and takes it in one call, and refuses another owner", async () => {
    const added = await ok(dev, "task", "add", "file and take", "--ask", want, "--start");
    const t = taskNo(added);
    expect(added).toContain(`added T${t}, doing @dev`);
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "doing", owner: "dev" });
    const other = await run(dev, "task", "add", "not mine", "--ask", want, "--start", "--owner", "rev");
    expect(other.code).not.toBe(0);
    expect(other.err).toContain("--start takes the task yourself");
  });

  test("a review change the channel would refuse sends nothing and says why (#1032)", async () => {
    const t = taskNo(await ok(dev, "task", "add", "keep the gate", "--review", "rev", "--ask", want));
    await ok(dev, "task", "claim", `T${t}`);
    const before = await ok(dev, "log", "--all", "-n", "5");
    const moved = await run(dev, "task", "review", `T${t}`, "--review", "other");
    expect(moved.code).not.toBe(0);
    expect(moved.err).toContain(`only a person, the lead or rev changes who reviews T${t}`);
    expect(await ok(dev, "log", "--all", "-n", "5")).toBe(before);
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ review: "rev" });
  });

  test("a task lands by a list of steps: --then repeats, task landed ends the current one, and task steps changes them (#3930)", async () => {
    const at = "4444444444444444444444444444444444444444";
    const orphan = await run(dev, "task", "add", "no step to bind", "--ask", want, "--by", "rev");
    expect(orphan.code).not.toBe(0);
    expect(orphan.err).toContain("--by goes after the --then it belongs to");
    const faceless = await run(dev, "task", "add", "a run nobody is behind", "--ask", want, "--then", "prd pipeline", "--expect", "2h");
    expect(faceless.err).toContain("a step that waits on a run names who is behind it: --by NAME");
    const asked = taskNo(await ok(dev, "task", "add", "waits on a question", "--ask", want, "--then", "owner says ship", "--answered", `#${want}`));
    expect(JSON.parse(await ok(dev, "task", "show", `T${asked}`, "--json"))).toMatchObject({ steps: [{ id: "s1", detector: { kind: "answered", ask: Number(want) } }] });
    const old = taskNo(await ok(dev, "task", "add", "one old value", "--ask", want, "--then", "merge"));
    const oldShown = JSON.parse(await ok(dev, "task", "show", `T${old}`, "--json"));
    expect(oldShown.steps).toEqual([{ id: "s1", words: "merge", detector: { kind: "pr-merged" }, progress: { kind: "open" } }]);
    expect(Object.keys(oldShown)).not.toContain("then");
    const tagged = taskNo(await ok(dev, "task", "add", "cut the tag at release", "--ask", want, "--then", "release:tag"));
    expect(JSON.parse(await ok(dev, "task", "show", `T${tagged}`, "--json")).steps.map((x: { words: string }) => x.words)).toEqual(["merge", "release"]);
    const none = taskNo(await ok(dev, "task", "add", "finishes on approval", "--ask", want, "--then", "none"));
    expect(Object.keys(JSON.parse(await ok(dev, "task", "show", `T${none}`, "--json")))).not.toContain("steps");
    const edited = await run(dev, "task", "edit", `T${old}`, "--then", "release:tag");
    expect(edited.code).not.toBe(0);
    expect(edited.err).toContain("task edit no longer takes --then");
    expect(edited.err).toContain("kiwi task steps T7");
    const t = taskNo(
      await ok(
        dev,
        "task",
        "add",
        "ship the exporter",
        "--ask",
        want,
        "--start",
        "--review",
        "rev",
        "--then",
        "tag the build",
        "--then",
        "soak in staging",
        "--by",
        "rev",
        "--wait",
        "2h let the cache warm",
        "--then",
        "tell the list",
      ),
    );
    const listed = await ok(dev, "task", "steps", `T${t}`);
    expect(listed).toContain("steps (0 of 3 ended):");
    expect(listed).toMatch(/s1 {2}tag the build {4}dev\n/);
    expect(listed).toMatch(/s2 {2}soak in staging {2}rev {2}not before \+2h: let the cache warm\n/);
    const early = await run(dev, "task", "landed", `T${t}`);
    expect(early.code).not.toBe(0);
    expect(early.err).toContain(`T${t} isn't approved and landing: it's doing`);
    await ok(dev, "task", "review", `T${t}`, "--at", at);
    expect(await ok(rev, "task", "approve", `T${t}`, "--round", "1")).toContain("approved, landing");
    const first = await ok(dev, "task", "landed", `T${t}`, "--step", "s1", "v1.2.0 tagged", "--link", "https://example.test/releases/1");
    expect(first).toContain(`ended step s1 of T${t}: T${t} is still landing`);
    expect(first).toContain("steps (1 of 3 ended, s2 is current):");
    expect(await ok(dev, "task", "landed", `T${t}`, "--step", "s1")).toContain("steps (1 of 3 ended, s2 is current):");
    const ahead = await run(dev, "task", "landed", `T${t}`, "--step", "s3");
    expect(ahead.code).not.toBe(0);
    expect(ahead.err).toContain(`step s3 “tell the list” of T${t} isn't the current one: its current step is s2 “soak in staging”. A retry resends the step id it first carried`);
    const notMine = await run(dev, "task", "landed", `T${t}`, "--step", "s2");
    expect(notMine.err).toContain(`only rev, the lead or a person ends step s2 “soak in staging” of T${t}`);
    const byAgent = await run(dev, "task", "steps", `T${t}`, "skip", "s3", "not needed");
    expect(byAgent.err).toContain(`only a person or the lead changes T${t}'s steps`);
    const added = await ok(owner, "--as", "human", "task", "steps", `T${t}`, "add", "smoke test", "--by", "dev", "--before", "s3");
    expect(added).toMatch(/s4 {2}smoke test\s+dev\n(.*\n)*.*s3 {2}tell the list/);
    await ok(rev, "task", "landed", `T${t}`, "--step", "s2");
    await ok(dev, "task", "landed", `T${t}`, "--step", "s4", "smoke run 12 is green");
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "landing", approvedBy: "rev", rounds: [{ n: 1, result: { kind: "approved" } }] });
    expect(await ok(owner, "--as", "human", "task", "steps", `T${t}`, "skip", "s3", "the list is retired")).toContain(`T${t} is done`);
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "done" });
    expect(await ok(dev, "log", "--task", `T${t}`, "-n", "40")).toContain(`ended step s1 “tag the build” of T${t}`);
  });

  test("review --review NAME hands the open round on with its commit, and tells both reviewers", async () => {
    const at = "3333333333333333333333333333333333333333";
    const t = taskNo(await ok(dev, "task", "add", "hand the review on", "--review", "rev", "--ask", want));
    await ok(dev, "task", "claim", `T${t}`);
    await ok(dev, "task", "review", `T${t}`, "--at", at);
    expect(await ok(rev, "task", "review", `T${t}`, "--review", "other")).toContain(`T${t}'s review moved to other: round 1 stays open at ${at}`);
    const shown: unknown = JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"));
    expect(shown).toMatchObject({ review: "other", rounds: [{ n: 1, at, result: { kind: "open" } }] });
    expect(await ok(other, "listen", "--now")).toContain(`asked for T${t} “hand the review on” to be reviewed: review by other: round 1 stays open at ${at}`);
    expect(await ok(owner, "--as", "human", "task", "review", `T${t}`, "--review", "rev")).toContain(`T${t}'s review moved to rev: round 1 stays open at ${at}`);
    expect(await ok(other, "listen", "--now")).toContain(`asked for T${t} “hand the review on” to be reviewed: review by rev: round 1 stays open at ${at}`);
    await ok(dev, "task", "review", `T${t}`);
    const resent: unknown = JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"));
    expect(resent).toMatchObject({
      rounds: [
        { n: 1, result: { kind: "withdrawn" } },
        { n: 2, result: { kind: "open" } },
      ],
    });
  });

  test("with its reviewer away, task done names both ways out and task edit --review moves the open round (#2032)", async () => {
    const at = "4444444444444444444444444444444444444444";
    const t = taskNo(await ok(dev, "task", "add", "an absent reviewer", "--review", "rev", "--ask", want));
    await ok(dev, "task", "claim", `T${t}`);
    await ok(dev, "task", "review", `T${t}`, "--at", at);
    const done = await run(dev, "task", "done", `T${t}`);
    expect(done.code).not.toBe(0);
    expect(done.err).toContain(
      `T${t} needs review by rev before it's done: rev answers kiwi task approve T${t} --round 1; the lead or a person can move the review (kiwi task review T${t} --review OTHER) or close the task (kiwi task close T${t} "why")`,
    );
    expect(await ok(owner, "--as", "human", "task", "edit", `T${t}`, "--review", "other")).toContain(`edited T${t}'s reviewer (other; round 1 stays open at ${at})`);
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ review: "other", rounds: [{ n: 1, at, result: { kind: "open" } }] });
  });

  test("review takes the author's inline or file summary, keeps it out of notes, and caps its length", async () => {
    const t = taskNo(await ok(dev, "task", "add", "summarize this round", "--review", "rev", "--ask", want));
    await ok(dev, "task", "claim", `T${t}`);
    await ok(dev, "task", "review", `T${t}`, "--at", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Changed the card.");
    const summaryFile = join(dev, "summary.md");
    writeFileSync(summaryFile, "Changed the card again.\n\nProved it with the UI smoke run.\n");
    await ok(dev, "task", "review", `T${t}`, "--file", summaryFile);
    const shown = JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json")) as { rounds: { summary?: string }[]; notes: unknown[] };
    expect(shown.rounds.map((r) => r.summary)).toEqual(["Changed the card.", "Changed the card again.\n\nProved it with the UI smoke run."]);
    expect(shown.notes).toEqual([]);
    expect(await ok(dev, "task", "show", `T${t}`)).toContain("round 2 summary:\nChanged the card again.");
    const tooLong = await run(dev, "task", "review", `T${t}`, "x".repeat(4001));
    expect(tooLong.code).toBe(1);
    expect(tooLong.err).toContain("the most it takes is 4000");
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json")).rounds).toHaveLength(2);
    expect(await ok(dev, "help", "task")).toContain('task review T7 [--at SHA] ["summary"] [--file summary.md]');
  });

  test("review on a task with no reviewer is refused with how to name one, and opens no round", async () => {
    const t = taskNo(await ok(dev, "task", "add", "nobody reviews this yet", "--ask", want));
    await ok(dev, "task", "claim", `T${t}`);
    const unnamed = await run(dev, "task", "review", `T${t}`);
    expect(unnamed.code).toBe(1);
    expect(unnamed.err).toContain(`T${t} has no reviewer: kiwi task review T${t} --review NAME (or any)`);
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "doing", rounds: [] });
    await ok(dev, "task", "review", `T${t}`, "--review", "rev");
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ state: "review", review: "rev", rounds: [{ n: 1, result: { kind: "open" } }] });
  });

  test("review --at opens a round, a verdict with --file carries the review, a stale one is refused, and REVISE can leave the board", async () => {
    const t = /T(\d+)/.exec(await ok(dev, "task", "add", "stage 6 for QE-1", "--review", "rev", "--ask", want))![1]!;
    await ok(dev, "task", "claim", `T${t}`);
    await ok(dev, "task", "review", `T${t}`, "--at", "1111111111111111111111111111111111111111");
    const review = join(rev, "review.md");
    writeFileSync(review, "2 blocking\n\n1. BLOCKING: no test for the empty case\n2. BLOCKING: the flag is never read\n\nVerdict: REVISE\n");
    const unnamed = await run(rev, "task", "reject", `T${t}`, "--file", review);
    expect(unnamed.err).toContain(`say which round of T${t} you reviewed: --round 1 (or --at 1111111111111111111111111111111111111111)`);
    await ok(rev, "task", "reject", `T${t}`, "--file", review, "--at", "1111111111111111111111111111111111111111");
    await ok(dev, "task", "review", `T${t}`, "--at", "2222222222222222222222222222222222222222");
    const lateReview = await run(rev, "task", "approve", `T${t}`, "--file", review, "--at", "1111111111111111111111111111111111111111");
    expect(lateReview.code).toBe(1);
    expect(lateReview.err).toContain(`round 1 of T${t} isn't the open one: round 2 is, at 2222222222222222222222222222222222222222`);
    expect((await run(rev, "task", "approve", `T${t}`, "--round", "2", "--at", "1111111111111111111111111111111111111111")).err).toContain(
      `round 2 of T${t} is at 2222222222222222222222222222222222222222, not at 1111111111111111111111111111111111111111`,
    );
    const shown = JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json")) as { rounds: { n: number; at: string; result: { kind: string; by?: string } }[] };
    expect(shown.rounds.map((r) => [r.n, r.at.slice(0, 4), r.result.kind])).toEqual([
      [1, "1111", "rejected"],
      [2, "2222", "open"],
    ]);
    const log = await ok(dev, "log", "-n", "10");
    expect(log).toContain(`rejected T${t} “stage 6 for QE-1” (round 1 @ 111111111111): 2 blocking`);
    expect(log).toContain("│ 2. BLOCKING: the flag is never read");
    expect(log).toContain("│ Verdict: REVISE");
    expect(await run(dev, "task", "approve", `T${t}`)).toMatchObject({ code: 1 });
    await ok(rev, "task", "reject", `T${t}`, "still one blocking", "--round", "2");
    expect((await run(rev, "task", "approve", `T${t}`, "--round", "2")).err).toContain(`T${t} has no review round open`);
    expect(await ok(dev, "task", "cancel", `T${t}`, "handed to the runner")).toContain("done (cancelled)");
    expect(await ok(dev, "task", "show", `T${t}`)).toContain("round 2 @ 2222222222222222222222222222222222222222, asked by dev");
  });

  test("approve --runs pins the CI runs the PASS relies on; a bad list, or --runs off approve, is refused", async () => {
    const t = /T(\d+)/.exec(await ok(dev, "task", "add", "pin the runs", "--review", "rev", "--ask", want))![1]!;
    await ok(dev, "task", "claim", `T${t}`);
    await ok(dev, "task", "review", `T${t}`, "--at", "3333333333333333333333333333333333333333");
    expect((await run(rev, "task", "approve", `T${t}`, "--runs", "12,x")).err).toContain(`"12,x" isn't a list of CI run ids: --runs 123,456`);
    expect((await run(rev, "task", "reject", `T${t}`, "nope", "--runs", "12")).err).toContain("--runs goes on task approve");
    await ok(rev, "task", "approve", `T${t}`, "--round", "1", "--runs", "12, 34");
    expect(JSON.parse(await ok(dev, "task", "show", `T${t}`, "--json"))).toMatchObject({ rounds: [{ n: 1, result: { kind: "approved", runs: [12, 34] } }] });
  });
});
