import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { chromium, type Locator, type Page } from "playwright-core";

import { startLocalRelay } from "../../scripts/local-relay.ts";
import { describeWindow, waitForShownWindow } from "../../scripts/shown-window.ts";
import { legacyDirs, LEGACY_NAMES } from "../src/legacy-store.ts";
import { keychainKey, seal, STORE_FILE, unseal } from "../src/store-v2.ts";
import { shellDataDir } from "../src/store-sealed.ts";
import { signedLikeThisApp } from "../src/signer.ts";
import { RELEASE_ID } from "./bundle-ids.ts";
import { blocksOff, madePicture } from "./update-keeps/picture.ts";
import desktopPackage from "../package.json" with { type: "json" };

const USAGE = "usage: bun desktop/scripts/update-keeps.ts <the released app's file> <the new app's file> <a checkout of the released version> <a folder for screenshots>";
const [oldFile, newFile, released, shots] = process.argv.slice(2).map((f) => path.resolve(f));
if (!oldFile || !newFile || !released || !shots) throw new Error(USAGE);

const RELEASED_SHA256: Record<string, string> = {
  "Channels-2026.12.13-linux-x86_64.AppImage": "6a957eb3d7390560bb52708c713cbd31fc10f6f3c7adecf648dd4f45d38be153",
  "Channels-2026.12.13-mac-arm64.zip": "c11403e39066627fa7b22817a2c90d3acd36f98572bdd3bc76edf3f5e6d00fbd",
  "Channels-2026.12.13-windows-x64-Setup.zip": "173a6b9fe3771e377d795726702001a96769d01a6efd81e72ed6336b7c8868b3",
};
const NAME = "ana";
const CHANNEL = "garden";
const SAID = "Water the tulips";
const DRAFT = "Unsent words about tulips";
const STARTS = [
  { name: "3-first-start", port: 9333 },
  { name: "4-second-start", port: 9334 },
];
const CHOSEN = ["Dark", "Lato", "Large"];

const version = desktopPackage.version;
const home = os.homedir();
const dataDir = shellDataDir(RELEASE_ID, "stable");

if (process.env["CI"] !== "true" || process.env["GITHUB_ACTIONS"] !== "true" || process.env["RUNNER_ENVIRONMENT"] !== "github-hosted")
  throw new Error("this replaces the keychain, the app and its data, so it runs only on a machine GitHub made for one run");

const localAppData = process.env["LOCALAPPDATA"] ?? path.join(home, "AppData", "Local");

function installPlaces(): [string, ...string[]] {
  if (process.platform === "darwin") return ["/Applications/Channels.app", path.join(home, "Applications", "Channels.app")];
  if (process.platform === "win32") return [path.join(localAppData, "Programs", "Channels")];
  return [path.join(home, "Applications", "Channels.AppImage"), path.resolve(dataDir, "../..", "Channels", "Channels.AppImage")];
}

const places = installPlaces();
const [installed] = places;
const already = [...places, path.dirname(dataDir), path.join(home, ".kiwi"), path.join(home, ".channels"), ...legacyDirs(process.platform).map((d) => d.dir)].filter((p) => fs.existsSync(p));
const items = [...["Channels", RELEASE_ID].map((service) => ({ service, name: "store-key" })), ...LEGACY_NAMES.map((name) => ({ service: `${name} Safe Storage`, name: `${name} Key` }))];
for (const item of items) if (await Bun.secrets.get(item)) already.push(`the keychain item ${item.service}`);
if (already.length) throw new Error(`Channels has been on this machine, and this never touches a person's own data: ${already.join(", ")}`);

const sum = createHash("sha256").update(fs.readFileSync(oldFile)).digest("hex");
if (sum !== RELEASED_SHA256[path.basename(oldFile)]) throw new Error(`${path.basename(oldFile)} isn't a released file this script knows by its checksum: its sha256 is ${sum}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "update-keeps-"));
const picture = madePicture();
const pictureFile = path.join(tmp, "picture.png");
fs.writeFileSync(pictureFile, picture.png);
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const say = (line: string) => console.log(`update-keeps: ${line}`);

function must(cmd: string, args: string[], what: string): string {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${what} failed (${cmd} exited ${String(r.status)})\n${r.stdout ?? ""}${r.stderr ?? r.error?.message ?? ""}`);
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

async function until<T>(what: string, ms: number, probe: () => T | null | Promise<T | null>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got !== null) return got;
    if (Date.now() > end) throw new Error(`${what}: nothing after ${ms / 1000} s`);
    await later(250);
  }
}

function commands(): { pid: number; line: string }[] {
  const out =
    process.platform === "win32"
      ? must("powershell", ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ExecutablePath) $($_.CommandLine)" }'], "listing processes")
      : must("ps", ["axww", "-o", "pid=,command="], "listing processes");
  return out.split(/\r?\n/).flatMap((l) => {
    const m = /^\s*(\d+) (.+)$/.exec(l);
    return m?.[1] && m[2] ? [{ pid: Number(m[1]), line: m[2] }] : [];
  });
}

function end(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    // ESRCH: it ended by itself between the look and the signal, which is what the signal was for.
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

interface Seen {
  kind: "button" | "field" | "other";
  name: string;
  value: string;
  on: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Ask = { do: "look" } | { do: "click"; x: number; y: number } | { do: "type"; text: string } | { do: "key"; key: "enter" | "paste" } | { do: "copy" | "shot"; file: string };

class Hands {
  private readonly helper: ChildProcess;
  private readonly answers: AsyncIterator<string>;

  constructor([cmd = "", ...args]: string[]) {
    this.helper = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] });
    this.answers = createInterface({ input: this.helper.stdout! })[Symbol.asyncIterator]();
  }

  async ask(ask: Ask): Promise<unknown> {
    this.helper.stdin!.write(`${JSON.stringify(ask)}\n`);
    const got = await Promise.race([this.answers.next(), later(60_000).then(() => null)]);
    if (!got || got.done) throw new Error(`the window helper ${got ? "ended" : "gave no answer"} at ${JSON.stringify(ask)}`);
    return (JSON.parse(got.value) as { ok: unknown }).ok;
  }

  look = async (): Promise<Seen[]> => ((await this.ask({ do: "look" })) as Seen[] | null) ?? [];

  async find(kind: Seen["kind"], name: RegExp, ms = 30_000): Promise<Seen> {
    let last: Seen[] = [];
    return until(`the released app never showed ${kind} ${String(name)}`, ms, async () => {
      last = await this.look();
      return last.find((s) => s.kind === kind && name.test(s.name)) ?? null;
    }).catch((e: unknown) => {
      throw new Error(`${e instanceof Error ? e.message : String(e)}; it shows ${JSON.stringify(last.map((s) => `${s.kind} ${s.name}`))}`);
    });
  }

  async press(kind: Seen["kind"], name: RegExp): Promise<void> {
    const at = await this.find(kind, name);
    await this.ask({ do: "click", x: Math.round(at.x + at.w / 2), y: Math.round(at.y + at.h / 2) });
    await later(700);
  }

  async choose(name: string): Promise<void> {
    for (let left = 4; left >= 0; left--) {
      await this.press("button", new RegExp(`^${name}$`));
      const taken = await until(name, 2000, async () => ((await this.takes(name)) ? true : null)).catch(() => false);
      if (taken) return;
      if (left) say(`the released app did not take the setting ${name}, pressing it again`);
    }
    throw new Error(`the released app did not take the setting ${name}`);
  }

  takes = async (name: string): Promise<boolean> => (await this.look()).some((s) => s.kind === "button" && s.name === name && s.on);

  async keeps(name: string): Promise<void> {
    let last: Seen[] = [];
    await until(`the released app did not keep the setting ${name} while the others were chosen`, 10_000, async () => {
      last = await this.look();
      const reads = CHOSEN.map((c) => {
        const button = last.find((s) => s.kind === "button" && s.name === c);
        return { c, as: button ? (button.on ? "on" : "off") : "not there" };
      });
      if (reads.some(({ c, as }) => c === name && as === "on")) return true;
      say(`looking for the setting ${name} again, it read ${reads.map(({ c, as }) => `${c} ${as}`).join(", ")} among ${last.length} things`);
      return null;
    }).catch((e: unknown) => {
      throw new Error(`${e instanceof Error ? e.message : String(e)}; its buttons are ${JSON.stringify(last.flatMap((s) => (s.kind === "button" ? [`${s.name}${s.on ? " (on)" : ""}`] : [])))}`);
    });
  }

  async write(name: RegExp, text: string): Promise<void> {
    await this.press("field", name);
    await this.ask({ do: "type", text });
    let fields: Seen[] = [];
    await until(`the field ${String(name)} never held ${JSON.stringify(text)}`, 10_000, async () => {
      fields = (await this.look()).filter((s) => s.kind === "field");
      return fields.some((s) => name.test(s.name) && s.value.trim() === text) ? true : null;
    }).catch((e: unknown) => {
      throw new Error(`${e instanceof Error ? e.message : String(e)}; the fields hold ${JSON.stringify(fields.map((s) => [s.name, s.value]))}`);
    });
  }

  shot = (name: string): Promise<unknown> => this.ask({ do: "shot", file: path.join(shots!, `${name}.png`) });

  end(): void {
    this.helper.kill();
  }
}

interface Desk {
  hands: () => string[];
  install: () => Promise<void>;
  useRelay: (relay: string) => Promise<void>;
  openOld: () => void;
  oldMain: (line: string) => boolean;
  update: () => Promise<void>;
  openNew: (args: string[]) => void;
  newMain: (line: string) => boolean;
}

const helper = (name: string): string => fileURLToPath(new URL(`./update-keeps/${name}`, import.meta.url));
const loose = (cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): void => {
  const log = fs.openSync(path.join(tmp, "apps.log"), "a");
  spawn(cmd, args, { detached: true, stdio: ["ignore", log, log], env }).unref();
};

async function releasedModule<T>(file: string): Promise<T> {
  return (await import(pathToFileURL(path.join(released!, "desktop", "src", file)).href)) as T;
}

async function sameName(appImage?: string): Promise<void> {
  const { swapAsset } = await releasedModule<{ swapAsset: (version: string, platform: string, arch: string, appImage?: string) => string | null }>("update-asset.ts");
  const name = swapAsset(version, process.platform, process.arch, appImage);
  if (name !== path.basename(newFile!)) throw new Error(`the released app would download ${String(name)}, and this build is ${path.basename(newFile!)}`);
  say(`the released app asks for ${name}, which is what this build is called`);
}

function linux(): Desk {
  const image = installed;
  const sandbox = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
  return {
    hands: () => ["/usr/bin/python3", helper("hands-linux.py")],
    install: async () => {
      fs.mkdirSync(path.dirname(image), { recursive: true });
      fs.copyFileSync(oldFile!, image);
      fs.chmodSync(image, 0o755);
    },
    useRelay: async (relay) => {
      const older = path.join(process.env["XDG_CONFIG_HOME"] ?? path.join(home, ".config"), "kiwi-desktop");
      fs.mkdirSync(older, { recursive: true });
      fs.writeFileSync(path.join(older, "kiwi-store.bin"), JSON.stringify({ relayUrl: relay, channels: [] }), { mode: 0o600 });
    },
    openOld: () => loose(image, []),
    oldMain: (line) => /\/Channels\/bin\/bun .*main\.js/.test(line),
    update: async () => {
      await sameName(image);
      const { moveOver } = await releasedModule<{ moveOver: (from: string, to: string) => void }>("move.ts");
      const next = path.join(tmp, path.basename(newFile!));
      fs.copyFileSync(newFile!, next);
      fs.chmodSync(next, 0o755);
      moveOver(next, image);
    },
    openNew: (args) => loose(image, [...args, ...sandbox]),
    newMain: (line) => /\/channels .*--remote-debugging-port/.test(line) && !line.includes("--type="),
  };
}

function mac(): Desk {
  const app = installed;
  const keychain = path.join(tmp, "update-keeps.keychain-db");
  const teamOf = (at: string): string | null => /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(must("codesign", ["-dv", at], "reading the signature"))?.[1] ?? null;
  const stage = path.join(tmp, "stage");
  const next = path.join(stage, "Channels.app");
  return {
    hands: () => {
      const bin = path.join(tmp, "hands");
      must("swiftc", ["-O", "-o", bin, helper("hands-mac.swift")], "building the window helper");
      return [bin];
    },
    install: async () => {
      must("ditto", ["-x", "-k", oldFile!, "/Applications"], "installing the released app");
      fs.mkdirSync(stage);
      must("ditto", ["-x", "-k", newFile!, stage], "unpacking the update");
      if (teamOf(next) === null) throw new Error("the new app isn't signed with a Developer ID, so macOS wouldn't let it read what the released app kept");
    },
    useRelay: async (relay) => {
      must("security", ["create-keychain", "-p", "", keychain], "making a keychain");
      must("security", ["set-keychain-settings", keychain], "keeping the keychain unlocked");
      must("security", ["unlock-keychain", "-p", "", keychain], "unlocking the keychain");
      must("security", ["list-keychains", "-d", "user", "-s", keychain], "using the keychain");
      must("security", ["default-keychain", "-d", "user", "-s", keychain], "using the keychain");
      const password = randomBytes(16).toString("base64");
      const item = ["-s", "kiwi-desktop Safe Storage", "-a", "kiwi-desktop Key"];
      must("security", ["add-generic-password", "-A", ...item, "-w", password, keychain], "keeping the older store's key");
      must("security", ["set-generic-password-partition-list", "-S", `apple-tool:,teamid:${teamOf(app) ?? ""}`, ...item, "-k", "", keychain], "opening the older store's key to the app");
      const { createCipheriv, pbkdf2Sync } = await import("node:crypto");
      const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1"), Buffer.alloc(16, 0x20));
      const older = path.join(home, "Library", "Application Support", "kiwi-desktop");
      fs.mkdirSync(older, { recursive: true });
      fs.writeFileSync(path.join(older, "kiwi-store.bin"), Buffer.concat([Buffer.from("v10"), cipher.update(JSON.stringify({ relayUrl: relay, channels: [] }), "utf8"), cipher.final()]));
    },
    openOld: () => void must("open", [app], "opening the released app"),
    oldMain: (line) => /\/Channels\.app\/Contents\/MacOS\/main(?: |$)/.test(line) && !line.includes("/Resources/kiwi.js"),
    update: async () => {
      await sameName();
      if (!(await signedLikeThisApp(app, next))) throw new Error("the released app would refuse the update: it isn't signed like the released app");
      say("the released app's signature check takes the update");
      const { swapScript } = await releasedModule<{ swapScript: (plan: Record<string, unknown>) => string }>("update-asset.ts");
      const script = path.join(stage, "swap.sh");
      const marker = path.join(tmp, "update-failed");
      fs.writeFileSync(script, swapScript({ pid: 2 ** 30, target: app, next, dir: stage, marker, version, relaunch: false }));
      must("/bin/sh", [script], "the released app's swap");
      if (fs.existsSync(marker)) throw new Error("the released app's swap left its failure mark");
      if (!fs.existsSync(path.join(app, "Contents", "Resources", "app.asar"))) throw new Error("the released app's swap left the old app in place");
    },
    openNew: (args) => void must("open", [app, "--args", ...args], "opening the new app"),
    newMain: (line) => line.includes("Channels.app/Contents/MacOS/Channels"),
  };
}

function windows(): Desk {
  const old = path.join(localAppData, RELEASE_ID, "stable", "app", "bin", "launcher.exe");
  const next = path.join(installed, "Channels.exe");
  const setup = (zip: string, name: string): string => {
    const dir = path.join(tmp, name);
    must("powershell", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dir}'`], `unpacking ${path.basename(zip)}`);
    return path.join(dir, "Channels-Setup.exe");
  };
  const oldMain = (line: string): boolean => /\\bin\\bun\.exe .*main\.js/.test(line);
  const store = path.join(dataDir, STORE_FILE);
  return {
    hands: () => ["powershell", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", helper("hands-windows.ps1")],
    install: async () => {
      loose(setup(oldFile!, "old"), [], { ...process.env, ELECTROBUN_INSTALLER_UI_AUTOCLOSE: "1" });
      await until("the released installer never put the app in place", 120_000, () => (fs.existsSync(old) ? true : null));
      await later(3000);
      if (!commands().some((c) => oldMain(c.line))) loose(old, []);
      await until("the released app never saved its store", 60_000, () => (fs.existsSync(`${store}.bak`) ? true : null));
      await later(3000);
      await close(oldMain, "the released app");
    },
    useRelay: async (relay) => {
      const key = Buffer.from((await keychainKey().get()) ?? "", "base64");
      const kept = JSON.parse(unseal(fs.readFileSync(store), key)) as Record<string, unknown>;
      const sealed = seal(JSON.stringify({ ...kept, relayUrl: relay }), key);
      for (const f of [store, `${store}.bak`]) fs.writeFileSync(f, sealed);
    },
    openOld: () => loose(old, []),
    oldMain,
    update: async () => {
      must(setup(newFile!, "new"), ["/S"], "the new installer");
      if (!fs.existsSync(next)) throw new Error(`the new installer didn't put ${next} in place`);
    },
    openNew: (args) => loose(next, args),
    newMain: (line) => line.toLowerCase().includes("programs\\channels\\channels.exe") && !line.includes("--type="),
  };
}

async function close(main: (line: string) => boolean, what: string): Promise<void> {
  const pids = commands()
    .filter((c) => main(c.line))
    .map((c) => c.pid);
  if (!pids.length) {
    const near = commands().flatMap((c) => (/channels|kiwi/i.test(c.line) ? [c.line.slice(0, 200)] : []));
    throw new Error(`${what} isn't running, so it can't be quit; what runs: ${near.join(" | ") || "nothing of ours"}`);
  }
  for (const pid of pids) end(pid);
  await until(`${what} never quit`, 30_000, () => (commands().some((c) => main(c.line)) ? null : true));
  await later(2000);
}

const REFUSED = "the window's navigation rules didn't take effect; not opening it";

function refusals(): number {
  const log = path.join(dataDir, "main.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split(REFUSED).length - 1 : 0;
}

async function openTheOldApp(hands: Hands): Promise<void> {
  for (let left = 2; ; left--) {
    const before = refusals();
    desk.openOld();
    const opened = await until("the released app neither opened its window nor refused to", 60_000, async () => {
      if (refusals() > before) return "refused";
      return (await hands.look()).some((s) => s.kind === "button" && /^continue/i.test(s.name)) ? "open" : null;
    });
    if (opened === "open") return;
    if (!left) throw new Error("the released app refused to open its window three times");
    say("the released app refused to open its window and asks to be opened again");
    await close(desk.oldMain, "the released app");
  }
}

const FINGERPRINT = /([0-9a-f]{4}(?: [0-9a-f]{4}){4})/;

async function liveInTheOldApp(hands: Hands): Promise<string> {
  await hands.press("button", /^continue/i);
  await hands.press("button", /^continue/i);
  await hands.write(/^Your name$/, NAME);
  await hands.ask({ do: "key", key: "enter" });
  await hands.press("button", /^New channel$/);
  await later(700);
  await hands.ask({ do: "type", text: CHANNEL });
  await hands.press("button", /^Create channel$/);
  await hands.write(/^Message$/, SAID);
  await hands.ask({ do: "key", key: "enter" });
  await hands.find("other", new RegExp(SAID));
  await hands.press("button", /^Settings$/);
  const key = FINGERPRINT.exec((await hands.find("button", FINGERPRINT)).name)?.[1] ?? "";
  await hands.press("button", /^Appearance$/);
  for (const name of CHOSEN) await hands.choose(name);
  await hands.shot("1-released-settings");
  for (const name of CHOSEN) await hands.keeps(name);
  await hands.press("button", new RegExp(`^${CHANNEL}$`));
  await hands.write(/^Message$/, DRAFT);
  await hands.ask({ do: "copy", file: pictureFile });
  await later(500);
  await hands.ask({ do: "key", key: "paste" });
  await hands.find("button", /^Remove /);
  await later(3000);
  await hands.shot("2-released-draft");
  return key;
}

async function showsItsWindow(): Promise<void> {
  const pid = await until("the new app never started", 60_000, () => commands().find((c) => desk.newMain(c.line))?.pid ?? null);
  const { shown, windows } = await waitForShownWindow(pid, "Channels", 45_000);
  const seen = windows.map(describeWindow).join("; ") || "it has none";
  if (!shown) throw new Error(`the new app shows no window (${seen})`);
  say(`the new app shows its window (${describeWindow(shown)})`);
}

async function newPage(port: number): Promise<Page> {
  const at = `http://127.0.0.1:${port}`;
  await until("the new app never opened its page", 60_000, async () => {
    const list = await fetch(`${at}/json`)
      .then((r) => r.json() as Promise<{ url: string }[]>)
      .catch(() => []);
    return list.some((p) => p.url.startsWith("app://")) ? true : null;
  });
  const agent = ((await fetch(`${at}/json/version`).then((r) => r.json())) as { "User-Agent": string })["User-Agent"];
  if (!agent.includes(`/${version} `)) throw new Error(`the app that opened isn't ${version}: it says it is ${agent}`);
  const page = (await chromium.connectOverCDP(at))
    .contexts()[0]
    ?.pages()
    .find((p) => p.url().startsWith("app://"));
  if (!page) throw new Error("the new app's page can't be reached");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.getByRole("button", { name: "Settings", exact: true }).first().waitFor({ timeout: 30_000 });
  return page;
}

const openChannel = (page: Page): Promise<void> => page.getByRole("navigation", { name: "Channels" }).getByRole("button", { name: CHANNEL }).first().click({ timeout: 10_000 });

const showsThePicture = (img: Locator): Promise<true> =>
  until("the picture shown never had the colours of the one that was pasted", 10_000, async () => ((await blocksOff(img, picture, 10_000)) === 0 ? true : null));

async function lost(page: Page, key: string, shot: string): Promise<string[]> {
  const gone: string[] = [];
  const check = async (what: string, look: () => Promise<unknown>): Promise<void> => {
    try {
      await look();
      say(`kept: ${what}`);
    } catch (e) {
      gone.push(what);
      say(`LOST: ${what} (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`);
    }
  };
  const ms = { timeout: 10_000 };
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await check("the channel", () => openChannel(page));
  await check("the message in it", () => page.getByRole("main").getByText(SAID, { exact: true }).first().waitFor(ms));
  await check("the draft's text", () => until("the composer never held the draft", ms.timeout, async () => ((await box.inputValue(ms)) === DRAFT ? true : null)));
  await check("the draft's image", () =>
    showsThePicture(
      page
        .locator("li")
        .filter({ has: page.getByRole("button", { name: /^Remove / }) })
        .locator("img")
        .first(),
    ),
  );
  await page.screenshot({ path: path.join(shots!, `${shot}-channel.png`) });
  await page.getByRole("button", { name: "Settings", exact: true }).first().click(ms);
  await check("the account's name", () => page.getByRole("listitem").filter({ hasText: /^Name/ }).getByText(NAME, { exact: true }).waitFor(ms));
  await check("the account's key", () => page.getByRole("button", { name: key }).waitFor(ms));
  await page.getByRole("button", { name: "Appearance", exact: true }).click(ms);
  const picked = (name: string) => page.getByRole("button", { name, exact: true, pressed: true }).or(page.locator(`[role="slider"][aria-valuetext="${name}"]`));
  for (const name of CHOSEN) await check(`the setting ${name}`, () => picked(name).first().waitFor(ms));
  await page.screenshot({ path: path.join(shots!, `${shot}-settings.png`) });
  await page.keyboard.press("Escape");
  return gone;
}

async function sendsTheDraft(page: Page): Promise<void> {
  await openChannel(page);
  await page.getByRole("button", { name: "Send", exact: true }).click({ timeout: 10_000 });
  const sent = page.getByRole("main").locator("article:not(.is-pending):not(.is-failed)").filter({ hasText: DRAFT }).first();
  await sent.waitFor({ timeout: 15_000 });
  await showsThePicture(sent.locator("img").first());
  await until("the composer never emptied after the draft was sent", 10_000, async () => ((await page.getByRole("textbox", { name: "Message", exact: true }).inputValue()) === "" ? true : null));
}

function logs(): void {
  const main = path.join(dataDir, "logs", "main.log");
  for (const f of [path.join(tmp, "apps.log"), path.join(dataDir, "main.log"), main]) if (fs.existsSync(f)) console.log(`--- ${f}\n${fs.readFileSync(f, "utf8").split("\n").slice(-40).join("\n")}`);
}

fs.mkdirSync(shots, { recursive: true });
const desk = process.platform === "darwin" ? mac() : process.platform === "win32" ? windows() : linux();
const relayData = path.join(tmp, "relay");
fs.mkdirSync(relayData);
const { relay, port } = await startLocalRelay(relayData, null, { rateLimits: false });
let hands: Hands | null = null;
let ok = false;
try {
  await desk.install();
  await desk.useRelay(`http://127.0.0.1:${port}`);
  hands = new Hands(desk.hands());
  await openTheOldApp(hands);
  const key = await liveInTheOldApp(hands);
  say(`the released app has ${NAME} (${key}), #${CHANNEL} with a message, ${CHOSEN.join(", ")}, and a draft with an image`);
  await close(desk.oldMain, "the released app");
  await desk.update();
  say(`updated to ${version}`);
  for (const { name, port } of STARTS) {
    desk.openNew([`--remote-debugging-port=${port}`]);
    if (process.platform === "win32") await showsItsWindow();
    const page = await newPage(port);
    const gone = await lost(page, key, name);
    if (gone.length) throw new Error(`updating to ${version} lost ${gone.join(", ")} (${name})`);
    if (process.platform === "win32") await showsItsWindow();
    if (name === STARTS.at(-1)?.name) {
      await sendsTheDraft(page);
      say("the draft that came over was sent, picture included, with the account that came over");
    }
    await close(desk.newMain, "the new app");
  }
  ok = true;
  say(`nothing was lost from the released app to ${version}`);
} catch (e) {
  await hands?.shot("failed").catch(() => {
    // The helper itself may be what failed: the error below says so.
  });
  logs();
  console.error(`update-keeps: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  hands?.end();
  relay.kill();
  const daemons = path.join(home, ".kiwi", "bin").toLowerCase();
  for (const c of commands()) if ([desk.oldMain, desk.newMain, (line: string) => line.toLowerCase().includes(daemons)].some((ours) => ours(c.line))) end(c.pid);
}
process.exit(ok ? 0 : 1);
