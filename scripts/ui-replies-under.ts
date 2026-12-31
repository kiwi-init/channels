#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { agentCli, chatOpen, handLead, inviteCode, letAllIn, newChannel, openApp, ownName, say, switchTo } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";

if (process.argv.includes("--help")) {
  console.log(`Three agents answer one message, in the app. The owner asks in the chat with the orchestrator, ann; ann, bob and carl
each run kiwi reply. Only ann's answer goes out: the others are refused and told why, and the chat shows ann's answer once and
nothing of theirs. --shot writes a picture of the chat.

  bun scripts/ui-replies-under.ts [--shot=replies.png] [--dist=ui/dist-harness]

Needs bun scripts/ui-harness.ts first.`);
  process.exit(0);
}

const flag = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const DIST = harnessDist(flag("dist"));
const SHOT = flag("shot");
const AGENTS = ["ann", "bob", "carl"];
const ANSWERS = ["I can, I wrote that test", "I saw it fail on the retry path too", "CI has three more of those from this week"];

const data = mkdtempSync(join(tmpdir(), "kiwi-replies-under-"));
mkdirSync(join(data, "relay"));
const kiwi = agentCli(data);

const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

const { relay, port } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false });
const BASE = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((err: unknown) => {
  relay.kill();
  throw err;
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors: string[] = [];
  await pageErrors(page, (e) => errors.push(e));
  await openApp(page, BASE);
  await newChannel(page, "team", data);
  const code = await inviteCode(page);
  const joining = Promise.all(AGENTS.map((agent) => kiwi(["join", code, "team", "--relay", BASE, "--as", agent], 180_000)));
  await letAllIn(page, AGENTS);
  await joining;
  await kiwi(["-c", "team", "--as", "ann", "send", "--to", `@${await ownName(page)}`, "ready to lead"]);
  await handLead(page, "ann");
  await switchTo(page, "team");
  await chatOpen(page);
  const QUESTION = "who can look at the flaky upload test?";
  await say(page, QUESTION);
  const sent = await page.waitForFunction(
    (q) => {
      const row = [...document.querySelectorAll<HTMLElement>("article.msg")].find((m) => m.textContent?.includes(q));
      const at = Number(row?.dataset.seq);
      return Number.isSafeInteger(at) && at > 0 ? at : null;
    },
    QUESTION,
    { timeout: 30000 },
  );
  const seq = Number(await sent.jsonValue());
  expect(Number.isSafeInteger(seq) && seq > 0, `the owner's question is in the feed as #${seq}`);

  const replies: { agent: string; sent: boolean; out: string }[] = [];
  for (const [i, agent] of AGENTS.entries()) {
    const reply = kiwi(["-c", "team", "--as", agent, "reply", String(seq), ANSWERS[i]!]);
    replies.push(
      await reply.then(
        (out) => ({ agent, sent: true, out: out.trim() }),
        (e: unknown) => ({ agent, sent: false, out: e instanceof Error ? e.message : String(e) }),
      ),
    );
  }
  for (const r of replies) console.log(`${r.agent}: ${r.out.replace(/\n/g, " | ")}`);
  const [lead, ...others] = replies;
  expect(!!lead?.sent && /sent #\d+/.test(lead.out), "the orchestrator's answer is sent");
  expect(
    others.every((r) => !r.sent && r.out.includes("only the orchestrator and people post in the orchestrator's chat, so nothing was sent")),
    "the two others are refused, and told why",
  );

  const shows = (text: string): Promise<number> => page.locator(".v2-main article.msg, .v2-main .thread-doc section.blk", { hasText: text }).count();
  await page.locator(".v2-main article.msg", { hasText: ANSWERS[0] }).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  const counts = await Promise.all(ANSWERS.map(shows));
  expect(counts[0] === 1, `the chat and its document show the orchestrator's answer once (${counts[0]})`);
  expect(counts[1] === 0 && counts[2] === 0, `no text of the two refused is left in the chat or its document (${counts.slice(1).join(", ")})`);
  await page.waitForTimeout(800);
  if (SHOT) await page.screenshot({ path: SHOT });
  expect(errors.length === 0, `nothing threw${errors.length ? `: ${errors.slice(0, 3).join("; ")}` : ""}`);
} finally {
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n${fails.length} failed:\n${fails.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nthree agents answered one message, and the chat shows the orchestrator's answer alone");
