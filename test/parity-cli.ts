// Parity mode for CLI tests (scripts/rust-parity.ts): `kiwi ARGS` runs the Rust `channels` binary
// named by KIWI_PARITY_BIN instead of src/cli/main.ts, starting its daemon in KIWI_HOME first
// (the Rust CLI doesn't start one on its own), and appends each call to KIWI_PARITY_LOG as a JSON line.
import { appendFileSync } from "node:fs";

import { spawnOwnedSync } from "./owned.ts";

const bin = process.env["KIWI_PARITY_BIN"];
if (!bin) throw new Error("parity-cli: KIWI_PARITY_BIN isn't set");
const args = process.argv.slice(2);
const stdinText = process.stdin.isTTY ? "" : await Bun.stdin.text().catch(() => "");

const run = (argv: string[], input: string) => spawnOwnedSync([bin, ...argv], { env: process.env, cwd: process.cwd(), stdin: input ? Buffer.from(input) : "ignore", stdout: "pipe", stderr: "pipe" });

let started = false;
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
