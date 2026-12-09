import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stale } from "../desktop/scripts/stale.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-stale-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const touch = (file: string, at: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  fs.utimesSync(file, at / 1000, at / 1000);
};

describe("the dev shell rebuilds what is missing or older than its source", () => {
  test("missing, older and up to date", () => {
    const src = path.join(dir, "src");
    const out = path.join(dir, "dist", "index.html");
    touch(path.join(src, "a", "b.ts"), 2_000_000);
    expect(stale(out, [src])).toBe(true);
    touch(out, 1_000_000);
    expect(stale(out, [src])).toBe(true);
    touch(out, 3_000_000);
    expect(stale(out, [src])).toBe(false);
    touch(path.join(src, "node_modules", "x.js"), 9_000_000);
    expect(stale(out, [src, path.join(dir, "gone")])).toBe(false);
  });
});
