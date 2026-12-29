import { keepCli, stopCliWork } from "../../desktop/src/cli.ts";

const [bundle = "", quits = "cleanly"] = process.argv.slice(2);
process.on("SIGTERM", () => {
  if (quits === "cleanly") stopCliWork();
  process.exit(0);
});
setInterval(() => {}, 60_000);
if (bundle) await keepCli(bundle, "1.2.3", [], undefined, process.execPath);
