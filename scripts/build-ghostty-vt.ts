import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { GHOSTTY_VT_VERSION, vtLibraryFile } from "@kiwi/core/node/own-tools.ts";
import { minisignVerifies } from "../src/cli/minisign.ts";

const RELEASES = `https://release.files.ghostty.org/libghostty-vt/${GHOSTTY_VT_VERSION}`;
const GHOSTTY_KEY = "RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV";
const PINS = {
  [`libghostty-vt-${GHOSTTY_VT_VERSION}.tar.gz`]: "1dcafa8a3357f3a6bbf4f2696e61de611400c5469518716793dfffd35f008b3e",
  [`libghostty-vt-${GHOSTTY_VT_VERSION}-deps.tar.gz`]: "c56156dbea82fdf71f13bf0d704cdf4393b6a04208d7f9691e0d7f60c7f9ca4d",
  [`ghostty-vt-${GHOSTTY_VT_VERSION}.xcframework.zip`]: "15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6",
} as const;
const ZIG_VERSION = "0.17.1";
const ZIG_PINS: Record<string, string> = {
  "x86_64-linux": "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
  "aarch64-linux": "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
  "aarch64-macos": "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
  "x86_64-macos": "9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7",
};
const GLIBC = "2.28";
const MACOS_MIN = "13.0";
const LINUX_LIBS = /^(libc|libm|librt|libpthread|libdl)\.so\.\d+$|^ld-linux[^ ]*\.so\.\d+$/;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    os: { type: "string", default: process.platform === "darwin" ? "darwin" : "linux" },
    arch: { type: "string", default: process.arch },
  },
});
const os = values.os;
const arch = values.arch === "x64" || values.arch === "x86_64" ? "x64" : values.arch === "arm64" || values.arch === "aarch64" ? "arm64" : null;
if ((os !== "darwin" && os !== "linux") || !arch) {
  console.error(`build-ghostty-vt: no libghostty-vt build for ${os} ${values.arch}`);
  process.exit(2);
}
if (positionals.length > 1) {
  console.error(
    `usage: bun scripts/build-ghostty-vt.ts [--os darwin|linux] [--arch arm64|x64] [OUT]: builds ${vtLibraryFile(os)}, libghostty-vt ${GHOSTTY_VT_VERSION} with src/vt/shim.c, into OUT (default dist/${vtLibraryFile(os)})`,
  );
  process.exit(2);
}
const out = path.resolve(positionals[0] ?? path.join(import.meta.dirname, "..", "dist", vtLibraryFile(os)));
const SHIM = path.join(import.meta.dirname, "..", "src", "vt", "shim.c");
const work = fs.mkdtempSync(path.join(tmpdir(), "kiwi-ghostty-vt-"));

function fail(why: string): never {
  console.error(`build-ghostty-vt: ${why}`);
  process.exit(1);
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function download(url: string): Promise<Uint8Array> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (i === 3) fail(`${url} didn't download: ${(e as Error).message}`);
    }
  }
}

async function releaseSums(): Promise<string> {
  const sums = await download(`${RELEASES}/SHA256SUMS`);
  const sig = new TextDecoder().decode(await download(`${RELEASES}/SHA256SUMS.minisig`));
  if (!minisignVerifies(sums, sig, GHOSTTY_KEY)) fail(`SHA256SUMS of libghostty-vt ${GHOSTTY_VT_VERSION} isn't signed by Ghostty's key (${GHOSTTY_KEY})`);
  return new TextDecoder().decode(sums);
}

async function fetchPinned(name: keyof typeof PINS, sums: string): Promise<string> {
  const pin = PINS[name];
  const listed =
    sums
      .split("\n")
      .find((line) => line.trim().split(/\s+\*?/)[1] === name)
      ?.split(/\s/)[0] ?? null;
  if (listed !== pin) fail(`Ghostty's signed SHA256SUMS lists ${name} as ${listed ?? "nothing"}, not the pinned ${pin}`);
  const data = await download(`${RELEASES}/${name}`);
  const got = sha256(data);
  if (got !== pin) fail(`${name} has sha256 ${got}, not the pinned ${pin}`);
  const file = path.join(work, name);
  fs.writeFileSync(file, data);
  return file;
}

function run(cmd: string, args: string[], cwd = work, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string };
    fail(`${cmd} ${args.join(" ")} failed:\n${(err.stderr || err.stdout || String(e)).slice(-4000)}`);
  }
}

function fromXcframework(zip: string): string {
  run("unzip", ["-q", zip, "-d", work]);
  const fat = path.join(work, "ghostty-vt.xcframework", "macos-arm64_x86_64", "libghostty-vt.a");
  if (!fs.existsSync(fat)) fail("the XCFramework has no macos-arm64_x86_64/libghostty-vt.a");
  const lib = path.join(work, vtLibraryFile("darwin"));
  run("clang", [
    "-dynamiclib",
    "-O2",
    "-arch",
    arch === "x64" ? "x86_64" : "arm64",
    `-mmacosx-version-min=${MACOS_MIN}`,
    "-I",
    path.join(work, "ghostty-vt.xcframework", "macos-arm64_x86_64", "Headers"),
    SHIM,
    `-Wl,-force_load,${fat}`,
    "-Wl,-exported_symbol,_ghostty_*",
    "-Wl,-exported_symbol,_kiwi_vt_*",
    "-Wl,-dead_strip",
    "-install_name",
    `@rpath/${vtLibraryFile("darwin")}`,
    "-o",
    lib,
  ]);
  return lib;
}

async function zig(): Promise<string> {
  const host = `${process.arch === "x64" ? "x86_64" : "aarch64"}-${process.platform === "darwin" ? "macos" : "linux"}`;
  const pin = ZIG_PINS[host];
  if (!pin) fail(`no pinned Zig ${ZIG_VERSION} for ${host}`);
  const name = `zig-${host}-${ZIG_VERSION}`;
  const data = await download(`https://ziglang.org/download/${ZIG_VERSION}/${name}.tar.xz`);
  const got = sha256(data);
  if (got !== pin) fail(`${name}.tar.xz has sha256 ${got}, not the pinned ${pin}`);
  fs.writeFileSync(path.join(work, `${name}.tar.xz`), data);
  run("tar", ["-xJf", `${name}.tar.xz`]);
  return path.join(work, name, "zig");
}

async function fromSource(sums: string): Promise<string> {
  const source = await fetchPinned(`libghostty-vt-${GHOSTTY_VT_VERSION}.tar.gz`, sums);
  const deps = await fetchPinned(`libghostty-vt-${GHOSTTY_VT_VERSION}-deps.tar.gz`, sums);
  run("tar", ["-xzf", source]);
  run("tar", ["-xzf", deps]);
  const zigBin = await zig();
  const target = `${arch === "x64" ? "x86_64" : "aarch64"}-linux-gnu.${GLIBC}`;
  const prefix = path.join(work, "prefix");
  const cache = fs.mkdtempSync(path.join(work, "zig-cache-"));
  run(
    zigBin,
    ["build", "--prefix", prefix, "--system", path.join(work, `libghostty-vt-${GHOSTTY_VT_VERSION}-deps`), "-Doptimize=ReleaseFast", "-Dcpu=baseline", "-Dstrip=true", `-Dtarget=${target}`],
    path.join(work, `libghostty-vt-${GHOSTTY_VT_VERSION}`),
    { ...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: path.join(cache, "local") },
  );
  const archive = path.join(prefix, "lib", "libghostty-vt.a");
  if (!fs.existsSync(archive)) fail("the build made no lib/libghostty-vt.a");
  const lib = path.join(work, vtLibraryFile("linux"));
  run(
    zigBin,
    [
      "cc",
      "-target",
      target,
      "-mcpu=baseline",
      "-shared",
      "-fPIC",
      "-O2",
      "-s",
      "-I",
      path.join(prefix, "include"),
      SHIM,
      "-Wl,--whole-archive",
      archive,
      "-Wl,--no-whole-archive",
      `-Wl,-soname,${vtLibraryFile("linux")}`,
      "-o",
      lib,
    ],
    work,
    { ...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: path.join(cache, "local") },
  );
  return lib;
}

function linked(lib: string): string[] {
  if (os === "darwin")
    return run("otool", ["-L", lib])
      .split("\n")
      .slice(2)
      .map((l) => l.trim().split(" ")[0] ?? "")
      .filter(Boolean);
  const dump = process.platform === "linux" ? run("readelf", ["-d", lib]) : run("objdump", ["-p", lib]);
  return [...dump.matchAll(/NEEDED\)?\s+(?:Shared library: \[)?([^\]\s]+)/g)].map((m) => m[1] ?? "");
}

function theirs(libs: string[]): string[] {
  return os === "darwin" ? libs.filter((l) => !l.startsWith("/usr/lib/") && !l.startsWith("/System/")) : libs.filter((l) => !LINUX_LIBS.test(l));
}

try {
  const sums = await releaseSums();
  const lib = os === "darwin" ? fromXcframework(await fetchPinned(`ghostty-vt-${GHOSTTY_VT_VERSION}.xcframework.zip`, sums)) : await fromSource(sums);
  const libs = linked(lib);
  const foreign = theirs(libs);
  if (foreign.length) fail(`libkiwi-vt links libraries a computer may not have: ${foreign.join(", ")}`);
  const native = os === (process.platform === "darwin" ? "darwin" : "linux") && arch === process.arch;
  if (native) {
    run(process.execPath, [path.join(import.meta.dirname, "ghostty-vt-probe.ts"), lib, GHOSTTY_VT_VERSION]);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(lib, out);
  fs.chmodSync(out, 0o755);
  console.log(
    `built ${out}: libkiwi-vt (libghostty-vt ${GHOSTTY_VT_VERSION} with src/vt/shim.c) for ${os} ${arch}, ${fs.statSync(out).size} bytes, links only ${libs.join(" ")}${native ? ", and a terminal in it shows Hello, world!" : " (built for another computer, so not run here)"}`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
