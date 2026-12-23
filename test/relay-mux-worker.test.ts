import { afterAll, expect, mock, spyOn, test } from "bun:test";

mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));

class Side {
  peer!: Side;
  heard: string[] = [];
  listeners = new Map<string, (e: { data: string }) => void>();
  accept(): void {}
  addEventListener(type: string, listener: (e: { data: string }) => void): void {
    this.listeners.set(type, listener);
  }
  send(data: string): void {
    this.peer.heard.push(data);
  }
}

const pairs: Side[][] = [];
class Pair {
  0 = new Side();
  1 = new Side();
  constructor() {
    this[0].peer = this[1];
    this[1].peer = this[0];
    pairs.push([this[0], this[1]]);
  }
}

const RealResponse = globalThis.Response;
class UpgradableResponse extends RealResponse {
  constructor(body?: string | null, init?: ResponseInit) {
    super(body, init?.status === 101 ? { ...init, status: 200 } : init);
  }
}
Object.assign(globalThis, { WebSocketRequestResponsePair: class {}, WebSocketPair: Pair, Response: UpgradableResponse });
afterAll(() => Object.assign(globalThis, { Response: RealResponse }));

async function relayWorker() {
  const path = "../src/relay/worker.ts";
  return ((await import(path)) as { default: { fetch(req: Request, env: unknown): Promise<Response> } }).default;
}

test("on Cloudflare a room still opening when the client closes it is cancelled, not asked for again", async () => {
  const worker = await relayWorker();
  const asked: Request[] = [];
  const env = {
    CHANNELS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (req: Request) => {
          asked.push(req);
          return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { retryable: true }))));
        },
      }),
    },
  };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await worker.fetch(new Request("https://relay.test/v1/mux", { headers: { upgrade: "websocket" } }), env);
    const [client, server] = pairs[0]!;
    const say = (frame: object) => server!.listeners.get("message")!({ data: JSON.stringify(frame) });
    say({ t: "open", ch: 1, room: "a".repeat(32), query: "since=0", auth: "FINGERPRINT" });
    for (let i = 0; i < 100 && !asked.length; i++) await Bun.sleep(10);
    expect(asked.length).toBe(1);
    expect(asked[0]!.signal.aborted).toBe(false);
    say({ t: "close", ch: 1 });
    await Bun.sleep(50);
    expect(asked[0]!.signal.aborted).toBe(true);
    expect(asked.length).toBe(1);
    expect(client!.heard.map((f) => JSON.parse(f))).toEqual([{ t: "closed", ch: 1, code: 1000, reason: "closed by the client" }]);
    expect(logged).not.toHaveBeenCalled();
  } finally {
    logged.mockRestore();
  }
});

for (const [when, failures] of [
  ["the room fails", 1],
  ["it is asked a second time", 2],
] as const) {
  test(`on Cloudflare a client that leaves while ${when} gets a quiet answer`, async () => {
    const worker = await relayWorker();
    const leaving = new AbortController();
    let asked = 0;
    const env = {
      CHANNELS: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async () => {
            if (++asked === failures) leaving.abort();
            throw Object.assign(new Error("failed"), { retryable: true });
          },
        }),
      },
    };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const req = new Request(`https://relay.test/v1/rooms/${"a".repeat(32)}/messages?since=0`, { headers: { authorization: "Bearer x" }, signal: leaving.signal });
      const res = await worker.fetch(req, env);
      expect(res.status).toBe(503);
      expect(asked).toBe(failures);
      expect(logged).toHaveBeenCalledTimes(failures - 1);
    } finally {
      logged.mockRestore();
    }
  });
}
