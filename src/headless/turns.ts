import { Inbox } from "./process.ts";
import type { AgentEvent, AgentProcess } from "./session.ts";

const STOP_GRACE_MS = 5_000;

export class Turns {
  readonly events = new Inbox<AgentEvent>();
  private queue: string[] = [];
  private busy = false;
  private ready = false;

  constructor(private readonly run: (text: string) => Promise<void>) {}

  start(): void {
    this.ready = true;
    this.pump();
  }

  send(text: string): void {
    this.queue.push(text);
    this.pump();
  }

  ended(event: Extract<AgentEvent, { type: "turn-end" }>): void {
    this.events.push(event);
    this.busy = false;
    this.pump();
  }

  private pump(): void {
    if (!this.ready || this.busy) return;
    const text = this.queue.shift();
    if (text === undefined) return;
    this.busy = true;
    this.run(text).catch((err: unknown) => this.ended({ type: "turn-end", ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
}

export async function stopProcess(proc: AgentProcess): Promise<number | null> {
  proc.closeInput();
  proc.kill("SIGTERM");
  const timer = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS);
  try {
    return await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

export function closeOnExit(proc: AgentProcess, events: Inbox<AgentEvent>, reading: Promise<void>): void {
  void (async () => {
    await reading;
    const code = await proc.exited;
    const error = code ? proc.stderrTail() : "";
    events.push(error ? { type: "exit", code, error } : { type: "exit", code });
    events.close();
  })();
}
