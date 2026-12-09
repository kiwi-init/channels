import path from "node:path";
import { parentPort } from "node:worker_threads";

import { installKeysShim, type ToWorker } from "./keys-shim.ts";
import { bunSearchWorker } from "./search-host.ts";
import { chooseSearchSpawn } from "./search-spawn.ts";

const port = parentPort;
if (!port) throw new Error("the keys worker runs only inside a Worker");

installKeysShim({ post: (m) => port.postMessage(m), listen: (fn) => port.on("message", (m: ToWorker) => fn(m)) });
chooseSearchSpawn({ files: ["search.js", "search-worker.ts"].map((f) => path.join(import.meta.dir, f)), spawn: bunSearchWorker });

await import("./channels.ts");
