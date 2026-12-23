import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLock } from "../config/file.ts";
import { home, writePrivate } from "../config/paths.ts";

interface Spawned {
  alias: string;
  as: string;
  by: string;
  at: number;
}

const file = () => join(home(), "agents", "spawned.json");

function readAll(): Spawned[] {
  try {
    const parsed = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((e): e is Spawned => !!e && typeof e.alias === "string" && typeof e.as === "string" && typeof e.by === "string") : [];
  } catch {
    // No list yet, or one that can't be read: nothing was spawned here on demand.
    return [];
  }
}

function writeAll(all: Spawned[]): void {
  const path = file();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivate(tmp, JSON.stringify(all, null, 2) + "\n");
  renameSync(tmp, path);
}

function change(edit: (all: Spawned[]) => Spawned[]): void {
  mkdirSync(dirname(file()), { recursive: true });
  withLock(`${file()}.lock`, () => writeAll(edit(readAll())));
}

export function noteSpawned(alias: string, as: string, by: string): void {
  change((all) => [...all.filter((e) => !(e.alias === alias && e.as === as)), { alias, as, by, at: Date.now() }]);
}

export function spawnedHere(alias: string): string[] {
  return readAll()
    .filter((e) => e.alias === alias)
    .map((e) => e.as);
}

export function forgetSpawned(alias: string, as: string): void {
  change((all) => all.filter((e) => !(e.alias === alias && e.as === as)));
}
