#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { chatOpen, newChat, openApp, say } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";

const DIST = harnessDist(process.argv.find((a) => a.startsWith("--dist="))?.slice(7));
const ENGINE = process.argv.includes("--webkit") ? "webkit" : "chromium";
const OFFLINE = "written while the relay was away";
const AGAIN = "written in a second outage";
const IN_DOC = "a line only the document has";
const UNSURE = "stored, but every answer was lost";

const data = mkdtempSync(join(tmpdir(), "kiwi-send-once-"));
mkdirSync(join(data, "relay"));
const first = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false });
const port = first.port;
let relay = first.relay;
const SAVED_BY_MS = 4_000;
const OPENS_WITHOUT_RELAY_BY_MS = 6_000;
const BASE = `http://127.0.0.1:${port}/`;
const browser = await (
  ENGINE === "webkit" ? webkit.launch() : chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined, args: ["--disable-features=LocalNetworkAccessChecks"] })
).catch((err: unknown) => {
  relay.kill();
  throw err;
});

const failures: string[] = [];
const said: string[] = [];
const check = (what: string, why: string | null): void => {
  if (why) failures.push(`${what}: ${why}`);
  if (why)
    console.log(
      `  the page's last lines at ${new Date().toISOString().slice(11, 19)}:\n${said
        .slice(-40)
        .map((l) => `    ${l}`)
        .join("\n")}`,
    );
  console.log(`${why ? "✗" : "✓"} ${what}${why ? `: ${why}` : ""}`);
};

const rows = (page: Page, text: string) => page.locator(".v2-main article.msg", { hasText: text });
const failed = (page: Page, text: string) => rows(page, text).locator(".msg-failed");

async function settled(page: Page, text: string, ms: number): Promise<{ rows: number; failed: number }> {
  const end = Date.now() + ms;
  let last = { rows: -1, failed: -1 };
  let since = Date.now();
  while (Date.now() < end) {
    const now = { rows: await rows(page, text).count(), failed: await failed(page, text).count() };
    if (now.rows !== last.rows || now.failed !== last.failed) since = Date.now();
    last = now;
    if (now.rows === 1 && now.failed === 0 && Date.now() - since > 3000) return now;
    await page.waitForTimeout(250);
  }
  return last;
}

async function onlyInDocument(page: Page, text: string): Promise<void> {
  await page.evaluate((line) => {
    interface Words {
      length: number;
      toArray?: () => Words[];
      delete: (at: number, count: number) => void;
      insert: (at: number, text: string) => void;
    }
    interface Block {
      clone: () => Block;
      setAttribute: (name: string, value: string) => void;
      toArray: () => Words[];
    }
    interface Fiber {
      memoizedProps: { shared?: { doc?: { getXmlFragment: (name: string) => { length: number; toArray: () => Block[]; insert: (at: number, blocks: Block[]) => void } } } } | null;
      return: Fiber | null;
    }
    const host = document.querySelector(".v2-main .thread-doc") as unknown as Record<string, Fiber | undefined> | null;
    const key = Object.keys(host ?? {}).find((k) => k.startsWith("__reactFiber$"));
    let fiber = host && key ? host[key] : null;
    while (fiber && !fiber.memoizedProps?.shared?.doc) fiber = fiber.return;
    const lines = fiber?.memoizedProps?.shared?.doc?.getXmlFragment("thread");
    const like = lines?.toArray()[0];
    if (!lines || !like) throw new Error("the chat's document has no line to write another one like it");
    const block = like.clone();
    block.setAttribute("id", "only-in-the-document");
    lines.insert(lines.length, [block]);
    let words = block.toArray()[0];
    while (words?.toArray) words = words.toArray()[0];
    if (!words) throw new Error("the line has no text to replace");
    words.delete(0, words.length);
    words.insert(0, line);
  }, text);
}

interface Lost {
  acks: unknown[];
  answers: unknown[];
}

function frameOf(m: string | Buffer): { t?: unknown; id?: unknown; cid?: unknown; seq?: unknown } {
  try {
    return JSON.parse(m.toString());
  } catch {
    // Not one of the app's JSON frames: nothing to read in it.
    return {};
  }
}

function sentOnce({ acks, answers }: Lost): string | null {
  const seqs = new Set([...acks, ...answers]);
  const [seq] = seqs;
  return acks.length && answers.length && seqs.size === 1 && Number.isSafeInteger(seq) && Number(seq) > 0
    ? null
    : `the socket's answers said ${acks.join(", ") || "nothing"}, the posts' said ${answers.join(", ") || "nothing"}`;
}

function fromDisk(path: string): string | null {
  const file = join(DIST, normalize(path === "/" || !path.includes(".") ? "index.html" : path));
  return file.startsWith(DIST) && existsSync(file) && statSync(file).isFile() ? file : null;
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let down = false;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const file = down && req.method() === "GET" && !url.pathname.startsWith("/v1/") ? fromDisk(decodeURIComponent(url.pathname)) : null;
    if (file) return route.fulfill({ path: file });
    return route.continue();
  });
  let lost = false;
  const sends = new Map<unknown, Lost>();
  const lostBySend = (cid: unknown): Lost => {
    const known = sends.get(cid) ?? { acks: [], answers: [] };
    sends.set(cid, known);
    return known;
  };
  await context.route(
    (url) => url.pathname.endsWith("/messages"),
    async (route) => {
      const req = route.request();
      const cid = req.method() === "POST" ? frameOf(req.postData() ?? "").cid : undefined;
      if (cid === undefined || down || (!lost && !sends.has(cid))) return route.fallback();
      const response = await route.fetch();
      lostBySend(cid).answers.push(frameOf(await response.body()).seq);
      return lost ? route.abort("connectionreset") : route.fulfill({ response });
    },
  );
  await context.routeWebSocket(/\/ws\?/, (ws) => {
    const server = ws.connectToServer();
    const cids = new Map<unknown, unknown>();
    ws.onMessage((m) => {
      const f = frameOf(m);
      if (f.t === "send" && (lost || sends.has(f.cid))) cids.set(f.id, f.cid);
      server.send(m);
    });
    server.onMessage((m) => {
      const f = frameOf(m);
      if (f.t === "ack" && cids.has(f.id)) lostBySend(cids.get(f.id)).acks.push(f.seq);
      if (!lost || f.t !== "ack") ws.send(m);
    });
  });
  const page = await context.newPage();
  const threw: string[] = [];
  await pageErrors(page, (e) => threw.push(e));
  page.on("console", (m) => void said.push(`${new Date().toISOString().slice(11, 19)} [${m.type()}] ${m.text().slice(0, 220)}`));
  page.on("requestfailed", (r) => void said.push(`${new Date().toISOString().slice(11, 19)} [request failed] ${r.method()} ${new URL(r.url()).pathname} ${r.failure()?.errorText ?? ""}`));
  await openApp(page, BASE);
  await newChat(page, "send-once", data);
  await say(page, "sent while all was well");
  await rows(page, "sent while all was well").first().waitFor({ timeout: 30000 });

  await settled(page, "sent while all was well", 30_000);
  lost = true;
  await say(page, UNSURE);
  const lostBy = Date.now() + 120_000;
  const typed = () => [...sends].filter(([cid]) => /^[0-9a-f]{32}$/.test(String(cid))).map(([, l]) => l);
  const allLost = () => typed().some((l) => l.acks.length >= 1 && l.answers.length >= 3);
  while (!allLost() && Date.now() < lostBy) await page.waitForTimeout(250);
  const counts = typed().map((l) => `${l.acks.length} from the socket and ${l.answers.length} to posts`);
  check("the relay stored a message whose every answer was lost", allLost() ? null : `lost answers in 120 s: ${counts.join("; ") || "none"}`);
  await page.waitForTimeout(5000);
  lost = false;
  const unsure = await settled(page, UNSURE, 60_000);
  check("it shows once with no Couldn't send, and is not sent again", unsure.rows === 1 && unsure.failed === 0 ? null : `${unsure.rows} rows, ${unsure.failed} failed`);
  const left = await page.locator(".v2-main .composer textarea").first().inputValue();
  check("nothing came back into the composer", left === "" ? null : `it holds "${left}"`);

  await onlyInDocument(page, IN_DOC);
  await rows(page, IN_DOC).first().waitFor({ timeout: 10_000 });
  await page.waitForTimeout(SAVED_BY_MS);
  down = true;
  relay.kill();
  await new Promise((done) => relay.once("exit", done));
  await say(page, OFFLINE);
  await failed(page, OFFLINE).first().waitFor({ timeout: 90_000 });
  check("with the relay away the message says Couldn't send", (await rows(page, OFFLINE).count()) === 1 ? null : `${await rows(page, OFFLINE).count()} rows`);

  await page.reload();
  await chatOpen(page);
  const kept = await failed(page, OFFLINE)
    .first()
    .waitFor({ timeout: 30_000 })
    .then(
      () => true,
      () => false,
    );
  check("after a reload with the relay still away the failed message is still there", kept ? null : "it was gone");
  for (const time of ["", " a second time"]) {
    if (time) {
      await page.reload();
      await chatOpen(page);
      await rows(page, "sent while all was well").first().waitFor({ timeout: 30_000 });
    }
    await page.waitForTimeout(OPENS_WITHOUT_RELAY_BY_MS);
    const saved = await rows(page, IN_DOC).count();
    check(`a line only the document has stays after the reload${time}`, saved === 1 ? null : `${saved} rows`);
    await page.waitForTimeout(SAVED_BY_MS);
  }

  ({ relay } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false, port }));
  down = false;
  const backAt = Date.now();
  const back = await settled(page, OFFLINE, 180_000);
  console.log(`  ${Math.round((Date.now() - backAt) / 1000)} s after the relay came back`);
  check("when the relay is back the message sends itself, once", back.rows === 1 && back.failed === 0 ? null : `${back.rows} rows, ${back.failed} failed`);
  const line = await settled(page, IN_DOC, 30_000);
  check("and the document's own line shows once", line.rows === 1 ? null : `${line.rows} rows`);

  down = true;
  relay.kill();
  await new Promise((done) => relay.once("exit", done));
  await say(page, AGAIN);
  await failed(page, AGAIN).first().waitFor({ timeout: 90_000 });
  ({ relay } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false, port }));
  down = false;
  const openAt = Date.now();
  const open = await settled(page, AGAIN, 180_000);
  console.log(`  ${Math.round((Date.now() - openAt) / 1000)} s after the relay came back`);
  check("with the app left open through a second outage, that message sends itself too, once", open.rows === 1 && open.failed === 0 ? null : `${open.rows} rows, ${open.failed} failed`);

  await page.reload();
  await chatOpen(page);
  await rows(page, "sent while all was well").first().waitFor({ timeout: 30000 });
  for (const text of ["sent while all was well", UNSURE, OFFLINE, AGAIN]) {
    const after = await settled(page, text, 15_000);
    check(`the relay holds "${text}" once`, after.rows === 1 && after.failed === 0 ? null : `${after.rows} rows, ${after.failed} failed`);
  }
  const [unsureSend, ...others] = typed();
  check("the socket and every retry got the same message number", unsureSend && !others.length ? sentOnce(unsureSend) : `${typed().length} typed messages lost an answer`);
  check("the page never threw", threw.length ? threw.join("; ") : null);
} finally {
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nsend once: ok");
