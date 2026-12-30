import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("the test runner notes whose home it is when it starts, over an old note, and a command one deeper keeps to it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-own-home-"));
  const [person, old, scratch] = ["person", "old", "scratch"].map((name) => join(dir, name)) as [string, string, string];
  const guard = JSON.stringify(join(import.meta.dir, "kiwi-home.ts"));
  const said = `(home) => { try { ownHome({ KIWI_HOME: home + "/.kiwi" }); return "let in"; } catch (e) { return e.message.includes(${JSON.stringify(REFUSED)}) ? "refused" : e.message; } }`;
  const homes = JSON.stringify([person, old, scratch]);
  const deeper = `import { ownHome } from ${guard}; console.log(JSON.stringify(${homes}.map(${said})));`;
  writeFileSync(
    join(dir, "inner.test.ts"),
    `import { expect, test } from "bun:test";
import { ownHome } from ${guard};
test("inner", () => {
  expect(${homes}.map(${said})).toEqual(["refused", "let in", "let in"]);
  const env = ownHome({ ...process.env, HOME: ${JSON.stringify(scratch)}, USERPROFILE: ${JSON.stringify(scratch)}, KIWI_HOME: ${JSON.stringify(join(scratch, ".kiwi"))} });
  const p = Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(deeper)}], { env });
  expect(JSON.parse(p.stdout.toString())).toEqual(["refused", "let in", "let in"]);
});
`,
  );
  try {
    const p = spawnOwned([process.execPath, "test", "--preload", join(import.meta.dir, "setup.ts"), "./inner.test.ts"], {
      cwd: dir,
      env: { ...process.env, HOME: person, USERPROFILE: person, [PERSON_ENV]: old },
      stdout: "ignore",
      stderr: "pipe",
    });
    const err = await new Response(p.stderr).text();
    expect([await p.exited, err]).toEqual([0, expect.stringContaining("1 pass")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
