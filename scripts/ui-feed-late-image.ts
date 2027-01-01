#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { px, rests, topRow, wheelUp } from "./feed-place.ts";
import { engineOf, openStage } from "./feed-stage.ts";
import { say } from "./drive-app.ts";

if (process.argv.includes("--help")) {
  console.log(`A picture arrives after its line is on screen, and its row grows from the placeholder to the picture.
At the bottom, the feed is still at its end. Scrolled up with the picture's row just above the view, the row at the top of the view is still on its pixel.
A picture that says its size takes its place from its line's first frame, and once a picture shows it never turns back into a box: not when the message takes over from the room's doc, and not after a restart.
After a restart, the app knows the size of a picture it has read: the placeholder takes the picture's place exactly, and nothing moves when it arrives. A box too small for the words "Loading image…" shows none.

  bun scripts/ui-harness.ts && bun scripts/ui-feed-late-image.ts [--webkit]`);
  process.exit(0);
}

const ENGINE = engineOf(process.argv);
const SEEDS = 30;
const AFTER = 34;
const ABOVE = 80;

const picture = (page: Page, width: number, height: number): Promise<string> =>
  page.evaluate(
    async ([width, height]) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const g = canvas.getContext("2d");
      if (!g) throw new Error("no 2d context");
      g.fillStyle = "#0c0c0d";
      g.fillRect(0, 0, width, height);
      g.fillStyle = "#8ab4ff";
      for (let i = 0; i < 12; i++) g.fillRect(60 + i * 90, 120 + ((i * 53) % 400), 60, 180);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
      if (!blob) throw new Error("no png");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    },
    [width, height] as const,
  );

const wordsSeen = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...([...document.querySelectorAll(".v2-main .feed .msg-images")].at(-1)?.querySelectorAll(".msg-image-spot") ?? [])].map((spot) => {
      const range = document.createRange();
      range.selectNodeContents(spot);
      const words = range.getBoundingClientRect();
      const box = spot.getBoundingClientRect();
      if (words.top >= box.bottom - 2) return "none";
      return words.top >= box.top && words.bottom <= box.bottom && words.left >= box.left && words.right <= box.right ? "whole" : "cut off";
    }),
  );

const unsized = (width: number, height: number): Buffer => {
  const row = Math.ceil(width / 32) * 4;
  const head = Buffer.alloc(62);
  head.write("BM");
  head.writeUInt32LE(62 + row * height, 2);
  head.writeUInt32LE(62, 10);
  head.writeUInt32LE(40, 14);
  head.writeInt32LE(width, 18);
  head.writeInt32LE(height, 22);
  head.writeUInt16LE(1, 26);
  head.writeUInt16LE(1, 28);
  head.writeUInt32LE(0x00ffb48a, 58);
  return Buffer.concat([head, Buffer.alloc(row * height, 0x3c)]);
};

interface Frame {
  boxes: string[];
  line: boolean;
  drawn: boolean;
  waiting: boolean;
  height: number;
}

const watched = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    const frames: Frame[] = [];
    Object.assign(window, { frames });
    const look = () => {
      const feed = document.querySelector<HTMLElement>(".v2-main .feed");
      const text = sessionStorage.getItem("follow");
      const line = text && [...(feed?.querySelectorAll("article.msg") ?? [])].find((row) => row.textContent?.includes(text));
      const pictures = line ? line.querySelector(".msg-images") : null;
      if (feed && text)
        frames.push({
          line: !!line,
          boxes: [...(pictures?.children ?? [])].map((el) => {
            const box = el.getBoundingClientRect();
            return `${Math.round(box.width)}x${Math.round(box.height)}`;
          }),
          drawn: !!pictures && [...pictures.querySelectorAll<HTMLImageElement>(".msg-image img:first-child")].every((img) => img.complete && img.naturalWidth > 1),
          waiting: !!pictures?.querySelector(".msg-image-spot"),
          height: feed.scrollHeight,
        });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
};

const frames = (page: Page): Promise<Frame[]> => page.evaluate(() => (window as unknown as { frames: Frame[] }).frames);

const follow = (page: Page, text: string): Promise<void> =>
  page.evaluate((text) => {
    sessionStorage.setItem("follow", text);
    (window as unknown as { frames: Frame[] }).frames.length = 0;
  }, text);

const blinks = (seen: readonly Frame[], pictures: number): number => {
  const isWhole = (f: Frame) => f.boxes.length === pictures && f.drawn && !f.waiting;
  const first = seen.findIndex(isWhole);
  return first < 0 ? -1 : seen.slice(first).filter((f) => !isWhole(f)).length;
};

const spotAbove = (page: Page): Promise<number | null> =>
  page.evaluate(() => {
    const feed = document.querySelector<HTMLElement>(".v2-main .feed");
    const row = feed?.querySelector(".msg-image-spot")?.closest<HTMLElement>("[data-seq]");
    return feed && row ? feed.getBoundingClientRect().top - row.getBoundingClientRect().bottom : null;
  });

const boxes = (page: Page, what: string): Promise<string[]> =>
  page.evaluate(
    (what) =>
      [...([...document.querySelectorAll(".v2-main .feed .msg-images")].at(-1)?.querySelectorAll(what) ?? [])].map((el) => {
        const box = el.getBoundingClientRect();
        return `${Math.round(box.width)}x${Math.round(box.height)}`;
      }),
    what,
  );

const shown = (page: Page, pictures: number): Promise<boolean> =>
  page
    .waitForFunction(
      (pictures) => {
        const feed = document.querySelector(".v2-main .feed");
        const all = [...(feed?.querySelectorAll<HTMLImageElement>(".msg-image img") ?? [])];
        return !!feed && !feed.querySelector(".msg-image-spot") && all.length >= pictures && all.every((img) => img.complete && img.naturalWidth > 0);
      },
      pictures,
      { timeout: 30_000 },
    )
    .then(() => true)
    .catch(() => false);

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? "✓" : "✗"} ${what}`);
  if (!ok) failures.push(what);
};

interface Gate {
  holdPictures: () => void;
  letPictures: () => void;
}

type Late = "msg" | "doc";

const relay = { late: null as Late | null, kept: [] as (() => void)[], blobs: Promise.resolve(), letBlobs: () => {} };

const holdBlobs = (): void => {
  relay.blobs = new Promise<void>((go) => {
    relay.letBlobs = go;
  });
};

const letFrames = (): void => {
  relay.late = null;
  for (const send of relay.kept.splice(0)) send();
};

const gated = async (page: Page): Promise<void> => {
  await watched(page);
  await page.route("**/blobs/**", async (route) => {
    if (route.request().method() === "GET") await relay.blobs;
    await route.continue();
  });
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (relay.late && String(m).startsWith(`{"t":"${relay.late}"`)) relay.kept.push(() => ws.send(m));
      else ws.send(m);
    });
  });
  await page.addInitScript(() => {
    const read = Blob.prototype.arrayBuffer;
    let go: () => void = () => {};
    let open: Promise<void> = sessionStorage.getItem("hold-pictures")
      ? new Promise<void>((let_) => {
          go = let_;
        })
      : Promise.resolve();
    const gate: Gate = {
      holdPictures: () => {
        open = new Promise<void>((let_) => {
          go = let_;
        });
      },
      letPictures: () => go(),
    };
    Object.assign(window, gate);
    Blob.prototype.arrayBuffer = function (this: Blob) {
      return this.type.startsWith("image/") ? open.then(() => read.call(this)) : read.call(this);
    };
  });
};

const hold = (page: Page): Promise<void> => {
  holdBlobs();
  return page.evaluate(() => (window as unknown as Gate).holdPictures());
};
const arrive = (page: Page): Promise<void> => {
  relay.letBlobs();
  return page.evaluate(() => (window as unknown as Gate).letPictures());
};

const stage = await openStage("late", ENGINE, SEEDS, gated);
try {
  const { page } = stage;
  const late = join(stage.dir, "late.png");
  writeFileSync(late, unsized(1200, 750));
  const shot = join(stage.dir, "shot.png");
  writeFileSync(shot, Buffer.from(await picture(page, 1200, 750), "base64"));
  const spot = page.locator(".v2-main .feed .msg-image-spot");
  const opened = await rests(page, (p) => p.pill === "");

  await hold(page);
  await stage.bot("the first shot", ["--image", late]);
  await spot.first().waitFor({ timeout: 30_000 });
  const bottom = await rests(page, () => true, 10_000);
  check(
    Math.abs(bottom.under - opened.under) <= 2 && (await spot.count()) === 1,
    `at the bottom: a line with a picture arrives and the view follows it while the picture is still on its way (the last line is ${px(bottom.under - opened.under)} from where the bottom line sat)`,
  );
  await arrive(page);
  const first = await shown(page, 1);
  const grown = await rests(page, () => true, 10_000);
  check(first && grown.height - bottom.height > 20, `at the bottom: the picture arrives and its row grows (${px(grown.height - bottom.height)} taller)`);
  check(
    Math.abs(grown.under - opened.under) <= 2 && grown.pill === "",
    `at the bottom: a late picture leaves the last line at the bottom of the view (${px(grown.under - opened.under)} from where it was)`,
  );

  await page.keyboard.press("Shift");
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const feed = document.querySelector<HTMLElement>(".v2-main .feed");
        const row = feed?.querySelector<HTMLElement>(".msg-image")?.closest<HTMLElement>("[data-seq]");
        if (!feed || !row) throw new Error("no picture row");
        const was = row.getBoundingClientRect().height;
        requestAnimationFrame(() => {
          row.style.height = `${was - 120}px`;
          setTimeout(() => {
            row.style.height = `${was - 120 + 34}px`;
            setTimeout(done, 120);
          });
        });
      }),
  );
  const kept = await rests(page, () => true, 10_000);
  check(
    Math.abs(kept.under - grown.under) <= 2 && kept.pill === "",
    `at the bottom: a row that collapses to its placeholder while a line lands in the same breath keeps the view at the bottom (the last line is ${px(kept.under - grown.under)} from where the bottom line sat)`,
  );

  await hold(page);
  await stage.bot("the second shot", ["--image", late]);
  await spot.first().waitFor({ timeout: 30_000 });
  for (let i = 0; i < AFTER; i++) {
    await say(page, `later line ${i}`);
    await page.waitForTimeout(70);
  }
  await page
    .locator(".v2-main article.msg")
    .filter({ hasText: `later line ${AFTER - 1}` })
    .first()
    .waitFor({ timeout: 30_000 });
  const burst = await rests(page, () => true, 10_000);
  check(
    Math.abs(burst.under - grown.under) <= 2 && burst.pill === "",
    `at the bottom: ${AFTER} lines later the view still follows the newest line (the last line is ${px(burst.under - grown.under)} from where the bottom line sat, pill "${burst.pill}")`,
  );
  const far = await spotAbove(page);
  if (far === null) throw new Error("the second picture's placeholder is gone before it was let through");
  await wheelUp(page, Math.max(0, far - ABOVE));
  const up = await rests(page, () => true, 10_000);
  const read = await topRow(page, null);
  const above = await spotAbove(page);
  check(
    above !== null && above > 0 && above < 400 && up.under > 100 && read.seq > 0,
    `scrolled up: the picture's row ends ${above === null ? "nowhere" : px(above)} above the view with the picture still on its way, and row ${read.seq} is at the top (the last line ends ${px(up.under)} under the view)`,
  );
  await arrive(page);
  const second = await shown(page, 2);
  const after = await rests(page, () => true, 10_000);
  const now = await topRow(page, read.seq);
  check(second && after.height - up.height > 20, `scrolled up: the picture arrives above the view and its row grows (${px(after.height - up.height)} taller)`);
  check(Math.abs(now.top - read.top) <= 2, `scrolled up: a late picture above the view leaves the row at the top on its pixel (row ${read.seq} was ${px(read.top)} from the top, now ${px(now.top)})`);

  const tall = join(stage.dir, "tall.png");
  writeFileSync(tall, Buffer.from(await picture(page, 600, 900), "base64"));
  const tiny = join(stage.dir, "tiny.png");
  writeFileSync(tiny, Buffer.from(await picture(page, 48, 32), "base64"));
  await page.evaluate(() => {
    const feed = document.querySelector<HTMLElement>(".v2-main .feed");
    feed?.scrollTo({ top: feed.scrollHeight });
  });
  await page.waitForTimeout(300);
  await stage.bot("three shots", ["--image", shot, "--image", tall, "--image", tiny]);
  await page.waitForFunction(() => [...document.querySelectorAll(".v2-main .feed .msg-images")].at(-1)?.querySelectorAll(".msg-image").length === 3, undefined, { timeout: 30_000 });
  await page.waitForTimeout(700);
  await page.evaluate(() => sessionStorage.setItem("hold-pictures", "1"));
  holdBlobs();
  await page.reload();
  await page.waitForFunction(() => [...document.querySelectorAll(".v2-main .feed .msg-images")].at(-1)?.querySelectorAll(".msg-image-spot").length === 3, undefined, { timeout: 30_000 });
  const kept3 = await rests(page, () => true, 10_000);
  const free = await boxes(page, ".msg-image-spot");
  const words = await wordsSeen(page);
  check(words.join() === "whole,whole,none", `while pictures load, the words stand whole in a box that holds them and stay out of a tiny one (${words.join(", ")})`);
  await arrive(page);
  await page.waitForFunction(() => [...document.querySelectorAll(".v2-main .feed .msg-images")].at(-1)?.querySelectorAll(".msg-image").length === 3, undefined, { timeout: 30_000 });
  const full3 = await rests(page, () => true, 10_000);
  const taken = await boxes(page, ".msg-image");
  check(free.length === 3 && free.join() === taken.join(), `after a restart: pictures seen before keep their place free (${free.join(", ")}) and take exactly that (${taken.join(", ")})`);
  check(Math.abs(full3.height - kept3.height) <= 1, `after a restart: nothing moves when they arrive (${px(full3.height - kept3.height)} taller)`);

  await page.evaluate(() => sessionStorage.removeItem("hold-pictures"));
  await follow(page, "a shot that says its size");
  holdBlobs();
  relay.late = "msg";
  await stage.bot("a shot that says its size", ["--image", shot, "--image", tall]);
  const last = page.locator(".v2-main .feed article.msg", { hasText: "a shot that says its size" });
  await last.locator(".msg-image-spot").nth(1).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(300);
  relay.letBlobs();
  await last.locator(".msg-image").nth(1).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(300);
  const over = relay.kept.length;
  letFrames();
  await page.waitForTimeout(1200);
  const all = await frames(page);
  const came = all.slice(all.findIndex((f) => f.line));
  const end = came.at(-1)!;
  const moved = came.filter((f) => f.boxes.join() !== end.boxes.join() || Math.abs(f.height - end.height) > 1);
  check(
    !!came[0]?.waiting && moved.length === 0,
    `a picture that says its size has its place (${end.boxes.join(", ")}) from its line's first frame (${moved.length} of ${came.length} frames were different)`,
  );
  check(over > 0 && blinks(came, 2) === 0, `once it shows it stays while the message takes over from the room's doc (${blinks(came, 2)} of ${came.length} frames without it)`);

  await page.locator(".v2-main .composer input[type=file]").setInputFiles(shot);
  await page.locator(".v2-main .composer .compose-file, .v2-main .composer img").first().waitFor({ timeout: 10_000 });
  await say(page, "my own shot");
  await page.waitForTimeout(3000);
  await follow(page, "my own shot");
  relay.late = "doc";
  await page.reload();
  await page.locator(".v2-main .feed article.msg", { hasText: "my own shot" }).locator(".msg-image").waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  const docs = relay.kept.length;
  letFrames();
  await page.waitForTimeout(1500);
  const mine = await frames(page);
  check(
    docs > 0 && blinks(mine, 1) === 0,
    `after a restart: a picture of your own, once it shows, stays when the room's doc arrives later (${docs} updates, ${blinks(mine, 1)} of ${mine.length} frames without it)`,
  );

  await page.setViewportSize({ width: 420, height: 860 });
  for (const { says, width, height, fits } of [
    { says: "an endless shot", width: 100, height: 20_000, fits: (w: number, h: number) => w === 24 && h === 1_600 },
    { says: "a shot like a thread", width: 1, height: 20_000, fits: (w: number, h: number) => w === 24 && h === 1_600 },
    { says: "a shot like a line", width: 20_000, height: 1, fits: (w: number, h: number) => w > 240 && w <= 360 && h >= 16 && h <= 24 },
  ]) {
    const file = join(stage.dir, `${width}.png`);
    writeFileSync(file, Buffer.from(await picture(page, width, height), "base64"));
    await follow(page, says);
    holdBlobs();
    relay.late = "msg";
    await stage.bot(says, ["--image", file]);
    const line = page.locator(".v2-main .feed article.msg", { hasText: says });
    await line.locator(".msg-image-spot").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(300);
    relay.letBlobs();
    await line.locator(".msg-image").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(300);
    letFrames();
    await page.waitForTimeout(800);
    const seen = await frames(page);
    const boxes = [...new Set(seen.slice(seen.findIndex((f) => f.line)).map((f) => f.boxes.join()))];
    const [w = 0, h = 0] = (boxes[0] ?? "").split("x").map(Number);
    check(
      boxes.length === 1 && fits(w, h),
      `in a narrow window a picture of ${width} × ${height} takes at most 1,600 px, before and after it is read, and is thick enough to see (${boxes.join(", ")})`,
    );
  }
  for (const e of stage.threw) check(false, `the page threw: ${e}`);
} finally {
  await stage.close();
}
if (failures.length) {
  console.error(`\na late picture moved the conversation, in ${ENGINE}: ${failures.join("; ")}`);
  process.exit(1);
}
console.log(`\na late picture leaves the conversation where it was, in ${ENGINE}`);
