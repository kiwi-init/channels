import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { brokenLaunchers, classify, judge, kiwiBinaries, launcherTargets, pathLines, report } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-test-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("a measure over its budget fails, one under its target passes clean, one in between is only off target", () => {
  const findings = judge(
    { a: 3, b: 1, c: 2, d: 50, missing: 9 },
    {
      budgets: {
        a: { max: 2, unit: "", what: "a" },
        b: { max: 2, target: 1, unit: "", what: "b" },
        c: { max: 2, target: 1, unit: "", what: "c" },
        d: { min: 100, max: 1000, unit: "MB", what: "d" },
        e: { max: 1, unit: "", what: "not measured" },
      },
    },
  );
  expect(findings.map((f) => [f.metric, f.over, f.offTarget])).toEqual([
    ["a", true, false],
    ["b", false, false],
    ["c", false, true],
    ["d", true, false],
  ]);
  const text = report(findings, ["two kiwi copies"], "");
  expect(text).toContain("**2 budgets broken.**");
  expect(text).toContain("- two kiwi copies");
});

test("processes are told apart by what they run", () => {
  expect(classify("/home/u/.kiwi/bin/kiwi", ["/home/u/.kiwi/bin/kiwi", "daemon"], "/stub")).toEqual({ kind: "kiwi", role: "daemon" });
  expect(classify("/home/u/.kiwi/bin/kiwi", ["kiwi", "run", "--harness", "claude"], "/stub")).toEqual({ kind: "kiwi", role: "runner" });
  expect(classify("/data/bin/kiwi-2026.12.7 (deleted)", ["kiwi-2026.12.7", "hook", "listen"], "/stub")).toEqual({ kind: "kiwi", role: "hook" });
  expect(classify("/usr/bin/bun", ["bun", "/stub/claude", "-p"], "/stub")).toEqual({ kind: "harness", role: "harness" });
  expect(classify("/tmp/x/channels", ["/tmp/x/channels --type=renderer --lang=en"], "/stub")).toEqual({ kind: "app", role: "app renderer" });
  expect(classify("/usr/bin/git", ["git", "status"], "/stub")).toEqual({ kind: "other", role: "git" });
});

test("a launcher that starts a file that is gone is found, a working one and a symlink to a real file are not", () => {
  const dir = scratch();
  const real = path.join(dir, "real-kiwi");
  fs.writeFileSync(real, "x");
  fs.writeFileSync(path.join(dir, "kiwi"), `#!/bin/sh\nbun='${real}'\ncli='${dir}/gone/kiwi.js'\nexec "$bun" "$cli" "$@"\n`);
  fs.writeFileSync(path.join(dir, "shim"), `#!/bin/sh\nexec ${real} "$@"\n`);
  fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "dangling"));
  fs.symlinkSync(real, path.join(dir, "fine"));
  const broken = brokenLaunchers([dir, path.join(dir, "no-such-folder")]).sort();
  expect(broken).toEqual([`${dir}/dangling links to ${dir}/nowhere, which is gone`, `${dir}/kiwi starts ${dir}/gone/kiwi.js, which is gone`]);
  expect(launcherTargets("ELF binary")).toEqual([]);
});

test("copies of the kiwi binary are counted wherever they sit, small files and other names are not", () => {
  const home = scratch();
  for (const f of [".kiwi/bin/kiwi", ".local/share/app/bin/kiwi-2026.12.7"]) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), Buffer.alloc(2 * 1024 * 1024), { mode: 0o755 });
  }
  fs.writeFileSync(path.join(home, ".kiwi/bin/kiwi.log"), "small", { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".kiwi/bin/kiwi-data"), Buffer.alloc(2 * 1024 * 1024), { mode: 0o644 });
  expect(kiwiBinaries(home).sort()).toEqual([path.join(home, ".kiwi/bin/kiwi"), path.join(home, ".local/share/app/bin/kiwi-2026.12.7")]);
});

test("PATH lines for ~/.kiwi/bin are counted per profile, comments aside", () => {
  const home = scratch();
  fs.writeFileSync(path.join(home, ".bashrc"), '# Added by the Channels app: it keeps ~/.kiwi/bin current.\nexport PATH="$HOME/.kiwi/bin:$PATH"\nexport PATH="$HOME/.kiwi/bin:$PATH"\n');
  fs.writeFileSync(path.join(home, ".profile"), "export EDITOR=vi\n");
  expect(pathLines(home)).toEqual({ ".bashrc": 2 });
});
