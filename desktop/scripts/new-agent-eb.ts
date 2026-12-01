import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const realRoot = realpathSync(root);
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
sid=$( (uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid) | tr "[:upper:]" "[:lower:]")
export CLAUDECODE=1 CLAUDE_PID=$$ CLAUDE_CODE_SESSION_ID=$sid
mkdir -p "$HOME/.claude/projects/stand-in"
printf '%s\\n' '{"type":"assistant","message":{"model":"claude-opus-5-5","content":[]}}' > "$HOME/.claude/projects/stand-in/$CLAUDE_CODE_SESSION_ID.jsonl"
line=$(printf '%s\\n' "$prompt" | sed -n "s/.*' kiwi join /join /p" | head -n 1)
if [ -z "$line" ]; then echo "no kiwi join line in the first prompt"; while :; do sleep 5; done; fi
"$k" $line > "$HOME/join.log" 2>&1
cat "$HOME/join.log"
echo "stand-in agent: joined, listening"
i=0
while [ "$i" -lt 30 ]; do
  got=$("$k" listen --once --timeout 1m 2>&1)
  printf '%s\\n' "$got"
  case "$got" in
    *"${PING}"*)
      n=$(printf '%s\\n' "$got" | grep -o '#[0-9][0-9]*' | head -n 1 | tr -d '#')
      if [ -n "$n" ]; then "$k" reply "$n" "${PONG}"; i=30; fi ;;
  esac
  i=$((i + 1))
done
echo "stand-in agent: done listening"
while :; do sleep 5; done
`;

mkdirSync(bin, { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(bin, "claude"), STAND_IN);
chmodSync(join(bin, "claude"), 0o755);
for (const profile of [".zprofile", ".bash_profile", ".profile"]) writeFileSync(join(home, profile), `export PATH="${bin}:$PATH"\n`);

const daemonLines = (): string[] =>
  spawnSync("ps", ["-Ao", "pid=,command="], { encoding: "utf8" })
    .stdout.split("\n")
    .map((l) => l.trim())
    .filter((l) => / daemon$/.test(l));
const daemonPids = (): number[] =>
  daemonLines()
    .filter((l) => l.includes(bundle) || l.includes(root) || l.includes(realRoot))
    .map((l) => Number(l.split(/\s+/)[0]));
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

const ownTmuxBin = (): string | null => {
  const own = join(kiwiHome, "tmux");
  const tmux = existsSync(own) ? readdirSync(own).find((n) => /^tmux-[\d.]+[a-z]?$/.test(n)) : undefined;
  return tmux ? join(own, tmux) : null;
};

const panePid = (pane: string): number | null => {
  const tmux = ownTmuxBin();
  if (!tmux) return null;
  const r = spawnSync(tmux, ["-S", join(kiwiHome, "tmux", "channels.sock"), "display-message", "-p", "-t", pane, "#{pane_pid}"], { encoding: "utf8", timeout: 5_000 });
  const pid = Number(r.stdout.trim());
  return r.status === 0 && pid > 0 ? pid : null;
};

const rowsDiffer = (a: string, b: string): number => {
  const x = a.split("\n");
  const y = b.split("\n");
  let n = 0;
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? "").trimEnd() !== (y[i] ?? "").trimEnd()) n++;
  return n;
};

const clickRow = (who: string): boolean => {
  const row = [...document.querySelectorAll<HTMLButtonElement>('section[aria-label="Agents"] .side-member')].find((r) => r.querySelector(".side-name")?.textContent?.trim() === who);
  row?.click();
  return !!row;
};

const dmTerm = (): { term: true; says: string } | null => {
  const box = document.querySelector(".main .agent-dm");
  if (!box) return null;
  const term = box.querySelector(".agent-dm-term .term");
  return term ? { term: true, says: (box.querySelector(".agent-dm-term")?.textContent ?? "").trim().slice(0, 200) } : null;
};

async function screenOf(pane: string): Promise<string> {
  const opened = await termOpen(pane, 100, 30, () => undefined, kiwiHome);
  if (!opened.ok) return `(the daemon didn't open ${pane}: ${opened.detail})`;
  termClose(opened.term);
  return termText(opened.frame);
}

const resources = process.platform === "darwin" ? join(bundle, "Contents", "Resources") : join(bundle, "Resources");
if (!existsSync(join(resources, "tmux"))) {
  console.error(`new-agent-eb: this build carries no tmux (${join(resources, "tmux")}): the own-tools step didn't build dist/tmux, so no agent can start`);
  process.exit(1);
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
  await firstChannel(d, 1);
  await until("the kiwi daemon the app starts", 60_000, () => daemonHello(kiwiHome, 1_000));
  await later(2_000);
  d.close();
  await stop(app);
  await daemonStop(kiwiHome, 5_000);

  app = start(2);
  const t0 = Date.now();
  const held = await until("the daemon of the second start", 20_000, () => {
    const found = daemonPids();
    return Promise.resolve(found.length ? found : null);
  }).catch(() => {
    console.log(
      `no daemon of the app's to hold (processes ending in " daemon": ${JSON.stringify(daemonLines().map((l) => l.slice(0, 160)))}), so this run doesn't cover a page that starts before its daemon`,
    );
    return [] as number[];
  });
  for (const p of held) process.kill(p, "SIGSTOP");
  console.log(`second start: held its daemon (pid ${held.join(", ")}) with SIGSTOP at ${Date.now() - t0} ms, so the page starts before its daemon answers`);
  const second = await attach(join(root, "driver-2.sock"));
  d = second;
  await until("the page after the second start", 60_000, () => second.evaluate(() => (document.querySelector("#root")?.childElementCount ? true : null), null, 2_000));
  await until("the channel after the second start", 30_000, () => second.evaluate(() => (document.querySelector(".chan") ? true : null), null, 2_000));
  console.log(`the channel showed at ${Date.now() - t0} ms; the daemon answers: ${(await daemonHello(kiwiHome, 500).catch(() => null)) ? "yes" : "no"}`);
  await later(3_000);
  await step(second, "Add an agent", 20_000, () => second.evaluate(clickButton, { name: "Add an agent", within: 'section[aria-label="Agents"]' }, 2_000));
  await later(1_500);
  const meanwhile = await second.evaluate(
    () => ({
      options: [...document.querySelectorAll("dialog[open] .modal-form select option")].map((o) => (o.textContent ?? "").trim()),
      note: (document.querySelector("dialog[open] .modal-form .add-note")?.textContent ?? "").trim(),
    }),
    null,
    2_000,
  );
  console.log(`New agent while the daemon is held: ${JSON.stringify(meanwhile)}`);
  for (const p of held) process.kill(p, "SIGCONT");
  const resumed = Date.now();
  await until("the daemon answering again", 30_000, () => daemonHello(kiwiHome, 1_000));
  console.log(`let the daemon go at ${resumed - t0} ms; it answered ${Date.now() - resumed} ms later`);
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
  if (harnesses) pass(`New agent lists ${harnesses.join(", ")} ${Date.now() - resumed} ms after its daemon was let go, in a dialog opened while the daemon didn't answer`);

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
    if (existsSync(join(home, "join.log"))) console.log(`the stand-in's kiwi join said:\n${readFileSync(join(home, "join.log"), "utf8").trimEnd()}`);
    if (a)
      console.log(
        `the agent's terminal:\n${(await screenOf(a.pane))
          .trimEnd()
          .split("\n")
          .filter((l) => l.trim())
          .slice(-25)
          .join("\n")}`,
      );
    return a;
  });
  if (!agent) throw new Error(`the daemon lists no agent named ${name}`);
  if (agent.seat) pass(`the daemon's agents list ${name} on ${agent.pane} in ${agent.dir}, seated as ${agent.seat.as}`);
  const pane = agent.pane;

  await step(second, `${name}'s row under Agents`, 90_000, () => second.evaluate(clickRow, name, 2_000));
  const before = (await second.main("terms")) as { term: string; pane: string }[];
  const dm = await until("the agent's DM showing its terminal", 20_000, () => second.evaluate(dmTerm, null, 2_000)).catch(
    (e: unknown) => (fail(`the row opens the DM as the agent's terminal: ${said(e)}`), null),
  );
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

  await step(second, "the DM's terminal again", 10_000, () =>
    second.evaluate(
      () => {
        document.querySelector<HTMLButtonElement>(".main .agent-dm .agent-dm-seg button")?.click();
        return !!document.querySelector(".main .agent-dm .agent-dm-term .term");
      },
      null,
      2_000,
    ),
  ).catch(() => fail("the DM's terminal tab didn't show the terminal again before the quit"));
  await until("the stand-in done listening", 30_000, async () => ((await screenOf(pane)).includes("stand-in agent: done listening") ? true : null)).catch(() => null);
  await later(1_500);
  const kept = { pid: panePid(pane), screen: await screenOf(pane), daemons: daemonPids() };
  second.close();
  d = null;
  await stop(app);
  const pidAfterQuit = panePid(pane);
  console.log(`quit the app: ${name}'s pane ${pane} pid ${kept.pid} → ${pidAfterQuit ?? "gone"}; the app's daemon ${kept.daemons.join(", ") || "none"} → ${daemonPids().join(", ") || "stopped"}`);
  app = start(3);
  const third = await attach(join(root, "driver-3.sock"));
  d = third;
  await until("the page after reopening", 60_000, () => third.evaluate(() => (document.querySelector("#root")?.childElementCount ? true : null), null, 2_000));
  await until("the channel after reopening", 30_000, () => third.evaluate(() => (document.querySelector(".chan") ? true : null), null, 2_000));
  await step(third, `${name}'s row after reopening`, 60_000, () => third.evaluate(clickRow, name, 2_000));
  const dmAgain = await until("the agent's DM showing its terminal after reopening", 20_000, () => third.evaluate(dmTerm, null, 2_000)).catch(() => null);
  const openAgain = await until("the reopened app's terminal on the agent's pane", 15_000, async () => {
    const now = (await third.main("terms")) as { term: string; pane: string }[];
    return now.some((t) => t.pane === pane) ? now : null;
  }).catch(() => null);
  await later(1_000);
  const pidNow = panePid(pane);
  const screenAgain = await screenOf(pane);
  const differ = rowsDiffer(kept.screen, screenAgain);
  if (kept.pid && pidAfterQuit === kept.pid && pidNow === kept.pid && dmAgain && openAgain && !dmAgain.says.includes("Couldn't open") && differ === 0)
    pass(
      `quit and reopen: ${name} kept running (pane ${pane} pid ${kept.pid}, ${pidAfterQuit} after the quit, ${pidNow} after reopening), its row opens its terminal again, and the screen is the same (rows that differ: 0 of ${screenAgain.split("\n").length})`,
    );
  else {
    fail(`quit and reopen: pid ${kept.pid} → ${pidAfterQuit} → ${pidNow}; the DM's terminal ${JSON.stringify(dmAgain)}; open terminals ${JSON.stringify(openAgain)}; rows that differ ${differ}`);
    if (differ) console.log(`the screen before the quit:\n${kept.screen}\nafter reopening:\n${screenAgain}`);
  }
  third.close();
} catch (e) {
  fail(said(e));
  if (d) console.log(`the window at the failure: ${JSON.stringify(await d.evaluate(pageNow, null, 2_000).catch((err: unknown) => said(err)))}`);
} finally {
  if (agent) await agentControl("agent-stop", agent.pane, kiwiHome).catch(() => null);
  await stop(app);
  await daemonStop(kiwiHome, 5_000).catch(() => false);
  const tmux = ownTmuxBin();
  if (tmux) spawnSync(tmux, ["-S", join(kiwiHome, "tmux", "channels.sock"), "kill-server"], { timeout: 10_000 });
  relay.kill();
  await later(1_000);
  const left = [...new Set([...pids(`${bundle}/`), ...pids(root), ...pids(realRoot)])].filter((p) => p !== process.pid && p !== process.ppid);
  if (left.length) fail(`still running after the check: ${left.join(", ")}`);
  killAll(left);
  rmSync(root, { recursive: true, force: true });
}

for (const p of problems) console.error(`new-agent-eb: ${p}`);
process.exit(problems.length ? 1 : 0);
