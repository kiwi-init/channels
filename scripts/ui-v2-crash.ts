import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Breaks one part of the v2 look at a time on the demo (no relay), by serving the built code with a throw in place of one
of its class names, and checks that the rest of the app still works and that the broken part can be left.

  bun scripts/ui-v2-crash.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium
                             --shots <folder>       also write a picture of each broken part`);
  process.exit(0);
}

const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
const shots = flag("--shots");
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
const mod = process.platform === "darwin" ? "Meta" : "Control";
const shows = (l: Locator, timeout = 3000) =>
  l
    .first()
    .waitFor({ timeout })
    .then(
      () => true,
      () => false,
    );

interface Part {
  name: string;
  className: string;
  shot: string;
  show: (page: Page) => Promise<void>;
  leaves: (page: Page) => Promise<void>;
}

const escape = (page: Page) => page.keyboard.press("Escape");
const sheet = (name: string, className: string, shot: string, show: Part["show"] = async () => {}): Part => ({ name, className, shot, show, leaves: escape });

const parts: Part[] = [
  sheet("Settings", "v2-sheet-title", "settings"),
  sheet("the channel's settings", "v2-sheet-side", "channel-settings"),
  sheet("the new channel sheet", "v2-new-foot", "channel", (page) => page.getByRole("button", { name: "New channel" }).first().click()),
  sheet("the palette", "v2-palette-search", "channel", (page) => page.keyboard.press(`${mod}+k`)),
  {
    name: "the sidebar",
    className: "v2-side-acts",
    shot: "channel",
    show: async () => {},
    leaves: (page) => page.locator(".v2-side").getByRole("button", { name: "Hide sidebar" }).click(),
  },
  {
    name: "the top bar",
    className: "v2-bar-tools",
    shot: "channel",
    show: async () => {},
    leaves: async () => {},
  },
];

async function check({ name, className, shot, show, leaves }: Part): Promise<void> {
  let broken = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      if (!path.endsWith(".js")) return new Response(file);
      const code = (await file.text()).replace(new RegExp(`([\`"'])${className}\\1`, "g"), () => {
        broken++;
        return `(()=>{throw Error("broken on purpose")})()`;
      });
      return new Response(code, { headers: { "content-type": "text/javascript" } });
    },
  });
  const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, colorScheme: "dark" });
  page.setDefaultTimeout(5000);
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
    await page.locator(".v2, .crash.is-whole").first().waitFor({ timeout: 15000 });
    if (await page.locator(".crash.is-whole").isVisible()) return expect(false, `${name} breaks without taking the app with it`);
    await show(page);
    const said = page.getByRole("alert").filter({ hasText: "This view hit a problem" });
    expect((await shows(said)) && broken > 0, `${name} breaks and says so in its place`);
    if (shots) await page.waitForTimeout(400);
    if (shots) await page.screenshot({ path: join(shots, `crash-${className}.png`) });
    const text = page.locator(".composer textarea").first();
    await leaves(page);
    if (className !== "v2-bar-tools")
      expect(
        await said.waitFor({ state: "detached" }).then(
          () => true,
          () => false,
        ),
        `${name} can be left`,
      );
    await text.fill("still here");
    expect((await text.inputValue()) === "still here", `the conversation works while ${name} is broken`);
  } catch (err) {
    fails.push(`${name}: ${String(err)}`);
  } finally {
    await page.close();
    server.stop(true);
  }
}

try {
  await Promise.all(parts.map(check));
} finally {
  await browser.close();
}

if (fails.length) {
  console.error(`\nv2 crash check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 crash check passed");
