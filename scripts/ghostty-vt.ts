import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minisignVerifies } from "../src/cli/minisign.ts";
import { GHOSTTY_VT_VERSION, libraryName, repoLibraryDir } from "../src/vt/library.ts";

const KEY = "RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV";
const BASE = `https://release.files.ghostty.org/libghostty-vt/${GHOSTTY_VT_VERSION}`;
const ZIG = /^0\.17\./;

const SHIM = join(import.meta.dir, "..", "src", "vt", "shim.c");

const usage = `usage: bun scripts/ghostty-vt.ts [OUT_DIR]: builds ${libraryName()} (libghostty-vt ${GHOSTTY_VT_VERSION}, checked against Ghostty's signed SHA256SUMS, with src/vt/shim.c) in OUT_DIR (default ${repoLibraryDir()})`;

function fail(why: string): never {
  process.stderr.write(`ghostty-vt: ${why}\n`);
  process.exit(1);
}

function run(argv: string[], cwd?: string): void {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail(`${argv.join(" ")} exited with ${r.status ?? r.signal ?? r.error?.message}`);
}

async function download(name: string): Promise<Uint8Array> {
  const res = await fetch(`${BASE}/${name}`);
  if (!res.ok) fail(`${BASE}/${name} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function sumsOf(text: string): Map<string, string> {
  return new Map(
    text
      .split("\n")
      .map((l) => /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(l.trim()))
      .flatMap((m) => (m ? [[m[2]!, m[1]!] as const] : [])),
  );
}

async function verified(sums: Map<string, string>, name: string, dir: string): Promise<string> {
  const want = sums.get(name);
  if (!want) fail(`SHA256SUMS has no line for ${name}`);
  const bytes = await download(name);
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== want) fail(`${name} has sha256 ${got}, SHA256SUMS says ${want}`);
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

function fromXcframework(zip: string, work: string, out: string): void {
  run(["unzip", "-q", zip, "-d", join(work, "x")], work);
  const lib = join(work, "x", "ghostty-vt.xcframework", "macos-arm64_x86_64", "libghostty-vt.a");
  if (!existsSync(lib)) fail(`the XCFramework has no ${lib}`);
  const headers = join(work, "x", "ghostty-vt.xcframework", "macos-arm64_x86_64", "Headers");
  const name = libraryName("darwin");
  run([
    "clang",
    "-dynamiclib",
    "-O2",
    "-arch",
    "arm64",
    "-arch",
    "x86_64",
    "-mmacosx-version-min=13.0",
    "-I",
    headers,
    SHIM,
    `-Wl,-force_load,${lib}`,
    "-install_name",
    `@rpath/${name}`,
    "-o",
    join(out, name),
  ]);
}

function fromSource(tarball: string, deps: string, work: string, out: string): void {
  const zig = spawnSync("zig", ["version"], { encoding: "utf8" });
  const version = zig.status === 0 ? zig.stdout.trim() : null;
  if (!version || !ZIG.test(version)) fail(`building libghostty-vt on ${process.platform} needs Zig 0.17 on PATH (found ${version ?? "none"})`);
  run(["tar", "-xzf", tarball], work);
  run(["tar", "-xzf", deps], work);
  const src = join(work, `libghostty-vt-${GHOSTTY_VT_VERSION}`);
  const system = join(work, `libghostty-vt-${GHOSTTY_VT_VERSION}-deps`);
  if (!existsSync(src) || !existsSync(system)) fail("the tarballs didn't unpack to libghostty-vt-VERSION/ and libghostty-vt-VERSION-deps/");
  const prefix = join(work, "prefix");
  run(["zig", "build", "--prefix", prefix, "--system", system, "-Doptimize=ReleaseFast", "-Dcpu=baseline"], src);
  const libDir = existsSync(join(prefix, "lib64")) ? join(prefix, "lib64") : join(prefix, "lib");
  const lib = join(libDir, "libghostty-vt.a");
  if (!existsSync(lib)) fail(`the build left no libghostty-vt.a in ${libDir}`);
  run([
    "cc",
    "-shared",
    "-fPIC",
    "-O2",
    "-I",
    join(prefix, "include"),
    SHIM,
    "-Wl,--whole-archive",
    lib,
    "-Wl,--no-whole-archive",
    "-Wl,-soname," + libraryName("linux"),
    "-o",
    join(out, libraryName("linux")),
  ]);
}

async function main(): Promise<void> {
  const [outArg, ...rest] = process.argv.slice(2);
  if (rest.length || outArg === "--help" || outArg === "-h") fail(usage);
  const out = outArg ?? repoLibraryDir();
  if (process.platform !== "darwin" && process.platform !== "linux") fail(`no libghostty-vt build for ${process.platform} yet`);
  const sumsBytes = await download("SHA256SUMS");
  const signature = new TextDecoder().decode(await download("SHA256SUMS.minisig"));
  if (!minisignVerifies(sumsBytes, signature, KEY)) fail("SHA256SUMS isn't signed by Ghostty's release key");
  const sums = sumsOf(new TextDecoder().decode(sumsBytes));
  const work = mkdtempSync(join(tmpdir(), "kiwi-ghostty-vt-"));
  try {
    mkdirSync(out, { recursive: true });
    if (process.platform === "darwin") fromXcframework(await verified(sums, `ghostty-vt-${GHOSTTY_VT_VERSION}.xcframework.zip`, work), work, out);
    else fromSource(await verified(sums, `libghostty-vt-${GHOSTTY_VT_VERSION}.tar.gz`, work), await verified(sums, `libghostty-vt-${GHOSTTY_VT_VERSION}-deps.tar.gz`, work), work, out);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  process.stdout.write(`${join(out, libraryName(process.platform))}\n`);
}

await main();
