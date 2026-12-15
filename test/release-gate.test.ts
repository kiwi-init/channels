import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const DEPOT_LEGS = [
  "repo / static",
  "test / unit, 1/3",
  "test / unit, 2/3",
  "test / unit, 3/3",
  "test / flows, 1/2",
  "test / flows, 2/2",
  "build / bundles, app",
  "build / bundles, ui-a",
  "build / bundles, ui-b",
  "build / doc, send",
  "build / doc, edit",
  "build / fuzz",
  "desktop / mac",
  "desktop / linux, ubuntu-24.04",
  "cli / macos",
  "ci-ok",
];
const FULL_LEGS = [...DEPOT_LEGS.map((leg) => `ci / ${leg}`), "desktop / linux, ubuntu-26.04"];

type CheckRun = { name: string; status: string; conclusion: string | null };

function gate(snapshots: CheckRun[][], opts: { ghFails?: boolean; clock?: number[] } = {}, sha = "abc123"): { code: number; out: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "clock.txt"), `${(opts.clock ?? [1_000]).join("\n")}\n`);
  writeFileSync(
    join(bin, "date"),
    '#!/usr/bin/env bash\nif [ "$1" = "+%s" ]; then n=$(cat "$GATE_DIR/tick" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$GATE_DIR/tick"; v=$(sed -n "${n}p" "$GATE_DIR/clock.txt"); [ -z "$v" ] && v=$(tail -n 1 "$GATE_DIR/clock.txt"); echo "$v"; fi\n',
  );
  writeFileSync(join(bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
  snapshots.forEach((runs, i) => writeFileSync(join(dir, `runs-${i + 1}.json`), JSON.stringify({ check_runs: runs })));
  const gh = [
    "#!/usr/bin/env bash",
    'echo "$*" >> "$GATE_DIR/calls"',
    opts.ghFails ? 'echo "api down" >&2; exit 2' : "",
    'n=$(cat "$GATE_DIR/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$GATE_DIR/count"',
    'f="$GATE_DIR/runs-$n.json"; [ -f "$f" ] || f=$(ls "$GATE_DIR"/runs-*.json | sort -V | tail -n 1)',
    'expr="."; while [ $# -gt 0 ]; do if [ "$1" = "--jq" ]; then expr="$2"; fi; shift; done',
    'jq -c "$expr" "$f"',
  ]
    .filter(Boolean)
    .join("\n");
  writeFileSync(join(bin, "gh"), gh);
  for (const f of ["date", "sleep", "gh"]) chmodSync(join(bin, f), 0o755);
  const r = spawnSync("bash", [resolve(import.meta.dir, "../.github/actions/ci-green/gate.sh"), sha, "dry-run"], {
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GH_TOKEN: "t", GATE_DIR: dir },
  });
  const calls = (() => {
    try {
      return readFileSync(join(dir, "calls"), "utf8");
    } catch {
      return "";
    }
  })();
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}`, calls };
}

const green: CheckRun[] = FULL_LEGS.map((name) => ({ name, status: "completed", conclusion: "success" }));
const with_ = (leg: string, over: Partial<CheckRun>): CheckRun[] => green.map((r) => (r.name === leg ? { ...r, ...over } : r));
const without = (leg: string): CheckRun[] => green.filter((r) => r.name !== leg);

describe("the release gate", () => {
  test("every leg green on the exact SHA accepts", () => {
    const { code, out, calls } = gate([green]);
    expect(code).toBe(0);
    expect(out).toContain("every expected leg green");
    expect(calls).toContain("repos/o/r/commits/abc123/check-runs?filter=latest");
  });

  test("other checks beside the legs don't matter", () => {
    const { code } = gate([[...green, { name: "ci / desktop / distros, arch", status: "completed", conclusion: "failure" }]]);
    expect(code).toBe(0);
  });

  test("a red leg refuses, naming it", () => {
    const { code, out } = gate([with_("ci / build / fuzz", { conclusion: "failure" })]);
    expect(code).toBe(1);
    expect(out).toContain("ci / build / fuzz: failure");
  });

  for (const conclusion of ["skipped", "cancelled", "neutral"]) {
    test(`a ${conclusion} leg refuses`, () => {
      const { code, out } = gate([with_("ci / test / unit, 1/3", { conclusion })]);
      expect(code).toBe(1);
      expect(out).toContain(`ci / test / unit, 1/3: ${conclusion}`);
    });
  }

  test("GitHub's Ubuntu 26.04 leg is required too", () => {
    const { code, out } = gate([with_("desktop / linux, ubuntu-26.04", { conclusion: "failure" })]);
    expect(code).toBe(1);
    expect(out).toContain("desktop / linux, ubuntu-26.04: failure");
  });

  test("a leg still running is waited for, then judged", () => {
    const { code } = gate([with_("ci / desktop / mac", { status: "in_progress", conclusion: null }), green]);
    expect(code).toBe(0);
  });

  test("a missing leg is waited for, then accepted once it appears", () => {
    const { code } = gate([without("ci / cli / macos"), green]);
    expect(code).toBe(0);
  });

  test("a leg that never appears refuses at the bound, naming it", () => {
    const { code, out } = gate([without("ci / build / doc, edit")], { clock: [1_000, 9_999_999] });
    expect(code).toBe(1);
    expect(out).toContain("missing: ci / build / doc, edit");
  });

  test("a leg that never finishes refuses at the bound", () => {
    const { code, out } = gate([with_("ci / ci-ok", { status: "queued", conclusion: null })], { clock: [1_000, 9_999_999] });
    expect(code).toBe(1);
    expect(out).toContain("running: ci / ci-ok");
  });

  test("no checks at all refuses at the bound", () => {
    const { code } = gate([[]], { clock: [1_000, 9_999_999] });
    expect(code).toBe(1);
  });

  test("an api error fails closed", () => {
    const { code, out } = gate([green], { ghFails: true });
    expect(code).toBe(1);
    expect(out).toContain("could not list the check runs");
  });

  test("the gate's legs are Depot's ci legs plus GitHub's Ubuntu 26.04 leg", () => {
    const gateSh = readFileSync(resolve(import.meta.dir, "../.github/actions/ci-green/gate.sh"), "utf8");
    expect(JSON.parse(gateSh.match(/LEGS='(\[[^']*\])'/)?.[1] ?? "[]")).toEqual(FULL_LEGS);
  });

  test("every Depot leg the gate needs is a job Depot's ci.yml runs on push", () => {
    const ci = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../.depot/workflows/ci.yml"), "utf8")) as {
      name: string;
      jobs: Record<string, { name?: string; strategy?: { matrix?: { include?: Record<string, string>[]; part?: string[]; engine?: string[] } } }>;
    };
    const names = Object.entries(ci.jobs).flatMap(([id, job]) => {
      const name = job.name ?? id;
      const include = job.strategy?.matrix?.include;
      if (!include) return [name];
      return include.map((row) => name.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, k: string) => row[k] ?? ""));
    });
    for (const leg of DEPOT_LEGS.filter((l) => !/, \d\/\d$/.test(l) && !/bundles|doc, /.test(l))) expect(names).toContain(leg);
    expect(ci.name).toBe("ci");
  });
});
