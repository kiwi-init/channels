import fs from "node:fs";
import path from "node:path";

const LOG = /\.log(\.\d+)?$/;

export function logFiles(dir: string, skip: readonly string[] = []): { path: string; bytes: number }[] {
  const found: { path: string; bytes: number }[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      // Gone or unreadable while walking: it holds no logs we can count.
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (skip.includes(full)) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && LOG.test(e.name)) found.push({ path: full, bytes: fs.statSync(full, { throwIfNoEntry: false })?.size ?? 0 });
    }
  };
  walk(dir);
  return found.sort((a, b) => b.bytes - a.bytes);
}
