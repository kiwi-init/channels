import { spawnOwnedSync } from "./owned.ts";
import { expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(60_000);

const pack = (env: Record<string, string>) =>
  spawnOwnedSync(["bun", "desktop/scripts/el-pack.ts", "--platform", "mac", "--kind", "release"], { env: { PATH: process.env["PATH"] ?? "", REHEARSAL: "false", ...env } });

test("a tag release without the Mac signing secrets fails instead of publishing an unsigned app", () => {
  const r = pack({});
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("a release can't ship an unsigned Mac app");
});

test("a tag release that is signed but can't be notarized fails too", () => {
  const r = pack({ EL_SIGN: "1" });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("signing without notarizing");
});
