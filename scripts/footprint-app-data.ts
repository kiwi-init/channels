import fs from "node:fs";
import path from "node:path";

const OURS = /^com\.kiwiinit\.channels/;

export function appDataDirs(home: string, depth = 4): string[] {
  const found: string[] = [];
  const walk = (dir: string, left: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // Gone or unreadable: no app folder in it.
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "Applications") continue;
      const full = path.join(dir, e.name);
      if (OURS.test(e.name)) found.push(full);
      else if (left > 1) walk(full, left - 1);
    }
  };
  walk(home, depth);
  return found.sort();
}

function bytesIn(dir: string): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    // Gone while walking: it holds nothing.
    return 0;
  }
  if (!st.isDirectory()) return st.blocks * 512;
  let total = st.blocks * 512;
  for (const name of fs.readdirSync(dir)) total += bytesIn(path.join(dir, name));
  return total;
}

export const appDataBytes = (home: string): number => appDataDirs(home).reduce((sum, dir) => sum + bytesIn(dir), 0);
