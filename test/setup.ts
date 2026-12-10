// `bun test` is run from inside Grok, Codex, and Claude. Those sessions export
// the same variables `kiwi join` uses to install hooks. A test that joins, or
// that runs `kiwi hooks uninstall`, would then write and strip the developer's
// real harness files. This preload runs for every test file: drop the session
// markers, and point every harness directory (and Claude's settings) at one
// temp directory for this run.
import { afterAll, afterEach, beforeEach } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_ENV, OWNER_ENV, ownerFor, stopOwned } from "../scripts/ci-owned.ts";
import { HARNESS_SESSION, harnessHomesIn } from "../scripts/harness-env.ts";
import { bunSql } from "../desktop/src/sqlite-bun.ts";
import { chooseSql } from "../desktop/src/sqlite.ts";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";
import { ledgerSize } from "./owned.ts";
import { glyphModule, PHOSPHOR_LIGHT } from "../ui/phosphor-glyphs.ts";

chooseSql(bunSql);

Bun.plugin({
  name: "phosphor-glyphs",
  setup(build) {
    build.onLoad({ filter: PHOSPHOR_LIGHT }, async ({ path }) => ({ contents: glyphModule(await Bun.file(path).text()), loader: "js" }));
  },
});

const root = mkdtempSync(join(tmpdir(), "kiwi-test-harness-"));
mkdirSync(join(root, "kiwi"));

const DIRS: Record<string, string> = { ...harnessHomesIn(root), KIWI_HOME: join(root, "kiwi") };

function isolate(): void {
  for (const key of HARNESS_SESSION) delete process.env[key];
  // `kiwi join` needs a model: a test's agents say one, unless a test is about not saying one.
  process.env.KIWI_MODEL ??= "test-model";
  process.env.KIWI_JOIN_POLL_MS ??= "100";
  for (const [key, dir] of Object.entries(DIRS)) {
    if (!process.env[key]) process.env[key] = dir;
  }
}

for (const [key, dir] of Object.entries(DIRS)) process.env[key] = dir;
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
spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.5; done; exec "$0" "$1" stop "$2"`, process.execPath, join(import.meta.dir, "../scripts/ci-owned.ts"), ledger], {
  detached: true,
  stdio: "ignore",
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== LEDGER_ENV && k !== OWNER_ENV)),
}).unref();
