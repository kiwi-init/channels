import type { AgentProcess, Spawner } from "./session.ts";

const STDERR_KEEP = 4_000;

export class Inbox<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const next = this.waiting.shift();
    if (next) next({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const next of this.waiting.splice(0)) next({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiting.push(resolve));
      },
    };
  }
}

export async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let held = "";
  for await (const chunk of stream) {
    held += decoder.decode(chunk, { stream: true });
    let at = held.indexOf("\n");
    while (at >= 0) {
      const line = held.slice(0, at).trim();
      held = held.slice(at + 1);
      if (line) yield line;
      at = held.indexOf("\n");
    }
  }
  const rest = (held + decoder.decode()).trim();
  if (rest) yield rest;
}

/**
 * Windows names in the environment are case-blind, but a merged object can hold both the inherited
 * "Path" and the "PATH" set for the agent: the child then got the old one, without the kiwi shim, and
 * its `kiwi` wasn't found. The name set last wins, as it does elsewhere.
 */
export function oneCase(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  if (platform !== "win32") return env;
  const byName = new Map<string, [string, string | undefined]>();
  for (const [k, v] of Object.entries(env)) {
    byName.delete(k.toUpperCase());
    byName.set(k.toUpperCase(), [k, v]);
  }
  return Object.fromEntries(byName.values());
}

export const bunSpawner: Spawner = (argv, cwd, env) => {
  const child = Bun.spawn(argv, { cwd, env: oneCase(env), stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  let tail = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEEP);
  })();
  const proc: AgentProcess = {
    write: (line) => {
      void child.stdin.write(line + "\n");
      void child.stdin.flush();
    },
    closeInput: () => void child.stdin.end(),
    lines: linesOf(child.stdout),
    exited: child.exited,
    stderrTail: () => tail.trim(),
    kill: (signal) => child.kill(signal),
  };
  return proc;
};
