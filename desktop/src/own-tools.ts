import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ownGhosttyVtPath, ownTmuxPath } from "@kiwi/core/own-tools.ts";
import { childEnv } from "./child-env.ts";

const SAYS = /^tmux (\d+\.\d+[a-z]?)$/;

function tmuxVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ["-V"], { timeout: 5_000, env: childEnv() }, (err, stdout) => resolve(err ? null : (SAYS.exec(stdout.trim())?.[1] ?? null)));
  });
}

async function sha256(file: string): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(await fs.promises.readFile(file))
      .digest("hex");
  } catch {
    // No copy there yet, or one nobody can read: it gets placed again.
    return null;
  }
}

async function place(from: string, dest: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.new-${process.pid}-${randomUUID()}`;
  try {
    await fs.promises.copyFile(from, tmp);
    await fs.promises.chmod(tmp, 0o755);
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

export async function keepTmux(bundled: string, home: string): Promise<string | null> {
  const version = await tmuxVersion(bundled);
  if (!version) return null;
  const dest = ownTmuxPath(home, version);
  if ((await tmuxVersion(dest)) === version) return dest;
  await place(bundled, dest);
  return dest;
}

export async function keepGhosttyVt(bundled: string, home: string, platform: string = process.platform): Promise<string | null> {
  const want = await sha256(bundled);
  if (!want) return null;
  const dest = ownGhosttyVtPath(home, platform);
  if ((await sha256(dest)) === want) return dest;
  await place(bundled, dest);
  return dest;
}
