import type { KeysWorker } from "./keys-controller.ts";
import type { FromWorker } from "./keys-shim.ts";

export function bunWorker(file: string): KeysWorker {
  const w = new Worker(file);
  return {
    post: (m) => w.postMessage(m),
    onMessage: (fn) => w.addEventListener("message", (e: MessageEvent<FromWorker>) => fn(e.data)),
    onExit: (fn) => w.addEventListener("close", () => fn()),
    kill: () => w.terminate(),
  };
}
