import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import pkg from "../package.json" with { type: "json" };
import { stale } from "./stale.ts";

const desktop = path.resolve(import.meta.dir, "..");
const out = path.join(desktop, "release-el", "dev");
const repo = path.resolve(desktop, "..");
const ui = path.join(repo, "ui", "dist");

function buildIfStale(what: string, out: string, from: readonly string[], script: string): void {
  if (!stale(out, from)) return;
  console.log(`el: ${what} is missing or older than its source; running bun run ${script}`);
  const ran = Bun.spawnSync(["bun", "run", script], { cwd: repo, stdio: ["ignore", "inherit", "inherit"] });
  if (ran.exitCode !== 0) throw new Error(`el: bun run ${script} failed`);
}

async function bundle(entry: string, naming: string, format: "cjs" | "esm"): Promise<void> {
  const built = await Bun.build({ entrypoints: [path.join(desktop, "src", entry)], outdir: out, naming, target: "node", format, external: ["electron", "@napi-rs/keyring"], sourcemap: "linked" });
  if (!built.success) throw new AggregateError(built.logs, `el: ${entry} didn't build`);
}

export async function buildEl(): Promise<string> {
  fs.rmSync(out, { recursive: true, force: true });
  await Promise.all([
    bundle("main-el.ts", "main.js", "cjs"),
    bundle("preload-el.ts", "preload.cjs", "cjs"),
    bundle("keys-worker-el.ts", "keys.mjs", "esm"),
    bundle("search-worker-el.ts", "search.mjs", "esm"),
  ]);
  fs.cpSync(path.join(desktop, "assets"), path.join(out, "assets"), { recursive: true });
  fs.writeFileSync(path.join(out, "package.json"), `${JSON.stringify({ name: "channels", productName: "Channels", version: pkg.version, main: "main.js" }, null, 2)}\n`);
  return out;
}

const [command = "dev", ...rest] = process.argv.slice(2);

if (command === "build") console.log(`el: built ${await buildEl()}`);
else if (command === "dev") {
  const packages = path.join(repo, "packages");
  buildIfStale("the UI", path.join(ui, "index.html"), [path.join(repo, "ui", "src"), path.join(repo, "ui", "index.html"), packages], "ui:build");
  buildIfStale("the kiwi CLI", path.join(repo, "dist", "kiwi"), [path.join(repo, "src"), packages], "build");
  await buildEl();
  const electron = (await import("electron")).default as unknown as string;
  const env = { ...process.env, KIWI_EL_UI: ui, KIWI_HOME: process.env["KIWI_HOME"] ?? path.join(desktop, "release-el", "kiwi-home") };
  const child = spawn(electron, [out, ...rest], { stdio: "inherit", env });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
} else throw new Error(`el: ${command} isn't a command; use dev or build`);
