import { expect, test } from "bun:test";

import type { Personality } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";

import { personalityDeleter } from "./personalities.ts";

const own = (id: string): Personality => ({ ...PRESETS[0]!, id, name: id.toUpperCase() });

test("deleting two personalities back to back keeps both deleted, even before the store catches up", async () => {
  let kept = [own("a"), own("b"), own("c")];
  const saved: string[][] = [];
  const remove = personalityDeleter(
    () => kept,
    async (list) => {
      saved.push(list.map((p) => p.id));
      await new Promise((r) => setTimeout(r, 5));
      kept = list;
    },
  );
  await Promise.all([remove("a"), remove("b")]);
  expect(saved).toEqual([["b", "c"], ["c"]]);
  expect(kept.map((p) => p.id)).toEqual(["c"]);
  await remove("c");
  expect(kept).toEqual([]);
});

test("a delete reads the list as it is when it runs, so an edit made meanwhile stays", async () => {
  let kept = [own("a"), own("b")];
  const remove = personalityDeleter(
    () => kept,
    async (list) => {
      kept = list;
    },
  );
  kept = [own("a"), { ...own("b"), name: "Renamed" }];
  await remove("a");
  expect(kept.map((p) => p.name)).toEqual(["Renamed"]);
});

test("a failed save lets the next delete read the store again", async () => {
  let kept = [own("a"), own("b")];
  let fail = true;
  const remove = personalityDeleter(
    () => kept,
    async (list) => {
      if (fail) throw new Error("disk full");
      kept = list;
    },
  );
  await expect(remove("a")).rejects.toThrow("disk full");
  fail = false;
  await remove("b");
  expect(kept.map((p) => p.id)).toEqual(["a"]);
});
