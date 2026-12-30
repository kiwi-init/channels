import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOwned } from "./owned.ts";

const MODULE = join(import.meta.dir, "../src/headless/spawned.ts");

test("agents spawned by several processes at the same time are all kept, with the roles the daemon wrote", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiwi-spawned-list-"));
  const list = join(home, "agents", "spawned.json");
  const wren = { alias: "lab", as: "wren", by: "bee", at: 1, role: "security" };
  try {
    mkdirSync(join(home, "agents"));
    writeFileSync(list, JSON.stringify([wren]));
    const names = ["a", "b", "c", "d"].map((p) => Array.from({ length: 10 }, (_, n) => `${p}${n}`));
    const runs = names.map((mine) => {
      const code = `const { noteSpawned } = await import(${JSON.stringify(MODULE)}); for (const n of ${JSON.stringify(mine)}) noteSpawned("lab", n, "bee");`;
      return spawnOwned([process.execPath, "-e", code], { env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home } });
    });
    expect(await Promise.all(runs.map((r) => r.exited))).toEqual([0, 0, 0, 0]);
    const kept = JSON.parse(readFileSync(list, "utf8")) as (typeof wren)[];
    expect(kept.map((e) => e.as).toSorted()).toEqual(["wren", ...names.flat()].toSorted());
    expect(kept.find((e) => e.as === "wren")).toEqual(wren);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
