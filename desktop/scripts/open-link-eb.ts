import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { openLink, openTag } from "@kiwi/core/open-link.ts";
import { startLocalRelay } from "../../scripts/local-relay.ts";
import { daemonStop } from "../src/daemon-client.ts";
import { appExecutable, appRoot, attach, killAll, launch, stop, testEnv, until, type Driver } from "./eb-drive.ts";
import { firstChannel } from "./eb-first-run.ts";

if (!process.argv[2]) {
  console.error("usage: bun desktop/scripts/open-link-eb.ts <Channels.app, or on Linux its app folder, built with CHANNELS_EB_TEST=1>");
  process.exit(2);
}
const exe = appExecutable(process.argv[2]);
const bundle = appRoot(exe);
const root = mkdtempSync(join(tmpdir(), "kiwi-open-link-eb-"));
const problems: string[] = [];
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const pids = (pattern: string): number[] => spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const alive = (): number[] => [...pids(bundle), ...pids(root)];
const exited = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => p.once("exit", () => done())));

const { relay, port } = await startLocalRelay(join(root, "relay"), null, { rateLimits: false });
const env = testEnv(root, join(root, "driver.sock"), `http://127.0.0.1:${port}`);
const passed = Object.entries(env).flatMap(([k, v]) => (["HOME", "CFFIXED_USER_HOME", "KIWI_HOME", "KIWI_EB_DRIVER", "KIWI_EB_RELAY"].includes(k) && v !== undefined ? ["--env", `${k}=${v}`] : []));
const hand = (link: string): ChildProcess =>
  process.platform === "darwin" ? spawn("open", ["-g", "-a", bundle, ...passed, link], { stdio: "ignore" }) : spawn(exe, [link], { env, stdio: "ignore", detached: true });

const opened = (d: Driver) => d.main("linksOpened").then(Number);
const toasts = (d: Driver) => d.evaluate(() => [...document.querySelectorAll<HTMLElement>(".toasts .toast")].map((t) => (t.textContent ?? "").trim()), null, 2_000);
const dialogs = (d: Driver) =>
  d.evaluate(() => [...document.querySelectorAll<HTMLElement>("dialog[open]")].map((el) => `${el.tagName.toLowerCase()}.${el.className}: ${(el.textContent ?? "").trim().slice(0, 80)}`), null, 2_000);
const panel = (d: Driver) => d.evaluate(() => document.documentElement.hasAttribute("data-panel"), null, 2_000);

async function opens(d: Driver, link: string, what: string, says: string | null): Promise<void> {
  const before = await opened(d);
  const was = await toasts(d);
  await Promise.race([exited(hand(link)), later(15_000)]);
  const heard = await until(`the app taking ${link}`, 10_000, async () => ((await opened(d)) > before ? true : null)).catch(() => false);
  if (!heard) return void problems.push(`${what}: the running app never took ${link}`);
  if (says === null) {
    await later(1_500);
    const now = await toasts(d);
    if (now.length > was.length) problems.push(`${what}: it said ${JSON.stringify(now.at(-1))}`);
    else console.log(`${what}: opened, with nothing to say`);
    return;
  }
  const said = await until(`the notice for ${link}`, 10_000, async () => ((await toasts(d)).some((t) => t.includes(says)) ? true : null)).catch(() => false);
  if (said) console.log(`${what}: it says "${says}"`);
  else problems.push(`${what}: no notice with "${says}", the notices are ${JSON.stringify(await toasts(d))}`);
}

const app = launch(exe, env);
try {
  const d = await attach(join(root, "driver.sock"));
  await until("the page", 60_000, () => d.evaluate(() => (document.querySelector("#root")?.childElementCount ? true : null), null, 2_000));
  await firstChannel(d, 2);
  const code = await until("the open channel's code", 10_000, () => d.evaluate(() => localStorage.getItem("mc.last"), null, 2_000));
  const tag = await openTag(decodeJoinCode(code).roomId);
  const seqs = await d.evaluate(() => [...document.querySelectorAll<HTMLElement>(".main [data-seq]")].map((m) => Number(m.dataset.seq)).filter((n) => Number.isInteger(n) && n > 0), null, 2_000);
  const first = Math.min(...seqs);
  if (!Number.isFinite(first)) throw new Error("the conversation shows no message with a number");
  console.log(`a channel with messages ${seqs.join(", ")}; its links name it by a tag, not by its room or its code: ${openLink(tag, { ask: first })}`);

  await opens(d, openLink(tag, { ask: first }), "a link to a message the channel has", null);
  await opens(d, openLink(tag), "a link to the channel alone", null);
  await opens(d, openLink(tag, { ask: 99_999 }), "a link to a message the channel doesn't have", "message #99999 isn't in this channel");
  await opens(d, openLink(tag, { task: 99_999 }), "a link to a task the channel doesn't have", "task T99999 isn't in this channel");
  if (await panel(d)) problems.push("a link to a task the channel doesn't have opened a panel");
  await opens(d, openLink(await openTag("00".repeat(16)), { ask: first }), "a link to a channel this app isn't in", "a channel this app isn't in");
  const asking = await dialogs(d);
  if (asking.length) problems.push(`a link to a channel this app isn't in opened a dialog, and it must never start a join: ${JSON.stringify(asking)}`);

  const before = await opened(d);
  for (const bad of [`kiwi://open/${code}?ask=${first}`, `kiwi://open/${tag}?ask=${first}&x=1`, `kiwi://open/${tag}?task=7`]) await Promise.race([exited(hand(bad)), later(15_000)]);
  await later(2_000);
  if ((await opened(d)) === before) console.log("links that aren't exactly a tag and one ask or task are dropped: a join code in an open link, an extra parameter, a task without its T");
  else problems.push(`a malformed open link was taken by the app (${(await opened(d)) - before} of 3)`);

  const visible = await d.main("window");
  if ((visible as { visible?: unknown } | null)?.visible === true) console.log("and the window shows");
  else problems.push(`after the links the window is ${JSON.stringify(visible)}`);
  d.close();
} catch (e) {
  problems.push(e instanceof Error ? e.message : String(e));
} finally {
  await stop(app);
  await daemonStop(join(root, ".kiwi"), 2_000).catch(() => false);
  relay.kill();
  await later(1_000);
  const left = alive();
  if (left.length) problems.push(`still running after the check: ${left.join(", ")}`);
  killAll(left);
  rmSync(root, { recursive: true, force: true });
}

for (const p of problems) console.error(`open-link-eb: ${p}`);
process.exit(problems.length ? 1 : 0);
