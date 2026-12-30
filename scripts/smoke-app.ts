import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { approveSpec, composer, docOpen, ownName, SEND, unfold, writeBlock } from "./perf-ui.ts";
import { CallExited, poll, runCall } from "./smoke-calls.ts";
import { pageErrors } from "./page-errors.ts";
import { changedFiles, fileStates, isolatedHarnessEnv, sentinelPaths } from "./harness-env.ts";
import { readInvite } from "@kiwi/core/invite.ts";
import { decodeJoinCode } from "@kiwi/core/crypto.ts";
import { ownHome } from "../test/kiwi-home.ts";

const ROOT = resolve(import.meta.dir, "..");
const DIST = harnessDist(process.argv[2]);

const sentinels = sentinelPaths(process.env);
const sentinelsBefore = fileStates(sentinels);
const data = mkdtempSync(join(tmpdir(), "kiwi-app-smoke-"));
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

const CALL_MS = 30_000;
const JOIN_MS = 90_000;
const NOTE_CLEARED_MS = 15_000;

const kiwi = (args: string[], opts: { limitMs?: number; watch?: (out: string) => void } = {}): Promise<string> =>
  runCall({ cmd: "bun", args: ["src/cli/main.ts", ...args], cwd: ROOT, env: cliEnv, limitMs: opts.limitMs ?? CALL_MS, name: `kiwi ${args.join(" ")}`, ...(opts.watch ? { watch: opts.watch } : {}) });

interface Said {
  seq: number;
  from: string;
  body?: string;
  re?: number[] | null;
  block?: { th: string; id: string };
  ev?: { op: string; name?: string; on?: boolean };
}

const said = async (as: string): Promise<Said[]> =>
  (await kiwi(["-c", "smoke", "--as", as, "log", "-n", "40", "--json"])).split("\n").flatMap((line) => (line.trim().startsWith("{") ? [JSON.parse(line) as Said] : []));

async function heardFrom(words: string): Promise<Said> {
  for (let i = 0; i < 50; i++) {
    const got = (await said("bot")).find((m) => m.from === me && m.body?.includes(words));
    if (got) return got;
    await Bun.sleep(200);
  }
  throw new Error(`the agent never got "${words}"`);
}

const { relay, port } = await startLocalRelay(join(data, "relay"), DIST);
const BASE = `http://127.0.0.1:${port}/`;
const errors: string[] = [];
let at = "start";
const ICON_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAbElEQVR4nA3JQQEAMAgDMaRUClIqpVKQwvNkIGXLN1WFii5cpJhiiyuqhEQLi4gRK04/GjXduEkzzTbXP4xMG5uYMWvOP4JCB4eECRsuPwYNPXjIMMMONz8WLb14yTLLLrc/Dh19+Mgxxx53PLzkagFHPAwGAAAAAElFTkSuQmCC";
const step = (line: string) => console.log(`ok  ${line}`);
const shot = async (name: string) => {
  if (process.env.SMOKE_SHOTS) await page.waitForTimeout(300).then(() => page.screenshot({ path: join(process.env.SMOKE_SHOTS ?? "", `${name}.png`) }));
};

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((e: unknown) => {
  relay.kill();
  rmSync(data, { recursive: true, force: true });
  throw e;
});
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
await pageErrors(page, (e) => errors.push(`${at}: ${e}`));
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(`${at}: console: ${m.text()}`);
});

let me = "";
const views = page.getByRole("navigation", { name: "Views" });
const row = (text: string) => page.locator("article.msg, .thread-doc section.blk").filter({ hasText: text });

try {
  at = "first run";
  await page.goto(BASE);
  const addChannel = page.locator(".rail .tile.is-add");
  await addChannel.waitFor({ timeout: 15000 });
  me = await ownName(page);
  step(at);

  at = "create a channel";
  await addChannel.click();
  const dialog = page.getByRole("dialog", { name: "New channel" });
  await dialog.getByRole("textbox").fill("smoke");
  await dialog.getByRole("button", { name: "Create channel" }).click();
  await docOpen(page);
  await writeBlock(page, "smoke test");
  step(at);

  at = "the invite carries the join code";
  await page.getByRole("button", { name: "Invite people", exact: true }).first().click();
  const invite = page.getByRole("dialog", { name: "Invite people" });
  const link = invite.locator("code").filter({ hasText: "#mc2-" }).first();
  await link.waitFor({ timeout: 15000 });
  const code = (await link.innerText()).trim().replace(/^.*#/, "");
  if (!/^mc2-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+$/.test(code)) throw new Error(`the invite link carries no join code: ${code}`);
  await page.keyboard.press("Escape");
  step(at);

  at = "an agent asks to join and is let in after the codes match";
  let cliCode = "";
  const joining = kiwi(["join", code, "smoke", "--relay", BASE, "--as", "bot"], {
    limitMs: JOIN_MS,
    watch: (out) => {
      cliCode = /verification code ([\d-]+)/.exec(out)?.[1]?.replace(/\D/g, "") ?? cliCode;
    },
  });
  const needsTab = views.getByRole("button", { name: /^Needs you/ });
  await needsTab.waitFor({ timeout: 30000 });
  await needsTab.click();
  const letIn = page.getByRole("button", { name: "It matches: let bot in" });
  await letIn.waitFor({ timeout: 30000 });
  const shown = async () => ((await page.locator(".needs-pin .sr").first().textContent()) ?? "").replace(/\D/g, "");
  for (let i = 0; i < 100 && !(/^\d{6}$/.test(await shown()) && cliCode); i++) await page.waitForTimeout(200);
  if ((await shown()) !== cliCode) throw new Error(`the code on screen (${await shown()}) isn't the one the agent sees (${cliCode || "none yet"})`);
  await shot("needs");
  await letIn.click();
  await joining;
  step(at);

  at = "a note the agent sets shows in channel settings, and the owner clears it";
  await kiwi(["-c", "smoke", "--as", "bot", "note", "smoke-url", "https://example.test"]);
  await page.getByRole("button", { name: /: channel menu$/ }).click();
  await page.getByRole("menuitem", { name: "Channel settings", exact: true }).click();
  const notes = page.getByRole("dialog", { name: "Channel settings" });
  await notes.getByRole("button", { name: "Notes", exact: true }).click();
  await notes.getByText("smoke-url").waitFor({ timeout: 15000 });
  await notes.getByRole("button", { name: "Clear smoke-url" }).click();
  await notes.getByRole("button", { name: "Clear", exact: true }).click();
  await poll("the agent sees the note the owner cleared go", NOTE_CLEARED_MS, 200, async (limitMs) => {
    try {
      const value = await kiwi(["-c", "smoke", "--as", "bot", "note", "smoke-url"], { limitMs });
      return { done: false, seen: `smoke-url is still ${value.trim() || "set"}` };
    } catch (e) {
      // Only the CLI's own "no memory note" answer means cleared; a timeout or a failed start is reported as itself.
      if (e instanceof CallExited && e.out.includes("no memory note")) return { done: true, value: undefined };
      throw e;
    }
  });
  await page.keyboard.press("Escape");
  step(at);

  at = "the owner approves the agent as a standby lead from its profile, and withdraws it";
  const standbyOps = async (): Promise<Said[]> =>
    (await kiwi(["-c", "smoke", "--as", "bot", "log", "--all", "-n", "80", "--json"]))
      .split("\n")
      .flatMap((line) => (line.trim().startsWith("{") ? [JSON.parse(line) as Said] : []))
      .filter((m) => m.ev?.op === "lead.standby");
  const signedStandby = async (on: boolean, count: number) => {
    for (let i = 0; i < 75; i++) {
      const ops = await standbyOps();
      if (ops.length >= count) {
        const last = ops.at(-1)!;
        const want = { from: me, body: on ? "approved bot as a standby lead" : "withdrew bot's standby lead approval", ev: { op: "lead.standby", name: "bot", on } };
        const got = { from: last.from, body: last.body, ev: last.ev };
        if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`the standby op the switch sent is ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
        return;
      }
      await page.waitForTimeout(200);
    }
    throw new Error(`the switch sent no lead.standby op (${on ? "approve" : "withdraw"})`);
  };
  await page.getByRole("region", { name: "Agents", exact: true }).getByRole("button", { name: /bot/ }).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "View profile" }).click();
  const standbySwitch = page.getByRole("dialog").getByRole("switch", { name: "Standby lead" });
  const standbyTag = page.getByRole("dialog").getByText("standby lead", { exact: true });
  await standbySwitch.waitFor({ timeout: 15000 });
  if ((await standbySwitch.getAttribute("aria-checked")) !== "false" || (await standbyTag.count())) throw new Error("the agent reads as a standby before the owner approved it");
  await standbySwitch.click();
  await signedStandby(true, 1);
  await standbyTag.waitFor({ timeout: 15000 });
  if ((await standbySwitch.getAttribute("aria-checked")) !== "true") throw new Error("the switch didn't turn on after the approval folded");
  if (!(await kiwi(["-c", "smoke", "--as", "bot", "lead"])).includes("standby leads: bot")) throw new Error("kiwi lead doesn't list bot as a standby after the owner approved it in the app");
  await shot("standby");
  await standbySwitch.click();
  await signedStandby(false, 2);
  await standbyTag.waitFor({ state: "detached", timeout: 15000 });
  if ((await standbySwitch.getAttribute("aria-checked")) !== "false") throw new Error("the switch didn't turn off after the withdrawal folded");
  if (!(await kiwi(["-c", "smoke", "--as", "bot", "lead"])).includes("standby leads: none approved")) throw new Error("kiwi lead still lists a standby after the owner withdrew it in the app");
  step(at);

  at = "the owner hands the lead to an approved standby from its profile, with the same op kiwi lead hand sends (spec #22389)";
  const handButton = page.getByRole("dialog").getByRole("button", { name: "Hand the lead" });
  if (await handButton.count()) throw new Error("the profile offers to hand the lead to an agent that isn't an approved standby");
  await standbySwitch.click();
  await signedStandby(true, 3);
  await handButton.waitFor({ timeout: 15000 });
  await handButton.click();
  let handed: Said | undefined;
  for (let i = 0; i < 75 && !handed; i++) {
    handed = (await kiwi(["-c", "smoke", "--as", "bot", "log", "--all", "-n", "80", "--json"]))
      .split("\n")
      .flatMap((line) => (line.trim().startsWith("{") ? [JSON.parse(line) as Said] : []))
      .find((m) => m.ev?.op === "lead.duty");
    if (!handed) await page.waitForTimeout(200);
  }
  if (!handed) throw new Error("the button sent no lead.duty op");
  const handWant = { from: me, body: "handed the lead to bot", ev: { op: "lead.duty", to: "bot", from: 0 } };
  const handGot = { from: handed.from, body: handed.body, ev: handed.ev };
  if (JSON.stringify(handGot) !== JSON.stringify(handWant)) throw new Error(`the handover op the button sent is ${JSON.stringify(handGot)}, not ${JSON.stringify(handWant)}`);
  for (let i = 0; i < 75 && !(await kiwi(["-c", "smoke", "--as", "bot", "lead"])).startsWith("lead on duty: bot"); i++) await page.waitForTimeout(200);
  if (!(await kiwi(["-c", "smoke", "--as", "bot", "lead"])).startsWith("lead on duty: bot"))
    throw new Error("kiwi lead doesn't name bot as the lead on duty after the owner handed it the lead in the app");
  await handButton.waitFor({ state: "detached", timeout: 15000 });
  await page.keyboard.press("Escape");
  step(at);

  at = "the owner's add-agent command carries a fresh single-use invite, and the card says it works once";
  const addAgent = page.getByRole("dialog", { name: "Add an agent" });
  const mintedInvite = async () => {
    await page.getByRole("region", { name: "Agents", exact: true }).getByRole("button", { name: "Add an agent" }).click();
    const box = addAgent.locator(".invite-box code");
    for (let i = 0; i < 75 && ((await box.textContent()) ?? "…").trim() === "…"; i++) await page.waitForTimeout(200);
    const line = ((await box.textContent()) ?? "").replace(/\s+/g, " ");
    if (/--persona /.test(line)) throw new Error(`the owner's command still carries a bare persona token: ${line}`);
    const token = /--invite ([A-Za-z0-9_-]+)/.exec(line)?.[1];
    if (!token) throw new Error(`the owner's command carries no invite: ${line}`);
    await addAgent.getByText(/^Works once, for one agent, and expires in /).waitFor({ timeout: 15000 });
    const invite = await readInvite(token);
    if (!invite) throw new Error("the invite in the owner's command doesn't verify");
    if (invite.room !== decodeJoinCode(code).roomId) throw new Error("the invite is for another channel");
    if (invite.expiresAt <= Date.now()) throw new Error("the invite has already expired");
    await page.keyboard.press("Escape");
    await addAgent.waitFor({ state: "detached" });
    return invite.nonce;
  };
  const firstNonce = await mintedInvite();
  await shot("add-agent-invite");
  if ((await mintedInvite()) === firstNonce) throw new Error("opening Add an agent again gave the same invite");
  step(at);

  at = "the owner turns on Tasks only from approved specs, which a new channel leaves off";
  await page.getByRole("button", { name: /: channel menu$/ }).click();
  await page.getByRole("menuitem", { name: "Channel settings", exact: true }).click();
  const gate = page.getByRole("dialog", { name: "Channel settings" });
  await gate.getByRole("button", { name: "General", exact: true }).click();
  const only = gate.getByRole("switch", { name: "Tasks only from approved specs" });
  if ((await only.getAttribute("aria-checked")) !== "false") throw new Error("a new channel already asks for a spec for every task");
  await only.click();
  await gate.locator('[role="switch"][aria-checked="true"][aria-label="Tasks only from approved specs"]').waitFor({ timeout: 15000 });
  await page.keyboard.press("Escape");
  step(at);

  at = "the agent writes a spec, no task goes in before the person approves it, then the agent posts a message and a task";
  await page.locator('section[aria-label="Rooms"] button').filter({ hasText: "general" }).click();
  const asked = (await said("bot")).find((m) => m.body === "smoke test");
  if (asked === undefined) throw new Error("the block the person wrote never became a message in the agent's log");
  if (!asked.block?.th || !asked.block.id) throw new Error(`the message from the block doesn't say which block it came from: ${JSON.stringify(asked)}`);
  await page.locator("article").filter({ hasText: "smoke test" }).first().waitFor({ timeout: 15000 });
  const inFeed = await page.locator("article").filter({ hasText: "smoke test" }).count();
  const inDoc = await page.locator(".thread-doc section.blk:not(.is-hidden)").filter({ hasText: "smoke test" }).count();
  if (inFeed !== 1 || inDoc !== 0) throw new Error(`a posted block shows once, in the feed at its time: ${inFeed} in the feed, ${inDoc} in the doc`);
  const ask = asked.seq;
  await writeBlock(page, "anyone around?");
  let around: number | undefined;
  for (let i = 0; i < 50 && around === undefined; i++) {
    around = (await said("bot")).find((m) => m.body === "anyone around?")?.seq;
    if (around === undefined) await page.waitForTimeout(200);
  }
  if (around === undefined) throw new Error("the second block never became a message");
  await kiwi(["-c", "smoke", "--as", "bot", "send", "--re", String(around), "hello from bot"]);
  await kiwi(["-c", "smoke", "--as", "bot", "spec", "write", String(ask), "# Smoke\n\n## Done when\n- [ ] the smoke passes"]);
  const early = await kiwi(["-c", "smoke", "--as", "bot", "task", "add", "Too early", "--ask", String(ask)]).then(
    () => "",
    (e: unknown) => String(e),
  );
  if (!early.includes("isn't approved yet")) throw new Error(`a task went in before its spec was approved: ${early || "no refusal"}`);
  await kiwi(["-c", "smoke", "--as", "bot", "spec", "ready", String(ask)]);
  await approveSpec(page);
  const added = await kiwi(["-c", "smoke", "--as", "bot", "task", "add", "Smoke task", "--owner", "bot", "--ask", String(ask)]);
  const task = /\bT(\d+)\b/.exec(added)?.[1];
  if (task === undefined) throw new Error(`kiwi task add printed no task id: ${added.trim()}`);
  await row("hello from bot").first().waitFor({ timeout: 30000 });
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await page
    .getByRole("region", { name: "Activity" })
    .getByText(/added task T\d+ “Smoke task”/)
    .first()
    .waitFor({ timeout: 30000 });
  if (await row("Smoke task").count()) throw new Error("the task's update stayed in the thread instead of Activity");
  await shot("general");
  await page.getByRole("button", { name: "Now", exact: true }).click();
  await page.getByRole("region", { name: "Now" }).waitFor();
  await views.getByRole("button", { name: /^Specs/ }).click();
  await unfold(page, "Smoke");
  await page.getByRole("main").getByText("Smoke task").first().waitFor({ timeout: 15000 });
  await shot("tasks");
  await page.locator('section[aria-label="Rooms"] button').filter({ hasText: "general" }).click();
  step(at);

  at = "the owner turns on Write to GitHub and sets a branch prefix";
  await page.getByRole("button", { name: /: channel menu$/ }).click();
  await page.getByRole("menuitem", { name: "Channel settings", exact: true }).click();
  const github = page.getByRole("dialog", { name: "Channel settings" });
  await github.getByRole("button", { name: "GitHub", exact: true }).click();
  await github.getByLabel("Add a repo").fill("kiwi-init/smoke");
  await github.getByLabel("Add a repo").press("Enter");
  await github.getByRole("link", { name: "kiwi-init/smoke" }).waitFor({ timeout: 15000 });
  await github.getByLabel("Write to GitHub").click();
  await github.getByRole("button", { name: "Set" }).first().click();
  await github.getByRole("textbox", { name: "Branch prefix" }).fill("T");
  await github.getByRole("textbox", { name: "Branch prefix" }).press("Enter");
  const wanted = ["turned on Write to GitHub", "branch prefix: T"];
  let got: string[] = [];
  for (let i = 0; i < 50 && wanted.some((w) => !got.includes(w)); i++) {
    got = (await said("bot")).flatMap((m) => (m.from === me && m.body ? [m.body] : []));
    if (wanted.some((w) => !got.includes(w))) await page.waitForTimeout(200);
  }
  for (const w of wanted) if (!got.includes(w)) throw new Error(`the agent never saw "${w}"`);
  await page.keyboard.press("Escape");
  await page.locator('section[aria-label="Rooms"] button').filter({ hasText: "general" }).click();
  step(at);

  at = "search lists tasks and messages, jumps to a message, and clears";
  const openSearch = () => page.getByRole("button", { name: /^Search this channel/ }).click();
  const search = page.getByRole("combobox", { name: "Search this channel" });
  const results = page.getByRole("listbox", { name: "Search results" });
  await openSearch();
  await search.fill("smok tas");
  await results.getByRole("option", { name: /Smoke task/ }).click();
  await page
    .getByRole("region", { name: /Smoke task/ })
    .getByText("Smoke task")
    .first()
    .waitFor({ timeout: 15000 });
  if (await results.count()) throw new Error("picking a task left the results open");
  await page.keyboard.press("Escape");
  await search.fill("hel bot");
  const hello = results.getByRole("option").filter({ hasText: "hello from bot" }).first();
  await hello.waitFor({ timeout: 15000 });
  if ((await hello.locator("mark").allTextContents()).join("|") !== "bot|hel|bot") throw new Error("a result doesn't mark the words that matched");
  if ((await results.getByRole("option").first().getAttribute("aria-selected")) !== "true") throw new Error("the first result isn't the active one");
  await search.press("Enter");
  await results.waitFor({ state: "detached" });
  await page.waitForFunction(() => [...(CSS.highlights.get("search-hit") ?? [])].some((r) => r.toString() === "hel"), undefined, { timeout: 15000 });
  await shot("search-jump");
  await page.keyboard.press("ControlOrMeta+f");
  if (!(await search.evaluate((el) => el === document.activeElement))) throw new Error("the search shortcut did not focus the open search field");
  await views.getByRole("button", { name: /^Specs/ }).click();
  await page.locator('section[aria-label="Rooms"] button').filter({ hasText: "general" }).click();
  await row("hello from bot").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
  if (await page.evaluate(() => CSS.highlights.has("search-hit"))) throw new Error("coming back to the room replayed the old search jump");
  await search.fill("hello");
  await results.getByRole("option").first().waitFor({ timeout: 15000 });
  if (await page.evaluate(() => CSS.highlights.has("search-hit"))) throw new Error("a new search kept the old message's highlight");
  await page.getByRole("button", { name: "Clear search" }).click();
  await search.fill("zz-nothing");
  if (await results.getByRole("option").count()) throw new Error("typing after Clear search showed the previous query's results");
  await page.getByText("Nothing matches “zz-nothing”.").waitFor();
  await page.getByRole("button", { name: "Clear search" }).click();
  if ((await search.inputValue()) !== "") throw new Error("Clear search left text in the field");
  await results.waitFor({ state: "detached" });
  if (!(await search.evaluate((el) => el === document.activeElement))) throw new Error("Clear search took the focus out of the field");
  await search.press("Escape");
  await search.waitFor({ state: "detached" });
  step(at);

  at = "a reply waits for its place in a locked box, and one that has none leaves the shared doc alone";
  await runCall({
    cmd: "bun",
    args: [
      "-e",
      `import { AgentSession } from "./src/agent.ts";
import { loadConfig } from "./src/config.ts";
const s = await AgentSession.open("smoke", loadConfig().channels.smoke, "bot");
await s.ch.send("answers something unknown", { re: [0] });
process.exit(0);`,
    ],
    cwd: ROOT,
    env: cliEnv,
    limitMs: CALL_MS,
    name: "a message whose parent can't be opened",
  });
  const lost = page.locator(".main article.msg").filter({ hasText: "answers something unknown" }).first();
  const toGeneral = () => page.locator('section[aria-label="Rooms"] button').filter({ hasText: "general" }).click();
  const toSpecs = async () => {
    await views.getByRole("button", { name: /^Specs/ }).click();
    await page.getByRole("main").getByRole("link", { name: "Smoke", exact: true }).first().waitFor({ timeout: 15000 });
  };
  await lost.waitFor({ timeout: 15000 });
  await page.reload();
  await lost.waitFor({ timeout: 15000 });
  await toSpecs();
  await toGeneral();
  await lost.waitFor({ timeout: 15000 });
  await page.locator(".main .thread-doc").waitFor({ state: "attached", timeout: 15000 });
  await page.evaluate(() => {
    if (!document.querySelector(".main .thread-doc")) throw new Error("the main chat has no shared doc");
    document.body.dataset.wroteInDoc = "0";
    new MutationObserver(() => {
      if (document.querySelector(".main .thread-doc")?.textContent?.includes("nowhere to put this")) document.body.dataset.wroteInDoc = "1";
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await lost.locator(".msg-body").hover();
  await lost.getByRole("button", { name: "Reply", exact: true }).click();
  await page.locator(".main .compose-reply").waitFor();
  await page.locator('.main .composer input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("a note") });
  await page.locator(".main .compose-file").waitFor({ timeout: 15000 });
  await composer(page).fill("nowhere to put this");
  const locked = page.locator('.main .composer[aria-busy="true"]');
  const allThere = async (when: string) => {
    await page.locator('.main .composer[aria-busy="false"]').waitFor({ timeout: 15000 });
    await page.locator(".main .compose-reply").waitFor();
    await page.locator(".main .compose-file").waitFor();
    const words = await composer(page).inputValue();
    if (words !== "nowhere to put this") throw new Error(`${when}, the box holds "${words}"`);
  };
  let letGo = () => {};
  const held = new Promise<void>((done) => (letGo = done));
  await page.route("**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.locator(".main .composer .send").click();
  await locked.waitFor();
  await page.keyboard.type("more");
  await shot("reply-waits");
  await page.keyboard.press("Escape");
  await allThere("after Escape");
  if (!(await composer(page).evaluate((el) => el === document.activeElement))) throw new Error("the box lost the keyboard while a reply sent with a click waited");
  await composer(page).press(SEND);
  await locked.waitFor();
  await toSpecs();
  await toGeneral();
  await allThere("back from another view");
  await page.evaluate(() => {
    document.body.dataset.boxEmptied = "0";
    new MutationObserver(() => {
      if (!document.querySelector(".main .compose-file")) document.body.dataset.boxEmptied = "1";
    }).observe(document.body, { childList: true, subtree: true });
  });
  letGo();
  await composer(page).press(SEND);
  await page.getByText("Channels can't tell where that message is, so nothing was sent").first().waitFor({ timeout: 15000 });
  await allThere("after the refusal");
  if ((await page.evaluate(() => document.body.dataset.boxEmptied)) !== "0") throw new Error("the refused reply left the box before its place was known");
  if ((await page.evaluate(() => document.body.dataset.wroteInDoc)) !== "0") throw new Error("the refused reply was written into the shared doc first");
  await shot("refused-reply");
  await page.locator(".main .compose-reply-x").click();
  await page.locator(".main .compose-file-x").click();
  await composer(page).fill("");
  await writeBlock(page, "after the refused one");
  await heardFrom("after the refused one");
  if ((await said("bot")).some((m) => m.body?.includes("nowhere to put this"))) throw new Error("the refused reply was sent");
  if ((await page.evaluate(() => document.body.dataset.wroteInDoc)) !== "0") throw new Error("the refused reply reached the shared doc");
  step(at);

  at = "an answer sent from the composer reaches the agent";
  await writeBlock(page, "@bot got it, thanks");
  let heard = false;
  for (let i = 0; i < 50 && !heard; i++) {
    heard = (await said("bot")).some((m) => m.from === me && m.body === "@bot got it, thanks");
    if (!heard) await page.waitForTimeout(200);
  }
  if (!heard) throw new Error("the agent never got the answer");
  await shot("answered");
  step(at);

  at = "the v2 Board: every button works, an answer lands under Decided, and a decision opens its message";
  const v2 = await context.newPage();
  await pageErrors(v2, (e) => errors.push(`${at}: ${e}`));
  await v2.goto(`${BASE}?v2=1`);
  const rail = v2.getByRole("complementary", { name: "Threads and agents" });
  const main = v2.locator(".v2-main");
  const openBoard = async () => {
    await rail.getByRole("button", { name: "Board", exact: true }).click({ timeout: 30000 });
    await main.getByRole("heading", { name: "Board", exact: true }).waitFor({ timeout: 15000 });
  };
  const section = (name: string) => main.locator("section.v2-specs-group").filter({ has: v2.getByRole("heading", { name: new RegExp(`^${name}`) }) });
  const line = (name: string, text: string) => section(name).locator("li").filter({ hasText: text });
  const newSpec = async (words: string, title: string): Promise<string> => {
    await openBoard();
    await main.getByRole("button", { name: "New spec" }).click();
    await main.getByRole("textbox", { name: "What do you want?" }).fill(words);
    await main.getByRole("button", { name: "Post and start the draft" }).click();
    const seq = await poll(`the agent hears "${words}"`, CALL_MS, 200, async () => {
      const found = (await said("bot")).find((m) => m.body === words);
      return found ? { done: true, value: String(found.seq) } : { done: false, seen: "nothing yet" };
    });
    await kiwi(["-c", "smoke", "--as", "bot", "spec", "write", seq, `# ${title}\n\nPeople copy it by hand.\n\n## Done when\n- [ ] the list is saved`]);
    await kiwi(["-c", "smoke", "--as", "bot", "spec", "ready", seq]);
    return seq;
  };
  const exported = await newSpec("let me save the list", "Export the list");
  await newSpec("let me print the list", "Print the list");
  await openBoard();
  await section("Needs you").getByRole("button", { name: "Approve all 2" }).click();
  await section("Needs you").getByRole("button", { name: "Undo all" }).click();
  await line("Needs you", "Export the list").getByRole("button", { name: "Approve", exact: true }).click();
  await line("Needs you", "Export the list").getByRole("button", { name: "Undo", exact: true }).click();
  for (const title of ["Export the list", "Print the list"]) {
    await line("Needs you", title).getByRole("button", { name: "Approve", exact: true }).click();
    await line("Decided", `Approved: ${title}`).filter({ hasText: "People copy it by hand." }).waitFor({ timeout: 15000 });
    await line("Open", title).waitFor({ timeout: 15000 });
  }
  const saving = /\bT(\d+)\b/.exec(await kiwi(["-c", "smoke", "--as", "bot", "task", "add", "Save the list", "--owner", "bot", "--ask", exported]))?.[1];
  if (saving === undefined) throw new Error("kiwi task add printed no task id for the exported list");
  await kiwi(["-c", "smoke", "--as", "bot", "ask-human", "Save it as CSV or JSON?", "--holds", `T${saving}`, "--option", "CSV", "--option", "JSON"]);
  await line("Needs you", "Save it as CSV or JSON?").getByRole("button").click();
  await v2.getByRole("button", { name: "CSV" }).first().click({ timeout: 15000 });
  await openBoard();
  const decision = line("Decided", "Save it as CSV or JSON?");
  await decision.filter({ hasText: "CSV" }).waitFor({ timeout: 15000 });
  await line("Needs you", "Save it as CSV or JSON?").waitFor({ state: "detached", timeout: 15000 });
  await kiwi(["-c", "smoke", "--as", "bot", "spec", "tick", exported, "the list is saved"]);
  await kiwi(["-c", "smoke", "--as", "bot", "task", "done", `T${saving}`]);
  await line("Done", "Export the list").waitFor({ timeout: 15000 });
  const decided = section("Decided");
  if (await line("Decided", "Accepted: Export the list").count()) throw new Error("a spec that closed by itself shows as a decision somebody made");
  const rows = await decided.locator("li").count();
  if (rows !== 3) throw new Error(`Decided shows ${rows} rows before Show more, not 3`);
  await decided.getByRole("button", { name: /^Show \d+ more$/ }).click();
  await line("Decided", "Approved: Smoke").waitFor({ timeout: 5000 });
  if (process.env.SMOKE_SHOTS) await v2.screenshot({ path: join(process.env.SMOKE_SHOTS, "board.png") });
  await decided.getByRole("button", { name: "Show fewer" }).click();
  if ((await decided.locator("li").count()) !== 3) throw new Error("Show fewer left the whole list open");
  await decision.getByRole("button").click();
  await main.locator(`article.msg`).filter({ hasText: "Save it as CSV or JSON?" }).first().waitFor({ timeout: 15000 });
  await openBoard();
  await line("Decided", "Approved: Print the list").getByRole("button").click();
  await main.getByText("the list is saved").first().waitFor({ timeout: 15000 });
  await openBoard();
  await line("Open", "Smoke").getByRole("button").click();
  await main.getByText("the smoke passes").first().waitFor({ timeout: 15000 });
  await v2.close();
  step(at);

  at = "an agent proposes a compact, the owner approves it, and the history folds";
  const proposed = await kiwi(["-c", "smoke", "--as", "bot", "compact", `Smoke summary: T${task} is open, asked in #${ask}.`]);
  if (!proposed.includes("proposed #")) throw new Error(`kiwi compact did not propose: ${proposed.trim()}`);
  const card = page.getByRole("region", { name: "Proposed compact" });
  await card.waitFor({ timeout: 30000 });
  await shot("compact-proposed");
  await card.getByRole("button", { name: "Approve and compact" }).click();
  const fold = page.getByRole("region", { name: "Compacted history" });
  await fold.waitFor({ timeout: 30000 });
  await card.waitFor({ state: "detached", timeout: 15000 });
  const filed = page.locator("article").filter({ hasText: "hello from bot" }).first();
  await filed.waitFor({ state: "detached", timeout: 15000 });
  await shot("compacted");
  await fold.getByRole("button", { name: "Show earlier messages" }).click();
  await filed.waitFor({ timeout: 15000 });
  await fold.getByRole("button", { name: "Hide earlier messages" }).click();
  let compacted = false;
  for (let i = 0; i < 50 && !compacted; i++) {
    compacted = (await said("bot")).some((m) => m.from === me && m.body?.startsWith("compacted the history through #") === true);
    if (!compacted) await page.waitForTimeout(200);
  }
  if (!compacted) throw new Error("the agent never saw the compact");
  step(at);

  at = "after an agent leaves, an earlier message that mentions it still shows the mention as a link";
  await writeBlock(page, "@bot thanks for the help");
  const mention = page.locator(".msg-text", { hasText: "thanks for the help" }).locator('a[href="kiwi-mention:bot"]');
  await mention.first().waitFor({ timeout: 15000 });
  const botRow = page.locator(".side .side-name", { hasText: /^bot$/ });
  await botRow.first().waitFor({ timeout: 15000 });
  await kiwi(["-c", "smoke", "--as", "bot", "leave"]);
  await botRow.first().waitFor({ state: "detached", timeout: 30000 });
  for (let look = 0; look < 5; look++) {
    if ((await mention.count()) === 0) throw new Error("the mention of an agent that left lost its link");
    await page.waitForTimeout(250);
  }
  step(at);

  at = "the owner renames a room and gives the channel an image";
  await page.getByRole("button", { name: /: channel menu$/ }).click();
  await page.getByRole("menuitem", { name: "Channel settings", exact: true }).click();
  const details = page.getByRole("dialog", { name: "Channel settings" });
  await details.getByRole("button", { name: "Rooms", exact: true }).click();
  await details.getByRole("button", { name: "Rename" }).first().click();
  const roomName = details.getByRole("textbox", { name: /^Name of #/ });
  await roomName.fill("lobby");
  await roomName.press("Enter");
  await page.getByText("lobby", { exact: true }).first().waitFor({ timeout: 15000 });
  const png = join(data, "icon.png");
  writeFileSync(png, Buffer.from(ICON_PNG, "base64"));
  await details.locator('input[type="file"]').first().setInputFiles(png);
  await page.locator(".rail img").first().waitFor({ timeout: 15000 });
  await shot("channel-settings");
  step(at);
} catch (e) {
  errors.push(`${at}: ${e instanceof Error ? e.message.split("\n").slice(0, 6).join(" | ") : String(e)}`);
} finally {
  if (errors.length)
    await context
      .pages()
      .at(-1)
      ?.screenshot({ path: join(tmpdir(), "kiwi-app-smoke-failure.png") })
      .catch(() => {});
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}

const touched = changedFiles(sentinelsBefore, fileStates(sentinels));
if (touched.length) errors.push(`the smoke changed the caller's harness files: ${touched.join(", ")}`);

if (errors.length) {
  console.error(`\nApp smoke failed:\n${errors.map((e) => `  ${e}`).join("\n")}\n(screenshot: ${join(tmpdir(), "kiwi-app-smoke-failure.png")})`);
  process.exit(1);
}
console.log("\nApp smoke passed");
