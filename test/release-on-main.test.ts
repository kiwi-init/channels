import { spawnOwnedSync } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FILES } from "../scripts/stamp.ts";

setDefaultTimeout(60_000);

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  steps?: Step[];
}

const release = Bun.YAML.parse(await Bun.file(".github/workflows/release.yml").text()) as { jobs: Record<string, Job> };

function step(job: string, name: string): Step & { run: string } {
  const found = release.jobs[job]?.steps?.find((s) => s.name === name);
  if (!found?.run) throw new Error(`release.yml's ${job} job has no "${name}" step; update this test`);
  return { ...found, run: found.run };
}

const needs = (job: string): string[] => [release.jobs[job]?.needs ?? []].flat();

const root = mkdtempSync(join(tmpdir(), "kiwi-release-on-main-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const gitEnv = {
  PATH: process.env["PATH"] ?? "",
  HOME: root,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "kiwi",
  GIT_AUTHOR_EMAIL: "kiwi@example.com",
  GIT_COMMITTER_NAME: "kiwi",
  GIT_COMMITTER_EMAIL: "kiwi@example.com",
};

function repo(name: string): (...args: string[]) => string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): string => {
    const r = spawnOwnedSync(["git", ...args], { cwd: dir, env: gitEnv });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  return git;
}

function bash(script: string, cwd: string, env: Record<string, string>): { code: number; out: string } {
  const r = spawnOwnedSync(["bash", "-e", "-c", script], { cwd, env: { ...gitEnv, ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

test("a tag releases only when its commit is on main", () => {
  const git = repo("tags");
  git("commit", "-q", "--allow-empty", "-m", "a");
  const older = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "b");
  const tip = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", tip);
  git("checkout", "-q", "-b", "side", older);
  git("commit", "-q", "--allow-empty", "-m", "c");
  const side = git("rev-parse", "HEAD");
  git("tag", "-a", "v9.9.9", "-m", "on side", side);
  git("tag", "-a", "v9.9.8", "-m", "on main", tip);

  const check = step("on-main", "Check the tagged commit is on main").run;
  const run = (sha: string) => bash(check, join(root, "tags"), { GITHUB_SHA: sha, GITHUB_REF_NAME: "v9.9.9" });

  for (const sha of [tip, older, git("rev-parse", "v9.9.8")]) expect({ sha, code: run(sha).code }).toEqual({ sha, code: 0 });
  for (const sha of [side, git("rev-parse", "v9.9.9")]) {
    const r = run(sha);
    expect({ sha, code: r.code }).toEqual({ sha, code: 1 });
    expect(r.out).toContain("isn't on main");
  }
});

test("only a vYYYY.M.PATCH tag releases: a Livewire RC, a release candidate or the UI channel's tag builds nothing", () => {
  const git = repo("formats");
  git("commit", "-q", "--allow-empty", "-m", "a");
  const tip = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", tip);
  git("update-ref", "refs/remotes/origin/v2", tip);
  const check = step("on-main", "Check the tagged commit is on main").run;
  const run = (tag: string) => bash(check, join(root, "formats"), { GITHUB_SHA: tip, GITHUB_REF_NAME: tag });
  expect(run("v2026.10.7").code).toBe(0);
  expect(run("v2026.10.7-rc.1").code).toBe(0);
  for (const tag of ["v2026.10.7-livewire.1", "v2026.10.7-rc", "v2026.10.7-beta.1", "livewire-ui", "v2026.10", "2026.10.7", "V2026.10.7", "v2026.10.7;true", "v2026.10.7x"]) {
    const r = run(tag);
    expect({ tag, code: r.code }).toEqual({ tag, code: 1 });
    expect(r.out).toContain("isn't vYYYY.M.PATCH");
  }
});

test("a release comes from main and a release candidate from v2: each refused on the other branch", () => {
  const git = repo("branches");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "v2 only");
  const v2 = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("update-ref", "refs/remotes/origin/v2", v2);
  const check = step("on-main", "Check the tagged commit is on main").run;
  const run = (tag: string, sha: string) => bash(check, join(root, "branches"), { GITHUB_SHA: sha, GITHUB_REF_NAME: tag });
  expect(run("v2026.10.7", base).code).toBe(0);
  expect(run("v2026.10.7", v2).code).toBe(1);
  expect(run("v2026.10.7-rc.1", v2).code).toBe(0);
  expect(run("v2026.10.7-rc.1", v2).out).toContain("on v2");
});

test("a release is published as GitHub's latest, which is what releases/latest, the install script and every installed app read; a release candidate is a pre-release, which only apps that asked for candidates read", async () => {
  const on = (Bun.YAML.parse(await Bun.file(".github/workflows/release.yml").text()) as { on: { push: { tags: string[] } } }).on;
  expect(on.push.tags).toEqual(["v*"]);
  const publish = step("publish", "Publish").run;
  expect(publish).not.toContain("Livewire");
  const flags = (tag: string) =>
    bash(
      `${publish
        .split("\n")
        .filter((l) => /^\s*(track=|case )/.test(l))
        .join("\n")}\necho "\${track[@]}"`,
      root,
      { GITHUB_REF_NAME: tag },
    ).out.trim();
  expect(flags("v2026.12.0")).toBe("--latest");
  expect(flags("v2026.12.0-rc.1")).toBe("--prerelease --latest=false");
  expect(publish).toContain('"${track[@]}"');
});

test("nothing in the release starts before the on-main check passes", () => {
  expect(needs("on-main")).toEqual([]);
  expect(needs("build")).toContain("on-main");
  const reaches = (job: string, seen: Set<string> = new Set()): boolean => job === "on-main" || needs(job).some((n) => !seen.has(n) && (seen.add(n), reaches(n, seen)));
  for (const job of Object.keys(release.jobs)) expect({ job, gated: reaches(job) }).toEqual({ job, gated: true });
});

test("a tag on the stamp's commit passes bump-main without the bus app's token: nothing after the empty-patch check runs", () => {
  const steps = release.jobs["bump-main"]?.steps ?? [];
  const at = steps.findIndex((s) => s.name === "Is there a stamp to commit");
  expect(steps.slice(0, at).map((s) => s.uses?.split("@")[0])).toEqual(["actions/download-artifact"]);
  const token = steps.findIndex((s) => s.uses?.startsWith("actions/create-github-app-token@"));
  expect(token).toBeGreaterThan(at);
  for (const s of steps.slice(at + 1)) expect({ step: s.name ?? s.uses, if: s.if }).toEqual({ step: s.name ?? s.uses, if: "steps.stamp.outputs.needed == 'true'" });
  const check = step("bump-main", "Is there a stamp to commit");
  const temp = join(root, "stamp-check");
  mkdirSync(join(temp, "stamp"), { recursive: true });
  for (const [patch, needed] of [
    ["", "false"],
    ["diff --git a/src/version.ts b/src/version.ts\n", "true"],
  ] as const) {
    writeFileSync(join(temp, "stamp", "stamp.patch"), patch);
    writeFileSync(join(temp, "output"), "");
    const r = bash(check.run, temp, { RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, "output"), GITHUB_REF_NAME: "v1.2.3" });
    expect({ patch, code: r.code, output: readFileSync(join(temp, "output"), "utf8").trim() }).toEqual({ patch, code: 0, output: `needed=${needed}` });
    if (needed === "false") expect(r.out).toContain("already says 1.2.3");
  }
});

test("bump-main's list of stamped files is scripts/stamp.ts's, plus CHANGELOG.md", () => {
  const listed = step("bump-main", "Check the stamp only edits the stamped files").env?.["STAMPED"]?.trim().split("\n");
  expect(listed).toEqual([...FILES, "CHANGELOG.md"]);
});

describe("bump-main pushes a stamp that edits the stamped files, and refuses one that touches anything else", () => {
  const dir = join(root, "stamps");
  const temp = join(root, "runner");
  const check = step("bump-main", "Check the stamp only edits the stamped files");
  let git: (...args: string[]) => string = () => "";
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const patchOf = (change: () => void) => {
    change();
    git("add", "-A");
    const patch = git("diff", "--cached", "HEAD");
    git("reset", "-q", "--hard", "HEAD");
    git("clean", "-q", "-fd");
    writeFileSync(join(temp, "stamp", "stamp.patch"), patch ? `${patch}\n` : "");
    return bash(check.run, dir, { RUNNER_TEMP: temp, STAMPED: check.env?.["STAMPED"] ?? "" });
  };
  const stamp = () => {
    for (const file of [...FILES, "CHANGELOG.md"]) write(file, `${file} 1.0.1\n`);
  };

  beforeAll(() => {
    git = repo("stamps");
    for (const file of [...FILES, "CHANGELOG.md", ".github/workflows/ci.yml", "version.ts"]) write(file, `${file} 1.0.0\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    mkdirSync(join(temp, "stamp"), { recursive: true });
  });

  test("an empty stamp passes", () => {
    expect(patchOf(() => undefined).code).toBe(0);
  });

  test("a stamp of the stamped files passes", () => {
    expect(patchOf(stamp).code).toBe(0);
  });

  test.each([
    ["edits a workflow", () => (stamp(), write(".github/workflows/ci.yml", "evil\n")), ".github/workflows/ci.yml"],
    ["edits a file whose path is part of a stamped one", () => write("version.ts", "evil\n"), "version.ts"],
    ["adds a file", () => write("src/new.ts", "evil\n"), "create mode"],
    ["deletes a file", () => rmSync(join(dir, "site/README.md")), "delete mode"],
    ["renames a file", () => git("mv", "site/app.js", "site/app2.js"), "rename"],
    ["makes a stamped file executable", () => chmodSync(join(dir, "package.json"), 0o755), "mode change"],
  ] as [string, () => void, string][])("a stamp that %s is refused", (_what, change, says) => {
    const r = patchOf(change);
    expect(r.code).toBe(1);
    expect(r.out).toContain(says);
  });
});

test("nothing is built or published unless the ci-green gate passes", () => {
  expect(needs("ci-green")).toEqual(["on-main"]);
  expect(needs("build")).toContain("ci-green");
  expect(needs("publish")).toContain("build");
  const through = (job: string, seen: Set<string> = new Set()): boolean => job === "ci-green" || needs(job).some((n) => !seen.has(n) && (seen.add(n), through(n, seen)));
  for (const job of ["build", "publish"]) expect({ job, gatedByCiGreen: through(job) }).toEqual({ job, gatedByCiGreen: true });
});

describe("bump-main opens the stamp as a pull request and never pushes to main", () => {
  const open = step("bump-main", "Open the stamp PR");
  const versions = readFileSync("packages/core/src/versions.ts", "utf8");
  const bin = join(root, "pr-bin");
  const temp = join(root, "pr-runner");
  const log = join(temp, "gh.log");
  const openFile = join(temp, "open-pr");
  let n = 0;

  beforeAll(() => {
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(temp, "stamp"), { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        'args="$*"; printf "%s\\n" "${args//$\'\\n\'/ }" >> "$GH_LOG"',
        'case "$1 $2" in',
        '  "pr list") cat "$GH_OPEN" 2>/dev/null || true ;;',
        '  "pr create") echo "https://github.com/kiwi-init/channels/pull/9" ;;',
        '  "api users/kiwi-bus%5Bbot%5D") echo 42 ;;',
        '  "api users/"*) echo "Kiwi Person" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
  });

  const setup = (mainVersion = "1.0.0") => {
    const name = `pr-${++n}`;
    const origin = join(root, `${name}.git`);
    mkdirSync(origin, { recursive: true });
    spawnOwnedSync(["git", "init", "-q", "--bare", "-b", "main", origin], { env: gitEnv });
    const git = repo(name);
    const dir = join(root, name);
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    write("packages/core/src/versions.ts", versions);
    write("src/version.ts", 'export const VERSION = "1.0.0";\n');
    write("CHANGELOG.md", "# Changelog\n\nold\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    write("src/version.ts", 'export const VERSION = "1.0.1";\n');
    write("CHANGELOG.md", "# Changelog\n\n## 1.0.1\n\nold\n");
    writeFileSync(join(temp, "stamp", "stamp.patch"), `${git("diff")}\n`);
    git("checkout", "-q", "--", ".");
    if (mainVersion !== "1.0.0") {
      write("src/version.ts", `export const VERSION = "${mainVersion}";\n`);
      git("commit", "-q", "-a", "-m", `kiwi ${mainVersion}`);
    }
    git("remote", "add", "origin", origin);
    git("push", "-q", "origin", "main");
    writeFileSync(log, "");
    rmSync(openFile, { force: true });
    const main = () => git("rev-parse", "origin/main");
    const before = main();
    const run = () => {
      const r = bash(open.run, dir, {
        PATH: `${bin}:${gitEnv.PATH}`,
        RUNNER_TEMP: temp,
        GH_LOG: log,
        GH_OPEN: openFile,
        APP: "kiwi-bus",
        GITHUB_ACTOR: "someone",
        GITHUB_REF_NAME: "v1.0.1",
        GITHUB_REPOSITORY: "kiwi-init/channels",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "123",
      });
      git("fetch", "-q", "origin");
      return r;
    };
    const creates = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("pr create"));
    const branch = () => spawnOwnedSync(["git", "rev-parse", "--verify", "-q", "refs/heads/release-stamp-1.0.1"], { cwd: origin, env: gitEnv }).stdout.toString().trim();
    return { git, write, run, creates, branch, main, before };
  };

  test("a stamp opens one PR from release-stamp-<version>, labelled documentation and linking the run, and main stays where it was", () => {
    const s = setup();
    const r = s.run();
    expect(r.code).toBe(0);
    expect(s.main()).toBe(s.before);
    expect(s.branch()).not.toBe("");
    expect(s.git("show", "origin/release-stamp-1.0.1:src/version.ts")).toContain('"1.0.1"');
    expect(s.git("log", "-1", "--format=%B", "origin/release-stamp-1.0.1")).toMatch(/^kiwi 1\.0\.1\n[\s\S]*Agent: release\.yml on behalf of Kiwi Person$/);
    const created = s.creates();
    expect(created).toHaveLength(1);
    expect(created[0]).toContain("--base main --head release-stamp-1.0.1 --title kiwi 1.0.1 --label documentation");
    expect(created[0]).toContain("https://github.com/kiwi-init/channels/actions/runs/123");
    expect(created[0]).toContain("release.yml on behalf of Kiwi Person");
  });

  test("a rerun while that PR is open opens no second one and pushes nothing", () => {
    const s = setup();
    s.run();
    const pushed = s.branch();
    writeFileSync(openFile, "https://github.com/kiwi-init/channels/pull/9\n");
    const r = s.run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("already open: https://github.com/kiwi-init/channels/pull/9");
    expect(s.creates()).toHaveLength(1);
    expect(s.branch()).toBe(pushed);
  });

  test("a rerun after a run that pushed the branch but opened no PR reuses that branch as it is and opens exactly one PR", () => {
    const s = setup();
    s.git("checkout", "-q", "-b", "release-stamp-1.0.1");
    s.write("CHANGELOG.md", "# Changelog\n\n## 1.0.1\n\nedited by hand\n");
    s.git("commit", "-q", "-a", "-m", "kiwi 1.0.1, edited");
    s.git("push", "-q", "origin", "release-stamp-1.0.1");
    s.git("checkout", "-q", "main");
    const pushed = s.branch();
    const r = s.run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("release-stamp-1.0.1 is already pushed");
    expect(s.branch()).toBe(pushed);
    expect(s.creates()).toHaveLength(1);
    expect(s.main()).toBe(s.before);
  });

  test.each(["1.0.1", "1.0.2"])("when main already says %s, nothing is pushed and no PR opens", (version) => {
    const s = setup(version);
    const r = s.run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("main already says 1.0.1 or later: no stamp PR");
    expect(s.creates()).toHaveLength(0);
    expect(s.branch()).toBe("");
    expect(s.main()).toBe(s.before);
  });

  test("a stamp that doesn't apply to main fails with the conflict in the log, and pushes nothing", () => {
    const s = setup();
    s.write("CHANGELOG.md", "# Changelog\n\nrewritten on main\n");
    s.git("commit", "-q", "-a", "-m", "changelog moved on");
    s.git("push", "-q", "origin", "main");
    const before = s.main();
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("does not apply to main; the conflict:");
    expect(r.out).toContain("<<<<<<<");
    expect(s.creates()).toHaveLength(0);
    expect(s.branch()).toBe("");
    expect(s.main()).toBe(before);
  });

  test("the six-file check runs before the step that pushes, and no step pushes to main", () => {
    const steps = release.jobs["bump-main"]?.steps ?? [];
    const names = steps.map((s) => s.name);
    expect(names.indexOf("Check the stamp only edits the stamped files")).toBeLessThan(names.indexOf("Open the stamp PR"));
    expect(names.indexOf("Check the stamp only edits the stamped files")).toBeGreaterThan(-1);
    for (const s of steps) expect({ step: s.name, pushesMain: /push[^\n]*(HEAD:main|origin main)/.test(s.run ?? "") }).toEqual({ step: s.name, pushesMain: false });
  });
});
