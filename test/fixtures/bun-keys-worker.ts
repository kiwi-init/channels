import { parentPort } from "node:worker_threads";

import { installKeysShim, type ToWorker } from "../../desktop/src/keys-shim.ts";
import { chooseSearchSpawn } from "../../desktop/src/search-spawn.ts";
import { bunSearchWorker, SEARCH_WORKER } from "../bun-workers.ts";

const port = parentPort;
if (!port) throw new Error("the keys worker runs only inside a Worker");

installKeysShim({ post: (m) => port.postMessage(m), listen: (fn) => port.on("message", (m: ToWorker) => fn(m)) });
chooseSearchSpawn({ files: [SEARCH_WORKER], spawn: bunSearchWorker });

await import("../../desktop/src/channels.ts");
