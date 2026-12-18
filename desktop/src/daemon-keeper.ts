export const CHECK_EVERY_MS = 30_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

export type HelloCheck = "answers" | "outdated" | "silent";

export type StartResult = { kind: "started" } | { kind: "same" } | { kind: "failed" };

export interface KeeperDeps {
  hello: () => Promise<HelloCheck>;
  holder: () => number | null;
  start: () => Promise<StartResult>;
  log: (line: string) => void;
  stopped: () => boolean;
  wait: (ms: number) => Promise<void>;
}

export const retryAfter = (failures: number): number => Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS);

export function startOutcome(answered: boolean, before: number | null, after: number | null): StartResult {
  if (!answered) return { kind: "failed" };
  if (after === null) return before === null ? { kind: "started" } : { kind: "same" };
  return after === before ? { kind: "same" } : { kind: "started" };
}

export async function keepAlive(d: KeeperDeps): Promise<void> {
  let failures = 0;
  let slow: number | null = null;
  while (!d.stopped()) {
    await d.wait(failures ? retryAfter(failures) : CHECK_EVERY_MS);
    if (d.stopped()) return;
    const hello = await d.hello();
    if (hello === "answers") {
      failures = 0;
      slow = null;
      continue;
    }
    const holder = hello === "silent" ? d.holder() : null;
    if (holder !== null) {
      if (holder !== slow) d.log(`the daemon (pid ${holder}) is slow to answer; leaving it running`);
      slow = holder;
      failures = 0;
      continue;
    }
    slow = null;
    const started = await d.start();
    switch (started.kind) {
      case "started":
        failures = 0;
        d.log("the daemon wasn't answering; started it again");
        break;
      case "same":
        failures = 0;
        break;
      case "failed":
        failures++;
        d.log(`the daemon wasn't answering and didn't start (try ${failures}); trying again in ${retryAfter(failures) / 1000}s`);
        break;
      default: {
        const never: never = started;
        throw new Error(`unknown start result ${JSON.stringify(never)}`);
      }
    }
  }
}
