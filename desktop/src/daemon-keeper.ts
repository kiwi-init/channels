export const CHECK_EVERY_MS = 30_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

export type HelloCheck = "answers" | "outdated" | "unusable" | "silent";

export type Patience = "quick" | "patient";

export interface StartFacts {
  answered: boolean;
  spawned: boolean;
  before: number | null;
  after: number | null;
}

export type StartResult = { kind: "started" } | { kind: "same" } | { kind: "failed" };

export interface KeeperDeps {
  hello: (patience: Patience) => Promise<HelloCheck>;
  holder: () => number | null;
  start: () => Promise<StartResult>;
  log: (line: string) => void;
  stopped: () => boolean;
  wait: (ms: number) => Promise<void>;
}

export const retryAfter = (failures: number): number => Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_MS);

export function startOutcome(f: StartFacts): StartResult {
  if (!f.answered) return { kind: "failed" };
  if (!f.spawned) return { kind: "same" };
  return f.after !== null && f.after === f.before ? { kind: "same" } : { kind: "started" };
}

function leftRunning(pid: number, patient: HelloCheck): string | null {
  switch (patient) {
    case "answers":
    case "silent":
      return `the daemon (pid ${pid}) is slow to answer; leaving it running`;
    case "unusable":
      return `the daemon (pid ${pid}) answers, but not in a way this app can use; starting no second one beside it`;
    case "outdated":
      return null;
    default: {
      const never: never = patient;
      throw new Error(`unknown hello check ${JSON.stringify(never)}`);
    }
  }
}

export async function keepAlive(d: KeeperDeps): Promise<void> {
  let failures = 0;
  let noted: string | null = null;
  while (!d.stopped()) {
    await d.wait(failures ? retryAfter(failures) : CHECK_EVERY_MS);
    if (d.stopped()) return;
    const hello = await d.hello("quick");
    if (hello === "answers") {
      failures = 0;
      noted = null;
      continue;
    }
    const holder = hello === "outdated" ? null : d.holder();
    const left = holder === null ? null : leftRunning(holder, hello === "silent" ? await d.hello("patient") : hello);
    if (left !== null) {
      if (left !== noted) d.log(left);
      noted = left;
      failures = 0;
      continue;
    }
    noted = null;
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
