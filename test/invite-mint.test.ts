import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInvite, INVITE_TTL_MS, peekInvite } from "@kiwi/core/invite.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel } from "./owner.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-invite-mint-"));
let server: ReturnType<typeof startRelay>;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

describe("the owner's channel mints the invite the app's command carries (#20527, T20574)", () => {
  test("each mint is a fresh, owner-signed invite for this channel, live until it expires, with the nickname and personality the owner picked", async () => {
    const s = await setupChannel(relay);
    const persona = PRESETS[0]!;
    const before = Date.now();
    const first = await s.ownerCh.mintInvite({ nick: "scout", persona });
    const second = await s.ownerCh.mintInvite({ nick: "scout", persona });
    const a = peekInvite(first)!;
    const b = peekInvite(second)!;
    expect(a.nonce).not.toBe(b.nonce);
    expect({ room: a.room, by: a.by, nick: a.nick, persona: a.persona?.id }).toEqual({ room: s.roomId, by: s.owner.pk, nick: "scout", persona: persona.id });
    expect(a.expiresAt).toBeGreaterThanOrEqual(before + INVITE_TTL_MS);
    expect(a.expiresAt).toBeLessThanOrEqual(Date.now() + INVITE_TTL_MS);
    const ask = { room: s.roomId, ownerPk: s.owner.pk, machine: null, handle: "scout", harness: "claude-code", now: Date.now() };
    expect((await checkInvite(first, a.nonce, ask)).kind).toBe("live");
    expect(await checkInvite(first, a.nonce, { ...ask, now: a.expiresAt })).toEqual({ kind: "refuse", reason: "expired" });
  });

  test("a member who isn't the owner can't mint one", async () => {
    const s = await setupChannel(relay);
    const { ch } = await joinAgent(s, "helper", await pairComputer(s.person));
    expect(ch.mintInvite({ nick: "scout" })).rejects.toThrow();
  });
});
