import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { ownName } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";
import { runCall } from "./smoke-calls.ts";
import { isolatedHarnessEnv } from "./harness-env.ts";
import { ownHome } from "../test/kiwi-home.ts";

if (process.argv.includes("--help")) {
  console.log(`End to end, the way an agent first joins a v2 channel: the owner makes a channel in the v2 look, copies its
invite from Channel settings, an agent runs kiwi join with it, the owner sees the same six digits the agent sees and lets
it in, and the agent's message reaches the owner's screen. Runs on a local relay and headless Chromium.

  bun scripts/smoke-v2-join.ts [dist]

Build the UI first with bun scripts/ui-harness.ts. SMOKE_CHROMIUM=<path> runs on that Chromium instead of Playwright's own.`);
  process.exit(0);
}

const ROOT = resolve(import.meta.dir, "..");
const DIST = harnessDist(process.argv[2]);
const NAME = "join-smoke";
const AGENT = "bot";
const FAILED_SHOT = join(tmpdir(), "kiwi-v2-join-smoke-failure.png");
const CALL_MS = 30_000;
const JOIN_MS = 90_000;

const data = mkdtempSync(join(tmpdir(), "kiwi-v2-join-smoke-"));
const cli = join(data, "cli");
mkdirSync(join(cli, "bin"), { recursive: true });
mkdirSync(join(data, "relay"));
for (const opener of ["open", "xdg-open"]) {
  writeFileSync(join(cli, "bin", opener), "#!/bin/sh\nexit 0\n");
  chmodSync(join(cli, "bin", opener), 0o755);
}
const cliEnv = ownHome({
  KIWI_MODEL: "claude-sonnet-5-5",
  ...isolatedHarnessEnv(process.env, join(cli, "harness")),
  KIWI_HOME: join(cli, "home"),
  CLAUDE_CONFIG_DIR: join(cli, "no-claude"),
  PATH: `${join(cli, "bin")}:${process.env.PATH}`,
});
const kiwi = (args: string[], opts: { limitMs?: number; watch?: (out: string) => void } = {}): Promise<string> =>
  runCall({ cmd: "bun", args: ["src/cli/main.ts", ...args], cwd: ROOT, env: cliEnv, limitMs: opts.limitMs ?? CALL_MS, name: `kiwi ${args.join(" ")}`, ...(opts.watch ? { watch: opts.watch } : {}) });

const { relay, port } = await startLocalRelay(join(data, "relay"), DIST);
const BASE = `http://127.0.0.1:${port}/`;
const errors: string[] = [];
let at = "start";
const step = (line: string) => console.log(`ok  ${line}`);

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((e: unknown) => {
  relay.kill();
  rmSync(data, { recursive: true, force: true });
  throw e;
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
await pageErrors(page, (e) => errors.push(`${at}: ${e}`));
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(`${at}: console: ${m.text()}`);
});

try {
  at = "the owner makes a channel in the v2 look";
  await page.goto(`${BASE}?v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  const owner = await ownName(page);
  const sidebar = page.getByRole("navigation", { name: "Channels" });
  await sidebar.getByRole("button", { name: "New channel" }).click();
  const form = page.getByRole("dialog", { name: "New channel" });
  await form.getByRole("textbox").first().fill(NAME);
  await form.getByPlaceholder(/code/).fill(data);
  await form.getByRole("button", { name: "Create channel" }).click();
  await form.waitFor({ state: "detached", timeout: 15000 });
  await page.locator(".v2-bar-title", { hasText: NAME }).waitFor({ timeout: 15000 });
  step(at);

  at = "Channel settings shows an invite with the channel's join code";
  await page.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("dialog", { name: "Channel settings" }).getByRole("button", { name: "Invite people" }).click();
  const invite = page.getByRole("dialog", { name: "Invite people" });
  const link = invite.locator("code").filter({ hasText: "#mc2-" }).first();
  await link.waitFor({ timeout: 15000 });
  const code = (await link.innerText()).trim().replace(/^.*#/, "");
  if (!/^mc2-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+$/.test(code)) throw new Error(`the invite carries no join code: ${code}`);
  await page.keyboard.press("Escape");
  step(at);

  at = "an agent asks to join, the owner sees its digits and lets it in";
  let agentDigits = "";
  const joining = kiwi(["join", code, NAME, "--relay", BASE, "--as", AGENT], {
    limitMs: JOIN_MS,
    watch: (out) => {
      agentDigits = /verification code ([\d-]+)/.exec(out)?.[1]?.replace(/\D/g, "") ?? agentDigits;
    },
  });
  await page
    .getByRole("button", { name: /^Needs you/ })
    .first()
    .click({ timeout: 30000 });
  const letIn = page.getByRole("button", { name: `It matches: let ${AGENT} in` });
  await letIn.waitFor({ timeout: 30000 });
  const shown = async () => ((await page.locator(".needs-pin .sr").first().textContent()) ?? "").replace(/\D/g, "");
  for (let i = 0; i < 100 && !(/^\d{6}$/.test(await shown()) && agentDigits); i++) await page.waitForTimeout(200);
  if ((await shown()) !== agentDigits) throw new Error(`the digits on screen (${await shown()}) aren't the ones the agent sees (${agentDigits || "none yet"})`);
  await letIn.click();
  await joining;
  await letIn.waitFor({ state: "detached", timeout: 15000 });
  step(at);

  at = "the agent writes to the owner, and the owner reads it in their direct thread";
  const words = `${AGENT} is here ${Date.now()}`;
  await kiwi(["-c", NAME, "--as", AGENT, "send", "--to", `@${owner}`, words]);
  await page.getByRole("button", { name: /^Earlier conversations/ }).click({ timeout: 15000 });
  await page
    .getByRole("button", { name: new RegExp(`^${AGENT}\\b`) })
    .first()
    .click();
  await page.getByText(words).first().waitFor({ timeout: 15000 });
  step(at);
} catch (e) {
  errors.push(`${at}: ${e instanceof Error ? e.message.split("\n").slice(0, 6).join(" | ") : String(e)}`);
} finally {
  if (errors.length) await page.screenshot({ path: FAILED_SHOT }).catch(() => {});
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}

if (errors.length) {
  console.error(`\nv2 join smoke failed:\n${errors.map((e) => `  ${e}`).join("\n")}\n(screenshot: ${FAILED_SHOT})`);
  process.exit(1);
}
console.log("\nv2 join smoke passed");
