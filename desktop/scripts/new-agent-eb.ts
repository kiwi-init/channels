import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TermFrame } from "@kiwi/core/term-frame.ts";
import { startLocalRelay } from "../../scripts/local-relay.ts";
import { agentControl, ownAgents } from "../src/agents.ts";
import type { OwnAgentView } from "../src/bridge.ts";
import { daemonHello, daemonStop } from "../src/daemon-client.ts";
import { termClose, termOpen } from "../src/terms.ts";
import { appExecutable, appRoot, attach, killAll, launch, stop, testEnv, until, type Driver } from "./eb-drive.ts";
import { clickButton, fillIn, firstChannel } from "./eb-first-run.ts";

if (!process.argv[2]) {
  console.error("usage: bun desktop/scripts/new-agent-eb.ts <Channels.app built with CHANNELS_EB_TEST=1>");
  process.exit(2);
}
const exe = appExecutable(process.argv[2]);
const bundle = appRoot(exe);
const root = mkdtempSync(join(tmpdir(), "kiwi-new-agent-eb-"));
const home = join(root, "home");
const kiwiHome = join(root, ".kiwi");
const bin = join(root, "bin");
const PING = "ping from the new-agent check";
const PONG = "pong from the new agent";
const problems: string[] = [];
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const pass = (line: string) => console.log("PASS " + line);
const fail = (line: string) => problems.push(line);

const STAND_IN = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.999 (Claude Code)"; exit 0; fi
for a in "$@"; do prompt=$a; done
echo "stand-in Claude Code in $PWD"
k=$(command -v kiwi || echo "$HOME/.kiwi/bin/kiwi")
if [ ! -x "$k" ]; then echo "no kiwi CLI on PATH or at $HOME/.kiwi/bin/kiwi"; while :; do sleep 5; done; fi
line=$(printf '%s\\n' "$prompt" | sed -n "s/.*' kiwi join /join /p" | head -n 1)
if [ -z "$line" ]; then echo "no kiwi join line in the first prompt"; while :; do sleep 5; done; fi
"$k" $line
echo "stand-in agent: joined, listening"
i=0
while [ "$i" -lt 30 ]; do
  got=$("$k" listen --once --timeout 1m 2>&1)
  printf '%s\\n' "$got"
  case "$got" in
    *"${PING}"*)
      n=$(printf '%s\\n' "$got" | grep -o '#[0-9][0-9]*' | head -n 1 | tr -d '#')
      if [ -n "$n" ]; then "$k" reply "$n" "${PONG}"; fi ;;
  esac
  i=$((i + 1))
done
while :; do sleep 5; done
`;

mkdirSync(bin, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(bin, "claude"), STAND_IN);
chmodSync(join(bin, "claude"), 0o755);
for (const profile of [".zprofile", ".bash_profile", ".profile"]) writeFileSync(join(home, profile), `export PATH="${bin}:$PATH"\n`);

const pids = (pattern: string): number[] => spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const step = (d: Driver, what: string, ms: number, act: () => Promise<boolean>) =>
  until(what, ms, () =>
    act().then(
      (done) => (done ? true : null),
      () => null,
    ),
  );

const say = ({ text }: { text: string }): boolean => {
  const area = document.querySelector<HTMLTextAreaElement>(".main .composer textarea");
  const page = document.documentElement;
  if (page.dataset.said === text) return true;
  if (!area) return false;
  area.focus();
  if (area.value !== text) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    return false;
  }
  page.dataset.said = text;
  area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  return true;
};

const termText = (frame: TermFrame): string => frame.lines.map((l) => l.spans.map((s) => (typeof s[3] === "string" ? s[3] : s[3].join(""))).join("")).join("\n");

async function screenOf(pane: string): Promise<string> {
  const opened = await termOpen(pane, 100, 30, () => undefined, kiwiHome);
  if (!opened.ok) return `(the daemon didn't open ${pane}: ${opened.detail})`;
  termClose(opened.term);
  return termText(opened.frame);
}

const { relay, port } = await startLocalRelay(join(root, "relay"), null, { rateLimits: false });
const RELAY = `http://127.0.0.1:${port}`;
const start = (n: number) => launch(exe, testEnv(root, join(root, `driver-${n}.sock`), RELAY), join(root, `app-${n}.log`));
const pageNow = () => ({
  href: location.href,
  chan: !!document.querySelector(".chan"),
  dialog: document.querySelector("dialog[open]")?.className ?? null,
  text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
});

let app = start(1);
let agent: OwnAgentView | null = null;
let d: Driver | null = null;
try {
  d = await attach(join(root, "driver-1.sock"));
  await firstChannel(d, 0);
  await until("the kiwi daemon the app starts", 60_000, () => daemonHello(kiwiHome, 1_000));
  d.close();
  await stop(app);
  await daemonStop(kiwiHome, 5_000);

  app = start(2);
  const t0 = Date.now();
  const second = await attach(join(root, "driver-2.sock"));
  d = second;
  const [pageAt, daemonAt] = await Promise.all([
    until("the page after the second start", 60_000, () => second.evaluate(() => (document.querySelector("#root")?.childElementCount ? true : null), null, 2_000)).then(() => Date.now() - t0),
    until("the daemon after the second start", 60_000, () => daemonHello(kiwiHome, 500)).then(() => Date.now() - t0),
  ]);
  const early = pageAt < daemonAt;
  console.log(
    `second start, daemon stopped first: the page was up at ${pageAt} ms, the daemon answered at ${daemonAt} ms${early ? "" : " (the daemon was first, so this run didn't cover a page that starts before its daemon)"}`,
  );
  const landed = await second.evaluate(pageNow, null, 2_000);
  console.log(`after the second start the window shows: ${JSON.stringify(landed)}`);
  if (!landed.chan)
    await step(second, "the cold channel", 20_000, () =>
      second.evaluate(
        () => {
          if (document.querySelector(".chan")) return true;
          const to = [...document.querySelectorAll<HTMLElement>("button, a, [role='tab']")].find((b) => (b.textContent ?? "").trim().startsWith("cold") && b.getClientRects().length > 0);
          to?.click();
          return false;
        },
        null,
        2_000,
      ),
    );

  await step(second, "Add an agent", 20_000, () => second.evaluate(clickButton, { name: "Add an agent", within: 'section[aria-label="Agents"]' }, 2_000));
  const harnesses = await until("Claude Code in the dialog's list", 75_000, () =>
    second.evaluate(
      () => {
        const options = [...document.querySelectorAll("dialog[open] .modal-form select option")].map((o) => (o.textContent ?? "").trim());
        return options.some((o) => o.includes("Claude")) ? options : null;
      },
      null,
      2_000,
    ),
  ).catch((e: unknown) => (fail(`New agent's harness list: ${said(e)}`), null));
  if (harnesses) pass(`New agent lists ${harnesses.join(", ")} at ${Date.now() - t0} ms${early ? ", after a page that started before its daemon" : ""}`);

  await step(second, "the folder field", 10_000, () => second.evaluate(fillIn, { selector: "dialog[open] .add-folder input", value: home }, 2_000));
  const form = await second.evaluate(
    () => {
      const label = document.querySelector<HTMLLabelElement>('dialog[open] .modal-form label[for$="-name"]');
      const name = label ? (document.getElementById(label.htmlFor) as HTMLInputElement | null)?.value : null;
      const harness = document.querySelector<HTMLSelectElement>("dialog[open] .modal-form select");
      return { name: name ?? null, harness: harness?.selectedOptions[0]?.textContent?.trim() ?? null };
    },
    null,
    2_000,
  );
  const name = form.name ?? "nova";
  console.log(`the dialog's defaults: name ${form.name}, harness ${form.harness}; folder set to the app's home folder ${home}`);
  await step(second, "Start", 10_000, () =>
    second.evaluate(
      () => {
        const b = document.querySelector<HTMLButtonElement>('dialog[open] .modal-form button[type="submit"]');
        if (!b || b.disabled) return false;
        b.click();
        return true;
      },
      null,
      2_000,
    ),
  );
  const outcome = await until("the dialog closing on a started agent", 75_000, () =>
    second.evaluate(
      () => {
        const alert = document.querySelector('dialog[open] .modal-form [role="alert"]');
        if (alert) return { failed: alert.textContent ?? "" };
        return document.querySelector("dialog[open] .modal-form") ? null : { failed: null };
      },
      null,
      2_000,
    ),
  );
  if (outcome.failed !== null) throw new Error(`New agent refused: ${outcome.failed}`);

  agent = await until(`the daemon listing ${name} with its seat`, 90_000, async () => {
    const a = (await ownAgents(kiwiHome)).find((x) => x.name === name);
    return a?.seat ? a : null;
  }).catch(async (e: unknown) => {
    const a = (await ownAgents(kiwiHome).catch(() => [])).find((x) => x.name === name) ?? null;
    fail(`the agent's seat: ${said(e)}; the daemon has ${JSON.stringify(a)}`);
    return a;
  });
  if (!agent) throw new Error(`the daemon lists no agent named ${name}`);
  if (agent.seat) pass(`the daemon's agents list ${name} on ${agent.pane} in ${agent.dir}, seated as ${agent.seat.as}`);
  const pane = agent.pane;

  await step(second, `${name}'s row under Agents`, 90_000, () =>
    second.evaluate(
      (who: string) => {
        const row = [...document.querySelectorAll<HTMLButtonElement>('section[aria-label="Agents"] .side-member')].find((r) => r.querySelector(".side-name")?.textContent?.trim() === who);
        row?.click();
        return !!row;
      },
      name,
      2_000,
    ),
  );
  const before = (await second.main("terms")) as { term: string; pane: string }[];
  const dm = await until("the agent's DM showing its terminal", 20_000, () =>
    second.evaluate(
      () => {
        const box = document.querySelector(".main .agent-dm");
        if (!box) return null;
        const term = box.querySelector(".agent-dm-term .term");
        return term ? { term: true, says: (box.querySelector(".agent-dm-term")?.textContent ?? "").trim().slice(0, 200) } : null;
      },
      null,
      2_000,
    ),
  ).catch((e: unknown) => (fail(`the row opens the DM as the agent's terminal: ${said(e)}`), null));
  const opened = await until("the page's terminal on the agent's pane", 15_000, async () => {
    const now = (await second.main("terms")) as { term: string; pane: string }[];
    return now.some((t) => t.pane === pane) ? now : null;
  }).catch(() => null);
  if (dm && opened && !dm.says.includes("Couldn't open"))
    pass(
      `${name}'s row opens the DM as its terminal: .agent-dm-term holds a terminal, and the app has ${pane} open (before the click: ${JSON.stringify(before.map((t) => t.pane))}, after: ${JSON.stringify(opened.map((t) => t.pane))})`,
    );
  else if (dm) fail(`the DM's terminal: ${dm.says || "no text"}; the app's open terminals ${JSON.stringify(opened ?? before)}`);

  await step(second, "Messages in the DM", 10_000, () => second.evaluate(clickButton, { name: "Messages", within: ".main .agent-dm" }, 2_000)).catch(() => null);
  await step(second, "the owner's message", 30_000, () => second.evaluate(say, { text: PING }, 2_000));
  const answered = await until("the agent's answer in the DM", 150_000, () =>
    second.evaluate((w: string) => ([...document.querySelectorAll(".main article.msg")].some((m) => m.textContent?.includes(w)) ? true : null), PONG, 2_000),
  ).catch((e: unknown) => (fail(`the owner's message gets the agent's answer: ${said(e)}`), null));
  const screen = await screenOf(pane);
  if (answered) pass(`the owner's message reached ${name}${screen.includes(PING) ? " (its terminal shows it)" : ""} and its answer shows in the DM`);
  console.log(
    `the agent's terminal now:\n${screen
      .trimEnd()
      .split("\n")
      .filter((l) => l.trim())
      .slice(-14)
      .join("\n")}`,
  );
  second.close();
} catch (e) {
  fail(said(e));
  if (d) console.log(`the window at the failure: ${JSON.stringify(await d.evaluate(pageNow, null, 2_000).catch((err: unknown) => said(err)))}`);
} finally {
  if (agent) await agentControl("agent-stop", agent.pane, kiwiHome).catch(() => null);
  await stop(app);
  await daemonStop(kiwiHome, 5_000).catch(() => false);
  const own = join(kiwiHome, "tmux");
  const tmux = existsSync(own) ? readdirSync(own).find((n) => /^tmux-[\d.]+[a-z]?$/.test(n)) : undefined;
  if (tmux) spawnSync(join(own, tmux), ["-S", join(own, "channels.sock"), "kill-server"], { timeout: 10_000 });
  relay.kill();
  await later(1_000);
  const left = [...pids(bundle), ...pids(root)];
  if (left.length) fail(`still running after the check: ${left.join(", ")}`);
  killAll(left);
  rmSync(root, { recursive: true, force: true });
}

for (const p of problems) console.error(`new-agent-eb: ${p}`);
process.exit(problems.length ? 1 : 0);
