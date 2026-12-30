import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { pageErrors } from "./page-errors.ts";
import { newChat, openApp, say } from "./drive-app.ts";
import { harnessDist } from "./ui-harness.ts";

export type Engine = "chromium" | "webkit";

export interface Stage {
  page: Page;
  dir: string;
  threw: string[];
  bot: (text: string, more?: string[]) => Promise<string>;
  close: () => Promise<void>;
}

export const engineOf = (argv: string[]): Engine => (argv.includes("--webkit") ? "webkit" : "chromium");

export async function openStage(channel: string, engine: Engine, seeds: number, prepare?: (page: Page) => Promise<void>): Promise<Stage> {
  const dir = mkdtempSync(join(tmpdir(), `kiwi-feed-${channel}-`));
  mkdirSync(join(dir, "relay"));
  const { relay, port } = await startLocalRelay(join(dir, "relay"), harnessDist(), { rateLimits: false });
  const base = `http://127.0.0.1:${port}/`;
  const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined })).catch((err: unknown) => {
    relay.kill();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  });
  const close = async (): Promise<void> => {
    await browser.close();
    relay.kill();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const threw: string[] = [];
    await pageErrors(page, (e) => threw.push(e));
    await prepare?.(page);
    await openApp(page, base);
    const kiwi = await newChat(page, channel, dir);
    for (let i = 0; i < seeds; i++) {
      await say(page, `seed line ${i}`);
      await page.waitForTimeout(70);
    }
    await page
      .locator(".v2-main article.msg")
      .filter({ hasText: `seed line ${seeds - 1}` })
      .first()
      .waitFor({ timeout: 30_000 });
    return { page, dir, threw, bot: (text, more = []) => kiwi(["-c", channel, "--as", "bot", "send", "--to", "#general", text, ...more]), close };
  } catch (err) {
    await close();
    throw err;
  }
}
