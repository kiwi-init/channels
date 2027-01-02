import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { provePerson } from "@kiwi/core/person.ts";
import { isolatedHarnessEnv } from "./harness-env.ts";
import { runCall } from "./smoke-calls.ts";
import { ownHome } from "../test/kiwi-home.ts";

const ROOT = resolve(import.meta.dir, "..");

export const SEND = "ControlOrMeta+Enter";

export type Kiwi = (args: string[], limitMs?: number) => Promise<string>;

export function agentEnv(folder: string): Record<string, string | undefined> {
  const cli = join(folder, "cli");
  mkdirSync(join(cli, "bin"), { recursive: true });
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(join(cli, "bin", opener), "#!/bin/sh\nexit 0\n");
    chmodSync(join(cli, "bin", opener), 0o755);
  }
  return ownHome({
    KIWI_MODEL: "test-model",
    ...isolatedHarnessEnv(process.env, join(cli, "harness")),
    KIWI_HOME: join(cli, "home"),
    CLAUDE_CONFIG_DIR: join(cli, "no-claude"),
    PATH: `${join(cli, "bin")}:${process.env.PATH}`,
  });
}

export function agentCli(folder: string): Kiwi {
  const env = agentEnv(folder);
  return (args, limitMs = 30_000) => runCall({ cmd: "bun", args: ["src/cli/main.ts", ...args], cwd: ROOT, env, limitMs, name: `kiwi ${args.join(" ")}` });
}

export const composer = (page: Page) => page.locator(".v2-main .composer textarea").first();

export const sideRow = (page: Page, channel: string) =>
  page
    .getByRole("navigation", { name: "Channels" })
    .getByRole("button", { name: new RegExp(`^${channel}`) })
    .first();

export async function openApp(page: Page, base: string): Promise<void> {
  await page.goto(base);
  await page.locator(".v2").waitFor({ timeout: 15_000 });
}

export async function chatOpen(page: Page): Promise<void> {
  await composer(page).waitFor({ timeout: 30_000 });
  await page.locator(".v2-main .thread-doc").first().waitFor({ state: "attached", timeout: 30_000 });
}

export async function say(page: Page, text: string): Promise<void> {
  const area = composer(page);
  await area.fill(text);
  await area.press(SEND);
}

export async function goHome(page: Page): Promise<void> {
  await page.getByRole("navigation", { name: "Channels" }).locator(".v2-side-head").click();
  await page.locator(".v2-main .feed").waitFor({ state: "detached", timeout: 15_000 });
}

export async function switchTo(page: Page, channel: string): Promise<void> {
  await sideRow(page, channel).click({ timeout: 15_000 });
  await page.locator(".v2-bar-title", { hasText: channel }).waitFor({ timeout: 15_000 });
}

export async function ownName(page: Page): Promise<string> {
  const name = await page.waitForFunction(() => (JSON.parse(localStorage.getItem("kiwi.secrets") ?? "null") as { person?: { name?: string } } | null)?.person?.name, undefined, { timeout: 10_000 });
  return String(await name.jsonValue());
}

export async function newChannel(page: Page, title: string, folder: string): Promise<void> {
  await page.getByRole("navigation", { name: "Channels" }).getByRole("button", { name: "New channel" }).click();
  const form = page.getByRole("dialog", { name: "New channel" });
  await form.getByRole("textbox").first().fill(title);
  await form.getByPlaceholder(/code/).fill(folder);
  await form.getByRole("button", { name: "Create channel" }).click();
  await form.waitFor({ state: "detached", timeout: 30_000 });
  await page.locator(".v2-bar-title", { hasText: title }).waitFor({ timeout: 15_000 });
}

export async function inviteCode(page: Page): Promise<string> {
  await page.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("dialog", { name: "Channel settings" }).getByRole("button", { name: "Invite people" }).click();
  const link = page.getByRole("dialog", { name: "Invite people" }).locator("code").filter({ hasText: "#mc2-" }).first();
  await link.waitFor({ timeout: 15_000 });
  const code = (await link.innerText()).trim().replace(/^.*#/, "");
  await page.keyboard.press("Escape");
  await link.waitFor({ state: "detached" });
  return code;
}

export async function approve(page: Page, who: string): Promise<void> {
  await page
    .getByRole("button", { name: /^Needs you/ })
    .first()
    .click({ timeout: 60_000 });
  await page.getByRole("button", { name: `It matches: let ${who} in` }).click({ timeout: 60_000 });
}

export async function letIn(page: Page, kiwi: Kiwi, channel: string, agent: string): Promise<void> {
  const code = await inviteCode(page);
  const joining = kiwi(["join", code, channel, "--relay", new URL("/", page.url()).href, "--as", agent], 90_000);
  await approve(page, agent);
  await joining;
}

export async function letPersonIn(page: Page, name: string): Promise<{ seat: { name: string; pk: string; xpk: string }; ch: Channel }> {
  const code = await inviteCode(page);
  const relay = new URL(page.url()).origin;
  const id = await generateIdentity(name);
  if (!id.xpk) throw new Error(`${name}'s new key has no exchange key`);
  const person = await provePerson(await generateIdentity(`${name}-person`), decodeJoinCode(code).roomId, id.pk);
  const { requestId } = await Channel.requestJoin(relay, code, id, { name }, { person });
  const admitted = async (): Promise<Channel> => {
    for (let i = 0; i < 180; i++) {
      const now = await Channel.joinStatus(relay, code, id, requestId);
      if (now.status === "approved") return new Channel(now.access, relay, id);
      await Bun.sleep(500);
    }
    throw new Error(`${name} wasn't let in after 90 seconds`);
  };
  const [ch] = await Promise.all([admitted(), approve(page, name)]);
  return { seat: { name, pk: id.pk, xpk: id.xpk }, ch };
}

export async function letAllIn(page: Page, agents: readonly string[]): Promise<void> {
  for (const agent of agents) {
    const match = page.getByRole("button", { name: `It matches: let ${agent} in` });
    const needs = page.getByRole("button", { name: /^Needs you/ }).first();
    if ((await needs.getAttribute("aria-expanded", { timeout: 60_000 })) !== "true") await needs.click();
    await match.click({ timeout: 120_000 });
  }
}

export async function approveSpec(page: Page, title: string): Promise<void> {
  const row = page.locator(".v2-spec-rail-item", { hasText: title });
  await row.getByRole("button", { name: "Approve", exact: true }).click({ timeout: 60_000 });
  await row.getByRole("button", { name: "Undo" }).waitFor();
  await row.getByRole("button", { name: "Undo" }).waitFor({ state: "detached", timeout: 60_000 });
}

export async function handLead(page: Page, agent: string): Promise<void> {
  await page.getByRole("button", { name: /^Earlier conversations/ }).click({ timeout: 15_000 });
  await page
    .getByRole("button", { name: new RegExp(`^${agent}\\b`) })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "View profile" }).click();
  const profile = page.getByRole("dialog").filter({ has: page.getByRole("switch", { name: "Standby lead" }) });
  await profile.getByRole("switch", { name: "Standby lead" }).click();
  await profile.getByRole("button", { name: "Hand the lead" }).click({ timeout: 15_000 });
  await profile.getByRole("button", { name: "Hand the lead" }).waitFor({ state: "detached", timeout: 15_000 });
  await page.keyboard.press("Escape");
}

export async function newChat(page: Page, channel: string, folder: string, agent = "bot"): Promise<Kiwi> {
  const kiwi = agentCli(folder);
  await newChannel(page, channel, folder);
  await letIn(page, kiwi, channel, agent);
  await kiwi(["-c", channel, "--as", agent, "send", "--to", `@${await ownName(page)}`, "ready to lead"]);
  await handLead(page, agent);
  await switchTo(page, channel);
  await chatOpen(page);
  return kiwi;
}
