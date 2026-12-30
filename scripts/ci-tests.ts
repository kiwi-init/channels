import { Glob } from "bun";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FLOWS, MAC, PHONE } from "./ci-flows.ts";
import { noteLine, shouldKill, SILENT_MS, verdict, watching } from "./ci-watchdog.ts";
import { GRACE_MS, ledgerLine, ledgersIn, removeTree, RUN_ENV, stopOwned } from "./ci-owned.ts";

const [group = "", ...extra] = process.argv.slice(2);
const all = [...new Glob("test/*.test.ts").scanSync(), ...new Glob("ui/src/**/*.test.{ts,tsx}").scanSync(), ...new Glob("packages/*/src/**/*.test.{ts,tsx}").scanSync()].sort();
const flows = FLOWS.map((name) => `test/${name}.test.ts`);
const mac = MAC.map((name) => `test/${name}.test.ts`);
const phone = PHONE.map((name) => `test/${name}.test.ts`);
const only = (process.env.KIWI_CI_ONLY ?? "").split(",").filter(Boolean);
const selected = only.length
  ? only
  : group === "all"
    ? all
    : group === "unit"
      ? all.filter((f) => !flows.includes(f) && !phone.includes(f))
      : group === "flows"
        ? flows
        : group === "mac"
          ? mac
          : group === "phone"
            ? phone
            : undefined;
if (!selected || extra.length) {
  console.error("usage: bun scripts/ci-tests.ts all | unit | flows | mac | phone");
  process.exit(2);
}
const shardRaw = process.env.KIWI_CI_SHARD ?? "";
const shardParts = shardRaw ? shardRaw.split("/").map(Number) : null;
if (shardParts && (shardParts.length !== 2 || !Number.isInteger(shardParts[0]) || !Number.isInteger(shardParts[1]) || shardParts[0]! < 1 || shardParts[0]! > shardParts[1]!)) {
  console.error(`invalid KIWI_CI_SHARD: ${shardRaw}`);
  process.exit(2);
}
const files = shardParts ? selected.filter((_, i) => i % shardParts[1]! === shardParts[0]! - 1) : selected;
const missing = only.length ? only.filter((f) => !existsSync(f)) : files.filter((f) => !all.includes(f));
if (missing.length) {
  console.error(`missing test files: ${missing.join(", ")}`);
  process.exit(1);
}

function tmpBehindSymlink(): { dir: string; cleanup: () => void } {
  const tmp = resolve(tmpdir());
  const real = mkdtempSync(join(tmp, "kiwi-tmp-"));
  if (realpathSync(tmp) !== tmp) return { dir: real, cleanup: () => removeTree(real) };
  const link = `${real}.link`;
  symlinkSync(real, link);
  return {
    dir: link,
    cleanup: () => {
      rmSync(link, { force: true });
      removeTree(real);
    },
  };
}

const tmp = tmpBehindSymlink();
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "KIWI_CI_SHARD" && name !== "KIWI_CI_ONLY"));
const runLedger = join(tmp.dir, "run");
const proc = Bun.spawn(["bun", "test", "--parallel", ...files.map((f) => `./${f}`)], {
  stdio: ["inherit", "pipe", "pipe"],
  env: { ...inherited, TMPDIR: tmp.dir, [RUN_ENV]: runLedger },
});
appendFileSync(runLedger, ledgerLine(proc.pid, false, ["bun", "test"]));
const stopRun = async (): Promise<void> => {
  await stopOwned(runLedger);
  for (const ledger of ledgersIn(tmp.dir)) await stopOwned(ledger, 0, { sweep: true });
};
let stopping = false;
for (const [sig, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    proc.kill(sig);
    void Promise.race([proc.exited, Bun.sleep(GRACE_MS)])
      .then(stopRun)
      .finally(() => {
        tmp.cleanup();
        process.exit(exitCode);
      });
  });
const watch = watching(Date.now());
let tail = "";
async function pump(stream: ReadableStream<Uint8Array>, out: NodeJS.WriteStream, keepTail: boolean): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    out.write(chunk);
    const text = decoder.decode(chunk, { stream: true });
    if (keepTail) tail = (tail + text).slice(-4096);
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) noteLine(watch, line, Date.now());
  }
  if (rest) noteLine(watch, rest, Date.now());
}
const reading = Promise.all([pump(proc.stdout, process.stdout, false), pump(proc.stderr, process.stderr, true)]);

function processDump(pid: number): string {
  const run = (cmd: string[]): string => {
    try {
      return Bun.spawnSync(cmd).stdout.toString();
    } catch {
      // ps, pgrep or /proc missing on this runner: the dump just says less.
      return "";
    }
  };
  const children = run(["pgrep", "-P", String(pid)])
    .split("\n")
    .filter(Boolean);
  const fds = [String(pid), ...children].map((p) => `open files of ${p}:\n${run(["ls", "-l", `/proc/${p}/fd`])}`);
  return [run(["ps", "-eo", "pid,ppid,etime,stat,args", "--forest"]), ...fds].join("\n");
}

const outcome: { killed: ReturnType<typeof verdict> | null } = { killed: null };
const silentMs = Number(process.env.KIWI_CI_SILENT_MS) || SILENT_MS;
const timer = setInterval(
  () => {
    if (!shouldKill(files, watch, Date.now(), silentMs)) return;
    clearInterval(timer);
    console.error(`watchdog: bun silent ${silentMs / 1000}s after all files reported, killed`);
    console.error(processDump(proc.pid));
    outcome.killed = verdict(files, watch);
    Bun.spawnSync(["pkill", "-KILL", "-P", String(proc.pid)]);
    proc.kill("SIGKILL");
  },
  Number(process.env.KIWI_CI_POLL_MS) || 5_000,
);

const code = await proc.exited;
clearInterval(timer);
await Promise.race([reading, Bun.sleep(2000)]);
await stopRun();
tmp.cleanup();
if (outcome.killed) {
  console.error(`watchdog: ${outcome.killed.why}`);
  process.exit(outcome.killed.code);
}
const ran = [...tail.matchAll(/Ran \d+ tests? across (\d+) files?\./g)].at(-1)?.[1];
if (code === 0 && Number(ran) !== files.length) {
  console.error(`bun test exited 0 after ${ran ?? "an unknown number"} of ${files.length} files: a test ended the run early`);
  process.exit(1);
}
process.exit(code);
