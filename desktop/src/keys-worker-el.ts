import path from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";

import { installKeysShim, type ToWorker } from "./keys-shim.ts";
import { nodeSearchWorker } from "./search-worker-node.ts";
import { chooseSearchSpawn } from "./search-spawn.ts";

const port = parentPort;
if (!port) throw new Error("the keys worker runs only inside a Worker");

installKeysShim({ post: (m) => port.postMessage(m), listen: (fn) => port.on("message", (m: ToWorker) => fn(m)) });
chooseSearchSpawn({ files: [path.join(path.dirname(fileURLToPath(import.meta.url)), "search.mjs")], spawn: nodeSearchWorker });

await import("./channels.ts");
