#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { chromium, type Page } from "playwright-core";
import { AgentSession, oneLook, runAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { daemonSock } from "../src/daemon/protocol.ts";
import { stopDaemon } from "../src/daemon/rpc.ts";
import { startLocalRelay } from "./local-relay.ts";
import { newChannel, newChat, openApp, say, sideRow, switchTo } from "./drive-app.ts";
import { harnessDist } from "./ui-harness.ts";
import { pageErrors } from "./page-errors.ts";
import { ownHome } from "../test/kiwi-home.ts";

if (process.argv.includes("--help")) {
  console.log(`A channel's needs-you badge in the sidebar moves while you sit in another channel. Three channels; an agent in alpha.
With gamma open, the agent asks Jonatas in alpha: alpha's row shows 1 need you. Into alpha and back to gamma, it still shows
exactly 1, and only alpha and gamma open sockets (beta keeps its follower). The agent closes the ask: the badge goes. --shot PATH saves the sidebar as it is once the ask has arrived.

  bun scripts/ui-harness.ts && bun scripts/ui-rail-needs.ts [--dist=ui/dist-harness] [--shot side.png]`);
  process.exit(0);
}

const DIST = harnessDist(process.argv.find((a) => a.startsWith("--dist="))?.slice(7));
const shotAt = process.argv.indexOf("--shot");
const SHOT = shotAt > 0 ? process.argv[shotAt + 1] : undefined;
const WAIT_MS = 10000;
const data = mkdtempSync(join(tmpdir(), "kiwi-rail-needs-"));
const home = join(data, "cli", "home");
mkdirSync(join(data, "relay"));
Object.assign(process.env, ownHome({ KIWI_HOME: home }));

const failures: string[] = [];
const check = (what: string, why: string | null): void => {
  if (why) failures.push(`${what}: ${why}`);
  console.log(`${why ? "✗" : "✓"} ${what}${why ? `: ${why}` : ""}`);
};

const rowLabel = (page: Page, title: string): Promise<string | null> => sideRow(page, title).getAttribute("aria-label");

async function until(page: Page, title: string, want: (label: string) => boolean): Promise<{ ms: number | null; label: string | null }> {
  const t0 = Date.now();
  let label: string | null = null;
  while (Date.now() - t0 < WAIT_MS) {
    label = await rowLabel(page, title);
    if (label !== null && want(label)) return { ms: Date.now() - t0, label };
    await page.waitForTimeout(100);
  }
  return { ms: null, label };
}

const { relay, port } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false });
const BASE = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((err: unknown) => {
  relay.kill();
  throw err;
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await pageErrors(page, (e) => console.log(`page error: ${e}`));
  await openApp(page, BASE);
  await newChat(page, "alpha", data, "asker");
  const asker = await AgentSession.open("alpha", loadConfig().channels["alpha"]!, "asker");
  await say(page, "Pick the button colour, please");
  await newChannel(page, "beta", data);
  await newChannel(page, "gamma", data);

  const head = await runAgent(oneLook(Effect.map(asker.state(), ({ state }) => Math.max(...state.askHeads.keys()))));
  if (!Number.isFinite(head)) throw new Error("no message of Jonatas's in alpha for the ask to hold");
  const ask = await runAgent(
    oneLook(Effect.map(asker.escalate("Which colour for the button, blue or green?", undefined, undefined, { choices: ["A: blue", "B: green"], holds: [head] }), (sent) => sent.seq)),
  );
  const arrived = await until(page, "alpha", (l) => l.includes("1 need you"));
  check("an ask in alpha shows 1 need you on alpha's row while gamma is open", arrived.ms === null ? `after ${WAIT_MS / 1000} s the row reads "${arrived.label}"` : null);
  if (SHOT) await page.locator('nav[aria-label="Channels"]').screenshot({ path: SHOT });

  const opened: string[] = [];
  page.on("websocket", (ws) => void opened.push(ws.url()));
  await switchTo(page, "alpha");
  await switchTo(page, "gamma");
  const back = await until(page, "alpha", (l) => l.includes("1 need you"));
  await page.waitForTimeout(2000);
  const rooms = new Set(opened.map((u) => /\/rooms\/([^/]+)\/ws/.exec(u)?.[1] ?? u));
  check("into alpha and back to gamma, only those two channels open sockets: beta keeps its follower", rooms.size > 2 ? `${rooms.size} rooms reconnected: ${opened.join(", ")}` : null);
  check("into alpha and back to gamma, alpha's row still shows exactly 1 need you", back.ms === null ? `after ${WAIT_MS / 1000} s the row reads "${back.label}"` : null);

  await runAgent(asker.closeAsk(ask, "settled elsewhere"));
  const cleared = await until(page, "alpha", (l) => !l.includes("need you"));
  check("the agent closes the ask and alpha's badge goes while gamma is open", cleared.ms === null ? `after ${WAIT_MS / 1000} s the row reads "${cleared.label}"` : null);
} finally {
  await browser.close();
  await stopDaemon(daemonSock(home));
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\n${failures.length} failed:\n${failures.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
