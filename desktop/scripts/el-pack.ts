import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { vtLibraryFile } from "@kiwi/core/node/own-tools.ts";
import { build, Platform, type Configuration } from "electron-builder";

import pkg from "../package.json" with { type: "json" };
import { JOIN_SCHEME } from "../src/deep-links.ts";
import { MB, mb, sizeOf } from "./sizes.ts";
import { makeDmg } from "./dmg.ts";
import { icoOf } from "./ico.ts";
import { RELEASE_ID, TEST_ID } from "./bundle-ids.ts";
import { buildEl, DEV_BUILD, type ElBuild } from "./el.ts";
import { appImageName, BREEZE_DARK_APPS, darkIcon, EL_EXECUTABLE, pngInSvg, type LinuxArch } from "./linux-files.ts";

const BUDGET = { installed: { mac: 300 * MB, linux: 300 * MB, win: 400 * MB }, archive: 160 * MB };

type Target = "mac" | "linux" | "win";
type Arch = "x64" | "arm64";
type Kind = "release" | "test" | "dev";

const { values } = parseArgs({
  options: {
    platform: { type: "string", default: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux" },
    arch: { type: "string", default: process.arch },
    kind: { type: "string", default: "test" },
    out: { type: "string", default: "release-el/out" },
    // Which kiwi the app carries: ts (scripts/build-cli.ts, what ships today) or rust (rust/, built
    // here for this target with its release profile). KIWI_CLI sets it in release-build.yml.
    kiwi: { type: "string", default: process.env["KIWI_CLI"] || "ts" },
  },
});
const target = values.platform as Target;
const arch = values.arch as Arch;
const kind = values.kind as Kind;
if (!["mac", "linux", "win"].includes(target) || !["x64", "arm64"].includes(arch) || !["release", "test", "dev"].includes(kind))
  throw new Error("usage: bun desktop/scripts/el-pack.ts [--platform mac|linux|win] [--arch x64|arm64] [--kind release|test|dev] [--out dir] [--kiwi ts|rust]");
if (!["ts", "rust"].includes(values.kiwi)) throw new Error(`el-pack: --kiwi is ts or rust, not ${values.kiwi}`);

const desktop = path.resolve(import.meta.dir, "..");
const root = path.resolve(desktop, "..");
const stage = path.join(desktop, "release-el", "stage");
const appDir = path.join(stage, "app");
const resources = path.join(stage, "resources");
const out = path.resolve(desktop, values.out);
const version = pkg.version;
const signing = target === "mac" && process.env["EL_SIGN"] === "1";
const notarizing = signing && !!process.env["APPLE_API_KEY"] && !!process.env["APPLE_API_KEY_ID"] && !!process.env["APPLE_API_ISSUER"];
if (kind === "release" && target === "mac" && !signing && process.env["REHEARSAL"] !== "true")
  throw new Error("el-pack: a release can't ship an unsigned Mac app (Macs would never update to it): set EL_SIGN=1, or run it as a rehearsal");
if (kind === "release" && signing && !notarizing && process.env["REHEARSAL"] !== "true")
  throw new Error("el-pack: signing without notarizing: set APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER");

const identifier = kind === "release" ? RELEASE_ID : kind === "test" ? TEST_ID : DEV_BUILD.identifier;
const shell: ElBuild = { out: appDir, identifier, channel: kind === "dev" ? DEV_BUILD.channel : "stable", test: kind !== "release", release: true };
const bunTarget = `bun-${target === "mac" ? "darwin" : target === "win" ? "windows" : "linux"}-${arch}`;
const exe = target === "win" ? "kiwi.exe" : "kiwi";
const entitlements = path.join(desktop, "build", "entitlements.app.plist");

function must(cmd: string, args: string[], what: string): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * MB });
  if (r.status !== 0) throw new Error(`el-pack: ${what} failed (${cmd} exited ${r.status})\n${r.stdout ?? ""}${r.stderr ?? r.error?.message ?? ""}`);
  return r.stdout;
}

function developerId(): string {
  const named = process.env["EL_SIGN_IDENTITY"];
  if (named) return named;
  const found = /"(Developer ID Application: [^"]+)"/.exec(must("security", ["find-identity", "-v", "-p", "codesigning"], "finding a Developer ID"))?.[1];
  if (!found) throw new Error("el-pack: EL_SIGN=1 but the keychain holds no Developer ID Application identity");
  return found;
}

const identity = signing ? developerId() : null;

function copyPackage(name: string, near: string = path.join(desktop, "package.json")): string {
  const from = path.dirname(fs.realpathSync(createRequire(near).resolve(`${name}/package.json`)));
  fs.cpSync(from, path.join(appDir, "node_modules", name), { recursive: true, dereference: true });
  return path.join(from, "package.json");
}

const KEYRING_NATIVE: Record<Exclude<Target, "linux">, Record<Arch, string>> = {
  mac: { arm64: "@napi-rs/keyring-darwin-arm64", x64: "@napi-rs/keyring-darwin-x64" },
  win: { arm64: "@napi-rs/keyring-win32-arm64-msvc", x64: "@napi-rs/keyring-win32-x64-msvc" },
};

async function stageApp(): Promise<void> {
  fs.rmSync(stage, { recursive: true, force: true });
  await buildEl(shell);
  const ui = path.join(root, "ui", "dist");
  if (!fs.existsSync(path.join(ui, "index.html"))) throw new Error(`el-pack: ${ui} isn't built; run bun run ui:build in the repo root`);
  fs.cpSync(ui, path.join(appDir, "ui"), { recursive: true, filter: (src) => path.basename(src) !== "_headers" });
  if (target !== "linux") {
    const keyring = copyPackage("@napi-rs/keyring");
    try {
      copyPackage(KEYRING_NATIVE[target][arch], keyring);
    } catch {
      throw new Error(`el-pack: ${KEYRING_NATIVE[target][arch]} isn't installed; pack on a ${target} ${arch} machine`);
    }
  }
  const dependencies = target === "linux" ? {} : { "@napi-rs/keyring": pkg.dependencies["@napi-rs/keyring"] };
  const manifest = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(appDir, "package.json"), `${JSON.stringify({ ...manifest, description: "Channels", author: pkg.author, homepage: pkg.homepage, dependencies }, null, 2)}\n`);
}

const RUST_TARGET: Record<Target, Record<Arch, string>> = {
  mac: { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" },
  linux: { arm64: "aarch64-unknown-linux-musl", x64: "x86_64-unknown-linux-musl" },
  win: { arm64: "aarch64-pc-windows-msvc", x64: "x86_64-pc-windows-msvc" },
};

/** The Rust kiwi for this target, saying this app's version (KIWI_VERSION), copied to out. */
function buildRustKiwi(out: string): void {
  const triple = RUST_TARGET[target][arch];
  const rust = path.join(root, "rust");
  const env = { ...process.env, KIWI_VERSION: version, ...(target === "win" ? { RUSTFLAGS: "-C target-feature=+crt-static" } : {}) };
  // The bin crate is channels (rust/channels); before that rename it was kiwi.
  const bin = fs.existsSync(path.join(rust, "channels")) ? "channels" : "kiwi";
  // Linux: static musl through zig's C toolchain (cargo-zigbuild), as rust-release.yml builds it.
  const r = spawnSync("cargo", [target === "linux" ? "zigbuild" : "build", "--release", "--locked", "-p", bin, "--target", triple], {
    cwd: rust,
    env,
    encoding: "utf8",
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (r.status !== 0) throw new Error(`el-pack: building the Rust kiwi for ${triple} failed (cargo exited ${r.status}): rustup target add ${triple}`);
  fs.copyFileSync(path.join(rust, "target", triple, "release", target === "win" ? `${bin}.exe` : bin), out);
  console.log(`el-pack: the Rust kiwi for ${triple}, ${mb(fs.statSync(out).size)}`);
}

function stageResources(): void {
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, "version.json"), JSON.stringify({ identifier, version, channel: shell.channel }));
  const kiwi = path.join(stage, exe);
  if (values.kiwi === "rust") buildRustKiwi(kiwi);
  else must("bun", [path.join(root, "scripts", "build-cli.ts"), "--target", bunTarget, "--outfile", kiwi], `building kiwi for ${bunTarget}`);
  if (target === "mac") {
    const sign = identity ? ["--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", identity] : ["--sign", "-"];
    must("codesign", ["--force", ...sign, kiwi], "signing kiwi");
  }
  // The Rust CLI ships as channels[.exe].zst, which the app installs as channels, chn and kiwi (desktop/src/cli.ts).
  const packed = values.kiwi === "rust" ? exe.replace(/^kiwi/, "channels") : exe;
  fs.writeFileSync(path.join(resources, `${packed}.zst`), Bun.zstdCompressSync(fs.readFileSync(kiwi), { level: kind === "release" ? 19 : 15 }));
  if (target === "win") return;
  const tools = [
    ["tmux", "bash scripts/build-tmux.sh dist/tmux"],
    [vtLibraryFile(target === "mac" ? "darwin" : "linux"), `bun scripts/build-ghostty-vt.ts --arch ${arch} dist/...`],
  ];
  for (const [name, how] of tools as [string, string][]) {
    const built = path.join(root, "dist", name);
    if (fs.existsSync(built)) fs.copyFileSync(built, path.join(resources, name));
    else if (kind === "release") throw new Error(`el-pack: dist/${name} is missing: run \`${how}\` in the repo root first`);
    else console.log(`el-pack: no dist/${name}, so this build's agents need one of the computer's own (${how})`);
  }
  if (target === "linux") {
    fs.copyFileSync(path.join(desktop, "build", "icons", "256x256.png"), path.join(resources, "icon.png"));
    fs.mkdirSync(path.join(resources, "icons-dark"), { recursive: true });
    for (const { size, dir } of BREEZE_DARK_APPS)
      fs.writeFileSync(path.join(resources, darkIcon(dir)), pngInSvg(fs.readFileSync(path.join(desktop, "build", "icons-dark", `${size}x${size}.png`)), size));
    const tool = ["/usr/bin/secret-tool", "/bin/secret-tool"].find((f) => fs.existsSync(f));
    if (tool) {
      fs.copyFileSync(tool, path.join(resources, "secret-tool"));
      const libs = path.join(resources, "secret-tool-libs");
      fs.mkdirSync(libs, { recursive: true });
      const linked = must("ldd", [tool], "listing what secret-tool needs");
      for (const lib of ["libsecret-1.so.0", "libgcrypt.so.20", "libgpg-error.so.0"]) {
        const from = linked
          .split("\n")
          .find((line) => line.trim().startsWith(`${lib} => /`))
          ?.split(" => ")[1]
          ?.split(" ")[0];
        if (!from) throw new Error(`el-pack: secret-tool here doesn't name its ${lib}`);
        fs.copyFileSync(from, path.join(libs, lib));
      }
      for (const text of ["LGPL-2.1", "libsecret-copyright", "libgcrypt-copyright", "libgpg-error-copyright"]) fs.copyFileSync(path.join(root, "licenses", text), path.join(libs, text));
    } else if (kind === "release") throw new Error("el-pack: secret-tool isn't installed (apt install libsecret-tools); the app reads its store key through it");
    else console.log("el-pack: no secret-tool here, so the app needs the computer's own");
  }
}

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

function windowsIcon(): string {
  const file = path.join(stage, "icon.ico");
  fs.writeFileSync(file, icoOf(ICO_SIZES.map((size) => ({ size, data: fs.readFileSync(path.join(desktop, "build", "icons", `${size}x${size}.png`)) }))));
  return file;
}

const fuses = {
  runAsNode: false,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
  loadBrowserProcessSpecificV8Snapshot: false,
  grantFileProtocolExtraPrivileges: false,
};

function config(): Configuration {
  const linuxArch: LinuxArch = arch;
  return {
    appId: identifier,
    productName: "Channels",
    executableName: target === "linux" ? EL_EXECUTABLE : "Channels",
    copyright: "Copyright © Kiwi Init",
    electronVersion: pkg.devDependencies.electron,
    directories: { app: appDir, output: out, buildResources: path.join(desktop, "build") },
    compression: "maximum",
    ...(target === "linux" ? { npmRebuild: true, beforeBuild: () => Promise.resolve(false) } : { npmRebuild: false }),
    nodeGypRebuild: false,
    asar: true,
    asarUnpack: ["**/*.node", "search.mjs"],
    electronLanguages: ["en"],
    extraResources: [{ from: resources, to: ".", filter: ["**/*"] }],
    electronFuses: fuses,
    protocols: kind === "release" ? [{ name: "Channels", schemes: [JOIN_SCHEME] }] : [],
    publish: null,
    mac: {
      target: [{ target: "dir", arch }],
      category: "public.app-category.productivity",
      icon: path.join(desktop, "build", "icon.icns"),
      hardenedRuntime: !!identity,
      entitlements,
      entitlementsInherit: entitlements,
      identity: identity?.replace(/^Developer ID Application: /, "") ?? "-",
      notarize: notarizing,
      extendInfo: { LSApplicationCategoryType: "public.app-category.productivity", NSHighResolutionCapable: true },
    },
    linux: {
      target: [{ target: "AppImage", arch }],
      icon: path.join(desktop, "build", "icons"),
      category: "Network",
      artifactName: appImageName(version, linuxArch),
      desktop: { entry: { Name: "Channels", StartupWMClass: "Channels", ...(kind === "release" ? { MimeType: `x-scheme-handler/${JOIN_SCHEME};` } : {}) } },
    },
    toolsets: { appimage: "1.0.3" },
    appImage: { compression: "gzip" },
    win: { target: [{ target: "nsis", arch }], artifactName: "Channels-Setup.exe", icon: target === "win" ? windowsIcon() : null },
    nsis: { oneClick: true, perMachine: false },
  };
}

function unpackedApp(): string {
  if (target === "mac") return path.join(out, arch === "arm64" ? "mac-arm64" : "mac", "Channels.app");
  if (target === "win") return path.join(out, arch === "arm64" ? "win-arm64-unpacked" : "win-unpacked");
  return path.join(out, arch === "arm64" ? "linux-arm64-unpacked" : "linux-unpacked");
}

function macArchives(app: string): string[] {
  const zip = path.join(out, `Channels-${version}-mac-${arch}.zip`);
  const dmg = zip.replace(/\.zip$/, ".dmg");
  fs.rmSync(zip, { force: true });
  must("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip], "zipping the app");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "el-dmg-"));
  try {
    must("ditto", [app, path.join(tmp, "Channels.app")], "staging the dmg");
    fs.symlinkSync("/Applications", path.join(tmp, "Applications"));
    makeDmg(tmp, dmg);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (identity) must("codesign", ["--force", "--timestamp", "--sign", identity, dmg], "signing the dmg");
  if (notarizing) {
    const auth = ["--key", process.env["APPLE_API_KEY"] ?? "", "--key-id", process.env["APPLE_API_KEY_ID"] ?? "", "--issuer", process.env["APPLE_API_ISSUER"] ?? ""];
    const res = JSON.parse(must("xcrun", ["notarytool", "submit", dmg, ...auth, "--wait", "--output-format", "json"], "notarizing the dmg")) as { status?: unknown };
    if (res.status !== "Accepted") throw new Error(`el-pack: Apple didn't accept the dmg (${String(res.status)})`);
    must("xcrun", ["stapler", "staple", dmg], "stapling the dmg");
  }
  return [zip, dmg];
}

function winArchive(): string[] {
  const setup = path.join(out, "Channels-Setup.exe");
  const zip = path.join(out, `Channels-${version}-windows-${arch}-Setup.zip`);
  fs.rmSync(zip, { force: true });
  must("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${setup}' -DestinationPath '${zip}'`], "zipping the installer");
  return [zip];
}

const packerNeeds = createRequire(createRequire(createRequire(path.join(desktop, "package.json")).resolve("electron-builder")).resolve("app-builder-lib/package.json"));

function checkModules(app: string): string[] {
  const { listPackage } = packerNeeds("@electron/asar") as { listPackage: (archive: string, options: { isPack: boolean }) => string[] };
  const archive = path.join(target === "mac" ? path.join(app, "Contents", "Resources") : path.join(app, "resources"), "app.asar");
  const named = (files: string[]): string[] => [...new Set(files.flatMap((f) => /^node_modules\/((?:@[^/]+\/)?[^/@][^/]*)\//.exec(f.replaceAll("\\", "/").replace(/^\//, ""))?.[1] ?? []))].sort();
  const meant = named((fs.readdirSync(appDir, { recursive: true }) as string[]).map(String));
  const packed = named(listPackage(archive, { isPack: false }));
  return packed.join() === meant.join() ? [] : [`the app holds the modules ${packed.join(", ") || "(none)"}, and was given ${meant.join(", ") || "(none)"}`];
}

async function checkFuses(app: string): Promise<string[]> {
  const fusesLib = packerNeeds("@electron/fuses") as {
    getCurrentFuseWire: (file: string) => Promise<Record<string, unknown>>;
    FuseV1Options: Record<string, number>;
  };
  const binary = target === "mac" ? path.join(app, "Contents", "MacOS", "Channels") : path.join(app, target === "win" ? "Channels.exe" : "channels");
  const wire = await fusesLib.getCurrentFuseWire(binary);
  const want: [string, boolean][] = [
    ["RunAsNode", false],
    ["EnableNodeOptionsEnvironmentVariable", false],
    ["EnableNodeCliInspectArguments", false],
    ["EnableEmbeddedAsarIntegrityValidation", true],
    ["OnlyLoadAppFromAsar", true],
  ];
  return want.flatMap(([name, on]) => {
    const state = wire[String(fusesLib.FuseV1Options[name])];
    return state === (on ? "1" : "0").charCodeAt(0) ? [] : [`the ${name} fuse isn't ${on ? "on" : "off"}`];
  });
}

await stageApp();
stageResources();
fs.rmSync(out, { recursive: true, force: true });
const platform = target === "mac" ? Platform.MAC : target === "win" ? Platform.WINDOWS : Platform.LINUX;
await build({ targets: platform.createTarget(), config: config(), publish: "never" });
const app = unpackedApp();
const archives = target === "mac" ? macArchives(app) : target === "win" ? winArchive() : [path.join(out, appImageName(version, arch))];
const problems = [...(await checkFuses(app)), ...checkModules(app)];
if (target === "linux") {
  const squashfs = spawnSync(process.execPath, [path.join(import.meta.dir, "appimage-squashfs.ts"), out], { stdio: "inherit" });
  if (squashfs.status !== 0) problems.push("the AppImage's runtime or squashfs would keep it from opening, or from opening fast (desktop/scripts/appimage-squashfs.ts)");
}
if (target === "mac") {
  const id = must("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(app, "Contents", "Info.plist")], "reading the bundle id").trim();
  if (id !== identifier) problems.push(`the app is ${id}, not ${identifier}`);
  must("codesign", ["--verify", "--deep", "--strict", app], "verifying the app's signature");
  if (notarizing) must("spctl", ["--assess", "--type", "execute", app], "Gatekeeper on the app");
}
const installed = target === "linux" ? (archives[0] ?? app) : app;
const rows: [string, number, number][] = [
  [`${path.basename(installed)} as installed`, sizeOf(installed), BUDGET.installed[target]],
  ...archives.map((f): [string, number, number] => [path.basename(f), sizeOf(f), BUDGET.archive]),
];
for (const [what, bytes, limit] of rows) {
  console.log(`${mb(bytes).padStart(9)}  ${what}  (budget ${mb(limit)}: ${bytes > limit ? "OVER" : "ok"})`);
  if (bytes > limit) problems.push(`${what} is ${mb(bytes)}, over its ${mb(limit)} budget`);
}
console.log(identity ? (notarizing ? "signed with the Developer ID, notarized and stapled" : "signed with the Developer ID, not notarized") : "not signed with a Developer ID");
if (problems.length) {
  console.error(`el-pack: ${problems.join("; ")}`);
  process.exit(1);
}
