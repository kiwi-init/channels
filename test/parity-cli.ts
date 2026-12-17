// Parity mode for CLI tests (scripts/rust-parity.ts): `kiwi ARGS` runs the Rust `channels` binary
// named by KIWI_PARITY_BIN instead of src/cli/main.ts, starting its daemon in KIWI_HOME first
// (the Rust CLI doesn't start one on its own), and appends each call to KIWI_PARITY_LOG as a JSON line.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { LEDGER_ENV, OWNER_ENV, ownerFor } from "../scripts/ci-owned.ts";
import { spawnOwned, spawnOwnedSync } from "./owned.ts";

const bin = process.env["KIWI_PARITY_BIN"];
if (!bin) throw new Error("parity-cli: KIWI_PARITY_BIN isn't set");
const args = process.argv.slice(2);
// `channels` is the Rust CLI's name and `kiwi` its old one: the same command. The tests were
// written against the TS kiwi run from source, so the Rust binary names itself as that run
// does (KIWI_PARITY_MC, read by the daemon's mc_bin) and its "channels:" notes read "kiwi:".
// It picks as TS's mcBin does: `kiwi` when one is on PATH, else the installed one, else the source run.
const installedKiwi = join(process.env["HOME"] ?? "", ".kiwi", "bin", "kiwi");
process.env["KIWI_PARITY_MC"] = Bun.which("kiwi")
  ? "kiwi"
  : existsSync(installedKiwi)
    ? installedKiwi
    : [process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts")].map((s) => `'${s}'`).join(" ");
const kiwiNamed = (line: string) => line.replace(/^channels: /, "kiwi: ");
const stdinText = process.stdin.isTTY ? "" : await Bun.stdin.text().catch(() => "");

// A test's own `kiwi daemon start` stands in for the TS daemon it runs in its own process
// (startDaemon), which lives as long as the test file: so that daemon belongs to the file, not to the
// test that started it (test/setup.ts stops what each test's owner started when that test ends).
// A daemon this script starts on its own, as the TS CLI's would be, stays the test's.
const ledger = process.env[LEDGER_ENV];
if (args[0] === "daemon" && (args[1] === "start" || args[1] === "restart") && ledger) process.env[OWNER_ENV] = ownerFor(ledger, "file");
const run = (argv: string[], input: string) => spawnOwnedSync([bin, ...argv], { env: process.env, cwd: process.cwd(), stdin: input ? Buffer.from(input) : "ignore", stdout: "pipe", stderr: "pipe" });

// `kiwi loop` (and a waiting `kiwi listen`) runs in the foreground until it is signalled, printing its lines as they come: pass
// its output through live and hand it the signal, as the TS CLI would take it.
// `kiwi listen` (no --now, --once or --stop) waits and prints each message as it comes, the same way.
// `kiwi join` prints "waiting for the owner…" and the verification code while it waits, and tests read them before it ends.
// The verb comes after the global seat flags (`kiwi -c ROOM --as NAME listen`).
let at = 0;
while (at < args.length && /^(-c|--channel|--as)$/.test(args[at]!)) at += 2;
const waits = args[at] === "listen" && !args.some((a) => ["--now", "--once", "--stop"].includes(a));
const joins = args[0] === "join" || (args[0] === "channel" && args[1] === "join");
if ((args[0] === "loop" && !args.includes("--stop")) || waits || joins) {
  // The Rust CLI doesn't start a daemon on its own, and these run inside it.
  const home = process.env["KIWI_HOME"];
  if ((joins || waits) && home && !existsSync(join(home, "daemon.sock"))) run(["daemon", "start"], "");
  const child = spawnOwned([bin, ...args], { env: process.env, cwd: process.cwd(), stdin: "ignore", stdout: "inherit", stderr: joins ? "pipe" : "inherit", detached: false });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  if (child.stderr instanceof ReadableStream) {
    // Drop the deprecation notice for the old name, as below, and pass the rest through as it comes.
    let buf = "";
    const dec = new TextDecoder();
    for await (const chunk of child.stderr) {
      buf += dec.decode(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!/^channels: `[^`]*` is now `/.test(line)) process.stderr.write(kiwiNamed(line) + "\n");
      }
    }
    if (buf) process.stderr.write(kiwiNamed(buf));
  }
  process.exit(await child.exited);
}

let started = false;
// A hook with no daemon answers nothing and exits 0 (the TS hook needed none), so start one first.
if (args[0] === "hook") started = run(["daemon", "start"], "").exitCode === 0;
let r = run(args, stdinText);
if (r.exitCode === 5 && !/^daemon\b/.test(args.join(" "))) {
  // No daemon on this home yet: start the Rust one and ask again.
  started = run(["daemon", "start"], "").exitCode === 0;
  r = run(args, stdinText);
}
const stdout = r.stdout.toString();
// The Rust CLI's deprecation notice for an old name ("`kiwi join` is now `channels channel join`") is intended.
const stderr = r.stderr
  .toString()
  .split("\n")
  .filter((l) => !/^channels: `[^`]*` is now `/.test(l))
  .map(kiwiNamed)
  .join("\n");
const log = process.env["KIWI_PARITY_LOG"];
if (log)
  appendFileSync(
    log,
    JSON.stringify({ test: process.env["KIWI_PARITY_TEST"] ?? "", args, code: r.exitCode, started, stdin: stdinText.length, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 4000) }) + "\n",
  );
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exit(r.exitCode ?? 1);
