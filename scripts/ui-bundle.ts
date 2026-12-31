import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { firstLoad } from "./first-load.ts";

const BUDGET_BYTES = 775_000;
const CHECKS_WORDS = "its event is malformed";
const FILE_LIMIT_BYTES = 20 * 1024 * 1024;

const dist = resolve(import.meta.dir, "../ui/dist");
const measured = (() => {
  try {
    return firstLoad(dist);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
})();
const { total, files: sizes } = measured;
for (const s of sizes) console.log(`${String(s.bytes).padStart(9)}  ${s.path}`);
console.log(`first-load JS: ${total} bytes in ${sizes.length} files (budget ${BUDGET_BYTES})`);
const everyFile = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(join(dir, e.name)) : [join(dir, e.name)]));
const withChecks = everyFile(dist)
  .filter((path) => path.endsWith(".js") && readFileSync(path, "utf8").includes(CHECKS_WORDS))
  .map((path) => relative(dist, path).replaceAll("\\", "/"));
const inStart = withChecks.filter((path) => sizes.some((s) => s.path === path));
if (inStart.length) {
  console.error(
    `${inStart.join(", ")} carries packages/core/src/protocol-checks.ts into the app's first load, about 20 KB. Something loaded at the start imports it, often for one small helper: move that helper to protocol.ts, or load its user later. git grep protocol-checks shows the imports.`,
  );
  process.exit(1);
}
if (!withChecks.length) {
  console.error(`no file in ui/dist holds the words "${CHECKS_WORDS}", so this can't tell whether protocol-checks.ts is in the first load. Give CHECKS_WORDS a text that file still has.`);
  process.exit(1);
}
if (total > BUDGET_BYTES) {
  console.error(
    `the app's first-load JS is ${total} bytes, over its ${BUDGET_BYTES}-byte budget. Load the new code lazily (React.lazy, as ui/src/chat/message.tsx does for markdown), or take as much off the first load as you add; the budget doesn't go up for a feature. bun scripts/bundle-why.ts shows where it comes from.`,
  );
  process.exit(1);
}

const shipped = everyFile(dist).map((path) => ({ path: relative(dist, path), bytes: statSync(path).size }));
const big = shipped.filter((f) => f.bytes > FILE_LIMIT_BYTES);
const all = shipped.reduce((sum, f) => sum + f.bytes, 0);
console.log(`ui/dist: ${(all / 1e6).toFixed(1)} MB in ${shipped.length} files`);
if (big.length) {
  console.error(
    big
      .map(
        (f) =>
          `ui/dist ships ${f.path} at ${(f.bytes / 1e6).toFixed(1)} MB, over ${FILE_LIMIT_BYTES / 1024 / 1024} MiB: it would weigh on every desktop download and near Cloudflare's 25 MiB limit per file.`,
      )
      .join("\n"),
  );
  process.exit(1);
}
