import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ownVtPath, ownTmuxPath, TMUX_VERSION } from "@kiwi/core/node/own-tools.ts";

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

async function keep(bundled: string, dest: string): Promise<string | null> {
  const want = await sha256(bundled);
  if (!want) return null;
  if ((await sha256(dest)) === want) return dest;
  await place(bundled, dest);
  return dest;
}

export function keepTmux(bundled: string, home: string, version: string = TMUX_VERSION): Promise<string | null> {
  return keep(bundled, ownTmuxPath(home, version));
}

export function keepVtLibrary(bundled: string, home: string, platform: string = process.platform): Promise<string | null> {
  return keep(bundled, ownVtPath(home, platform));
}
