import path from "node:path";
import { fileURLToPath } from "node:url";

import { installKeysShim, type ToWorker } from "./keys-shim.ts";
import { chooseSearchSpawn, unpacked } from "./search-spawn.ts";
import { nodeSearchWorker } from "./search-worker-node.ts";

const port = process.parentPort;
if (!port) throw new Error("the keys worker runs only inside Electron's utility process");

installKeysShim({ post: (m) => port.postMessage(m), listen: (fn) => port.on("message", (e) => fn(e.data as ToWorker)) });
const search = path.join(path.dirname(fileURLToPath(import.meta.url)), "search.mjs");
chooseSearchSpawn({ files: [unpacked(search), search], spawn: nodeSearchWorker });

await import("./channels.ts");
