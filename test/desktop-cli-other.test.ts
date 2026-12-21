import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startOwnCli } from "../desktop/src/bundled-daemon.ts";
import { keepCli } from "../desktop/src/cli.ts";
import { useHost } from "../desktop/src/host.ts";
import { fakeHost } from "./fake-host.ts";

const dirs: string[] = [];
const saved = { install: process.env["KIWI_INSTALL"], home: process.env["KIWI_HOME"] };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const [name, value] of [
    ["KIWI_INSTALL", saved.install],
    ["KIWI_HOME", saved.home],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-cli-other-"));
  dirs.push(d);
  return d;
}

function rustBundle(dir: string, version: string): string {
  const resources = join(dir, "resources");
  mkdirSync(resources, { recursive: true });
  const bundle = join(resources, "channels.zst");
  writeFileSync(bundle, Bun.zstdCompressSync(Buffer.from(`#!/bin/sh\necho "channels ${version}"\n`)));
  return bundle;
}

const typescriptKiwi = (version: string): string => `#!/bin/sh\necho ${version}\n`;

function expectRustLinks(bin: string, exe: string, version: string): void {
  for (const name of ["kiwi", "channels", "chn"]) {
    expect(realpathSync(join(bin, name))).toBe(realpathSync(exe));
    expect(execFileSync(join(bin, name), ["--version"], { encoding: "utf8" }).trim()).toBe(`channels ${version}`);
  }
}

test.skipIf(process.platform === "win32")("a home that links to a missing folder gets that folder made, keeps its link, and holds the installed CLI", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  const home = join(dir, "home-link");
  symlinkSync(join(dir, "moved-away"), home);
  process.env["KIWI_INSTALL"] = join(home, "bin");
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(home, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expect(lstatSync(home).isSymbolicLink()).toBe(true);
  expect(readlinkSync(home)).toBe(join(dir, "moved-away"));
  expect(lstatSync(join(dir, "moved-away")).isDirectory()).toBe(true);
  expectRustLinks(join(home, "bin"), join(dir, "moved-away", "versions", "9.9.9", "channels"), "9.9.9");
});

test.skipIf(process.platform === "win32")("a TypeScript kiwi of the app's version is replaced by the Rust CLI the app carries, and kept in its versions folder", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "kiwi"), typescriptKiwi("9.9.9"), { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expectRustLinks(join(dir, "bin"), join(dir, "versions", "9.9.9", "channels"), "9.9.9");
  expect(readFileSync(join(dir, "versions", "9.9.9", "kiwi"), "utf8")).toBe(typescriptKiwi("9.9.9"));
});

test.skipIf(process.platform === "win32")("a newer TypeScript kiwi, a plain file or one an older app linked, gives way to the Rust CLI and stays in versions/", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "kiwi"), typescriptKiwi("99.0.0"), { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expectRustLinks(join(dir, "bin"), join(dir, "versions", "9.9.9", "channels"), "9.9.9");
  expect(readFileSync(join(dir, "versions", "99.0.0", "kiwi"), "utf8")).toBe(typescriptKiwi("99.0.0"));

  const linkedDir = folder();
  const linkedBundle = rustBundle(linkedDir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(linkedDir, "bin");
  mkdirSync(join(linkedDir, "bin"));
  mkdirSync(join(linkedDir, "versions", "99.1.0"), { recursive: true });
  writeFileSync(join(linkedDir, "versions", "99.1.0", "kiwi"), typescriptKiwi("99.1.0"), { mode: 0o755 });
  symlinkSync(join(linkedDir, "versions", "99.1.0", "kiwi"), join(linkedDir, "bin", "kiwi"));
  expect(await keepCli(linkedBundle, "9.9.9", [])).toEqual({ path: join(linkedDir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expectRustLinks(join(linkedDir, "bin"), join(linkedDir, "versions", "9.9.9", "channels"), "9.9.9");
  expect(existsSync(join(linkedDir, "versions", "99.1.0", "kiwi"))).toBe(true);
});

test.skipIf(process.platform === "win32")("a newer Rust CLI installed on its own stays, and channels and chn point at it too", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "kiwi"), '#!/bin/sh\necho "channels 99.0.0"\n', { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "99.0.0", updated: false, homebrew: false });
  expectRustLinks(join(dir, "bin"), join(dir, "versions", "99.0.0", "kiwi"), "99.0.0");
  expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
});

test.skipIf(process.platform === "win32")("a CLI that can't be installed is written to main.log and the daemon log, not dropped", async () => {
  const dir = folder();
  rustBundle(dir, "9.9.9");
  writeFileSync(join(dir, "not-a-folder"), "");
  process.env["KIWI_INSTALL"] = join(dir, "not-a-folder", "bin");
  process.env["KIWI_HOME"] = join(dir, "home");
  mkdirSync(join(dir, "home"));
  useHost(fakeHost({ packaged: true, version: "9.9.9", paths: { resources: join(dir, "resources"), data: join(dir, "data"), logs: join(dir, "logs") } }).host);
  await startOwnCli();
  const main = readFileSync(join(dir, "logs", "main.log"), "utf8");
  expect(main).toContain(`the kiwi CLI wasn't installed at ${join(dir, "not-a-folder", "bin", "kiwi")}`);
  expect(main).toContain("ENOTDIR");
  expect(readFileSync(join(dir, "home", "daemon.log"), "utf8")).toContain("app: the kiwi CLI wasn't installed at");
});

function setAsideIn(dir: string, version: string): string[] {
  return readdirSync(join(dir, "versions"))
    .filter((name) => name.startsWith(`${version}+`))
    .map((name) => join(dir, "versions", name, "kiwi"));
}

test.skipIf(process.platform === "win32")("a TypeScript kiwi whose version folder already holds another kiwi is kept beside it, and neither is lost", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "versions", "9.9.9"), { recursive: true });
  const other = "#!/bin/sh\n# build A\necho 9.9.9\n";
  writeFileSync(join(dir, "versions", "9.9.9", "kiwi"), other, { mode: 0o755 });
  writeFileSync(join(dir, "bin", "kiwi"), typescriptKiwi("9.9.9"), { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expectRustLinks(join(dir, "bin"), join(dir, "versions", "9.9.9", "channels"), "9.9.9");
  expect(readFileSync(join(dir, "versions", "9.9.9", "kiwi"), "utf8")).toBe(other);
  const kept = setAsideIn(dir, "9.9.9");
  expect(kept.map((file) => readFileSync(file, "utf8"))).toEqual([typescriptKiwi("9.9.9")]);
});

test.skipIf(process.platform === "win32")("a truncated copy left in the version folder is not taken for the kiwi being replaced", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "versions", "99.0.0"), { recursive: true });
  writeFileSync(join(dir, "versions", "99.0.0", "kiwi"), typescriptKiwi("99.0.0").slice(0, 5));
  writeFileSync(join(dir, "bin", "kiwi"), typescriptKiwi("99.0.0"), { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "9.9.9", updated: true, homebrew: false });
  expectRustLinks(join(dir, "bin"), join(dir, "versions", "9.9.9", "channels"), "9.9.9");
  const kept = setAsideIn(dir, "99.0.0");
  expect(kept.map((file) => readFileSync(file, "utf8"))).toEqual([typescriptKiwi("99.0.0")]);
  expect(execFileSync(kept[0] ?? "", { encoding: "utf8" }).trim()).toBe("99.0.0");
});

test.skipIf(process.platform === "win32")("a newer Rust CLI behind a wrapper that prints a notice first stays: no downgrade", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "kiwi"), '#!/bin/sh\necho "using the team build"\necho "channels 99.0.0"\n', { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "99.0.0", updated: false, homebrew: false });
  expect(realpathSync(join(dir, "bin", "chn"))).toBe(realpathSync(join(dir, "versions", "99.0.0", "kiwi")));
  expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
});

test.skipIf(process.platform === "win32")("a newer CLI whose version line is neither the Rust nor the TypeScript one stays", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "kiwi"), '#!/bin/sh\necho "kiwi-fork 99.0.0"\n', { mode: 0o755 });
  expect(await keepCli(bundle, "9.9.9", [])).toEqual({ path: join(dir, "bin", "kiwi"), version: "99.0.0", updated: false, homebrew: false });
  expect(existsSync(join(dir, "bin", "channels"))).toBe(false);
  expect(existsSync(join(dir, "versions", "9.9.9"))).toBe(false);
});

test.skipIf(process.platform === "win32")("the missing folder a home link points at is made private (0700) under a 022 umask, while bin inside it stays 0755", async () => {
  const dir = folder();
  const bundle = rustBundle(dir, "9.9.9");
  const home = join(dir, "home-link");
  symlinkSync(join(dir, "moved-away"), home);
  process.env["KIWI_INSTALL"] = join(home, "bin");
  const umask = process.umask(0o022);
  try {
    await keepCli(bundle, "9.9.9", []);
  } finally {
    process.umask(umask);
  }
  expect(statSync(join(dir, "moved-away")).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "moved-away", "bin")).mode & 0o777).toBe(0o755);
});
