import { expect, test } from "bun:test";

import { changes, legName, legOf } from "../scripts/footprint-ci.ts";

const log = (rows: string[], notes: string[] = []): string =>
  [
    "2026-12-16T06:25:36.5901024Z ##[endgroup]",
    "2026-12-16T06:30:01.0599455Z ## Footprint: what a real user's computer carries",
    "2026-12-16T06:30:01.0600507Z ",
    "2026-12-16T06:30:01.0600768Z No budget broken.",
    "2026-12-16T06:30:01.0600769Z | | measure | now | budget | target | what it is |",
    "2026-12-16T06:30:01.0600770Z |---|---|---|---|---|---|",
    ...rows.map((r) => `2026-12-16T06:30:01.0600771Z ${r}`),
    "2026-12-16T06:30:01.0600772Z ",
    "2026-12-16T06:30:01.0640416Z ### Things a user would notice",
    ...notes.map((n) => `2026-12-16T06:30:01.0642704Z - ${n}`),
    "2026-12-16T06:30:01.0643310Z ### Processes at the busiest moment",
    "2026-12-16T06:30:01.0643311Z - not a note",
    "2026-12-16T06:30:01.0769443Z ##[group]Run actions/upload-artifact@v7",
    "2026-12-16T06:30:01.0769444Z | ✅ | `after.report` | 1  | 0 | – | after the report |",
  ].join("\n");

test("a job log's footprint report becomes its rows and notes, with nothing from before or after it", () => {
  const leg = legOf(
    log(
      [
        "| ❌ over budget | `disk.home_mb` | 403.4 MB | 260 | 30 | everything (fix: Rust rewrite) |",
        "| ⚠️ off target | `procs.kiwi_peak` | 5 processes | 5 | 1 | long-lived kiwi processes |",
        "| ✅ | `install.stale_cli` | 0  | 0 | – | `kiwi` on PATH is not the app's version |",
      ],
      ["The app took 12 s to quit."],
    ),
  );
  expect(leg).toEqual({
    rows: [
      { verdict: "over", metric: "disk.home_mb", value: 403.4, shown: "403.4 MB", budget: "260" },
      { verdict: "off", metric: "procs.kiwi_peak", value: 5, shown: "5 processes", budget: "5" },
      { verdict: "ok", metric: "install.stale_cli", value: 0, shown: "0", budget: "0" },
    ],
    notes: ["The app took 12 s to quit."],
  });
  expect(legOf("2026-12-16T06:30:01.0Z the job failed before measuring")).toBeNull();
});

test("only real moves count as changes: past 10% and 1 unit, or a new verdict, a new measure or a dropped one", () => {
  const before = legOf(
    log([
      "| ✅ | `install.seconds` | 20 s | 90 | – | start |",
      "| ✅ | `rss.app_total_mb` | 800 MB | 950 | – | app |",
      "| ✅ | `cpu.idle_app_pct` | 0.1 % of a core | 3 | 1 | idle |",
      "| ✅ | `install.path_lines` | 1 lines | 1 | – | profile |",
      "| ✅ | `procs.gone` | 0  | 0 | – | dropped |",
    ]),
  )!;
  const now = legOf(
    log([
      "| ✅ | `install.seconds` | 19 s | 90 | – | start |",
      "| ✅ | `rss.app_total_mb` | 900 MB | 950 | – | app |",
      "| ✅ | `cpu.idle_app_pct` | 0.9 % of a core | 3 | 1 | idle |",
      "| ❌ over budget | `install.path_lines` | 2 lines | 1 | – | profile |",
      "| ✅ | `disk.new_mb` | 3 MB | 5 | – | new |",
    ]),
  )!;
  expect(changes(now, before)).toEqual([
    "`rss.app_total_mb`: 800 MB → 900 MB",
    "`install.path_lines`: 1 lines → 2 lines (ok → over)",
    "new measure `disk.new_mb`: 3 MB",
    "`procs.gone` no longer measured (was 0)",
  ]);
});

test("a leg keeps its name when its job's note in brackets changes", () => {
  expect(legName("footprint / real user, windows (reports only until kiwi spawn runs on Windows)")).toBe("real user, windows");
  expect(legName("footprint / real user, windows")).toBe("real user, windows");
});
