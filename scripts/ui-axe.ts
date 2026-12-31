import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import AXE from "axe-core/axe.min.js" with { type: "text" };
import { chromium, type Page } from "playwright-core";
import { onlyKnown } from "./known-options.ts";

const SHOTS = [
  "channel",
  "lead-off",
  "dm",
  "room",
  "thread-doc",
  "task",
  "needs-panel",
  "agent",
  "person",
  "new-channel",
  "join",
  "channel-settings",
  "channel-settings-memory",
  "channel-settings-routing",
  "channel-settings-schedules",
  "room-members",
  "invite",
  "settings",
  "settings-appearance",
  "welcome",
];
const OPENS_DIALOG = new Set([
  "needs-panel",
  "agent",
  "person",
  "new-channel",
  "join",
  "channel-settings",
  "channel-settings-memory",
  "channel-settings-routing",
  "channel-settings-schedules",
  "room-members",
  "invite",
  "settings",
  "settings-appearance",
]);
const READY_MS = Number(process.env.AXE_READY_MS ?? 15_000);

if (process.argv.includes("--help")) {
  console.log(`What axe-core (the accessibility rules screen readers and audits go by) finds in the built UI: each demo shot is
opened in Chromium and checked, and every broken rule is listed with the shots and elements that break it. Exits 1 when any
shot breaks one, or when a shot's dialog never opens or its opening animations never end.

  bun scripts/ui-axe.ts [--dist ui/dist] [--only channel,palette] [--rules aria-allowed-role,label] [--skip region] [--theme dark|light] [--json out.json]

Without --dist it builds ui/ into a temporary folder first. --rules keeps only those rule
ids; --skip checks every rule but those (CI skips the ones still open, so a new break fails the build). SMOKE_CHROMIUM=<path> runs on that Chromium instead of Playwright's own. Shots: ${SHOTS.join(", ")}.`);
  process.exit(0);
}

onlyKnown(process.argv.slice(2), ["--help", "--dist", "--only", "--rules", "--skip", "--theme", "--json"]);

const ROOT = resolve(import.meta.dir, "..");
const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const list = (name: string): string[] | undefined =>
  flag(name)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const shots = list("--only") ?? SHOTS;
const rules = list("--rules");
const skip = list("--skip") ?? [];
const theme = flag("--theme") ?? "dark";

const scratch = mkdtempSync(join(tmpdir(), "kiwi-ui-axe-"));
let dist = flag("--dist") ? resolve(flag("--dist") ?? "") : "";
if (!dist) {
  dist = join(scratch, "dist");
  const built = spawnSync("bunx", ["vite", "build", "--outDir", dist, "--emptyOutDir", "--logLevel", "warn"], { cwd: join(ROOT, "ui"), stdio: "inherit" });
  if (built.status !== 0) throw new Error("vite build failed");
}
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});

interface Broken {
  rule: string;
  help: string;
  impact: string;
  shot: string;
  targets: string[];
}

const dialogOpen = (): boolean => [...document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]:not(dialog)')].some((el) => el.checkVisibility());

const atRest = (): boolean =>
  document.getAnimations().every((a) => {
    const repeats = a.effect?.getComputedTiming().iterations !== 1;
    return repeats || (!a.pending && a.playState !== "running");
  });

async function notReady(page: Page, shot: string): Promise<string | null> {
  const within = (what: () => boolean): Promise<boolean> =>
    page.waitForFunction(what, undefined, { timeout: READY_MS }).then(
      () => true,
      () => false,
    );
  if (OPENS_DIALOG.has(shot) && !(await within(dialogOpen))) return `its dialog didn't open within ${READY_MS / 1000} s, so it wasn't checked`;
  await page.waitForTimeout(800);
  return (await within(atRest)) ? null : `its animations were still running after ${READY_MS / 1000} s, so it wasn't checked`;
}

const broken: Broken[] = [];
const unchecked: string[] = [];
const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
try {
  for (const shot of shots) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&theme=${theme}`, { waitUntil: "networkidle" });
    const why = await notReady(page, shot);
    if (why) {
      unchecked.push(`${shot}: ${why}`);
      await page.close();
      continue;
    }
    await page.addScriptTag({ content: AXE });
    const found = await page.evaluate(
      async ({ only, off }) => {
        const axe = (window as unknown as { axe: { run: (on: Document, o: object) => Promise<{ violations: { id: string; help: string; impact: string | null; nodes: { target: unknown[] }[] }[] }> } })
          .axe;
        const r = await axe.run(document, {
          resultTypes: ["violations"],
          ...(only ? { runOnly: { type: "rule", values: only } } : {}),
          rules: Object.fromEntries(off.map((id) => [id, { enabled: false }])),
        });
        return r.violations.map((v) => ({ rule: v.id, help: v.help, impact: v.impact ?? "", targets: v.nodes.map((n) => n.target.map(String).join(" ")) }));
      },
      { only: rules ?? null, off: skip },
    );
    for (const f of found) broken.push({ ...f, shot });
    await page.close();
  }
} finally {
  await browser.close();
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}

const byRule = Map.groupBy(broken, (b) => b.rule);
for (const [rule, all] of byRule) {
  console.log(`\n${rule} (${all[0]?.impact}): ${all[0]?.help}`);
  for (const b of all) console.log(`  ${b.shot}: ${b.targets.slice(0, 4).join(" | ")}${b.targets.length > 4 ? ` and ${b.targets.length - 4} more` : ""}`);
}
const out = flag("--json");
if (out) writeFileSync(out, `${JSON.stringify(broken, null, 2)}\n`);
console.log(
  broken.length
    ? `\n${byRule.size} rule${byRule.size === 1 ? "" : "s"} broken across ${new Set(broken.map((b) => b.shot)).size} of ${shots.length} shots`
    : `\nno axe rule broken in ${shots.length - unchecked.length} shots`,
);
for (const line of unchecked) console.log(line);
process.exit(broken.length || unchecked.length ? 1 : 0);
