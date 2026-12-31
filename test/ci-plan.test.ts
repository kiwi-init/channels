import { spawnOwnedSync } from "./owned.ts";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000);

interface Step {
  id?: string;
  run?: string;
}

type Workflow = { jobs: Record<string, { needs?: string | string[]; steps?: Step[] }> };
const ci = Bun.YAML.parse(await Bun.file(".github/workflows/ci.yml").text()) as Workflow;
const script = ci.jobs.plan?.steps?.find((s) => s.id === "plan")?.run ?? "";
if (!script) throw new Error("ci.yml's plan job has no step with id plan; update this test");

function plan(env: Record<string, string>): Record<string, boolean> {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-ci-plan-"));
  const out = join(dir, "out");
  try {
    const run = spawnOwnedSync(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, ...env } });
    if (run.exitCode !== 0) throw new Error(run.stdout.toString() + run.stderr.toString());
    return JSON.parse(readFileSync(out, "utf8").replace(/^run=/, "")) as Record<string, boolean>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const picked = (r: Record<string, boolean>): string[] => Object.keys(r).filter((k) => r[k]);

describe("which jobs CI runs (T5174)", () => {
  test("a pull request runs repo / static and test / unit", () => {
    expect(picked(plan({ EVENT: "pull_request", TITLE: "Linux: a kiwi:// link raises the running window" }))).toEqual(["static", "test-unit"]);
  });

  test("Mac jobs run only when named: no pull request, stamp PR or push waits for a Mac", () => {
    expect(picked(plan({ EVENT: "pull_request", TITLE: "kiwi 2026.12.0-rc.2" }))).toEqual(["static", "test-unit"]);
    for (const job of ["desktop-mac", "cli-macos", "update-keeps-mac"]) expect(picked(plan({ EVENT: "push" }))).not.toContain(job);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "desktop-mac,cli-macos" }))).toEqual(["desktop-mac", "cli-macos"]);
  });

  test("a dispatch runs the jobs it names, a named distros takes its linux producer unless release is set, an unnamed dispatch skips optional jobs, and a push runs the core legs", () => {
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "cli-macos,build" }))).toEqual(["build", "cli-macos"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "desktop-distros" }))).toEqual(["desktop-linux", "desktop-distros"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "desktop-distros", RELEASE: "2026.12.7" }))).toEqual(["desktop-distros"]);
    const push = plan({ EVENT: "push" });
    expect(Object.keys(push).filter((k) => !push[k])).toEqual(["desktop-mac", "cli-macos", "shots", "desktop-distros", "ios", "android", "desktop-windows", "desktop-el-pack", "update-keeps-mac"]);
    const unnamed = picked(plan({ EVENT: "workflow_dispatch", JOBS: "" }));
    expect(unnamed).not.toContain("desktop-distros");
    expect(unnamed).not.toContain("shots");
  });

  test("dispatch-only jobs run when named and unknown job names fail", () => {
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "shots" }))).toEqual(["shots"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "ios,android" }))).toEqual(["ios", "android"]);
    expect(() => plan({ EVENT: "workflow_dispatch", JOBS: "iphone" })).toThrow("no job named iphone");
  });

  test("the plan and ci-ok cover every job", () => {
    const own = Object.keys(ci.jobs).filter((j) => j !== "plan" && j !== "ci-ok");
    expect(Object.keys(plan({ EVENT: "push" })).sort()).toEqual(own.sort());
    expect([ci.jobs["ci-ok"]?.needs ?? []].flat().sort()).toEqual(["plan", ...own].sort());
  });
});
