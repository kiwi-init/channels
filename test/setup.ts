// `bun test` is run from inside Grok, Codex, and Claude. Those sessions export
// the same variables `kiwi join` uses to install hooks. A test that joins, or
// that runs `kiwi hooks uninstall`, would then write and strip the developer's
// real harness files. This preload runs for every test file: drop the session
// markers, and point every harness directory (and Claude's settings) at one
// temp directory for this run.
import { afterAll, afterEach, beforeEach } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_DIR, LEDGER_ENV, ledgerLine, OWNER_ENV, ownerFor, RUN_ENV, running, stopOwned } from "../scripts/ci-owned.ts";
import { HARNESS_SESSION, harnessHomesIn } from "../scripts/harness-env.ts";
import { bunSql } from "../desktop/src/sqlite-bun.ts";
import { chooseSql } from "../desktop/src/sqlite.ts";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";
import { notePerson } from "./kiwi-home.ts";
import { ledgerSize } from "./owned.ts";
import { glyphModule, PHOSPHOR_LIGHT } from "../ui/phosphor-glyphs.ts";

notePerson();
chooseSql(bunSql);

Bun.plugin({
  name: "phosphor-glyphs",
  setup(build) {
    build.onLoad({ filter: PHOSPHOR_LIGHT }, async ({ path }) => ({ contents: glyphModule(await Bun.file(path).text()), loader: "js" }));
  },
});

if (process.env[RUN_ENV]) appendFileSync(process.env[RUN_ENV], ledgerLine(process.pid, false, ["test worker"]));
const root = mkdtempSync(join(tmpdir(), HARNESS_DIR));
writeFileSync(join(root, "pid"), String(process.pid));
mkdirSync(join(root, "kiwi"));

const ownerOf = (dir: string): number => {
  try {
    return Number(readFileSync(join(dir, "pid"), "utf8"));
  } catch {
    // A run that hasn't written its pid yet, or one from before runs wrote it: only its age can tell.
    return 0;
  }
};
const daysOld = (dir: string): boolean => {
  try {
    return Date.now() - statSync(dir).mtimeMs > 86_400_000;
  } catch {
    // Gone already: nothing to sweep.
    return false;
  }
};
for (const name of readdirSync(tmpdir())) {
  const dir = join(tmpdir(), name);
  if (!name.startsWith(HARNESS_DIR) || dir === root) continue;
  const pid = ownerOf(dir);
  if (pid ? running(pid) : !daysOld(dir)) continue;
  if ((statSync(join(dir, "spawns.jsonl"), { throwIfNoEntry: false })?.size ?? 0) > 0) await stopOwned(join(dir, "spawns.jsonl"), 0, { sweep: true });
  rmSync(dir, { recursive: true, force: true });
}

const DIRS: Record<string, string> = { ...harnessHomesIn(root), KIWI_HOME: join(root, "kiwi") };

function isolate(): void {
  for (const key of HARNESS_SESSION) delete process.env[key];
  // `kiwi join` needs a model: a test's agents say one, unless a test is about not saying one.
  process.env.KIWI_MODEL ??= "test-model";
  process.env.KIWI_JOIN_POLL_MS ??= "100";
  process.env.KIWI_RELAY ||= "http://127.0.0.1:9";
  for (const [key, dir] of Object.entries(DIRS)) {
    if (!process.env[key]) process.env[key] = dir;
  }
}

for (const [key, dir] of Object.entries(DIRS)) process.env[key] = dir;
delete process.env["CHANNELS_HOME"];
process.env[SOURCE_HOOKS_ENV] = "1";
isolate();
beforeEach(isolate);

const ledger = join(root, "spawns.jsonl");
const fileOwner = ownerFor(ledger, "file");
process.env[LEDGER_ENV] = ledger;
process.env[OWNER_ENV] = fileOwner;
let testFrom = 0;
let tests = 0;
beforeEach(() => {
  process.env[LEDGER_ENV] = ledger;
  process.env[OWNER_ENV] = ownerFor(ledger, `test-${++tests}`);
  testFrom = ledgerSize(ledger);
});
afterEach(async () => {
  const owner = process.env[OWNER_ENV];
  process.env[OWNER_ENV] = fileOwner;
  await stopOwned(ledger, testFrom, { owner });
});
afterAll(async () => {
  await stopOwned(ledger, 0, { sweep: true });
});
spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done; "$0" "$1" stop "$2"; rm -rf "$3"`, process.execPath, join(import.meta.dir, "../scripts/ci-owned.ts"), ledger, root], {
  detached: true,
  stdio: "ignore",
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== LEDGER_ENV && k !== OWNER_ENV)),
}).unref();
