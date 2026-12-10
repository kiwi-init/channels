import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { spawnOwnedSync } from "./owned.ts";

export interface NodeRuntime {
  bin: string;
  env: Record<string, string>;
}

const SQLITE = "const { DatabaseSync } = require('node:sqlite'); process.exit(typeof DatabaseSync.prototype.deserialize === 'function' ? 0 : 1)";

function electron(): NodeRuntime | null {
  const dir = join(import.meta.dir, "..", "desktop", "node_modules", "electron");
  if (!existsSync(join(dir, "path.txt"))) return null;
  const bin = join(dir, "dist", readFileSync(join(dir, "path.txt"), "utf8").trim());
  return existsSync(bin) ? { bin, env: { ELECTRON_RUN_AS_NODE: "1" } } : null;
}

const fits = (r: NodeRuntime): boolean => spawnOwnedSync([r.bin, "-e", SQLITE], { env: { ...process.env, ...r.env } }).exitCode === 0;

export function nodeRuntime(): NodeRuntime | null {
  const plain = Bun.which("node");
  const found = [electron(), plain ? { bin: plain, env: {} } : null].find((r): r is NodeRuntime => r !== null && fits(r)) ?? null;
  if (!found && process.env["KIWI_EXPECT_NODE"] === "1")
    throw new Error("no Node with node:sqlite's serialize and deserialize here: fetch Electron (node desktop/node_modules/electron/install.js) or use Node 24");
  return found;
}
