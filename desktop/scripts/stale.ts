import fs from "node:fs";
import path from "node:path";

function newest(at: string): number {
  const st = fs.statSync(at, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.mtimeMs;
  let most = 0;
  for (const name of fs.readdirSync(at)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    most = Math.max(most, newest(path.join(at, name)));
  }
  return most;
}

export function stale(out: string, from: readonly string[]): boolean {
  const built = fs.statSync(out, { throwIfNoEntry: false });
  if (!built) return true;
  return from.some((at) => newest(at) > built.mtimeMs);
}
