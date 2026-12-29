import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { payloadOf, shippedApp } from "./eb-app.ts";
import { launch } from "./eb-drive.ts";
import { homeKeychain } from "./eb-home-keychain.ts";
import { freezeInstall, halfMade, Launch, mainLog, outlived, probing, whyNot, type Proc } from "./eb-install-moment.ts";

const given = resolve(process.argv[2] ?? "");
if (!existsSync(given)) {
  console.error("usage: bun desktop/scripts/eb-quit-check.ts <Channels.app, or desktop/release-eb to check the plain .app in its stable .app.tar.zst>");
  process.exit(2);
}

const START_MS = 60_000;
const QUIT_MS = 30_000;
const AFTER_MS = 1_500;
const TRIES = 3;

const tmp = mkdtempSync(join(tmpdir(), "kiwi-quit-check-"));
const app = given.endsWith(".app") ? given : shippedApp(payloadOf(join(given, "artifacts")), tmp);
const plist = join(app, "Contents", "Info.plist");
const read = (key: string) => execFileSync("plutil", ["-extract", key, "raw", plist], { encoding: "utf8" }).trim();
const id = read("CFBundleIdentifier");
const macos = join(app, "Contents", "MacOS");
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const building = (p: Proc): boolean => p.cmd.includes("/MacOS/bun build --compile");
const daemon = (p: Proc): boolean => p.cmd.endsWith("/Resources/kiwi.js daemon");
const installing = (p: Proc): boolean => building(p) || probing(p) || p.cmd.includes(".new-");
const short = (p: Proc): string => `${p.pid} ${p.cmd.replaceAll(app, "<app>").slice(0, 160)}`;

type Moment = { kind: "building"; name: string; due: (ours: Proc[], since: number | null) => boolean } | { kind: "unpacking"; name: string };

const onAppBun = existsSync(join(app, "Contents", "Resources", "kiwi.js")) && !app.startsWith("/Volumes/") && !app.includes("/AppTranslocation/");

const MOMENTS: Moment[] = [
  ...(onAppBun
    ? []
    : [
        { kind: "building" as const, name: "as its CLI build starts", due: (ours: Proc[]) => ours.some(building) },
        { kind: "building" as const, name: "0.3 s into its CLI build", due: (_ours: Proc[], since: number | null) => since !== null && Date.now() - since >= 300 },
      ]),
  { kind: "unpacking", name: "once the built CLI is on disk, before it is in place" },
];

async function quitAt(moment: Moment, tries = TRIES): Promise<string[]> {
  const problems: string[] = [];
  const home = mkdtempSync(join(tmp, "home-"));
  mkdirSync(join(home, "Library", "Application Support"), { recursive: true });
  const dropKeychain = homeKeychain(home);
  const child = launch(join(macos, read("CFBundleExecutable")), { ...process.env, HOME: home });
  const opened = { root: child.pid!, mark: basename(tmp), ended: () => child.exitCode !== null || child.signalCode !== null };
  const ours = new Launch(opened);
  const runtime = join(macos, existsSync(join(macos, "bun")) ? "bun" : "main");
  const main = (seen: Proc[]): boolean => seen.some((p) => p.cmd.includes(runtime) && !building(p) && !probing(p) && !daemon(p));
  let again = false;
  try {
    let probe: Proc | null = null;
    if (moment.kind === "unpacking") {
      const look = await freezeInstall(opened, ours, home, START_MS, onAppBun);
      if (look.kind === "frozen") probe = look.probe;
      else {
        again = look.kind === "missed" && tries > 1;
        if (again) console.log(`${whyNot(look, home)}\ntrying again with a fresh home`);
        else problems.push(whyNot(look, home));
      }
    } else {
      const began = Date.now();
      let buildAt: number | null = null;
      let up = false;
      let due = false;
      while (!due && !opened.ended() && Date.now() - began < START_MS) {
        const seen = ours.look();
        up ||= main(seen);
        if (buildAt === null && seen.some(building)) buildAt = Date.now();
        due = up && moment.due(seen, buildAt);
        if (!due) await later(20);
      }
      if (!due)
        problems.push(`${up ? "the app never got to this moment" : "the app's bun process didn't start"} in ${((Date.now() - began) / 1000).toFixed(1)}s. The end of main.log:\n${mainLog(home)}`);
    }
    const sentAt = Date.now();
    ours.quit((p) => installing(p) || p.pid === probe?.pid);
    let seen = ours.look();
    while (main(seen) && Date.now() - sentAt < QUIT_MS) {
      await later(20);
      seen = ours.look();
    }
    const quitIn = Date.now() - sentAt;
    if (main(seen)) problems.push(`the app's bun was still running ${(quitIn / 1000).toFixed(1)}s after SIGTERM`);
    const left = new Map<number, string>();
    for (const end = Date.now() + AFTER_MS; Date.now() < end; await later(20)) for (const p of outlived(ours, probe, installing)) left.set(p.pid, short(p));
    if (left.size) problems.push(`part of the CLI install outlived the app: ${[...left.values()].join(" | ")}`);
    const files = halfMade(home);
    if (files.length) problems.push(`a half-made CLI stayed behind: ${files.join(", ")}`);
    if (!again && !problems.length)
      console.log(`quit ${moment.name}: the app was gone ${(quitIn / 1000).toFixed(1)}s after SIGTERM, no part of the CLI install outlived it and no half-made file stayed`);
  } finally {
    ours.end();
    dropKeychain();
    rmSync(home, { recursive: true, force: true });
  }
  return [...problems.map((p) => `quit ${moment.name}: ${p}`), ...(again ? await quitAt(moment, tries - 1) : [])];
}

const problems: string[] = [];
if (id === "com.kiwiinit.channels" && !process.env.CI) {
  console.log(`not starting ${app}: it's a release build (${id}) and this isn't CI, so it would share the installed app's data; build one with CHANNELS_EB_IDENTIFIER to check it here`);
} else {
  if (onAppBun) console.log("the app runs kiwi on its own Bun here, so there is no CLI build to quit during: only the launcher's install is checked");
  for (const moment of MOMENTS) problems.push(...(await quitAt(moment)));
}

rmSync(tmp, { recursive: true, force: true });
for (const p of problems) console.error(`eb-quit-check: ${p}`);
process.exit(problems.length ? 1 : 0);
