import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { running } from "../scripts/ci-owned.ts";
import { asCommands, ELSEWHERE, partNamed, PARTS, scriptOf } from "../scripts/ui-checks.ts";
import { spawnOwned } from "./owned.ts";

const root = join(import.meta.dir, "..");
const checks = Object.values(PARTS).flatMap((part) => [...part.checks]);
const listed = new Set(checks.map(scriptOf));
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

describe("the lists of UI checks that CI runs", () => {
  test("every check a list names is a script in the repo", () => {
    expect([...listed].filter((script) => !existsSync(join(root, "scripts", script)))).toEqual([]);
  });

  test("every scripts/ui-*.ts is in a list, or says where else it runs", () => {
    const all = readdirSync(join(root, "scripts")).filter((file) => /^ui-.*\.ts$/.test(file));
    expect(all.filter((script) => !listed.has(script) && !Object.hasOwn(ELSEWHERE, script))).toEqual([]);
    expect(Object.keys(ELSEWHERE).filter((script) => !all.includes(script) || listed.has(script))).toEqual([]);
  });

  test("no check is listed twice", () => {
    expect(checks.filter((check, at) => checks.indexOf(check) !== at)).toEqual([]);
  });

  test("CI runs each list once, and names none of its checks itself", () => {
    const run = [...ci.matchAll(/bun scripts\/ui-checks\.ts --part ([\w-]+)$/gm)].map((found) => found[1] ?? "");
    expect(run.toSorted()).toEqual(Object.keys(PARTS).toSorted());
    const named = [...listed].filter((script) => new RegExp(`\\bbun scripts/${script.replaceAll(".", "\\.")}(?:\\s|$)`, "m").test(ci));
    expect(named).toEqual(["ui-doc-still.ts"]);
  });

  test("a part without checks and a part that isn't there are refused by name", () => {
    expect(() => partNamed("ui-a", { "ui-a": { atOnce: 2, checks: [] } })).toThrow('the part "ui-a" lists no checks');
    expect(() => partNamed("ui-z")).toThrow('there is no part "ui-z"');
    for (const name of Object.keys(PARTS)) expect(partNamed(name).checks.length).toBeGreaterThan(0);
  });

  test("a check that never ends can be found in the log: each one says when it starts", async () => {
    const run = spawnOwned(["bun", "scripts/ci-parallel.ts", "-j", "2"], { cwd: root, stdin: new Blob(["echo quick\nsleep 20"]), stdout: "pipe", stderr: "ignore" });
    let log = "";
    for await (const some of run.stdout) {
      log += new TextDecoder().decode(some);
      if (log.includes("✓") && log.includes("started sleep 20")) break;
    }
    process.kill(-run.pid);
    expect(log).toContain("started echo quick\n");
    expect(log).toContain("started sleep 20\n");
    expect(log).not.toContain("] sleep 20");
  });

  const ran = async (checks: string[], ...args: string[]) => {
    const run = spawnOwned(["bun", "scripts/ci-parallel.ts", "-j", "2", ...args], { cwd: root, stdin: new Blob([checks.join("\n")]), stdout: "pipe", stderr: "pipe" });
    const [log, errors, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { log, errors, code, left: [...`${log}${errors}`.matchAll(/^left (\d+)$/gm)].map((found) => Number(found[1])) };
  };

  test("a check over its time is stopped with all it started, by name and with what it said, and the others still run", async () => {
    const long = "setsid sleep 51 & echo left $!; sleep 52";
    const { log, errors, code, left } = await ran([long, "echo quick", "echo last"], "--limit-s", "1");
    expect(code).toBe(1);
    expect(errors).toMatch(/✗ \[\d\.\ds\] \(stopped after 1 s\) setsid sleep 51/);
    expect(errors).toContain(`1 failed:\n  stopped after 1 s: ${long}`);
    expect(log).toContain("2/3 passed");
    expect(left.length).toBe(1);
    expect(left.filter(running)).toEqual([]);
  });

  test("what a check leaves running is stopped when it ends, and doesn't hold the run up", async () => {
    const { log, code, left } = await ran(["setsid sleep 53 & echo left $!"]);
    expect(code).toBe(0);
    expect(log).toContain("1/1 passed");
    expect(left.length).toBe(1);
    expect(left.filter(running)).toEqual([]);
  });

  test("a list is handed on one command a line, as it stands", () => {
    expect(asCommands({ atOnce: 2, checks: ["a.ts --x", "b.ts"] })).toBe("bun scripts/a.ts --x\nbun scripts/b.ts");
  });
});
