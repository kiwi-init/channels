import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(120_000);

type Fault = "cut" | "empty" | "listless";
type Armed = { fault: Fault; left: number; when: (line: string) => boolean };

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-broken-answer-"));
let server: ReturnType<typeof startRelay>;
let proxy: ReturnType<typeof Bun.serve>;
let empty: ReturnType<typeof Bun.serve>;
let s: OwnerSetup;
let armed: Armed[] = [];
let seen: string[] = [];

const brokenAnswer = (fault: Fault): Response => {
  if (fault === "empty") return new Response("", { status: 200, headers: { "content-type": "application/json" } });
  if (fault === "listless") return Response.json({ ok: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      c.enqueue(new TextEncoder().encode('{"members":[{"pk":"'));
      await Bun.sleep(30);
      c.error(new Error("the connection dropped"));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
};

const lineOf = (req: Request): string => `${req.method} ${new URL(req.url).pathname.replace(/^\/v1\/rooms\/[^/]+/, "")}`;

const arm = (fault: Fault, left: number, when: (line: string) => boolean = (l) => l === "GET /members") => void armed.push({ fault, left, when });

const owner = () => new Channel(s.ownerCh.access, proxy.url.origin, s.owner);

const failure = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
  );

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  const upstream = server.url.origin;
  proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const line = lineOf(req);
      seen.push(line);
      const hit = armed.find((a) => a.left > 0 && a.when(line));
      if (hit) {
        hit.left--;
        return brokenAnswer(hit.fault);
      }
      const u = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.delete("host");
      const res = await fetch(new URL(u.pathname + u.search, upstream), {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "DELETE" ? undefined : await req.arrayBuffer(),
      });
      const back = new Headers(res.headers);
      back.delete("content-encoding");
      back.delete("content-length");
      return new Response(await res.arrayBuffer(), { status: res.status, headers: back });
    },
  });
  empty = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => brokenAnswer("empty") });
  s = await setupChannel(upstream);
});

beforeEach(() => {
  armed = [];
  seen = [];
});

afterAll(() => {
  proxy?.stop(true);
  empty?.stop(true);
  server?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

describe("a broken answer from the relay is the relay being away, never a success with missing fields (#21948)", () => {
  test("GET /members answering 200 with a cut body, or an empty one, fails as unreachable: never the type error the owner saw", async () => {
    for (const fault of ["cut", "empty"] as const) {
      arm(fault, 3);
      const why = await failure(owner().members());
      expect(why).not.toContain("undefined is not an object");
      expect(why).toContain(fault === "cut" ? "the relay's answer broke off before it was complete" : "the relay's answer came back empty");
      expect(seen.filter((l) => l === "GET /members")).toHaveLength(3);
      armed = [];
      seen = [];
    }
  });

  test("a broken answer is retried, and a later good answer completes the call", async () => {
    arm("cut", 1);
    arm("empty", 1);
    const members = await owner().members();
    expect(members.some((m) => m.pk === s.owner.pk)).toBe(true);
    expect(seen.filter((l) => l === "GET /members")).toHaveLength(3);
  });

  test("an answer without the list a reader needs fails naming the call", async () => {
    arm("listless", 1);
    expect(await failure(owner().members())).toContain("the relay's answer to GET /members had no list in it");
  });

  test("the sweep: against a relay whose every answer is an empty 200, no call that expects data succeeds", async () => {
    const ch = new Channel(s.ownerCh.access, empty.url.origin, s.owner);
    const calls: Record<string, () => Promise<unknown>> = {
      members: () => ch.members(),
      memberRows: () => ch.memberRows(),
      requests: () => ch.requests(),
      delegations: () => ch.delegations(),
      info: () => ch.info(),
      title: () => ch.title(),
      envelopes: () => ch.envelopes(0, 10),
      page: () => ch.page(0, 10),
      docList: () => ch.docList(),
      docVersions: () => ch.docVersions("t1"),
      rotateIfDue: () => ch.rotateIfDue(),
    };
    const out: Record<string, string> = {};
    for (const [name, call] of Object.entries(calls)) out[name] = await failure(call());
    for (const [name, why] of Object.entries(out)) {
      expect({ name, resolved: why === "resolved" }).toEqual({ name, resolved: false });
      expect({ name, why: why.includes("the relay's answer came back empty") }).toEqual({ name, why: true });
    }
  });
});

describe("a remove says what happened when the relay's answer breaks (#21948)", () => {
  test("a failure before the DELETE: nothing changed, the agent is still listed, and the message says so", async () => {
    const ana = await joinAgent(s, "ana", await pairComputer(s.person));
    const before = s.ownerCh.access.epoch;
    arm("cut", 3);
    const why = await failure(owner().remove(ana.id.pk));
    expect(why).toContain("NotRemoved");
    expect(why).toContain("Nothing was changed");
    expect(seen.some((l) => l.startsWith("DELETE /members/"))).toBe(false);
    const listed = (await owner().members()).find((m) => m.pk === ana.id.pk);
    expect(listed?.active).toBe(true);
    expect((await owner().info()).epoch).toBe(before);
  });

  test("a failure after the DELETE: the agent is gone, the message says the key isn't renewed yet, and the next contact renews it", async () => {
    const bo = await joinAgent(s, "bo", await pairComputer(s.person));
    const ch = owner();
    const before = (await ch.info()).epoch;
    arm("cut", 3, (l) => l === "GET /members" && seen.includes(`DELETE /members/${bo.id.pk}`));
    const why = await failure(ch.remove(bo.id.pk));
    expect(why).toContain("KeyNotRenewed");
    expect(why).toContain("the channel's key isn't renewed yet");
    expect(why).not.toContain("undefined is not an object");
    expect((await ch.members()).find((m) => m.pk === bo.id.pk)?.active ?? false).toBe(false);
    const due = await ch.info();
    expect([due.epoch, due.rotate]).toEqual([before, true]);
    expect(await ch.rotateIfDue()).toBe(true);
    const after = await ch.info();
    expect(after.epoch).toBe(before + 1);
    expect(after.rotate ?? false).toBe(false);
    expect(ch.access.keys[String(before + 1)]).toBeDefined();
    expect(await failure(bo.ch.members())).not.toBe("resolved");
  });
});
