import { spawnOwnedSync } from "./owned.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoInstallExtraHooks, extraInstalled, hooksStatus, installExtra, uninstallExtra } from "../src/hooks.ts";
import { piExtensionPath, piExtensionSource } from "../src/hooks/install/pi.ts";

const made: string[] = [];
const home = process.env.KIWI_HOME;

function scratch(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

afterEach(() => {
  if (home === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = home;
  for (const d of made) rmSync(d, { recursive: true, force: true });
  made.length = 0;
});

const RUST_TEMPLATE = join(import.meta.dir, "..", "rust", "kiwi-core", "src", "templates", "pi-extension.ts.in");
const rustExtensionSource: typeof piExtensionSource = (commands) => readFileSync(RUST_TEMPLATE, "utf8").replace("__HOOKS_JSON__", () => JSON.stringify(commands, null, 2));
const EXTENSIONS = [
  { by: "the TypeScript command", source: piExtensionSource, confirms: false },
  { by: "the Rust command", source: rustExtensionSource, confirms: true },
];

type Note = { customType: string; content: string; display: boolean };
type Sent = { message: Note; options?: { triggerTurn?: boolean; deliverAs?: string } };
type Context = { cwd: string; sessionManager: { getSessionId(): string } };
type Handler = (event: unknown, ctx: Context) => unknown;

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("Pi: the extension is written into Pi's extensions folder, counted as installed, and removed on uninstall", () => {
  const path = installExtra("pi");
  expect(path).toBe(join(process.env.KIWI_PI_DIR!, "extensions", "kiwi.ts"));
  expect(path).toBe(piExtensionPath());
  const text = readFileSync(path, "utf8");
  expect(text).toContain(" hook listen # kiwi");
  expect(text).toContain(" hook stop # kiwi");
  expect(extraInstalled("pi")).toBe(true);
  expect(hooksStatus()).toContain("pi: installed");

  writeFileSync(path, text.replace("const RETRY_MS = 30_000;", "const RETRY_MS = 1;"));
  expect(extraInstalled("pi")).toBe(false);

  uninstallExtra("pi");
  expect(existsSync(path)).toBe(false);
  expect(extraInstalled("pi")).toBe(false);
});

test("Pi: joining from inside Pi installs its extension once, and from elsewhere doesn't", () => {
  process.env.KIWI_HOME = scratch("kiwi-pi-home-");
  expect(autoInstallExtraHooks()).toBeNull();
  process.env.PI_CODING_AGENT = "true";
  expect(autoInstallExtraHooks()).toEqual({ kind: "wrote", what: `Pi hooks (${piExtensionPath()})` });
  expect(autoInstallExtraHooks()).toBeNull();
  expect(extraInstalled("pi")).toBe(true);
  uninstallExtra("pi");
});

test("Pi: uninstall leaves an extension of the same name that isn't Kiwi's", () => {
  const path = piExtensionPath();
  installExtra("pi");
  writeFileSync(path, "export default function mine(): void {}\n");
  uninstallExtra("pi");
  expect(readFileSync(path, "utf8")).toBe("export default function mine(): void {}\n");
});

test.each(EXTENSIONS)(
  "Pi: the extension of $by exports its session, briefs it, adds unread messages to a prompt, hands them over at a turn's end, and is woken by the listener",
  async ({ source, confirms }) => {
    const landed = (token: string | null) => (confirms ? token : undefined);
    const dir = scratch("kiwi-pi-ext-");
    const stdin = join(dir, "listen-stdin.json");
    const again = join(dir, "listen-stdin-again.json");
    const asked = (hook: string) => JSON.parse(readFileSync(join(dir, `${hook}-stdin.json`), "utf8")) as { landed?: string | null };
    const runs = join(dir, "listen-runs");
    const pidFile = join(dir, "listen-pid");
    const listen = join(dir, "listen.sh");
    writeFileSync(
      listen,
      [
        `echo run >> ${runs}`,
        `if [ "$(wc -l < ${runs})" -eq 1 ]; then cat > ${stdin}; echo token-of-4; echo "New Kiwi Channels messages for you (test): #4 hi" >&2; exit 2; fi`,
        `cat > ${again}`,
        `echo $$ > ${pidFile}`,
        "exec sleep 60",
      ].join("\n"),
    );
    const file = join(dir, "kiwi.ts");
    writeFileSync(
      file,
      source({
        "session-start": `cat > ${join(dir, "start-stdin.json")}; printf '%s' '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"the brief"}}'`,
        prompt: `cat > ${join(dir, "prompt-stdin.json")}; echo "unread: #3 $KIWI_PI_SESSION"`,
        stop: `cat > ${join(dir, "stop-stdin.json")}; printf '%s' '{"decision":"block","reason":"handle #5 first"}'`,
        listen: `sh ${listen}`,
      }),
    );
    const mod = (await import(file)) as { default: (pi: unknown) => void };
    const handlers = new Map<string, Handler>();
    const sent: Sent[] = [];
    mod.default({
      on: (event: string, handler: Handler) => void handlers.set(event, handler),
      sendMessage: (message: Note, options?: Sent["options"]) => void sent.push({ message, ...(options ? { options } : {}) }),
    });
    const ctx: Context = { cwd: dir, sessionManager: { getSessionId: () => "pi-session-1" } };
    try {
      await handlers.get("session_start")!({ reason: "startup" }, ctx);
      expect(process.env.KIWI_PI_PID).toBe(String(process.pid));
      expect(process.env.KIWI_PI_SESSION).toBe("pi-session-1");
      expect(sent[0]).toEqual({ message: { customType: "kiwi", content: "the brief", display: true }, options: { deliverAs: "nextTurn" } });
      expect(JSON.parse(readFileSync(join(dir, "start-stdin.json"), "utf8"))).toEqual({ session_id: "pi-session-1", cwd: dir, hook_event_name: "session-start", source: "startup" });

      await until("the listener's wake", () => sent.length === 2);
      expect(sent[1]).toEqual({ message: { customType: "kiwi", content: "New Kiwi Channels messages for you (test): #4 hi", display: true }, options: { triggerTurn: true, deliverAs: "followUp" } });
      expect(JSON.parse(readFileSync(stdin, "utf8"))).toEqual({ session_id: "pi-session-1", cwd: dir, hook_event_name: "listen", landed: landed(null) });

      expect(await handlers.get("before_agent_start")!({ prompt: "go" }, ctx)).toEqual({ message: { customType: "kiwi", content: "unread: #3 pi-session-1", display: true } });

      expect(asked("prompt").landed).toBe(landed("token-of-4"));

      await handlers.get("agent_end")!({ messages: [] }, ctx);
      expect(asked("stop").landed).toBe(landed("token-of-4"));
      expect(sent[2]).toEqual({ message: { customType: "kiwi", content: "handle #5 first", display: true }, options: { triggerTurn: true, deliverAs: "followUp" } });

      await until("the listener to run again", () => existsSync(pidFile));
      expect(JSON.parse(readFileSync(again, "utf8"))).toEqual({ session_id: "pi-session-1", cwd: dir, hook_event_name: "listen", landed: landed("token-of-4") });
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
      await until("the listener to stop", () => !alive(pid));
      expect(sent).toHaveLength(3);
    } finally {
      await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
    }
  },
);

test("Pi: a wake that Pi doesn't take is not confirmed", async () => {
  const dir = scratch("kiwi-pi-refuses-");
  const stop = join(dir, "stop-stdin.json");
  const file = join(dir, "kiwi.ts");
  writeFileSync(file, rustExtensionSource({ "session-start": "true", prompt: "true", stop: `cat > ${stop}`, listen: "echo token-of-5; echo news >&2; exit 2" }));
  const mod = (await import(file)) as { default: (pi: unknown) => void };
  const handlers = new Map<string, Handler>();
  let refused = 0;
  mod.default({
    on: (event: string, handler: Handler) => void handlers.set(event, handler),
    sendMessage: () => {
      refused += 1;
      throw new Error("this session is over");
    },
  });
  const ctx: Context = { cwd: dir, sessionManager: { getSessionId: () => "pi-session-3" } };
  try {
    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    await until("the refused wake", () => refused === 1);
    await handlers.get("agent_end")!({ messages: [] }, ctx);
    expect(JSON.parse(readFileSync(stop, "utf8"))).toMatchObject({ landed: null });
    expect(refused).toBe(1);
  } finally {
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
  }
});

test.each(EXTENSIONS)("Pi: a hook with nothing to say adds nothing to the extension of $by", async ({ source }) => {
  const dir = scratch("kiwi-pi-quiet-");
  const file = join(dir, "kiwi.ts");
  writeFileSync(file, source({ "session-start": "true", prompt: "true", stop: "true", listen: "sleep 60" }));
  const mod = (await import(file)) as { default: (pi: unknown) => void };
  const handlers = new Map<string, Handler>();
  const sent: Sent[] = [];
  mod.default({
    on: (event: string, handler: Handler) => void handlers.set(event, handler),
    sendMessage: (message: Note) => void sent.push({ message }),
  });
  const ctx: Context = { cwd: dir, sessionManager: { getSessionId: () => "pi-session-2" } };
  try {
    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    expect(await handlers.get("before_agent_start")!({ prompt: "go" }, ctx)).toBeUndefined();
    await handlers.get("agent_end")!({ messages: [] }, ctx);
    expect(sent).toEqual([]);
  } finally {
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
  }
});

test.each(EXTENSIONS)(
  "Pi: the extension of $by is strictly typed TypeScript",
  ({ source }) => {
    const dir = scratch("kiwi-pi-tsrs-");
    const file = join(dir, "kiwi.ts");
    writeFileSync(file, source({ "session-start": "a", prompt: "b", stop: "c", listen: "d" }));
    const root = join(import.meta.dir, "..");
    const tsrs = spawnOwnedSync(
      [
        join(root, "node_modules", ".bin", "tsrs"),
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--noUncheckedIndexedAccess",
        "--target",
        "ES2022",
        "--module",
        "ESNext",
        "--moduleResolution",
        "Bundler",
        "--types",
        "bun",
        "--typeRoots",
        join(root, "node_modules", "@types"),
        file,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(tsrs.stdout.toString() + tsrs.stderr.toString()).toBe("");
    expect(tsrs.exitCode).toBe(0);
  },
  60_000,
);
