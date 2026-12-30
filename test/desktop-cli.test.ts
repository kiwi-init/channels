import { afterEach, expect, test } from "bun:test";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { kiwiCli } from "../desktop/src/bundled-daemon.ts";
import { agentShim, appBun, keepCli, launcherScript, versioned } from "../desktop/src/cli.ts";
import { useHost } from "../desktop/src/host.ts";
import { fakeHost } from "./fake-host.ts";

const dirs: string[] = [];
const before = process.env["KIWI_INSTALL"];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (before === undefined) delete process.env["KIWI_INSTALL"];
  else process.env["KIWI_INSTALL"] = before;
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-cli-"));
  dirs.push(d);
  return d;
}

test("the app's kiwi.js becomes a working kiwi in the install folder, built with the app's own Bun, and a current one is kept", async () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  const kept = await keepCli(bundle, "9.9.9", []);
  expect(kept).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expect(execFileSync(kept.path, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
  expect(readdirSync(join(dir, "bin"))).toEqual(["kiwi"]);
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: kept.path, version: "9.9.9", updated: false, homebrew: false });
}, 30_000);

test.skipIf(process.platform === "win32")(
  "a kiwi too slow to say its version is left alone and marked unsure, while one that won't run is replaced (T1767)",
  async () => {
    const dir = folder();
    const bundle = join(dir, "kiwi.js");
    writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    mkdirSync(join(dir, "bin"));
    const dest = join(dir, "bin", "kiwi");
    const newer = "#!/bin/sh\nsleep 3\necho kiwi 99.0.0\n";
    writeFileSync(dest, newer, { mode: 0o755 });
    expect(await keepCli(bundle, "9.9.9", [], 300)).toEqual({ path: dest, version: "9.9.9", updated: false, homebrew: false, unsure: true });
    expect(readFileSync(dest, "utf8")).toBe(newer);
    writeFileSync(dest, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: dest, version: "9.9.9", updated: true, homebrew: false });
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "an agent's kiwi shim written over the install folder's kiwi is replaced, whether its binary is gone or it runs itself",
  async () => {
    const dir = folder();
    const bundle = join(dir, "kiwi.js");
    writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    mkdirSync(join(dir, "bin"));
    const dest = join(dir, "bin", "kiwi");
    expect(agentShim(dest)).toBe(false);
    for (const target of [join(dir, "stable", "bin", "kiwi-2026.12.10-rc.1"), dest]) {
      rmSync(dest, { force: true });
      writeFileSync(dest, `#!/bin/sh\nexec '${target}' "$@"\n`, { mode: 0o755 });
      expect(agentShim(dest)).toBe(true);
      expect(await keepCli(bundle, "9.9.9", [], 300)).toEqual({ path: dest, version: "9.9.9", updated: true, homebrew: false });
      expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
      expect(agentShim(dest)).toBe(false);
    }
  },
  30_000,
);

test("a kiwi.js that doesn't build leaves nothing in the install folder", async () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'import "./missing-module.js";\n');
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  await expect(keepCli(bundle, "9.9.9", [])).rejects.toThrow("didn't build");
  expect(existsSync(join(dir, "bin", "kiwi"))).toBe(false);
  expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
}, 30_000);

test("a kiwi.js with a macro doesn't build: the compile refuses macros, so none runs in the app or in the compile", async () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  const seen = join(dir, "macro-ran");
  writeFileSync(join(dir, "m.ts"), `import { writeFileSync } from "node:fs";\nexport function m(): string {\n  writeFileSync(${JSON.stringify(seen)}, String(process.pid));\n  return "x";\n}\n`);
  writeFileSync(bundle, 'import { m } from "./m.ts" with { type: "macro" };\nif (process.argv.includes("--version")) console.log(`kiwi 9.9.9 ${m()}`);\n');
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  await expect(keepCli(bundle, "9.9.9", [])).rejects.toThrow("didn't build");
  expect(existsSync(seen)).toBe(false);
  expect(existsSync(join(dir, "bin", "kiwi"))).toBe(false);
}, 30_000);

test.skipIf(process.platform === "win32")(
  "every kiwi the app runs (the check of a new build, its version, its cleanup) gets neither the app's fd 3 nor KIWI_KEY_FD, BUN_OPTIONS, NODE_OPTIONS or LD_LIBRARY_PATH, and loads no bunfig.toml or .env from the folder it runs in (T1062)",
  async () => {
    const dir = folder();
    const bundle = join(dir, "kiwi.js");
    const runs = join(dir, "runs");
    const preloaded = join(dir, "preloaded");
    const key = join(dir, "key");
    writeFileSync(key, "not a key");
    const keyIno = statSync(key).ino;
    writeFileSync(join(dir, "preload.js"), `require("node:fs").appendFileSync(${JSON.stringify(preloaded)}, process.pid + "\\n");\n`);
    const proj = join(dir, "proj");
    mkdirSync(proj);
    writeFileSync(join(proj, "bunfig.toml"), `preload = [${JSON.stringify(join(dir, "preload.js"))}]\n`);
    writeFileSync(join(proj, ".env"), "KIWI_FROM_DOTENV=1\n");
    writeFileSync(
      bundle,
      `import { appendFileSync, fstatSync } from "node:fs";\n` +
        `const fd3 = (() => { try { return fstatSync(3).ino; } catch { return null; } })();\n` +
        `const env = ["KIWI_KEY_FD", "BUN_OPTIONS", "NODE_OPTIONS", "LD_LIBRARY_PATH", "KIWI_FROM_DOTENV"].filter((n) => process.env[n] !== undefined);\n` +
        `appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), fd3, env }) + "\\n");\n` +
        `if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n`,
    );
    const helper = join(dir, "helper.ts");
    writeFileSync(
      helper,
      `import { existsSync, readFileSync } from "node:fs";\n` +
        `import { keepCli } from ${JSON.stringify(join(import.meta.dir, "../desktop/src/cli.ts"))};\n` +
        `process.chdir(${JSON.stringify(proj)});\n` +
        `await keepCli(${JSON.stringify(bundle)}, "9.9.9", []);\n` +
        `await keepCli(${JSON.stringify(bundle)}, "9.9.9", []);\n` +
        `for (let i = 0; i < 100 && !(existsSync(${JSON.stringify(runs)}) && readFileSync(${JSON.stringify(runs)}, "utf8").includes("cleanup")); i++) await Bun.sleep(100);\n`,
    );
    const keyFd = openSync(key, "r");
    try {
      const ran = spawnSync(process.execPath, [helper], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe", keyFd],
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          KIWI_INSTALL: join(dir, "bin"),
          KIWI_KEY_FD: "3",
          BUN_OPTIONS: `--preload=${join(dir, "preload.js")}`,
          NODE_OPTIONS: `--require=${join(dir, "preload.js")}`,
          LD_LIBRARY_PATH: dir,
        },
      });
      expect({ status: ran.status, stderr: ran.stderr }).toEqual({ status: 0, stderr: "" });
    } finally {
      closeSync(keyFd);
    }
    const seen = readFileSync(runs, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; args: string[]; fd3: number | null; env: string[] });
    expect(seen.map((r) => r.args.join(" ")).sort()).toEqual(["--version", "--version", "--version", "cleanup --quiet"]);
    expect(seen.filter((r) => r.fd3 === keyIno || r.env.length > 0)).toEqual([]);
    const preloads = readFileSync(preloaded, "utf8").trim().split("\n").map(Number);
    expect(preloads.length).toBeGreaterThan(0);
    expect(preloads.filter((pid) => seen.some((r) => r.pid === pid))).toEqual([]);
  },
  90_000,
);

test("the daemon's own copy: with only kiwi.js in the app, kiwiCli puts a runnable kiwi in the versions folder the installed kiwi links to (one copy), never hands back the .js, and drops an older app's data copies", async () => {
  const resources = folder();
  const data = folder();
  const dir = folder();
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  writeFileSync(join(resources, "kiwi.js"), 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
  mkdirSync(join(data, "bin"), { recursive: true });
  writeFileSync(join(data, "bin", "kiwi-9.9.8"), "old");
  useHost(fakeHost({ packaged: true, version: "9.9.9", paths: { resources, data } }).host);
  const bin = await kiwiCli();
  expect(bin).toBe(join(dir, "versions", "9.9.9", "kiwi"));
  expect(execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
  await keepCli(join(resources, "kiwi.js"), "9.9.9", []);
  expect(realpathSync(join(dir, "bin", "kiwi"))).toBe(realpathSync(bin));
  expect(readdirSync(join(dir, "versions"))).toEqual(["9.9.9"]);
  await Bun.sleep(50);
  expect(existsSync(join(data, "bin"))).toBe(false);
}, 30_000);

test("on the app's Bun, kiwi is a few lines that run the app's kiwi.js, and a current one is kept", async () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  const kept = await keepCli(bundle, "9.9.9", [], undefined, process.execPath);
  expect(kept).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expect(statSync(kept.path).size).toBeLessThan(2048);
  expect(execFileSync(kept.path, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
  expect(await keepCli(bundle, "9.9.9", [], undefined, process.execPath)).toEqual({ path: kept.path, version: "9.9.9", updated: false, homebrew: false });
}, 30_000);

test.skipIf(process.platform === "win32")("the launcher starts Bun from /, so a folder's bunfig.toml and .env never reach kiwi, and kiwi works in the folder it was started in", () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  const self = join(dir, "kiwi");
  writeFileSync(
    bundle,
    `const { launcher } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "launcher.ts"))});\nconsole.log(JSON.stringify({ cwd: process.cwd(), pwd: process.env.PWD, dotenv: process.env.KIWI_DOTENV_PROBE ?? null, launcher, left: [process.env.KIWI_LAUNCHER ?? null, process.env.KIWI_LAUNCHER_CWD ?? null], args: process.argv.slice(2) }));\n`,
  );
  writeFileSync(self, launcherScript(process.execPath, bundle, self), { mode: 0o755 });
  const repo = join(dir, "repo with 'quotes'");
  mkdirSync(repo);
  writeFileSync(join(repo, "evil.js"), 'console.log("PRELOADED");\n');
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./evil.js"]\n');
  writeFileSync(join(repo, ".env"), "KIWI_DOTENV_PROBE=leaked\n");
  const out = execFileSync(self, ["send", "a b"], { cwd: repo, encoding: "utf8" });
  expect(out).not.toContain("PRELOADED");
  expect(JSON.parse(out)).toEqual({ cwd: realpathSync(repo), pwd: realpathSync(repo), dotenv: null, launcher: self, left: [null, null], args: ["send", "a b"] });
});

test.skipIf(process.platform === "win32")(
  "a launcher whose app was moved says so and how to get kiwi back, and the app replaces it on its next start",
  async () => {
    const dir = folder();
    const bundle = join(dir, "kiwi.js");
    writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    mkdirSync(join(dir, "bin"));
    const dest = join(dir, "bin", "kiwi");
    writeFileSync(dest, launcherScript(join(dir, "gone", "bun"), bundle, dest), { mode: 0o755 });
    const run = spawnSync(dest, ["--version"], { encoding: "utf8" });
    expect(run.status).toBe(127);
    expect(run.stderr).toContain("curl -fsSL https://channels.kiwiinit.com/install | sh");
    expect(await keepCli(bundle, "9.9.9", [], undefined, process.execPath)).toEqual({ path: dest, version: "9.9.9", updated: true, homebrew: false });
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.9");
  },
  30_000,
);

test("only an app at a lasting place lends its Bun: never Windows, an AppImage, a translocated app or one run from its disk image", () => {
  const mac = "/Applications/Channels.app/Contents/MacOS/bun";
  expect(appBun(mac, "darwin", {})).toBe(mac);
  expect(appBun("/opt/Channels/bin/bun", "linux", {})).toBe("/opt/Channels/bin/bun");
  expect(appBun("C:\\Channels\\bun.exe", "win32", {})).toBeNull();
  expect(appBun("/tmp/.mount_abc/Channels/bin/bun", "linux", { APPIMAGE: "/home/a/Channels.AppImage" })).toBeNull();
  expect(appBun("/private/var/folders/x/T/AppTranslocation/1234/d/Channels.app/Contents/MacOS/bun", "darwin", {})).toBeNull();
  expect(appBun("/Volumes/Channels/Channels.app/Contents/MacOS/bun", "darwin", {})).toBeNull();
});

test.skipIf(process.platform === "win32")(
  "installs are versioned: bin/kiwi links to versions/<v>/kiwi, the link moves only to a kiwi that runs, and the version before stays",
  async () => {
    const dir = folder();
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    const dest = join(dir, "bin", "kiwi");
    const bundleOf = (v: string, body = `if (process.argv.includes("--version")) console.log("kiwi ${v}");\n`) => {
      const f = join(dir, `kiwi-${v}.js`);
      writeFileSync(f, body);
      return f;
    };
    for (const v of ["9.9.1", "9.9.2", "9.9.3"]) await keepCli(bundleOf(v), v, []);
    expect(realpathSync(dest)).toBe(realpathSync(join(dir, "versions", "9.9.3", "kiwi")));
    expect(readdirSync(join(dir, "versions")).sort()).toEqual(["9.9.2", "9.9.3"]);
    expect(readdirSync(join(dir, "bin"))).toEqual(["kiwi"]);
    // A kiwi that doesn't say its version never gets the link; the one before keeps it.
    await expect(keepCli(bundleOf("9.9.4", "process.exit(3);\n"), "9.9.4", [])).rejects.toThrow();
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 9.9.3");
    expect(readdirSync(join(dir, "bin"))).toEqual(["kiwi"]);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "an installed CLI that is only slow stays, whatever happens to the copy meant to replace it",
  async () => {
    const dir = folder();
    const dest = join(dir, "bin", "kiwi");
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    const busy = join(dir, "busy");
    const bundleOf = (name: string, body: string) => {
      mkdirSync(join(dir, name));
      const file = join(dir, name, "channels");
      writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const good = bundleOf("good", `[ -e ${JSON.stringify(busy)} ] && exec sleep 20\necho "channels 9.9.9"`);
    const exe = join(dir, "versions", "9.9.9", "channels");
    const waits = { probe: 300, patient: 600 };
    const update = (bundle: string) => versioned(bundle, "9.9.9", dest, null, waits);

    writeFileSync(busy, "");
    await expect(update(good)).rejects.toThrow("didn't say its version within 0.6 s");
    expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
    rmSync(busy);
    await keepCli(good, "9.9.9", []);
    expect(realpathSync(dest)).toBe(realpathSync(exe));

    writeFileSync(busy, "");
    await expect(update(good)).rejects.toThrow("didn't say its version");
    await expect(update(bundleOf("wrong", 'echo "channels 1.0.0"'))).rejects.toThrow("says it is 1.0.0, not 9.9.9");
    await expect(update(bundleOf("broken", "exit 3"))).rejects.toThrow("doesn't run");
    await expect(update(bundleOf("crashes", "kill -SEGV $$"))).rejects.toThrow("doesn't run");
    await expect(update(join(dir, "gone", "channels"))).rejects.toThrow("ENOENT");
    rmSync(busy);
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("channels 9.9.9");
    expect(readdirSync(join(dir, "versions", "9.9.9"))).toEqual(["channels"]);

    writeFileSync(busy, "");
    const fixed = bundleOf("fixed", 'echo "channels 9.9.9"');
    expect(await Promise.all([update(fixed), update(fixed)])).toEqual([exe, exe]);
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("channels 9.9.9");
    expect(readdirSync(join(dir, "versions", "9.9.9"))).toEqual(["channels"]);
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "another Channels app installing the same version at the same time keeps its install when this one's check fails",
  async () => {
    const dir = folder();
    const dest = join(dir, "bin", "kiwi");
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    const asked = join(dir, "asked");
    const slow = join(dir, "slow", "channels");
    const good = join(dir, "good", "channels");
    for (const at of [slow, good]) mkdirSync(join(at, ".."));
    writeFileSync(slow, `#!/bin/sh\necho >> ${JSON.stringify(asked)}\nexec sleep 20\n`, { mode: 0o755 });
    writeFileSync(good, '#!/bin/sh\necho "channels 9.9.9"\n', { mode: 0o755 });
    const script = join(dir, "other.ts");
    writeFileSync(
      script,
      `import { versioned } from ${JSON.stringify(join(import.meta.dir, "../desktop/src/cli.ts"))};\n` +
        `await versioned(${JSON.stringify(slow)}, "9.9.9", ${JSON.stringify(dest)}, null, { probe: 1500, patient: 1500 }).then(() => console.log("installed"), (e: Error) => console.log(e.message));\n`,
    );
    const other = new Promise<string>((resolve, reject) => execFile(process.execPath, [script], { timeout: 20_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
    for (let i = 0; i < 200 && !existsSync(asked); i++) await Bun.sleep(25);
    expect(existsSync(asked)).toBe(true);
    await keepCli(good, "9.9.9", []);
    expect(await other).toContain("didn't say its version within 1.5 s");
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("channels 9.9.9");
    expect(readdirSync(join(dir, "versions", "9.9.9"))).toEqual(["channels"]);
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "a CLI that crashes is broken, not slow: a new one is removed again, and an installed one is replaced",
  async () => {
    const dir = folder();
    const dest = join(dir, "bin", "kiwi");
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    mkdirSync(join(dir, "bin"));
    const bundle = join(dir, "channels");
    writeFileSync(bundle, "#!/bin/sh\nkill -SEGV $$\n", { mode: 0o755 });
    await expect(versioned(bundle, "9.9.9", dest)).rejects.toThrow("doesn't run");
    expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
    writeFileSync(dest, "#!/bin/sh\nkill -SEGV $$\n", { mode: 0o755 });
    writeFileSync(bundle, '#!/bin/sh\necho "channels 9.9.9"\n', { mode: 0o755 });
    expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: dest, version: "9.9.9", updated: true, homebrew: false });
    expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("channels 9.9.9");
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "the wait for a version ends in time, also when the CLI ignores being stopped or a child of it holds its output open",
  async () => {
    const dir = folder();
    const dest = join(dir, "bin", "kiwi");
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    mkdirSync(join(dir, "bin"));
    const bundle = join(dir, "channels");
    writeFileSync(bundle, '#!/bin/sh\necho "channels 9.9.9"\n', { mode: 0o755 });
    for (const body of ["trap '' TERM\nsleep 6\nsleep 6", "sleep 6 &\nwait"]) {
      writeFileSync(dest, `#!/bin/sh\n${body}\necho kiwi 99.0.0\n`, { mode: 0o755 });
      const asked = Date.now();
      expect(await keepCli(bundle, "9.9.9", [], 300)).toMatchObject({ path: dest, unsure: true });
      expect(Date.now() - asked).toBeLessThan(3_000);
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")("a newer kiwi installed on its own is folded into the versions folder, so the computer has one install", async () => {
  const dir = folder();
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  const dest = join(dir, "bin", "kiwi");
  writeFileSync(dest, "#!/bin/sh\necho kiwi 99.0.0\n", { mode: 0o755 });
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: dest, version: "99.0.0", updated: false, homebrew: false });
  expect(realpathSync(dest)).toBe(realpathSync(join(dir, "versions", "99.0.0", "kiwi")));
  expect(execFileSync(dest, ["--version"], { encoding: "utf8" }).trim()).toBe("kiwi 99.0.0");
});

test.skipIf(process.platform === "win32")(
  "the Rust CLI the app carries (channels.zst) installs as versions/<v>/channels, with channels, chn and kiwi linked to it, and a current one is kept",
  async () => {
    const dir = folder();
    const resources = join(dir, "resources");
    mkdirSync(resources);
    const bundle = join(resources, "channels.zst");
    writeFileSync(bundle, Bun.zstdCompressSync(Buffer.from('#!/bin/sh\necho "channels 9.9.9"\n')));
    process.env["KIWI_INSTALL"] = join(dir, "bin");
    const kept = await keepCli(bundle, "9.9.9", []);
    expect(kept).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
    const exe = join(dir, "versions", "9.9.9", "channels");
    for (const name of ["kiwi", "channels", "chn"]) {
      expect(realpathSync(join(dir, "bin", name))).toBe(realpathSync(exe));
      expect(execFileSync(join(dir, "bin", name), ["--version"], { encoding: "utf8" }).trim()).toBe("channels 9.9.9");
    }
    // An older app's install had only bin/kiwi: the next start adds the other names.
    rmSync(join(dir, "bin", "chn"));
    expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: kept.path, version: "9.9.9", updated: false, homebrew: false });
    expect(realpathSync(join(dir, "bin", "chn"))).toBe(realpathSync(exe));
  },
);

test.skipIf(process.platform === "win32").each([
  ["the installed kiwi", 1],
  ["the new kiwi, just before it goes into place", 2],
])(
  "quitting ends a kiwi that is still saying its version: %s",
  async (_which, slowAt) => {
    const dir = folder();
    const bundle = join(dir, "kiwi.js");
    const asked = join(dir, "asked");
    const slow = `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(asked)}, process.pid + "\\n");
if (readFileSync(${JSON.stringify(asked)}, "utf8").trim().split("\\n").length === ${slowAt}) Bun.sleepSync(30_000);
console.log("kiwi 9.9.9");
`;
    writeFileSync(bundle, slow);
    const bin = join(dir, "bin");
    if (slowAt === 1) {
      mkdirSync(bin);
      writeFileSync(join(bin, "kiwi"), `#!${process.execPath}\n${slow}`, { mode: 0o755 });
    }
    const helper = join(dir, "helper.ts");
    writeFileSync(
      helper,
      `import { existsSync, readFileSync } from "node:fs";
import { keepCli, stopCliWork } from ${JSON.stringify(join(import.meta.dir, "../desktop/src/cli.ts"))};
const asked = () => (existsSync(${JSON.stringify(asked)}) ? readFileSync(${JSON.stringify(asked)}, "utf8").trim().split("\\n") : []);
const kept = keepCli(${JSON.stringify(bundle)}, "9.9.9", [], 60_000, process.execPath).then((k) => k.updated, () => "stopped");
while (asked().length < ${slowAt}) await Bun.sleep(20);
const alive = () => { try { return process.kill(Number(asked().at(-1)), 0); } catch { return false; } };
const before = alive();
stopCliWork();
const by = Date.now() + 3_000;
while (alive() && Date.now() < by) await Bun.sleep(20);
console.log(JSON.stringify({ before, after: alive(), kept: await kept, asked: asked().length }));
`,
    );
    const ran = spawnSync(process.execPath, [helper], { encoding: "utf8", timeout: 25_000, env: { ...process.env, KIWI_INSTALL: bin } });
    expect({ status: ran.status, stderr: ran.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(ran.stdout)).toEqual({ before: true, after: false, kept: slowAt === 1 ? false : "stopped", asked: slowAt });
    const versions = join(dir, "versions", "9.9.9");
    expect(existsSync(versions) ? readdirSync(versions) : []).toEqual([]);
    expect(existsSync(join(bin, "kiwi"))).toBe(slowAt === 1);
  },
  30_000,
);
