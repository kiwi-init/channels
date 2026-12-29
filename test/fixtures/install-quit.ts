import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keepCli, stopCliWork } from "../../desktop/src/cli.ts";

const [bundle = "", quits = "cleanly"] = process.argv.slice(2);
if (quits === "at once") process.exit(0);
process.on("SIGTERM", () => {
  if (quits === "cleanly") stopCliWork();
  if (quits === "files only") rmSync(join(homedir(), ".kiwi"), { recursive: true });
  process.exit(0);
});
setInterval(() => {}, 60_000);
if (bundle) await keepCli(bundle, "1.2.3", [], undefined, process.execPath);
