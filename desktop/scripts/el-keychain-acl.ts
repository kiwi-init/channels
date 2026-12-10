import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.platform !== "darwin") {
  console.error("el-keychain-acl: macOS only");
  process.exit(2);
}

const desktop = path.resolve(import.meta.dir, "..");
const identity = process.env["KIWI_SIGN_IDENTITY"] ?? "Developer ID Application";
const tag = randomBytes(4).toString("hex");
const id = `com.kiwiinit.channels.acl-${tag}`;
const other = `${id}-other`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-el-acl-"));
const failures: string[] = [];

const sign = (target: string, extra: string[] = []): void =>
  void execFileSync("codesign", ["--force", "--options", "runtime", "--timestamp=none", ...extra, "--sign", identity, target], { stdio: ["ignore", "ignore", "pipe"], timeout: 300_000 });

function plist(file: string, values: Record<string, string>): void {
  const entries = Object.entries(values).map(([k, v]) => `  <key>${k}</key><string>${v}</string>`);
  fs.writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n${entries.join("\n")}\n</dict></plist>\n`,
  );
}

function probeApp(bundleId: string): string {
  const app = path.join(tmp, `${bundleId}.app`);
  const exe = path.join(app, "Contents", "MacOS", "kiwi-keychain-probe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  execFileSync("clang", ["-O2", "-Wno-deprecated-declarations", "-framework", "Security", "-framework", "CoreFoundation", "-o", exe, path.join(desktop, "native", "macos", "kiwi-keychain-probe.c")]);
  plist(path.join(app, "Contents", "Info.plist"), { CFBundleIdentifier: bundleId, CFBundleExecutable: "kiwi-keychain-probe", CFBundlePackageType: "APPL", CFBundleName: "Keychain probe" });
  sign(app);
  return exe;
}

const MAIN = `const { app } = require("electron");
const { Entry } = require("@napi-rs/keyring");
const entry = new Entry(process.env.ACL_SERVICE, process.env.ACL_ACCOUNT);
try {
  if (process.env.ACL_MODE === "delete") {
    entry.deleteCredential();
    console.log("ok");
  } else if (process.env.ACL_MODE === "read") {
    const s = entry.getSecret();
    console.log(s ? "ok " + Buffer.from(s).toString("utf8") : "none");
  } else {
    entry.setSecret(Buffer.from(process.env.ACL_VALUE, "utf8"));
    console.log("ok");
  }
} catch (e) {
  console.log("error " + e.message);
}
app.exit(0);
`;

function electronApp(bundleId: string): string {
  const app = path.join(tmp, "Channels ACL.app");
  execFileSync("ditto", [path.join(desktop, "node_modules", "electron", "dist", "Electron.app"), app]);
  execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", bundleId, path.join(app, "Contents", "Info.plist")]);
  const code = path.join(app, "Contents", "Resources", "app");
  fs.mkdirSync(path.join(code, "node_modules", "@napi-rs"), { recursive: true });
  fs.writeFileSync(path.join(code, "package.json"), JSON.stringify({ name: "channels-acl", main: "main.cjs" }));
  fs.writeFileSync(path.join(code, "main.cjs"), MAIN);
  const keyring = path.dirname(fs.realpathSync(require.resolve("@napi-rs/keyring/package.json", { paths: [desktop] })));
  const native = path.dirname(fs.realpathSync(require.resolve(`@napi-rs/keyring-darwin-${process.arch}/package.json`, { paths: [keyring] })));
  execFileSync("ditto", [keyring, path.join(code, "node_modules", "@napi-rs", "keyring")]);
  execFileSync("ditto", [native, path.join(code, "node_modules", "@napi-rs", `keyring-darwin-${process.arch}`)]);
  const entitlements = path.join(tmp, "entitlements.plist");
  fs.writeFileSync(
    entitlements,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>com.apple.security.cs.allow-jit</key><true/>\n<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>\n<key>com.apple.security.cs.disable-library-validation</key><true/>\n</dict></plist>\n`,
  );
  sign(app, ["--deep", "--entitlements", entitlements]);
  return path.join(app, "Contents", "MacOS", "Electron");
}

const PROMPT_MS = 30_000;
const ASKS_MS = 8_000;

function ran(cmd: string, args: string[], env: Record<string, string> = {}, wait = PROMPT_MS): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: wait, env: { ...process.env, ...env, ELECTRON_ENABLE_LOGGING: "" } });
  if (r.error) return `timed out after ${wait} ms (a keychain prompt?)`;
  return (r.stdout.split("\n").find((l) => /^(ok|none|status|error)\b/.test(l)) ?? `no answer, exit ${r.status}: ${r.stderr.slice(-200)}`).trim();
}

function expect(what: string, got: string, ok: (got: string) => boolean): void {
  const pass = ok(got);
  console.log(`${pass ? "ok  " : "FAIL"}  ${what}: ${got}`);
  if (!pass) failures.push(`${what}: ${got}`);
}

const fromEb = randomBytes(16).toString("base64");
const fromEl = randomBytes(16).toString("base64");
let ebProbe = "";
let electron = "";
try {
  console.log(`el-keychain-acl: signing with "${identity}", service ${id}`);
  ebProbe = probeApp(id);
  const otherProbe = probeApp(other);
  electron = electronApp(id);
  expect("the Electrobun side (signed, same bundle id) saves the store key", ran(ebProbe, ["write", id, "store-key", fromEb]), (g) => g === "ok");
  expect(
    "Electron, signed with the same Team ID and bundle id, reads it without a prompt",
    ran(electron, [], { ACL_MODE: "read", ACL_SERVICE: id, ACL_ACCOUNT: "store-key" }),
    (g) => g === `ok ${fromEb}`,
  );
  expect(
    "an app of the same team with another bundle id gets a keychain prompt, not the key",
    ran(otherProbe, ["read", id, "store-key"], {}, ASKS_MS),
    (g) => g.startsWith("timed out") || (g.startsWith("status ") && g !== "status 0"),
  );
  expect("Electron saves an item", ran(electron, [], { ACL_MODE: "write", ACL_SERVICE: id, ACL_ACCOUNT: "store-key-el", ACL_VALUE: fromEl }), (g) => g === "ok");
  expect("the Electrobun side reads Electron's item without a prompt", ran(ebProbe, ["read", id, "store-key-el"]), (g) => g === `ok ${fromEl}`);
} catch (e) {
  failures.push(e instanceof Error ? e.message : String(e));
} finally {
  const gone = [ebProbe ? ran(ebProbe, ["delete", id, "store-key"]) : "ok", electron ? ran(electron, [], { ACL_MODE: "delete", ACL_SERVICE: id, ACL_ACCOUNT: "store-key-el" }) : "ok"];
  if (gone.some((g) => g !== "ok")) failures.push(`the test items didn't all go from the keychain (${gone.join(", ")}): remove ${id} in Keychain Access`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`el-keychain-acl: ${failures.length} failed\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("el-keychain-acl: Electrobun's and Electron's signed builds share the keychain item both ways");
