import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { VERSION } from "../../src/version.ts";
import { RELEASE_ID } from "./bundle-ids.ts";
import { BREEZE_DARK_APPS, darkIcon } from "./linux-files.ts";

export function versionProblems(text: string, version: string): string[] {
  const parsed: unknown = JSON.parse(text);
  const v = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (v["identifier"] !== RELEASE_ID) problems.push(`version.json names ${String(v["identifier"])}, not ${RELEASE_ID}`);
  if (v["channel"] !== "stable") problems.push(`version.json's channel is ${String(v["channel"])}, not stable`);
  if (v["version"] !== version) problems.push(`version.json says ${String(v["version"])}, not ${version}`);
  return problems;
}

export const missingDarkIcons = (resources: string): string[] =>
  BREEZE_DARK_APPS.map(({ dir }) => darkIcon(dir))
    .filter((file) => !fs.existsSync(path.join(resources, file)))
    .map((file) => `${file} is missing: Breeze Dark's taskbar would show the light icon`);

if (import.meta.main) {
  const resources = process.argv[2];
  if (!resources) {
    console.error("usage: bun desktop/scripts/el-release-check.ts RESOURCES: a packed Electron app's resources folder");
    process.exit(2);
  }
  const problems = versionProblems(fs.readFileSync(path.join(resources, "version.json"), "utf8"), VERSION);
  // The app carries the Rust CLI (channels.zst) or the TypeScript kiwi (kiwi.zst); KIWI_CLI=rust demands the first.
  const win = process.platform === "win32" ? ".exe" : "";
  if (process.platform === "linux") problems.push(...missingDarkIcons(resources));
  const exe = fs.existsSync(path.join(resources, `channels${win}.zst`)) ? `channels${win}` : `kiwi${win}`;
  if (process.env["KIWI_CLI"] === "rust" && !exe.startsWith("channels")) problems.push("KIWI_CLI=rust, but the app carries the TypeScript kiwi.zst, not channels.zst");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "kiwi-el-check-"));
  try {
    const kiwi = path.join(dir, exe);
    fs.writeFileSync(kiwi, Bun.zstdDecompressSync(fs.readFileSync(path.join(resources, `${exe}.zst`))), { mode: 0o755 });
    const said = execFileSync(kiwi, ["--version"], { encoding: "utf8" }).trim();
    if (!said.includes(VERSION)) problems.push(`the bundled kiwi says "${said}", not ${VERSION}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (process.platform !== "win32") {
    const tools = Bun.spawnSync(["bun", path.join(import.meta.dir, "own-tools-check.ts"), resources], { stdio: ["ignore", "inherit", "inherit"] });
    if (tools.exitCode !== 0) problems.push("own-tools-check found the app's tmux or libkiwi-vt wrong");
  }
  for (const p of problems) console.error(`el-release-check: ${p}`);
  if (problems.length) process.exit(1);
  console.log(`el-release-check: ${resources} is a stable ${RELEASE_ID} ${VERSION} with a kiwi that runs`);
}
