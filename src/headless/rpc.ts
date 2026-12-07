import type { AgentProcess } from "./session.ts";

type Json = Record<string, unknown>;

export interface RpcPeer {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
}

export interface RpcHandlers {
  notification(method: string, params: Json): void;
  request(method: string, params: Json): Promise<unknown>;
}

const isRecord = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export class RpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

export function rpcOver(proc: AgentProcess, handlers: RpcHandlers, opts: { jsonrpc?: boolean } = {}): RpcPeer & { done: Promise<void> } {
  let next = 1;
  const waiting = new Map<number, { method: string; ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const envelope = (o: Json): string => JSON.stringify(opts.jsonrpc ? { jsonrpc: "2.0", ...o } : o);
  const done = (async () => {
    for await (const line of proc.lines) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        // Outside the protocol (a banner or a log line): nothing to route.
        continue;
      }
      if (!isRecord(row)) continue;
      const params = isRecord(row.params) ? row.params : {};
      if (typeof row.method === "string" && row.id !== undefined) {
        const id = row.id;
        void handlers.request(row.method, params).then(
          (result) => proc.write(envelope({ id, result: result ?? {} })),
          (err: unknown) => proc.write(envelope({ id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })),
        );
      } else if (typeof row.method === "string") handlers.notification(row.method, params);
      else if (typeof row.id === "number") {
        const w = waiting.get(row.id);
        if (!w) continue;
        waiting.delete(row.id);
        if (isRecord(row.error)) w.fail(new RpcError(w.method, typeof row.error.message === "string" ? row.error.message : "failed"));
        else w.ok(row.result);
      }
    }
    for (const w of waiting.values()) w.fail(new RpcError(w.method, "the agent exited"));
    waiting.clear();
  })();
  return {
    done,
    request: (method, params) =>
      new Promise((ok, fail) => {
        const id = next++;
        waiting.set(id, { method, ok, fail });
        proc.write(envelope({ id, method, params }));
      }),
    notify: (method, params) => proc.write(envelope(params === undefined ? { method } : { method, params })),
  };
}

export const record = (v: unknown): Json => (isRecord(v) ? v : {});

export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
