import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { ownHome, PERSON_ENV, runsKiwi } from "./kiwi-home.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

const mine = userInfo().homedir;
const REFUSED = "this person's own home";

test("a command gets the test's home under both names, whatever the session around it exports", () => {
  const both = { KIWI_HOME: "/tmp/scratch", CHANNELS_HOME: "/tmp/scratch", [PERSON_ENV]: mine };
  expect(ownHome({ KIWI_HOME: "/tmp/scratch", CHANNELS_HOME: join(mine, ".kiwi") })).toEqual(both);
  expect(ownHome({ KIWI_HOME: "/tmp/scratch" })).toEqual(both);
  expect(ownHome({ CHANNELS_HOME: "/tmp/scratch" })).toEqual(both);
  expect(process.env["CHANNELS_HOME"]).toBeUndefined();
});

test("a command never starts in the person's own home", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-own-home-"));
  try {
    symlinkSync(mine, join(dir, "link"));
    for (const env of [{ KIWI_HOME: join(mine, ".kiwi") }, { CHANNELS_HOME: join(mine, ".channels") }, { KIWI_HOME: join(dir, "link", ".kiwi") }]) expect(() => ownHome(env)).toThrow(REFUSED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const env of [{}, { HOME: "/tmp/scratch" }, { KIWI_HOME: ".kiwi" }, { KIWI_HOME: "", CHANNELS_HOME: "scratch" }]) expect(() => ownHome(env)).toThrow("names its scratch home");
  expect(runsKiwi(["bun", "src/cli/main.ts", "upgrade"])).toBe(true);
  expect(runsKiwi(kiwiCmd(["status"]))).toBe(true);
  expect(runsKiwi(kiwiCmd(["create", "x"]))).toBe(true);
  expect(() => spawnOwned(kiwiCmd(["--version"]), { env: { ...process.env, KIWI_HOME: join(mine, ".kiwi") } })).toThrow(REFUSED);
});

test("a command that starts Kiwi again still knows whose home is the person's, also when the test sets HOME", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-own-home-"));
  const again = `import { ownHome } from ${JSON.stringify(join(import.meta.dir, "kiwi-home.ts"))}; ownHome({ KIWI_HOME: process.argv[1] });`;
  const asked = async (home: string) => {
    const env = ownHome({ ...process.env, HOME: dir, USERPROFILE: dir, KIWI_HOME: join(dir, ".kiwi") });
    const p = spawnOwned([process.execPath, "-e", again, home], { env, stdout: "ignore", stderr: "pipe" });
    return { err: await new Response(p.stderr).text(), exit: await p.exited };
  };
  try {
    expect(await asked(join(dir, ".kiwi"))).toEqual({ err: "", exit: 0 });
    expect((await asked(join(mine, ".kiwi"))).err).toContain(REFUSED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
