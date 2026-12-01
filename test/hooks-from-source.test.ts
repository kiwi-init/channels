import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { migrateExtraHooks } from "../src/hooks.ts";
import { sourceHooksRefused } from "../src/hooks/self.ts";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";
import { recipeFor } from "../src/loop/recipes.ts";
import { changedFiles, fileStates, isolatedHarnessEnv } from "../scripts/harness-env.ts";
import { memoryBudget } from "./check.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(90_000);

const made: string[] = [];
const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-hooks-source-${tag}-`));
  made.push(d);
  return d;
};

let server: ReturnType<typeof startRelay>;
let relay: string;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: scratch("relay") });
  relay = server.url.origin;
});

afterAll(() => {
  server.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const REFUSED = "wrote no hooks: this kiwi runs from source";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

function run(args: string[], env: Record<string, string | undefined>) {
  const p = spawnOwned(kiwiCmd(args), { cwd: scratch("work"), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()] as const).then(([exit, out, err]) => ({ exit, out, err }));
}

const insideCodex = (codexDir: string, optIn: boolean): Record<string, string | undefined> => ({
  ...process.env,
  KIWI_HOME: scratch("home"),
  KIWI_RELAY: relay,
  KIWI_CODEX_DIR: codexDir,
  CODEX_THREAD_ID: "thread-from-source",
  CLAUDECODE: "",
  KIWI_NO_HOOKS: "",
  [SOURCE_HOOKS_ENV]: optIn ? "1" : "",
});

async function joinedFromSource(env: Record<string, string | undefined>) {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const approve = (async () => {
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      const req = (await ownerCh.requests({ budget: memoryBudget() })).find((r) => r.check === "ready");
      if (req) return ownerCh.approve(req);
      await Bun.sleep(100);
    }
    throw new Error("the join never got ready");
  })();
  const [joined] = await Promise.all([run(["join", code, "--as", "coder", "--model", "test-model", "--timeout", "60s"], env), approve]);
  return joined;
}

describe("kiwi from source never rewrites the real agent hooks (#2736, T20697)", () => {
  test("a join from source with the opt-in writes this checkout's path into the hooks file: the bug, in an isolated home", async () => {
    const codex = scratch("codex-opt-in");
    const joined = await joinedFromSource(insideCodex(codex, true));
    expect(joined.exit).toBe(0);
    expect(readFileSync(join(codex, "hooks.json"), "utf8")).toContain(MAIN);
  });

  test("a join from source with a default environment leaves an existing hooks file byte-identical, keeps an absent one absent, and says why", async () => {
    const kept = scratch("codex-kept");
    const before = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"their-own-hook"}]}]}}\n';
    writeFileSync(join(kept, "hooks.json"), before);
    const first = await joinedFromSource(insideCodex(kept, false));
    expect([first.exit, first.err]).toEqual([0, expect.stringContaining(REFUSED)]);
    expect(readFileSync(join(kept, "hooks.json"), "utf8")).toBe(before);

    const absent = scratch("codex-absent");
    const second = await joinedFromSource(insideCodex(absent, false));
    expect([second.exit, second.err]).toEqual([0, expect.stringContaining(REFUSED)]);
    expect(existsSync(join(absent, "hooks.json"))).toBe(false);
  });

  test("kiwi hooks install from source writes nothing and says why; with the opt-in it writes", async () => {
    const codex = scratch("codex-install");
    const refused = await run(["hooks", "install", "codex"], insideCodex(codex, false));
    expect([refused.exit, refused.err]).toEqual([1, expect.stringContaining(REFUSED)]);
    expect(existsSync(join(codex, "hooks.json"))).toBe(false);
    const wrote = await run(["hooks", "install", "codex"], insideCodex(codex, true));
    expect(wrote.exit).toBe(0);
    expect(readFileSync(join(codex, "hooks.json"), "utf8")).toContain(MAIN);
  });

  test("a loop recipe from source writes nothing and says why; with the opt-in it writes", () => {
    const codex = scratch("codex-recipe");
    const was = { dir: process.env.KIWI_CODEX_DIR, optIn: process.env[SOURCE_HOOKS_ENV], noHooks: process.env.KIWI_NO_HOOKS };
    delete process.env.KIWI_NO_HOOKS;
    process.env.KIWI_CODEX_DIR = codex;
    try {
      process.env[SOURCE_HOOKS_ENV] = "";
      expect(recipeFor("codex").hooks()).toEqual({ kind: "refused", why: expect.stringContaining(REFUSED) });
      expect(existsSync(join(codex, "hooks.json"))).toBe(false);
      process.env[SOURCE_HOOKS_ENV] = "1";
      expect(recipeFor("codex").hooks()).toEqual({ kind: "wrote", what: join(codex, "hooks.json") });
    } finally {
      process.env.KIWI_CODEX_DIR = was.dir;
      process.env[SOURCE_HOOKS_ENV] = was.optIn;
      process.env.KIWI_NO_HOOKS = was.noHooks;
    }
  });

  test("the startup migration of an existing hooks file from source leaves it byte-identical and says why; with the opt-in it migrates", () => {
    const codex = scratch("codex-migrate");
    const path = join(codex, "hooks.json");
    const old = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `'${MAIN}' hook session-start # kiwi` }] }] } }, null, 2) + "\n";
    writeFileSync(path, old);
    const was = { dir: process.env.KIWI_CODEX_DIR, optIn: process.env[SOURCE_HOOKS_ENV], noHooks: process.env.KIWI_NO_HOOKS };
    delete process.env.KIWI_NO_HOOKS;
    const said = spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.KIWI_CODEX_DIR = codex;
    try {
      process.env[SOURCE_HOOKS_ENV] = "";
      expect(migrateExtraHooks()).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(old);
      expect(said.mock.calls.map(([text]) => String(text)).join("")).toContain(REFUSED);
      process.env[SOURCE_HOOKS_ENV] = "1";
      expect(migrateExtraHooks()).toEqual([path]);
      expect(readFileSync(path, "utf8")).toContain("--harness codex hook session-start # kiwi");
    } finally {
      said.mockRestore();
      process.env.KIWI_CODEX_DIR = was.dir;
      process.env[SOURCE_HOOKS_ENV] = was.optIn;
      process.env.KIWI_NO_HOOKS = was.noHooks;
    }
  });

  test("the installed kiwi and the app's launcher still write hooks; only a source run without the opt-in is refused", () => {
    expect([
      sourceHooksRefused({}, "/home/someone/.kiwi/bin/kiwi", null),
      sourceHooksRefused({}, MAIN, "/Applications/Kiwi Channels.app/Contents/MacOS/kiwi"),
      sourceHooksRefused({ [SOURCE_HOOKS_ENV]: "1" }, MAIN, null),
    ]).toEqual([null, null, null]);
    expect(["", "0", "false", "yes", " 1"].map((value) => sourceHooksRefused({ [SOURCE_HOOKS_ENV]: value }, MAIN, null))).toEqual(Array(5).fill(expect.stringContaining(REFUSED)));
    expect(sourceHooksRefused({}, MAIN, null)).toContain(REFUSED);
  });

  test("the smoke's environment, given caller overrides at sentinel files, joins from source and leaves them byte-identical and absent ones absent", async () => {
    const sentinel = scratch("sentinel");
    mkdirSync(join(sentinel, "codex"));
    writeFileSync(join(sentinel, "codex", "hooks.json"), '{"hooks":{"sentinel":[]}}\n');
    const caller = {
      ...process.env,
      KIWI_CODEX_DIR: join(sentinel, "codex"),
      CODEX_HOME: join(sentinel, "codex-home"),
      CLAUDE_CONFIG_DIR: join(sentinel, "claude"),
      CODEX_THREAD_ID: "caller-thread",
      [SOURCE_HOOKS_ENV]: "1",
    };
    const files = [join(sentinel, "codex", "hooks.json"), join(sentinel, "codex-home", "hooks.json"), join(sentinel, "claude", "settings.json")];
    const before = fileStates(files);
    const env = { ...isolatedHarnessEnv(caller, scratch("smoke-harness")), KIWI_HOME: scratch("smoke-home"), KIWI_RELAY: relay, CODEX_THREAD_ID: "smoke-agent" };
    const joined = await joinedFromSource(env);
    expect(joined.exit).toBe(0);
    expect(changedFiles(before, fileStates(files))).toEqual([]);
    expect([existsSync(join(sentinel, "codex-home")), existsSync(join(sentinel, "claude"))]).toEqual([false, false]);
  });
});
