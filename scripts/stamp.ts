import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { earlierThan, sectionFor, sectionIn, sizeLine, upsert, withSize } from "./changelog.ts";
import { firstLoad } from "./first-load.ts";

const ROOT = resolve(import.meta.dir, "..");
const VERSION_RE = String.raw`\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?`;
const DATE_RE = String.raw`20\d\d\.(?:[1-9]|1[0-2])\.(?:0|[1-9]\d*)`;

export const FILES = ["src/version.ts", "package.json", "desktop/package.json", "bun.lock", "site/app.js", "site/README.md"] as const;
export type Stamped = (typeof FILES)[number];

export function versionOf(tag: string): string {
  const m = new RegExp(`^v(${DATE_RE}(?:-[a-z]+\\.\\d+)?)$`).exec(tag.trim());
  if (!m?.[1]) {
    throw new Error(`${tag} isn't a release tag: vYYYY.M.PATCH, like v2026.10.0, or vYYYY.M.PATCH-rc.N for a pre-release`);
  }
  return m[1];
}

export function nextVersion(version: string, now: Date): string {
  const [core = "", pre] = version.split("-", 2);
  if (pre && new RegExp(`^${DATE_RE}$`).test(core)) return core;
  const month = `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}`;
  const [year = 0, mon = 0, patch = 0] = core.split(".").map(Number);
  return `${year}.${mon}` === month ? `${month}.${patch + 1}` : `${month}.0`;
}

const NAMES = new RegExp(`Channels-${VERSION_RE}-`, "g");
const RELEASE = new RegExp(`\\bv${VERSION_RE} release\\b`, "g");

function replaced(file: Stamped, text: string, version: string): string {
  switch (file) {
    case "src/version.ts":
      return text.replace(/export const VERSION = "[^"]*";/, `export const VERSION = "${version}";`);
    case "package.json":
    case "desktop/package.json":
      return text.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${version}"`);
    case "bun.lock":
      return text.replace(/("name": "kiwi-desktop",\s*"version": )"[^"]*"/, `$1"${version}"`);
    case "site/app.js":
      return text.replace(NAMES, `Channels-${version}-`);
    case "site/README.md":
      return text.replace(NAMES, `Channels-${version}-`).replace(RELEASE, `v${version} release`);
  }
}

export function stampText(file: Stamped, text: string, version: string): string {
  const out = replaced(file, text, version);
  const mark = file === "src/version.ts" || file === "bun.lock" || file.endsWith("package.json") ? `"${version}"` : `Channels-${version}-`;
  if (!out.includes(mark)) throw new Error(`${file}: found no version to stamp; scripts/stamp.ts needs to learn its new shape`);
  return out;
}

export function stampChangelog(text: string, version: string, section: () => string, bytes?: () => number): string {
  if (version.includes("-") || sectionIn(text, version)) return text;
  const sec = section();
  return upsert(text, version, bytes ? withSize(sec, sizeLine(bytes(), earlierThan(text, version))) : sec);
}

function measured(): number {
  const built = spawnSync("bun", ["run", "ui:build"], { cwd: ROOT, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`stamp: the UI didn't build, so the release's first-load bytes can't be measured:\n${built.stderr || built.stdout}`);
  return firstLoad(resolve(ROOT, "ui/dist")).total;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: { next: { type: "boolean" } } });
  if (values.next) {
    const { VERSION } = await import("../src/version.ts");
    console.log(`v${nextVersion(VERSION, new Date())}`);
    process.exit(0);
  }
  const tag = positionals[0];
  if (!tag) {
    console.error("usage: bun scripts/stamp.ts vYYYY.M.PATCH   (or --next: the tag after src/version.ts's version)");
    process.exit(2);
  }
  const version = versionOf(tag);
  for (const file of FILES) {
    const path = resolve(ROOT, file);
    writeFileSync(path, stampText(file, readFileSync(path, "utf8"), version));
  }
  const log = resolve(ROOT, "CHANGELOG.md");
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  writeFileSync(
    log,
    stampChangelog(text, version, () => sectionFor(version, "HEAD", new Date().toISOString().slice(0, 10)), measured),
  );
  console.log(`stamped ${version} into ${FILES.join(", ")} and CHANGELOG.md`);
}
