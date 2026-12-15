// Builds the UI as a relocatable demo site: the v2 app on sample data, served from any folder.
// Cloud sessions publish it as a private claude.ai artifact so Jonatas can click through a branch
// without anyone running `bun run dev` on a laptop. Usage:
//   bun scripts/preview-site.ts [out-dir]          (default: preview-site)
// Then publish out-dir's files (index.html plus everything under it; at most 256 per publish call).
import { $ } from "bun";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const out = resolve(process.argv[2] ?? "preview-site");
const ui = resolve(import.meta.dir, "../ui");

rmSync(out, { recursive: true, force: true });
await $`bunx vite build --outDir ${out} --emptyOutDir`.cwd(ui).env({ ...process.env, VITE_KIWI_DEMO: "1" });
rmSync(join(out, "_headers"), { force: true });

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const at = join(dir, name);
    return statSync(at).isDirectory() ? files(at) : [at];
  });

const edit = async (path: string, change: (text: string) => string) => {
  const before = await Bun.file(path).text();
  const after = change(before);
  if (after !== before) await Bun.write(path, after);
  return after !== before;
};

// The page's own addresses become relative, so it works under whatever path the host serves it at.
const ok = await edit(join(out, "index.html"), (html) =>
  html
    .replaceAll(' href="/', ' href="./')
    .replaceAll(' src="/', ' src="./')
    // A preview is always the v2 look: the shell reads data-v2 like ?v2=1.
    .replace('<html lang="en">', '<html lang="en" data-v2="1">')
    .replace(
      "<title>Channels</title>",
      '<title>Channels v2 preview</title>\n    <meta name="claude:search" content="A live, clickable preview of the Channels v2 desktop app running on sample data. Open channels, read the feed, try routing cards and settings as in the real app.">',
    )
    // The host frames the page with its own policy.
    .replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, ""),
);
if (!ok) throw new Error("index.html didn't change: the build's paths moved, so the preview would load nothing");

// Vite's preload helper joins "/assets/" and a chunk name; join it to the chunk's own address instead.
const JOIN = "function(e){return`/assets/`+e}";
let joined = 0;
for (const path of files(join(out, "assets"))) {
  if (path.endsWith(".js") && (await edit(path, (js) => js.replace(JOIN, "function(e){return new URL(e,import.meta.url).href}")))) joined++;
  if (path.endsWith(".css")) await edit(path, (css) => css.replaceAll("url(/fonts/", "url(../fonts/"));
}
if (joined !== 1) throw new Error(`expected Vite's preload helper (${JOIN}) in one chunk, found it in ${joined}`);

const all = files(out).map((path) => relative(out, path));
console.log(`${out}: ${all.length} files${all.length > 256 ? " (publish in batches of 256, index.html first)" : ""}`);
