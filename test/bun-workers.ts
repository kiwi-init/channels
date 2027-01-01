import { join } from "node:path";

import type { KeysWorker } from "../desktop/src/keys-controller.ts";
import type { FromWorker } from "../desktop/src/keys-shim.ts";
import type { SearchWorker } from "../desktop/src/search-host.ts";
import type { SearchReply } from "../desktop/src/search-types.ts";

export const KEYS_WORKER = join(import.meta.dir, "fixtures", "bun-keys-worker.ts");
export const SEARCH_WORKER = join(import.meta.dir, "fixtures", "bun-search-worker.ts");

export function bunKeysWorker(): KeysWorker {
  const w = new Worker(KEYS_WORKER);
  return {
    post: (m) => w.postMessage(m),
    onMessage: (fn) => w.addEventListener("message", (e: MessageEvent<FromWorker>) => fn(e.data)),
    onExit: (fn) => w.addEventListener("close", () => fn()),
    kill: () => w.terminate(),
  };
}

export function bunSearchWorker(file = SEARCH_WORKER): SearchWorker {
  const worker = new Worker(file, { name: "search", smol: true });
  return {
    postMessage: (ask) => worker.postMessage(ask),
    terminate: () => worker.terminate(),
    onReply: (fn) => worker.addEventListener("message", (e: MessageEvent<SearchReply>) => fn(e.data)),
    onExit: (fn) => {
      worker.addEventListener("error", (e) => fn(e.message));
      worker.addEventListener("close", () => fn("exited"));
    },
  };
}
