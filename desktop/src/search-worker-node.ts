import { Worker as NodeWorker } from "node:worker_threads";

import type { SearchWorker } from "./search-host.ts";
import type { SearchReply } from "./search-types.ts";

const SEARCH_HEAP_MB = 64;

export function nodeSearchWorker(file: string): SearchWorker {
  const worker = new NodeWorker(file, { name: "search", resourceLimits: { maxOldGenerationSizeMb: SEARCH_HEAP_MB } });
  return {
    postMessage: (ask) => worker.postMessage(ask),
    terminate: () => void worker.terminate(),
    onReply: (fn) => void worker.on("message", (reply: SearchReply) => fn(reply)),
    onExit: (fn) => {
      worker.on("error", (e: Error) => fn(e.message));
      worker.on("exit", () => fn("exited"));
    },
  };
}
