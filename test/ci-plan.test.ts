import { spawnOwnedSync } from "./owned.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Step {
  id?: string;
  run?: string;
}

type Workflow = { jobs: Record<string, { steps?: Step[] }> };
const sides = await Promise.all(
  [".github/workflows/ci.yml", ".depot/workflows/ci.yml"].map(async (path) => {
    const ci = Bun.YAML.parse(await Bun.file(path).text()) as Workflow;
    const script = ci.jobs.plan?.steps?.find((s) => s.id === "plan")?.run;
    if (!script) throw new Error(`${path}'s plan job has no step with id plan; update this test`);
    return { path, ci, script };
  }),
);

function plan(env: Record<string, string>): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const side of sides) for (const [job, on] of Object.entries(planOf(side.script, env))) merged[job] = (merged[job] ?? false) || on;
  return merged;
}

function planOf(script: string, env: Record<string, string>): Record<string, boolean> {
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

  test("a release's stamp PR also runs cli / macos, the release's Mac tests and binary check, before the tag", () => {
    for (const title of ["kiwi 2026.11.10", "kiwi 2026.12.0-rc.2"]) expect(picked(plan({ EVENT: "pull_request", TITLE: title }))).toEqual(["static", "test-unit", "cli-macos"]);
    for (const title of ["kiwi 2026.11", "Docs: kiwi 2026.11.1", "kiwi 2026.11.10 and more"]) expect(picked(plan({ EVENT: "pull_request", TITLE: title }))).toEqual(["static", "test-unit"]);
  });

  test("a dispatch runs the jobs it names, a named distros takes its linux producer unless release is set, an unnamed dispatch skips optional jobs, and a push runs the core legs", () => {
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "cli-macos,build" }))).toEqual(["build", "cli-macos"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "desktop-distros" }))).toEqual(["desktop-linux", "desktop-distros"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "desktop-distros", RELEASE: "2026.12.7" }))).toEqual(["desktop-distros"]);
    const push = plan({ EVENT: "push" });
    expect(Object.keys(push).filter((k) => !push[k])).toEqual(["shots", "desktop-distros", "android", "desktop-windows", "desktop-el-pack", "ios"]);
    const unnamed = picked(plan({ EVENT: "workflow_dispatch", JOBS: "" }));
    expect(unnamed).not.toContain("desktop-distros");
    expect(unnamed).not.toContain("shots");
  });

  test("dispatch-only jobs run when named and unknown job names fail", () => {
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "shots" }))).toEqual(["shots"]);
    expect(picked(plan({ EVENT: "workflow_dispatch", JOBS: "ios,android" }))).toEqual(["android", "ios"]);
    expect(() => plan({ EVENT: "workflow_dispatch", JOBS: "iphone" })).toThrow("no job named iphone");
  });

  test("GitHub Actions plans only the jobs it has, and Depot CI only its Mac jobs", () => {
    for (const { path, ci, script } of sides) {
      const own = Object.keys(ci.jobs).filter((j) => j !== "plan" && j !== "ci-ok");
      expect(Object.keys(planOf(script, { EVENT: "push" })).sort(), path).toEqual(own.sort());
    }
  });
});
