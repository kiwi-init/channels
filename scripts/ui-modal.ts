import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit, type Locator } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
const gone = async (what: Locator): Promise<boolean> => {
  await what
    .first()
    .waitFor({ state: "detached", timeout: 5000 })
    .catch(() => {});
  return (await what.count()) === 0;
};
const soon = (what: Locator): Promise<boolean> =>
  what
    .first()
    .waitFor({ timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
const focusedSoon = async (field: Locator): Promise<boolean> => {
  const el = await field.elementHandle();
  await field
    .page()
    .waitForFunction((want) => want === document.activeElement, el, { timeout: 5000 })
    .catch(() => {});
  return field.evaluate((want) => want === document.activeElement);
};

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  const panel = page.locator(".v2-rail .panel");
  const sheets = page.locator("dialog.modal[open], .v2-sheet, .v2-new");
  const modal = page.locator("dialog.modal[open]");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=general&v2=1`);
  await page.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("dialog", { name: "Channel settings" }).waitFor();
  expect((await panel.count()) === 0, "channel settings open over the page, not in the side panel");
  await page.keyboard.press("Escape");
  expect(await gone(sheets), "Esc closes them");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=person&v2=1`);
  const profile = page.getByRole("dialog", { name: "Profile of maya" });
  await profile.waitFor();
  expect((await panel.count()) === 0, "a profile opens in a modal, not the side panel");
  const box = await profile.boundingBox();
  if (!box) throw new Error("the profile modal has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(8, 400, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect((await modal.count()) === 1, "a press inside it that ends outside, like a text selection, keeps it open");
  await page.mouse.click(8, 400);
  expect(await gone(modal), "a click outside closes it");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=general&v2=1`);
  await page.getByRole("button", { name: "Invite people", exact: true }).first().click();
  await page.getByRole("dialog", { name: "Invite people" }).waitFor();
  const place = await page.locator(".v2-bar-lead").innerText();
  await page.keyboard.press("ControlOrMeta+BracketLeft");
  expect(await gone(modal), "Back closes it");
  expect(place.includes("kiwi") && (await page.locator(".v2-bar-lead").innerText()) === place, "and stays where it was");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=agent-yours-trusted&v2=1`);
  const pip = page.getByRole("dialog", { name: "Profile of Pip" });
  await pip.waitFor();
  expect((await pip.locator(".person-handle code").textContent()) === "pip", "an agent with a nickname shows its handle in its profile (#1745)");
  expect((await pip.getByRole("button", { name: "Copy handle", exact: true }).count()) === 1, "with a button that copies it");
  await page.goto(`http://127.0.0.1:${server.port}/?shot=agent&v2=1`);
  await page.getByRole("dialog", { name: "Profile of atlas" }).waitFor();
  expect((await page.locator(".person-handle").count()) === 0, "an agent without one shows no Handle row, since the header is its handle");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=add-agent&v2=1`);
  const add = page.getByRole("dialog", { name: "Add an agent" });
  await add.waitFor();
  const focused = await page.evaluate(() => !!document.activeElement?.closest("dialog.modal"));
  expect(focused, "focus starts inside the modal");
  for (let i = 0; i < 12; i++) await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("dialog.modal")), "and Tab keeps it there");
  await page.mouse.click(8, 400);
  await page.waitForTimeout(200);
  expect((await modal.count()) === 1, "a click outside Add an agent keeps it open (#1764)");
  await add.getByRole("button", { name: "Close", exact: true }).click();
  expect(await gone(modal), "its X closes it");
  await page.goto(`http://127.0.0.1:${server.port}/?shot=add-agent&v2=1`);
  await add.waitFor();
  await page.keyboard.press("Escape");
  expect(await gone(modal), "and so does Esc");

  for (const personality of [null, "Lead"]) {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=add-agent&v2=1`);
    await add.waitFor();
    const command = add.locator(".invite-box code");
    await command.locator(".invite-part").first().waitFor();
    if (personality) {
      await add.getByRole("combobox", { name: "Personality" }).selectOption({ label: personality });
      await page.waitForFunction(() => {
        const token = /--invite ([A-Za-z0-9_-]+)/.exec(document.querySelector("dialog.modal[open] .invite-box code")?.textContent ?? "")?.[1];
        return !!token && !!JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/"))).persona;
      });
    }
    const height = () => add.evaluate((el) => (el as HTMLElement).offsetHeight);
    const settled = new Set([await height()]);
    await page.evaluate(() => {
      const open = document.querySelector<HTMLElement>("dialog.modal[open]");
      if (!open) throw new Error("no open modal");
      const seen = document.documentElement.dataset;
      seen.blank = "0";
      seen.heights = "";
      new MutationObserver(() => {
        if (open.querySelector(".invite-box code")?.textContent === "…") seen.blank = String(Number(seen.blank) + 1);
        seen.heights += `${open.offsetHeight} `;
      }).observe(open, { childList: true, subtree: true, characterData: true });
    });
    await add.getByRole("textbox", { name: "Name" }).press("ControlOrMeta+a");
    const typed = "scout-7";
    for (let i = 1; i <= typed.length; i++) {
      await page.keyboard.type(typed.charAt(i - 1));
      await command.getByText(`--nick ${typed.slice(0, i)}`, { exact: true }).waitFor();
      settled.add(await height());
    }
    const seen = await page.evaluate(() => ({
      blank: Number(document.documentElement.dataset.blank),
      heights: (document.documentElement.dataset.heights ?? "").trim().split(" ").filter(Boolean).map(Number),
    }));
    const odd = [...new Set(seen.heights.filter((h) => !settled.has(h)))];
    const how = personality ? `with the ${personality} personality` : "with no personality";
    expect(seen.heights.length > 0, `typing a name in Add an agent ${how} makes a new command for each letter`);
    expect(seen.blank === 0, `and the Command box never goes blank between letters (T21)${seen.blank ? `: blank ${seen.blank} times` : ""}`);
    expect(odd.length === 0, `and the modal is only ever the size of a command it showed${odd.length ? `: ${odd.join(", ")}px seen, settled sizes ${[...settled].join(", ")}px` : ""}`);
  }

  for (const [shot, name, label] of [
    ["new-channel", "New channel", "Name"],
    ["join", "Join a channel", "Invite link or code"],
  ] as const) {
    const dialog = page.getByRole("dialog", { name });
    const field = dialog.getByRole("textbox", { name: new RegExp(`^${label}`) });
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
    await dialog.waitFor();
    expect(await focusedSoon(field), `${name} opens with "${label}" focused`);
    await page.keyboard.type("x");
    await page.mouse.click(8, 400);
    await page.waitForTimeout(200);
    expect((await dialog.count()) === 1 && (await field.inputValue()) === "x", `a click outside ${name} keeps it open with what was typed`);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    expect((await dialog.count()) === 0, `its X closes ${name}`);
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
    await dialog.waitFor();
    await page.mouse.click(8, 400);
    expect(await gone(dialog), `a click outside ${name} closes it while nothing is typed`);
  }

  await page.goto(`http://127.0.0.1:${server.port}/?shot=specs&v2=1`);
  const main = page.locator(".v2-main");
  await main.getByRole("button", { name: "New spec" }).click();
  const spec = page.getByRole("form", { name: "New spec" });
  const words = spec.getByRole("textbox").first();
  await words.waitFor();
  await page.keyboard.type("Posts from the keyboard");
  await page.keyboard.press("Enter");
  await page.keyboard.type("on two lines");
  await page.waitForFunction((el) => el instanceof HTMLTextAreaElement && el.value.endsWith("lines"), await words.elementHandle(), { timeout: 5000 }).catch(() => {});
  expect((await words.inputValue()) === "Posts from the keyboard\non two lines", "New spec opens with its field focused, and Enter is a new line");
  await page.keyboard.press("ControlOrMeta+Enter");
  await main
    .getByText("Draft, not marked ready yet")
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  expect(
    (await spec.count()) === 0 && (await main.innerText()).startsWith("Posts from the keyboard") && (await main.innerText()).includes("Draft, not marked ready yet"),
    "Cmd/Ctrl+Enter posts it and opens it",
  );

  const settings = page.getByRole("dialog", { name: "Channel settings" });
  const roomsRow = settings.getByRole("button", { name: /^Rooms/ });
  const room = (name: string) => settings.getByRole("listitem").filter({ hasText: name });
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel-settings&v2=1`);
  await roomsRow.click();
  await settings.getByText("launch-plan", { exact: true }).waitFor();
  expect(
    (await settings
      .getByRole("listitem")
      .getByRole("button", { name: /^Open #/ })
      .count()) === 4,
    "the settings' Rooms section lists the rooms",
  );
  expect((await room("launch-plan").getByText("you, maya, atlas", { exact: true }).count()) === 1, "a members-only room shows who's in on one line");
  await settings.getByRole("button", { name: "Unmute #releases", exact: true }).click();
  await settings.getByRole("button", { name: "Mute #releases", exact: true }).click();
  expect(await soon(settings.getByRole("button", { name: "Unmute #releases", exact: true })), "a room is unmuted and muted there");

  await room("design").getByRole("button", { name: "Rename #design", exact: true }).click();
  const roomName = settings.getByRole("textbox", { name: "Name of #design" });
  expect(await focusedSoon(roomName), "Rename opens with its field focused");
  await roomName.fill("general");
  expect(await settings.getByRole("button", { name: "Save", exact: true }).isDisabled(), "a name another room has can't be saved");
  await roomName.fill("ux");
  await roomName.press("Escape");
  expect((await gone(roomName)) && (await settings.count()) === 1, "Esc closes the field and not the settings");
  expect(await soon(room("design").getByText("Not saved", { exact: true })), "and the room says its new name is not saved");
  await settings.getByRole("button", { name: "Memory", exact: true }).click();
  await roomsRow.click();
  expect((await roomName.inputValue()) === "ux", "which is still there after another section");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  expect(await soon(settings.getByRole("button", { name: "Open #ux", exact: true })), "and Save renames the room");

  await room("launch-plan").getByRole("button", { name: "Change who's in #launch-plan", exact: true }).click();
  expect(await focusedSoon(settings.getByRole("checkbox").first()), "changing who's in starts at the first name");
  expect(await soon(settings.getByText("Whoever you add reads the room's history.", { exact: true })), "changing who's in says that whoever is added reads the history");
  await settings.getByRole("checkbox", { name: /^lena/ }).check();
  await settings.getByRole("checkbox", { name: /^maya/ }).uncheck();
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  expect(await soon(room("launch-plan").getByText("you, atlas, lena", { exact: true })), "and Save changes who's in");

  await settings.getByRole("button", { name: "New room", exact: true }).click();
  const newName = settings.getByRole("textbox", { name: "Room name" });
  expect(await focusedSoon(newName), "New room opens with its field focused");
  await newName.fill("Plan B");
  await settings.getByRole("button", { name: "Members only", exact: true }).click();
  expect(await settings.getByRole("button", { name: "Create members-only room", exact: true }).isDisabled(), "a members-only room needs somebody picked");
  await settings.getByRole("checkbox", { name: /^maya/ }).check();
  await page.mouse.click(8, 400);
  await page.waitForTimeout(200);
  expect((await newName.count()) === 1 && (await newName.inputValue()) === "Plan B", "a click outside keeps what was typed");
  await settings.getByRole("button", { name: "Back (Esc)", exact: true }).click();
  expect(await gone(settings), "the X closes the settings");
  await page.getByRole("button", { name: "Channel settings", exact: true }).click();
  await roomsRow.click();
  expect((await newName.inputValue()) === "Plan B" && (await settings.getByRole("checkbox", { name: /^maya/ }).isChecked()), "and it is still there after closing the settings");
  await settings.getByRole("button", { name: "Create members-only room for 2", exact: true }).click();
  expect((await gone(settings)) && (await soon(page.getByText("This is the start of #plan-b."))), "making the room opens it");
  await page.getByRole("button", { name: "Channel settings", exact: true }).click();
  await roomsRow.click();
  expect(await soon(room("plan-b").getByText("you, maya", { exact: true })), "and lists it with who's in");
  await settings.getByRole("button", { name: "New room", exact: true }).click();
  expect((await newName.inputValue()) === "", "New room is empty again");
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await gone(newName), "New room has a Cancel");
  await settings.getByRole("button", { name: "Open #releases", exact: true }).click();
  expect((await gone(settings)) && (await soon(page.locator(".v2-bar-lead").getByText("# releases"))), "a room opens from the list");
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
