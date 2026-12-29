import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { AgentSession, runAgent } from "../src/agent.ts";
import { saveIdentity } from "../src/config.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-whole-relay-"));
const home = mkdtempSync(join(tmpdir(), "kiwi-whole-home-"));
const was = process.env.KIWI_HOME;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;

beforeAll(async () => {
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  s = await setupChannel(server.url.origin);
});

afterAll(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  for (const d of [dataDir, home]) rmSync(d, { recursive: true, force: true });
});

test("two options that only half a character told apart are refused before anything is sent", async () => {
  const before = await s.ownerCh.head();
  await expect(s.ownerCh.send("which one?", { to: ["*"], kind: "ask", esc: true, choices: ["a\ud800", "a\ufffd"] })).rejects.toThrow("nothing was sent");
  expect(await s.ownerCh.head()).toBe(before);
  const seq = await s.ownerCh.send("which one?", { to: ["*"], kind: "ask", esc: true, choices: ["a\ud800", "b"] });
  const { messages } = await s.ownerCh.history(before);
  expect(messages.find((m) => m.seq === seq)?.choices).toEqual(["a\ufffd", "b"]);
});

test("a request to join carries no half a character", async () => {
  const id = await generateIdentity("robin");
  const { requestId } = await Channel.requestJoin(s.relay, s.code, id, { name: "robin", display: "a\ud83d…" }, { card: { note: "b\ud83d" } });
  const request = (await s.ownerCh.requests()).find((r) => r.id === requestId);
  expect(request?.display).toBe("a\ufffd…");
  expect(request?.card?.note).toBe("b\ufffd");
});

test("a spec written again with the same half a character sends nothing", async () => {
  const seat = await joinAgent(s, "wren", await pairComputer(s.person));
  saveIdentity(seat.id, s.roomId);
  const session = new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});
  const ask = await s.ownerCh.send("export the labels");
  const first = await runAgent(session.writeSpec(ask, "# Export\ud83d"));
  expect(first.text).toBe("# Export\ufffd");
  const head = await s.ownerCh.head();
  expect((await runAgent(session.writeSpec(ask, "# Export\ud83d"))).v).toBe(first.v);
  expect(await s.ownerCh.head()).toBe(head);
});
