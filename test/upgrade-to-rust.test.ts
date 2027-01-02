import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { upgrade } from "../src/cli/upgrade.ts";
import { throwawayKey } from "./minisign-sign.ts";
import { spawnOwnedSync } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(60_000);

const rust = process.env.KIWI_PARITY_BIN;
const homes: string[] = [];
const before = { ...process.env };

afterEach(() => {
  for (const home of homes.splice(0)) {
    spawnOwnedSync(kiwiCmd(["daemon", "stop"]), { env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home } });
    rmSync(home, { recursive: true, force: true });
  }
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
});

const version = rust ? said(rust, "--version").replace("channels ", "") : "";
const [earliest, from] = [`${version}-rc.1`, `${version}-rc.2`];

function said(...command: string[]): string {
  const r = spawnOwnedSync(command, { env: { ...process.env } });
  return r.stdout.toString().trim();
}

type Placed = "in its version's folder" | "as a plain file";

function installed(placed: Placed) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-to-rust-")));
  homes.push(home);
  Object.assign(process.env, { HOME: home, KIWI_HOME: home, CHANNELS_HOME: home, TMPDIR: home, BUN_INSTALL: home, XDG_DATA_HOME: home, PATH: "/usr/bin:/bin" });
  const bin = join(home, "bin");
  const kiwi = join(bin, "kiwi");
  const old = placed === "as a plain file" ? kiwi : join(home, "versions", from, "kiwi");
  mkdirSync(bin);
  program(old, from);
  if (old !== kiwi) symlinkSync(old, kiwi);
  return { home, bin, kiwi, old };
}

function program(path: string, says: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho ${says}\n`);
  chmodSync(path, 0o755);
}

async function upgraded({ kiwi }: ReturnType<typeof installed>): Promise<string> {
  const packed = gzipSync(readFileSync(rust!), { level: 1 });
  const sums = `${createHash("sha256").update(packed).digest("hex")}  kiwi-linux-x64.gz\n`;
  const key = throwawayKey();
  const answers: Record<string, () => Response> = {
    latest: () => new Response(null, { status: 302, headers: { location: `https://github.com/kiwi-init/channels/releases/tag/v${version}` } }),
    SHA256SUMS: () => new Response(sums),
    "SHA256SUMS.minisig": () => new Response(key.sign(sums, `kiwi v${version} SHA256SUMS`)),
    "kiwi-linux-x64.gz": () => new Response(packed),
  };
  const lines: string[] = [];
  await upgrade({
    executable: kiwi,
    source: false,
    version: from,
    platform: "linux",
    arch: "x64",
    releaseKey: key.publicKey,
    request: async (url) => answers[url.split("/").at(-1)!]!(),
    report: (line) => void lines.push(line),
    xz: null,
  });
  return lines.join("\n");
}

const NAMES = ["channels", "chn", "kiwi"];

describe.skipIf(!rust)("the TypeScript command's own upgrade takes the Rust one (#4053)", () => {
  test.each(["in its version's folder", "as a plain file"] as const)("and it takes all three names: %s", async (placed) => {
    const at = installed(placed);
    const lines = await upgraded(at);
    expect(lines).toContain(`Upgraded Kiwi ${from} → ${version} at ${at.old}.`);
    expect(lines).not.toContain("cleanup did not finish");
    expect(lines).toContain("all three names are in");
    for (const name of NAMES) {
      expect(readlinkSync(join(at.bin, name))).toBe(join(at.home, "versions", version, "channels"));
      expect(said(join(at.bin, name), "--version")).toBe(`channels ${version}`);
    }
    expect(said(at.kiwi, "cleanup", "--quiet")).toBe("");
  });

  test("a name that somebody else holds stays theirs", async () => {
    const at = installed("in its version's folder");
    const elsewhere = join(at.home, "elsewhere", "channels");
    program(elsewhere, "their own");
    symlinkSync(elsewhere, join(at.bin, "channels"));
    program(join(at.bin, "chn"), "another tool");
    const lines = await upgraded(at);
    expect(lines).toContain(`${join(at.bin, "channels")} isn't Kiwi's, so it stays as it is`);
    expect(lines).toContain(`${join(at.bin, "chn")} isn't Kiwi's, so it stays as it is`);
    expect(said(join(at.bin, "channels"))).toBe("their own");
    expect(said(join(at.bin, "chn"))).toBe("another tool");
    expect(said(at.kiwi, "--version")).toBe(`channels ${version}`);
  });

  test("a copy of Kiwi's own and a link whose version is gone are ours: both are taken", async () => {
    const at = installed("in its version's folder");
    copyFileSync(rust!, join(at.bin, "channels"));
    symlinkSync(join(at.home, "versions", "gone", "channels"), join(at.bin, "chn"));
    const lines = await upgraded(at);
    expect(lines).toContain("all three names are in");
    for (const name of NAMES) expect(readlinkSync(join(at.bin, name))).toBe(join(at.home, "versions", version, "channels"));
  });

  test("a link that a person set to a copy of Kiwi's own stays, and the line says where it leads", async () => {
    const at = installed("in its version's folder");
    const copy = join(at.home, "tools", "my-channels");
    mkdirSync(join(at.home, "tools"));
    copyFileSync(rust!, copy);
    symlinkSync(copy, join(at.bin, "chn"));
    const lines = await upgraded(at);
    expect(lines).toContain(`${join(at.bin, "chn")} is a link to ${copy}, so it stays as it is`);
    expect(lines).not.toContain("isn't Kiwi's");
    expect(readlinkSync(join(at.bin, "chn"))).toBe(copy);
  });

  test("a link that leads nowhere we know stays, and the line says just that", async () => {
    const at = installed("in its version's folder");
    symlinkSync(join(at.home, "nowhere"), join(at.bin, "chn"));
    const lines = await upgraded(at);
    expect(lines).toContain(`I don't know what ${join(at.bin, "chn")} is, so it stays as it is`);
    expect(readlinkSync(join(at.bin, "chn"))).toBe(join(at.home, "nowhere"));
  });

  test.each(["bin", "versions", "the home"] as const)("with %s behind a link it takes all three names", async (part) => {
    for (const placed of ["in its version's folder", "as a plain file"] as const) {
      const at = installed(placed);
      const real = `${at.home}-real`;
      homes.push(real);
      if (part === "the home") {
        renameSync(at.home, real);
        symlinkSync(real, at.home);
      } else {
        mkdirSync(real);
        mkdirSync(join(at.home, part), { recursive: true });
        renameSync(join(at.home, part), join(real, part));
        symlinkSync(join(real, part), join(at.home, part));
      }
      expect(await upgraded(at)).toContain("all three names are in");
      for (const name of NAMES) expect(realpathSync(join(at.bin, name))).toBe(realpathSync(join(at.home, "versions", version, "channels")));
      expect(said(at.kiwi, "cleanup")).toBe("nothing to clean up");
    }
  });

  test("with KIWI_HOME somewhere else the names are added where the command is", async () => {
    const at = installed("in its version's folder");
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-elsewhere-")));
    homes.push(elsewhere);
    Object.assign(process.env, { KIWI_HOME: elsewhere, CHANNELS_HOME: elsewhere });
    expect(await upgraded(at)).toContain(`all three names are in ${at.bin}`);
    for (const name of NAMES) expect(said(join(at.bin, name), "--version")).toBe(`channels ${version}`);
    expect(existsSync(join(elsewhere, "bin"))).toBe(false);
  });

  test("a newer command that the app installed is not replaced by an older one", async () => {
    const at = installed("in its version's folder");
    const newer = join(at.home, "versions", "9999.1.1", "channels");
    program(newer, "channels 9999.1.1");
    for (const name of ["channels", "chn"]) symlinkSync(newer, join(at.bin, name));
    const lines = await upgraded(at);
    expect(lines).not.toContain("isn't Kiwi's");
    for (const name of ["channels", "chn"]) expect(readlinkSync(join(at.bin, name))).toBe(newer);
    expect(said(at.kiwi, "--version")).toBe(`channels ${version}`);
  });

  test("the app's older or equal command gives way", async () => {
    const at = installed("in its version's folder");
    const older = join(at.home, "versions", earliest, "channels");
    program(older, `channels ${earliest}`);
    for (const name of ["channels", "chn"]) symlinkSync(older, join(at.bin, name));
    await upgraded(at);
    for (const name of NAMES) expect(said(join(at.bin, name), "--version")).toBe(`channels ${version}`);
  });

  test.each(["in its version's folder", "as a plain file"] as const)("stopped before its clean-up, it works, and a later clean-up does the rest: %s", (placed) => {
    const at = installed(placed);
    copyFileSync(rust!, at.old);
    expect(said(at.kiwi, "--version")).toBe(`channels ${version}`);
    expect(spawnOwnedSync([at.kiwi, "daemon", "start"], { env: { ...process.env } }).exitCode).toBe(0);
    expect(said(at.kiwi, "cleanup")).toContain("all three names are in");
    for (const name of NAMES) expect(readlinkSync(join(at.bin, name))).toBe(join(at.home, "versions", version, "channels"));
    process.env.KIWI_CODEX_DIR = join(at.home, "codex");
    mkdirSync(process.env.KIWI_CODEX_DIR);
    expect(said(at.kiwi, "hooks", "install", "codex")).toContain("installed hooks in");
    const hooks = readFileSync(join(at.home, "codex", "hooks.json"), "utf8");
    expect(hooks).toContain(at.bin);
    expect(hooks).not.toContain("(deleted)");
  });

  test("when the names can't be written, kiwi goes on working, and the next clean-up adds them", async () => {
    const at = installed("in its version's folder");
    mkdirSync(join(at.home, "versions"), { recursive: true });
    writeFileSync(join(at.home, "versions", version), "in the way");
    const lines = await upgraded(at);
    expect(lines).toContain("couldn't add the names channels and chn");
    expect(said(at.kiwi, "--version")).toBe(`channels ${version}`);
    expect(existsSync(join(at.bin, "channels"))).toBe(false);
    rmSync(join(at.home, "versions", version));
    expect(said(at.kiwi, "cleanup")).toContain("all three names are in");
    for (const name of NAMES) expect(said(join(at.bin, name), "--version")).toBe(`channels ${version}`);
  });
});
