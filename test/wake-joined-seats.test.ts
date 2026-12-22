import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { markSent, newBlock } from "@kiwi/core/doc/blocks.ts";
import { wakePrompt } from "@kiwi/core/wake.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Config } from "../src/config.ts";
import { startRelay } from "../src/relay/bun.ts";
import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(120_000);

const made: string[] = [];
const scratch = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-wj-${tag}-`));
  made.push(d);
  return d;
};

type Env = Record<string, string>;
let server: ReturnType<typeof startRelay> | undefined;

const envOf = (home: string, env: Env): Env => ({ ...process.env, KIWI_HOME: home, KIWI_RELAY: server!.url.origin, KIWI_NO_HOOKS: "1", KIWI_MODEL: "test-model", CLAUDECODE: "", ...env }) as Env;

async function ok(home: string, args: string[], env: Env = {}): Promise<string> {
  const p = spawnOwned(kiwiCmd(args), { cwd: home, env: envOf(home, env), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${p.exitCode}: ${err}`);
  return out;
}

async function until(what: string, pred: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const read = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

async function channel(name: string): Promise<{ owner: string; code: string; letIn: () => Promise<void> }> {
  const owner = scratch(`${name}-owner`);
  const code = /join code: (\S+)/.exec(await ok(owner, ["create", name, "--as", "boss"]))![1]!;
  const letIn = async (): Promise<void> => {
    let asked = "";
    await until("the join request", async () => /\d{3}-\d{3}/.test((asked = await ok(owner, ["--as", "human", "requests"]))));
    await ok(owner, ["--as", "human", "approve", /(\d{3}-\d{3})/.exec(asked)![1]!, "--yes"]);
  };
  return { owner, code, letIn };
}

const nameIn = (out: string): string => /You're "([^"]+)"/.exec(out)![1]!;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: scratch("relay") });
});
afterAll(() => {
  server?.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("a message wakes the agent that joined, in its own session", () => {
  test("an OpenCode agent gets a prompt through OpenCode's service", async () => {
    const { owner, code, letIn } = await channel("wake-opencode");
    const home = scratch("opencode");
    const bin = scratch("opencode-bin");
    const calls = join(bin, "calls");
    writeFileSync(join(bin, "opencode"), `#!/bin/sh\nfor a in "$@"; do echo "$a" >> '${calls}'; done\necho --- >> '${calls}'\n`, { mode: 0o755 });
    const env = { OPENCODE_SESSION_ID: "ses_1", PATH: `${bin}:${process.env.PATH ?? ""}` };
    const joining = ok(home, ["join", code, "--timeout", "40s"], env);
    await letIn();
    const me = nameIn(await joining);
    expect(await ok(home, ["wake"], env)).toContain("wakes via OpenCode's service");

    await ok(owner, ["send", "--to", me, "for the opencode agent"]);
    await until("OpenCode's prompt", () => read(calls).includes("---"));
    const prompt = JSON.stringify({ text: wakePrompt("wake-opencode", me), delivery: "queue" });
    expect(read(calls).trim().split("\n")).toEqual(["api", "session.prompt", "--param", "sessionID=ses_1", "-d", prompt, "---"]);
    await until("the wake's row", () => read(join(home, "wake.log")).includes("\topencode-api\t1\tok\t"));
  });

  test.skipIf(!process.env.KIWI_PARITY_BIN)("an agent that was ended isn't woken", async () => {
    const { owner, code, letIn } = await channel("wake-ended");
    const home = scratch("ended");
    const bin = scratch("ended-bin");
    const calls = join(bin, "calls");
    writeFileSync(join(bin, "opencode"), `#!/bin/sh\necho "$2" >> '${calls}'\n`, { mode: 0o755 });
    const env = { OPENCODE_SESSION_ID: "ses_1", PATH: `${bin}:${process.env.PATH ?? ""}` };
    const joining = ok(home, ["join", code, "--timeout", "40s"], env);
    await letIn();
    const me = nameIn(await joining);
    await ok(owner, ["note", `ended.${me}`, "stopped"]);

    await ok(owner, ["send", "--to", me, "sent after it ended"]);
    await Bun.sleep(5_000);
    expect(read(calls)).toBe("");
    expect(read(join(home, "wake.log"))).toBe("");
  });

  const inGeneral = async (name: string, ended: boolean): Promise<{ home: string; woken: () => string[]; listen: () => Promise<string> }> => {
    const { owner, code, letIn } = await channel(name);
    const home = scratch(name);
    const bin = scratch(`${name}-bin`);
    const calls = join(bin, "calls");
    writeFileSync(join(bin, "opencode"), `#!/bin/sh\necho "$2" >> '${calls}'\n`, { mode: 0o755 });
    const env = { OPENCODE_SESSION_ID: "ses_1", PATH: `${bin}:${process.env.PATH ?? ""}` };
    const joining = ok(home, ["join", code, "--timeout", "40s"], env);
    await letIn();
    const me = nameIn(await joining);
    if (ended) await ok(owner, ["note", `ended.${me}`, "stopped"]);

    const access = (JSON.parse(read(join(owner, "config.json"))) as Config).channels[name]!;
    const boss = new Channel(access, server!.url.origin, JSON.parse(read(join(owner, "identities", access.roomId, "human.json"))) as Identity);
    const stop = new AbortController();
    try {
      await new Promise<void>((done) => void boss.stream(0, () => {}, { signal: stop.signal, onReady: () => done() }));
      const general = await boss.threadDoc("main");
      await general.whenSynced();
      for (const text of ["nothing for anyone here", `@${me} what do you think?`]) markSent(general.doc, newBlock(general.doc, "text", "human", text).id);
      await general.flush();
      await until("the queued doc line", () => read(join(home, "doc-wakes", name, `${me}.wakes`)).includes("what do you think?"));
    } finally {
      stop.abort();
    }
    return { home, woken: () => read(calls).split("\n").filter(Boolean), listen: () => ok(home, ["listen", "--now"], env) };
  };

  test("a mention in #general's doc, with no message, wakes the agent once", async () => {
    const { home, woken, listen } = await inGeneral("wake-doc", false);
    await until("the doc wake", () => woken().length > 0, 75_000);
    await Bun.sleep(5_000);
    expect(woken()).toEqual(["session.prompt"]);
    await until("the wake's row", () => read(join(home, "wake.log")).includes("\topencode-api\t1\tok\t"));
    expect(await listen()).toContain("what do you think?");
    expect(await listen()).not.toContain("what do you think?");
  });

  test.skipIf(!process.env.KIWI_PARITY_BIN)("a mention in #general's doc doesn't wake an agent that was ended", async () => {
    const { home, woken } = await inGeneral("wake-doc-ended", true);
    await Bun.sleep(6_000);
    expect(woken()).toEqual([]);
    expect(read(join(home, "wake.log"))).toBe("");
  });

  test.skipIf(!Bun.which("tmux"))("an Antigravity agent in tmux gets the prompt typed into its pane once its turn ends", async () => {
    const { owner, code, letIn } = await channel("wake-agy");
    const home = scratch("agy");
    const dir = scratch("agy-ui");
    const [state, got, said] = [join(dir, "state"), join(dir, "got"), join(dir, "said")];
    const line = "─".repeat(60);
    const shown = (foot: string): string => ["  Antigravity CLI", line, ">", line, foot].join("\r\n");
    const agy = join(dir, "agy");
    symlinkSync(process.execPath, agy);
    const ui = join(dir, "ui.ts");
    writeFileSync(state, "busy");
    writeFileSync(
      ui,
      `import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const screens = { idle: ${JSON.stringify(shown("? for shortcuts"))}, busy: ${JSON.stringify(shown("esc to cancel"))} };
let now = "";
const draw = () => {
  const want = readFileSync(${JSON.stringify(state)}, "utf8").trim();
  if (want !== now) process.stdout.write("\\x1b[2J\\x1b[H" + screens[(now = want)]);
};
draw();
setInterval(draw, 100);
process.stdout.write("\\x1b[?2004h");
process.stdin.setRawMode(true);
let typed = "";
process.stdin.on("data", (d) => {
  typed += d.toString();
  const paste = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~[\\r\\n]/.exec(typed);
  if (!paste) return;
  appendFileSync(${JSON.stringify(got)}, now + " " + paste[1] + "\\n");
  typed = "";
});
const join = Bun.spawn(${JSON.stringify(kiwiCmd(["join", code, "--timeout", "40s"]))}, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
writeFileSync(${JSON.stringify(said)}, await new Response(join.stdout).text());
`,
    );
    const sock = join(dir, "t.sock");
    const env = envOf(home, { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "conv-1", KIWI_AGY_DIR: scratch("agy-dir") });
    const tmux = (...args: string[]) => spawnOwnedSync(["tmux", "-S", sock, ...args], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
    expect(tmux("new-session", "-d", "-x", "120", "-y", "30", `exec '${agy}' '${ui}'`).exitCode).toBe(0);
    try {
      await letIn();
      await until("join's brief", () => read(said).includes("You're \""));
      expect(read(said)).toContain("typing into its tmux pane");
      const me = nameIn(read(said));

      await ok(owner, ["send", "--to", me, "for the agy agent"]);
      await Bun.sleep(4_000);
      expect(read(got)).toBe("");
      writeFileSync(state, "idle");
      await until("the wake typed into its pane", () => read(got) !== "");
      expect(read(got)).toBe(`idle ${wakePrompt("wake-agy", me)}\n`);
      await until("the wake's row", () => read(join(home, "wake.log")).includes("\ttmux-typing\t1\tok\t"));
    } finally {
      tmux("kill-server");
    }
  });
});
