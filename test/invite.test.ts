import { describe, expect, test } from "bun:test";
import { b64url, fromB64url } from "@kiwi/core/bytes.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { checkInvite, INVITE_TTL_MS, MAX_INVITE, mintInvite, peekInvite, readInvite, type InviteAsk, type InviteCheck, type InviteRefusal } from "@kiwi/core/invite.ts";
import { pinned } from "@kiwi/core/persona-pin.ts";
import { PRESETS } from "@kiwi/core/presets.ts";

const room = "ef".repeat(16);
const builder = PRESETS.find((p) => p.id === "builder")!;
const now = 1_800_000_000_000;

const askOf = (ownerPk: string, over: Partial<InviteAsk> = {}): InviteAsk => ({ room, ownerPk, machine: null, handle: "brave-otter", harness: "codex", now, ...over });

describe("an invite", () => {
  test("mints a signed token for one channel, with a fresh nonce, an expiry and what it names", async () => {
    const owner = await generateIdentity("human");
    const token = await mintInvite(owner, room, { handle: "brave-otter", nick: "Otter", harness: "codex", persona: builder, now });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token.length).toBeLessThanOrEqual(MAX_INVITE);
    const invite = await readInvite(token);
    expect(invite).toMatchObject({ room, by: owner.pk, expiresAt: now + INVITE_TTL_MS, handle: "brave-otter", nick: "Otter", harness: "codex", persona: { id: "builder" } });
    expect(await pinned(invite!.persona!, PRESETS)).toMatchObject({ name: "Builder" });
    expect(peekInvite(token)?.expiresAt).toBe(now + INVITE_TTL_MS);
    const again = await readInvite(await mintInvite(owner, room, { now }));
    expect(again!.nonce).not.toBe(invite!.nonce);
  });

  test("a changed or foreign token doesn't read", async () => {
    const owner = await generateIdentity("human");
    const token = await mintInvite(owner, room, { now });
    const raw = JSON.parse(new TextDecoder().decode(fromB64url(token)));
    const stretched = b64url(new TextEncoder().encode(JSON.stringify({ ...raw, exp: raw.exp + INVITE_TTL_MS })));
    expect(await readInvite(stretched)).toBeNull();
    expect(await readInvite("not a token")).toBeNull();
    expect(await readInvite(undefined)).toBeNull();
    expect(await readInvite("A".repeat(MAX_INVITE + 1))).toBeNull();
  });
});

describe("the admission rule", () => {
  test("no invite at all is a bare-code request", async () => {
    const owner = await generateIdentity("human");
    expect(await checkInvite(undefined, null, askOf(owner.pk))).toEqual({ kind: "bare" });
  });

  test("a live invite from the owner, or from the request's own machine, admits", async () => {
    const owner = await generateIdentity("human");
    const machine = await generateIdentity("machine");
    const token = await mintInvite(owner, room, { handle: "brave-otter", harness: "codex", now });
    const nonce = peekInvite(token)!.nonce;
    expect(await checkInvite(token, nonce, askOf(owner.pk))).toMatchObject({ kind: "live" });
    const minted = await mintInvite(machine, room, { now });
    expect(await checkInvite(minted, peekInvite(minted)!.nonce, askOf(owner.pk, { machine: machine.pk }))).toMatchObject({ kind: "live" });
    expect(await checkInvite(minted, peekInvite(minted)!.nonce, askOf(owner.pk))).toEqual({ kind: "refuse", reason: "invalid" });
    const elsewhere = await generateIdentity("elsewhere");
    expect(await checkInvite(minted, peekInvite(minted)!.nonce, askOf(owner.pk, { machine: elsewhere.pk }))).toEqual({ kind: "refuse", reason: "invalid" });
  });

  test("an invite signed by the coordinator admits when the owner's side names it as an inviter", async () => {
    const owner = await generateIdentity("human");
    const lead = await generateIdentity("lead");
    const minted = await mintInvite(lead, room, { now });
    const nonce = peekInvite(minted)!.nonce;
    expect(await checkInvite(minted, nonce, { ...askOf(owner.pk), inviters: [lead.pk] })).toMatchObject({ kind: "live" });
    expect(await checkInvite(minted, nonce, askOf(owner.pk))).toEqual({ kind: "refuse", reason: "invalid" });
  });

  test("each bad invite is refused with its reason, never treated as bare", async () => {
    const owner = await generateIdentity("human");
    const token = await mintInvite(owner, room, { handle: "brave-otter", harness: "codex", now });
    const nonce = peekInvite(token)!.nonce;
    const refused = (reason: InviteRefusal): InviteCheck => ({ kind: "refuse", reason });
    expect(await checkInvite(token, nonce, askOf(owner.pk, { now: now + INVITE_TTL_MS }))).toEqual(refused("expired"));
    expect(await checkInvite(token, nonce, askOf(owner.pk, { room: "ab".repeat(16) }))).toEqual(refused("channel"));
    expect(await checkInvite(token, nonce, askOf(owner.pk, { handle: "calm-heron" }))).toEqual(refused("handle"));
    expect(await checkInvite(token, nonce, askOf(owner.pk, { harness: "claude-code" }))).toEqual(refused("harness"));
    expect(await checkInvite(token, null, askOf(owner.pk))).toEqual(refused("invalid"));
    expect(await checkInvite(undefined, nonce, askOf(owner.pk))).toEqual(refused("invalid"));
    expect(await checkInvite(token, "A".repeat(22), askOf(owner.pk))).toEqual(refused("invalid"));
    expect(await checkInvite("garbage", nonce, askOf(owner.pk))).toEqual(refused("invalid"));
    const stranger = await generateIdentity("stranger");
    const forged = await mintInvite(stranger, room, { now });
    expect(await checkInvite(forged, peekInvite(forged)!.nonce, askOf(owner.pk))).toEqual(refused("invalid"));
  });

  test("the handle check ignores case, and an invite naming nothing fits any handle and harness", async () => {
    const owner = await generateIdentity("human");
    const named = await mintInvite(owner, room, { handle: "Brave-Otter", now });
    expect(await checkInvite(named, peekInvite(named)!.nonce, askOf(owner.pk))).toMatchObject({ kind: "live" });
    const open = await mintInvite(owner, room, { now });
    expect(await checkInvite(open, peekInvite(open)!.nonce, askOf(owner.pk, { handle: "anyone", harness: undefined }))).toMatchObject({ kind: "live" });
  });
});
