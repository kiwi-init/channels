import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useHost } from "../desktop/src/host.ts";
import { ASK_AGAIN_URL } from "../desktop/src/keyring-wait.ts";
import { openStore, unreadableStore } from "../desktop/src/store.ts";
import { confirmFor, unreadablePage, wayOf, type Unreadable } from "../desktop/src/unreadable-store.ts";
import { wayTaker } from "../desktop/src/store-ways.ts";
import { fakeHost } from "./fake-host.ts";

useHost(fakeHost({ paths: { logs: mkdtempSync(join(tmpdir(), "kiwi-unreadable-")) } }).host);

const INDEX = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><script type="module" crossorigin src="./assets/index-abc.js"></script><link rel="modulepreload" crossorigin href="./assets/vendor-def.js"><link rel="stylesheet" crossorigin href="./assets/index-ghi.css"></head><body><div id="root"></div></body></html>`;

const CANT: Unreadable = {
  why: "the keychain item <kiwi-store-key> can't be read & nothing was changed",
  advice: "Unlock your keychain, then quit and reopen Channels.",
  file: "/Users/someone/Library/Application Support/Channels/kiwi-store.bin",
  log: "/Users/someone/Library/Logs/Channels/main.log",
};

test("a store that can't be read gets its own page: what happened, what to do, why, where the keys are, and Try again (T1772)", () => {
  const page = unreadablePage(INDEX, CANT);
  expect(page).toContain("<h1>Channels can't read your keys</h1>");
  expect(page).toContain("Your channels and keys are still on this computer.");
  expect(page).toContain("Unlock your keychain, then quit and reopen Channels.");
  expect(page).toContain(CANT.file);
  expect(page).toContain(CANT.log);
  expect(page).toContain(`<a class="again" href="${ASK_AGAIN_URL}">Try again</a>`);
});

test("the reason is shown as text, never as markup", () => {
  const page = unreadablePage(INDEX, CANT);
  expect(page).toContain("the keychain item &lt;kiwi-store-key&gt; can't be read &amp; nothing was changed");
  expect(page).not.toContain("<kiwi-store-key>");
});

test("the page takes the app's stylesheet and none of its scripts, so first-run can't start over the keys", () => {
  const page = unreadablePage(INDEX, CANT);
  expect(page).toContain(`<link rel="stylesheet" crossorigin href="./assets/index-ghi.css">`);
  expect(page).not.toContain("<script");
  expect(page).not.toContain("modulepreload");
  expect(page).not.toContain(`id="root"`);
});

test("an unreadable store names its reason, its own advice and its file; a readable one names nothing", () => {
  const vault = (read: () => ReturnType<Parameters<typeof openStore>[0]["load"]>) => ({ where: () => "/data/kiwi-store.bin", load: read, save: () => {} });
  openStore(vault(() => ({ ok: false, why: "its key is no longer in your keychain", advice: "Restore your keychain from a backup, then reopen Channels." })));
  expect(unreadableStore()).toEqual({ why: "its key is no longer in your keychain", advice: "Restore your keychain from a backup, then reopen Channels.", file: "/data/kiwi-store.bin" });
  openStore(vault(() => ({ ok: false, why: "" })));
  expect(unreadableStore()).toEqual({ why: "an error with no message", advice: "Unlock your keychain, then quit and reopen Channels.", file: "/data/kiwi-store.bin" });
  openStore(vault(() => ({ ok: true, file: null, resave: false })));
  expect(unreadableStore()).toBeNull();
});

test("a missing store's page offers each way there is, and says the keys aren't here", () => {
  const hrefs = (u: Unreadable): string[] => [...unreadablePage(INDEX, u).matchAll(/<a class="choice" href="([^"]+)"/g)].map((m) => wayOf(m[1] ?? "") ?? m[1] ?? "");
  const all = { ...CANT, ways: { previous: Date.UTC(2026, 11, 27, 14), legacy: "/old/kiwi-store.bin" } };
  expect(hrefs(all)).toEqual(["previous", "legacy", ASK_AGAIN_URL, "fresh"]);
  expect(hrefs({ ...CANT, ways: { previous: null, legacy: null } })).toEqual([ASK_AGAIN_URL, "fresh"]);
  expect(hrefs({ ...CANT, ways: { previous: null, legacy: "/old/kiwi-store.bin" } })).toEqual([ASK_AGAIN_URL, "legacy", "fresh"]);
  const page = unreadablePage(INDEX, all);
  expect(page).toContain("Your saved keys aren't here");
  expect(page).not.toContain("still on this computer");
  expect(page).toContain("Dec 27, 2026");
  expect(page).not.toContain("<script");
});

test("only a Mac's page names Time Machine as a backup", () => {
  for (const legacy of [null, "/old/kiwi-store.bin"]) {
    const page = (platform: NodeJS.Platform): string => unreadablePage(INDEX, { ...CANT, ways: { previous: null, legacy } }, platform);
    expect(page("darwin")).toContain("If you have a backup, such as Time Machine, put the file back");
    for (const other of ["linux", "win32"] as const) {
      expect(page(other)).toContain("If you have a backup, put the file back");
      expect(page(other)).not.toContain("Time Machine");
    }
  }
});

test("starting over and importing ask first; restoring your own copy doesn't", () => {
  expect(confirmFor("previous", null)).toBeNull();
  expect(confirmFor("fresh", null)?.go).toBe("Start over");
  expect(confirmFor("legacy", "/old/kiwi-store.bin")?.detail).toContain("/old/kiwi-store.bin");
  expect(wayOf("views://internal/index.html")).toBeNull();
});

test("a choice for a missing store runs once the person confirms, and never while another is open", async () => {
  const took: string[] = [];
  let answer: number = 0;
  let failed: string | null = null;
  let done = 0;
  const asked: string[] = [];
  const ways = { previous: 1, legacy: null, take: async (way: string) => (took.push(way), failed) };
  const take = wayTaker(
    () => ways,
    async (box) => (asked.push(box.message), answer),
  );
  await take("fresh", () => done++);
  expect({ took, done }).toEqual({ took: [], done: 0 });
  answer = 1;
  await Promise.all([take("fresh", () => done++), take("previous", () => done++)]);
  expect({ took, done }).toEqual({ took: ["fresh"], done: 1 });
  failed = "the disk is full";
  await take("previous", () => done++);
  expect({ took, done }).toEqual({ took: ["fresh", "previous"], done: 1 });
  expect(asked.at(-1)).toBe("Channels couldn't do that");
  await wayTaker(
    () => null,
    async () => 1,
  )("fresh", () => done++);
  expect(done).toBe(1);
});
