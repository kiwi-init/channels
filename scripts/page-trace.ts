import type { Page } from "playwright-core";

const LINES = 20;
const TEXT = 300;
const ANSWER_MS = 3000;

export function tracePage(page: Page): () => Promise<string> {
  const from = Date.now();
  const open = new Map<unknown, string>();
  const told: string[] = [];
  const tell = (line: string) => void told.push(`${Date.now() - from} ms: ${line.slice(0, TEXT)}`);
  page.on("request", (r) => void open.set(r, `${r.url()}, asked for at ${Date.now() - from} ms`));
  page.on("requestfinished", (r) => void open.delete(r));
  page.on("requestfailed", (r) => {
    open.delete(r);
    tell(`failed: ${r.url()} ${r.failure()?.errorText ?? ""}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) tell(`${r.status()}: ${r.url()}`);
  });
  page.on("console", (m) => tell(`${m.type()}: ${m.text()}`));
  page.on("domcontentloaded", () => tell("the document was read"));
  page.on("load", () => tell("the page was loaded"));
  page.on("crash", () => tell("the page crashed"));
  return async () => {
    const at = Date.now() - from;
    const now = page
      .evaluate((most) => `${document.readyState}, ${document.visibilityState}, says: ${document.body.innerText.replace(/\s+/g, " ").slice(0, most) || "nothing"}`, TEXT)
      .catch((e: unknown) => `can't be read: ${e instanceof Error ? e.message : String(e)}`);
    const state = await Promise.race([now, new Promise<string>((done) => setTimeout(() => done(`doesn't answer within ${ANSWER_MS} ms`), ANSWER_MS))]);
    return [
      `the page at ${at} ms: ${state}`,
      open.size ? `still open: ${[...open.values()].slice(0, LINES).join("; ")}` : "no request is open",
      ...(told.length ? ["before that:", ...told.slice(-LINES).map((l) => `  ${l}`)] : ["the page said nothing"]),
    ].join("\n    ");
  };
}
