import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const NAMES_HOME = /\b(?:KIWI|CHANNELS)_HOME\b["'\]]*\s*(?::(?!\s*undefined)|\?\?=|=(?![=>]))/g;
const MOVES_HOME = /\{[^{}]*\.\.\.process\.env\b[^{}]*\b(?:HOME|USERPROFILE): [^{}]*\}/g;

const insideOwnHome = (text: string, at: number): boolean => {
  const from = text.lastIndexOf("ownHome(", at);
  if (from < 0) return false;
  let depth = 0;
  for (const mark of text.slice(from + "ownHome".length, at)) {
    if (mark === "(") depth++;
    if (mark === ")" && --depth === 0) return false;
  }
  return true;
};

const RUNS_CLI = /\bkiwiCmd\(|["'`/]src\/cli\/main\.ts\b/;
const RUNS_NO_CLI = ["scripts/build-cli.ts"];
const NAMES_ITS_OWN = "desktop/scripts/el.ts";

const looseHomes = (text: string): string[] => [
  ...[...text.matchAll(NAMES_HOME)].filter((m) => !insideOwnHome(text, m.index)).map((m) => m[0]),
  ...[...text.matchAll(MOVES_HOME)].filter((m) => !m[0].includes("...NO_HOME") && !insideOwnHome(text, m.index)).map((m) => m[0]),
];

test("every launch in a script gives Kiwi a home under both names, or takes both away", () => {
  const root = join(import.meta.dir, "..");
  const scripts = ["scripts", "desktop/scripts"].flatMap((dir) => [...new Bun.Glob("**/*.ts").scanSync(join(root, dir))].map((name) => `${dir}/${name.replaceAll("\\", "/")}`));
  const own = scripts.filter((name) => name !== NAMES_ITS_OWN && !/^desktop\/scripts\/(eb|eb-[^/]+|[^/]+-eb)\.ts$/.test(name));
  expect(own.length).toBeGreaterThan(80);
  expect(own.flatMap((name) => looseHomes(readFileSync(join(root, name), "utf8")).map((loose) => `${name}: ${loose}`))).toEqual([]);
  const inherits = (name: string, text: string) => RUNS_CLI.test(text) && !text.includes("ownHome(") && !RUNS_NO_CLI.includes(name);
  expect(own.filter((name) => inherits(name, readFileSync(join(root, name), "utf8")))).toEqual([]);

  const guarded = "spawn(cmd, { env: ownHome({ ...process.env, KIWI_HOME: join(a, b), HOME: a }) });";
  expect(looseHomes(guarded)).toEqual([]);
  for (const loose of [
    "spawn(cmd, { env: { ...process.env, KIWI_HOME: home } });",
    "const env = ownHome({ KIWI_HOME: a }); spawn(cmd, { env: { ...process.env, KIWI_HOME: b } });",
    "spawn(cmd, { env: { ...process.env, CHANNELS_HOME: home } });",
    "process.env.KIWI_HOME = home;",
    'process.env["KIWI_HOME"] ??= home;',
    "const env = { ...process.env, HOME: home };",
  ])
    expect(looseHomes(`${guarded}\n${loose}`)).toHaveLength(1);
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
