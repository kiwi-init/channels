import fs from "node:fs";

import type { SearchWorker } from "./search-host.ts";

export interface SearchSpawn {
  files: readonly string[];
  spawn(file: string): SearchWorker;
}

let chosen: SearchSpawn | null = null;

export const chooseSearchSpawn = (next: SearchSpawn): void => void (chosen = next);

export function searchWorker(): { file: string; spawn: () => SearchWorker } | null {
  const c = chosen;
  const file = c?.files.find((f) => fs.existsSync(f));
  return c && file ? { file, spawn: () => c.spawn(file) } : null;
}
