import { chromium } from "playwright";
import { join } from "node:path";
import { readFileSync } from "node:fs";
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const dist = "/home/user/channels/ui/dist";
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const p = decodeURIComponent(new URL(req.url).pathname); const f = Bun.file(join(dist, p === "/" || !p.includes(".") ? "index.html" : p)); return (await f.exists()) ? new Response(f) : new Response("nf", { status: 404 }); } });
const b = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium" });
const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(`http://127.0.0.1:${server.port}/?shot=lead-off&theme=dark&v2=1`, { waitUntil: "networkidle" });
await page.waitForTimeout(800);
await page.addScriptTag({ content: AXE });
for (const label of [process.argv.slice(2)].flat()) {
  const r = await page.evaluate(async (label) => {
    const el = document.querySelector(".msg-quote")!; el.setAttribute("aria-label", label);
    const res = await (window as any).axe.run(el, { runOnly: { type: "rule", values: ["label-content-name-mismatch"] } });
    return res.violations.length ? "FAIL" : res.passes.length ? "pass" : "n/a";
  }, label);
  console.log(r, "|", label);
}
await b.close(); server.stop(true);
