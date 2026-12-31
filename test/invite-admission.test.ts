import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { Channel } from "@kiwi/core/client.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { admitOwn } from "@kiwi/core/client/delegate.ts";
import { generateIdentity, signText, sign, type Identity } from "@kiwi/core/identity.ts";
import { inviteStatement, mintInvite, peekInvite, type InviteFor, type InviteRefusal } from "@kiwi/core/invite.ts";
import type { Personality } from "@kiwi/core/personality.ts";
import type { JoinClaims, MemberInfo } from "@kiwi/core/membership.ts";
import { claimComputer } from "@kiwi/core/person.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { commitTo, joinNonce } from "@kiwi/core/sas.ts";
import { startRelay } from "../src/relay/bun.ts";
import { checkedByHand } from "./check.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup, type PairedComputer } from "./owner.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-invite-admission-"));
let server: ReturnType<typeof startRelay>;
let relay: string;
let s: OwnerSetup;
let pc: PairedComputer;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

async function freshChannel() {
  s = await setupChannel(relay);
  pc = await pairComputer(s.person, "mac-mini");
  await s.ownerCh.delegate({ pk: pc.machine.pk, xpk: pc.machine.xpk! }, s.person.pk);
}

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const runs = { harness: "codex", model: "gpt-5-codex" };

async function ask(name: string, claims: Omit<JoinClaims, "computer"> = {}, opts: { computer?: PairedComputer | null; info?: Partial<MemberInfo> } = {}) {
  const id = await generateIdentity(name);
  const machine = opts.computer === undefined ? pc : opts.computer;
  const computer = machine ? { computer: await claimComputer(machine.machine, machine.cert, s.roomId, id.pk) } : {};
  const { requestId } = await Channel.requestJoin(relay, s.code, id, { name, runs, ...opts.info }, { ...computer, ...claims });
  return { id, requestId };
}

const invite = (over: InviteFor & { expiresAt?: number; by?: Identity; room?: string; persona?: Personality } = {}) => mintInvite(over.by ?? s.owner, over.room ?? s.roomId, over);

async function appRound(joiners: { id: Identity; requestId: string }[]) {
  await s.ownerCh.autoApprove(s.person.pk, PRESETS);
  for (const j of joiners) await Channel.joinStatus(relay, s.code, j.id, j.requestId);
  return s.ownerCh.autoApprove(s.person.pk, PRESETS);
}

async function daemonRound(joiners: { id: Identity; requestId: string }[]) {
  await admitOwn(relay, s.roomId, s.owner.pk, pc.machine);
  for (const j of joiners) await Channel.joinStatus(relay, s.code, j.id, j.requestId);
  return admitOwn(relay, s.roomId, s.owner.pk, pc.machine);
}

const statusOf = (j: { id: Identity; requestId: string }) => Channel.joinStatus(relay, s.code, j.id, j.requestId);
const memberOf = async (j: { id: Identity }) => (await s.ownerCh.members()).find((m) => m.pk === j.id.pk && m.active);

describe("one invite admits one key, once", () => {
  beforeAll(freshChannel);

  test("two sessions with different keys on one invite: one member, the other refused as already used", async () => {
    const token = await invite();
    const a = await ask("first-otter", { invite: token });
    const b = await ask("second-otter", { invite: token });
    const admitted = await appRound([a, b]);
    expect(admitted.map((m) => m.pk)).toEqual([a.id.pk]);
    expect((await statusOf(a)).status).toBe("approved");
    expect(await statusOf(b)).toEqual({ status: "refused", reason: "used" });
    expect(await memberOf(b)).toBeUndefined();
    expect((await s.ownerCh.requests({ person: s.person.pk })).some((r) => r.pk === b.id.pk)).toBe(false);
  });

  test("a third key asking later on the spent invite is refused at once", async () => {
    const token = await invite();
    const a = await ask("early-heron", { invite: token });
    await appRound([a]);
    const late = await ask("late-heron", { invite: token });
    expect(await statusOf(late)).toEqual({ status: "refused", reason: "used" });
  });

  test("the app and the daemon racing on one invite still make one member; the loser gets no keys", async () => {
    const token = await invite();
    const a = await ask("racing-a", { invite: token });
    const b = await ask("racing-b", { invite: token });
    await s.ownerCh.autoApprove(s.person.pk);
    await admitOwn(relay, s.roomId, s.owner.pk, pc.machine);
    await statusOf(a);
    await statusOf(b);
    await Promise.all([s.ownerCh.autoApprove(s.person.pk), admitOwn(relay, s.roomId, s.owner.pk, pc.machine), admitOwn(relay, s.roomId, s.owner.pk, pc.machine)]);
    const members = [await memberOf(a), await memberOf(b)].filter(Boolean);
    expect(members).toHaveLength(1);
    const loser = members[0]!.pk === a.id.pk ? b : a;
    expect(await statusOf(loser)).toEqual({ status: "refused", reason: "used" });
    await expect(Channel.resume(relay, s.code, loser.id)).rejects.toThrow();
  });

  test("an automatic and a manual approval racing on one invite make one member", async () => {
    const token = await invite();
    const a = await ask("auto-b", { invite: token });
    const b = await ask("hand-b", { invite: token });
    await s.ownerCh.autoApprove(s.person.pk);
    await statusOf(a);
    await statusOf(b);
    const byHand = (await s.ownerCh.requests({ person: s.person.pk })).find((r) => r.pk === b.id.pk)!;
    await Promise.allSettled([s.ownerCh.autoApprove(s.person.pk), s.ownerCh.approve(byHand, undefined, { person: s.person.pk })]);
    expect([await memberOf(a), await memberOf(b)].filter(Boolean)).toHaveLength(1);
  });

  test("the admitted key asking again after a lost response gets its same admission", async () => {
    const a = await ask("lost-reply", { invite: await invite() });
    await appRound([a]);
    const first = await statusOf(a);
    const again = await statusOf(a);
    expect(first.status).toBe("approved");
    expect(again).toEqual(first);
    const resumed = await Channel.resume(relay, s.code, a.id);
    expect(first.status === "approved" && resumed.keys).toEqual(first.status === "approved" && first.access.keys);
  });

  test("a removed key's invite stays spent, and the key itself goes through fresh admission", async () => {
    const token = await invite();
    const a = await ask("gone-otter", { invite: token });
    await appRound([a]);
    await s.ownerCh.remove(a.id.pk);
    const b = await ask("next-otter", { invite: token });
    expect(await statusOf(b)).toEqual({ status: "refused", reason: "used" });
    await expect(Channel.requestJoin(relay, s.code, a.id, { name: "gone-otter" }, {})).rejects.toThrow(/removed/);
  });
});

describe("an approval commits only the request the owner verified, while its invite is live", () => {
  beforeAll(freshChannel);

  test("an owner who approves after the invite expired lets nobody in, and the agent hears why", async () => {
    const r = await ask("slow-click", { invite: await invite({ expiresAt: Date.now() + 1_500 }) }, { computer: null });
    const opened = (await checkedByHand(s.ownerCh, relay, s.code, [r])).find((x) => x.pk === r.id.pk)!;
    expect(opened).toMatchObject({ check: "ready", invite: { kind: "live" } });
    await Bun.sleep(1_600);
    await expect(s.ownerCh.approve(opened, undefined, { person: s.person.pk })).rejects.toThrow(/invite expired/);
    expect(await memberOf(r)).toBeUndefined();
    expect(await statusOf(r)).toEqual({ status: "refused", reason: "expired" });
  });

  test("a request replaced while the owner looks at it isn't admitted on the old look; the current one is", async () => {
    const first = await invite();
    const r = await ask("swapper", { invite: first }, { computer: null });
    const opened = (await checkedByHand(s.ownerCh, relay, s.code, [r])).find((x) => x.pk === r.id.pk)!;
    const second = await invite();
    await Channel.requestJoin(relay, s.code, r.id, { name: "swapper", runs }, { invite: second });
    await expect(s.ownerCh.approve(opened, undefined, { person: s.person.pk })).rejects.toThrow(/changed or was settled/);
    expect(await memberOf(r)).toBeUndefined();
    const other = await ask("first-holder", { invite: first }, { computer: null });
    expect((await statusOf(other)).status).toBe("pending");
    const current = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk)!;
    expect(current.version).not.toBe(opened.version);
    await s.ownerCh.approve(current, undefined, { person: s.person.pk });
    expect((await statusOf(r)).status).toBe("approved");
    expect(await statusOf(r)).toEqual(await statusOf(r));
  });
});

describe("a refusal names the request version it looked at", () => {
  beforeAll(freshChannel);

  const refuseAs = async (as: Identity, requestId: string, version: string) => {
    const path = `/requests/${requestId}/refuse`;
    const text = JSON.stringify({ reason: "expired", version });
    return fetch(`${relay}/v1/rooms/${s.roomId}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await signRequest(as, s.roomId, "POST", path, text)}` },
      body: text,
    });
  };

  test("an expired approval screen doesn't refuse the request the agent renewed meanwhile; the renewed one is let in", async () => {
    const r = await ask("renewer", { invite: await invite({ expiresAt: Date.now() + 1_500 }) }, { computer: null });
    const opened = (await checkedByHand(s.ownerCh, relay, s.code, [r])).find((x) => x.pk === r.id.pk)!;
    await Channel.requestJoin(relay, s.code, r.id, { name: "renewer", runs }, { invite: await invite() });
    await Bun.sleep(1_600);
    await expect(s.ownerCh.approve(opened, undefined, { person: s.person.pk })).rejects.toThrow(/invite expired/);
    expect((await statusOf(r)).status).toBe("pending");
    const current = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk)!;
    expect(current.invite).toMatchObject({ kind: "live" });
    await s.ownerCh.approve(current, undefined, { person: s.person.pk });
    expect((await statusOf(r)).status).toBe("approved");
  });

  test("the app's and the daemon's refusals of an old version leave the renewed request pending", async () => {
    const r = await ask("refreshed", { invite: await invite({ expiresAt: Date.now() - 1 }) });
    const old = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk)!;
    expect(old.invite).toEqual({ kind: "refuse", reason: "expired" });
    const claim = await claimComputer(pc.machine, pc.cert, s.roomId, r.id.pk);
    await Channel.requestJoin(relay, s.code, r.id, { name: "refreshed", runs }, { computer: claim, invite: await invite() });
    expect((await refuseAs(s.owner, r.requestId, old.version)).status).toBe(409);
    expect((await refuseAs(pc.machine, r.requestId, old.version)).status).toBe(409);
    expect((await statusOf(r)).status).toBe("pending");
    expect((await appRound([r])).map((m) => m.pk)).toEqual([r.id.pk]);
  });
});

describe("a bad invite is refused with its reason, never left for a click", () => {
  beforeAll(freshChannel);

  const cases: [string, () => Promise<{ claims: JoinClaims }>, InviteRefusal][] = [
    ["expired", async () => ({ claims: { invite: await invite({ expiresAt: Date.now() - 1 }) } }), "expired"],
    ["for another channel", async () => ({ claims: { invite: await invite({ room: "ab".repeat(16) }) } }), "channel"],
    ["for another handle", async () => ({ claims: { invite: await invite({ handle: "someone-else" }) } }), "handle"],
    ["for another harness", async () => ({ claims: { invite: await invite({ harness: "claude-code" }) } }), "harness"],
    ["signed by a stranger", async () => ({ claims: { invite: await invite({ by: await generateIdentity("stranger") }) } }), "invalid"],
  ];
  for (const [what, make, reason] of cases) {
    test(`an invite ${what}`, async () => {
      const { claims } = await make();
      const r = await ask(`bad-${reason}`, claims);
      const shown = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk)!;
      expect(shown.invite).toEqual({ kind: "refuse", reason });
      expect(shown.computer?.joinsOnItsOwn).toBe(false);
      await expect(s.ownerCh.approve(shown, undefined, { person: s.person.pk })).rejects.toThrow(/invite/);
      expect(await s.ownerCh.autoApprove(s.person.pk)).toEqual([]);
      expect(await statusOf(r)).toEqual({ status: "refused", reason });
      expect((await s.ownerCh.requests({ person: s.person.pk })).some((x) => x.pk === r.id.pk)).toBe(false);
    });
  }

  test("the daemon refuses a bad invite for its own agent too", async () => {
    const r = await ask("daemon-expired", { invite: await invite({ expiresAt: Date.now() - 1 }) });
    await admitOwn(relay, s.roomId, s.owner.pk, pc.machine);
    expect(await statusOf(r)).toEqual({ status: "refused", reason: "expired" });
  });
});

describe("on a certified computer", () => {
  beforeAll(freshChannel);

  test("a live invite is let in with no click by the app", async () => {
    const r = await ask("app-invited", { invite: await invite({ handle: "app-invited", harness: "codex" }) });
    expect((await appRound([r])).map((m) => m.pk)).toEqual([r.id.pk]);
  });

  test("a live invite is let in with no click by the daemon", async () => {
    const r = await ask("daemon-invited", { invite: await invite() });
    expect((await daemonRound([r])).admitted.map((m) => m.pk)).toEqual([r.id.pk]);
  });

  test("an invite's personality is pinned by the app", async () => {
    const builder = PRESETS.find((p) => p.id === "builder")!;
    const r = await ask("pinned-invite", { invite: await invite({ persona: builder }) });
    expect((await daemonRound([r])).admitted).toEqual([]);
    const [m] = await appRound([r]);
    expect(m?.persona?.name).toBe(builder.name);
  });

  test("a bare code waits for the owner, and shows as a request for them", async () => {
    const r = await ask("bare-code");
    expect(await appRound([r])).toEqual([]);
    expect((await daemonRound([r])).admitted).toEqual([]);
    const shown = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk);
    expect(shown?.invite).toBeUndefined();
    expect(shown?.computer).toMatchObject({ own: true, joinsOnItsOwn: false });
    expect((await statusOf(r)).status).toBe("pending");
  });

  test("an old persona token alone pins the personality but still waits as a bare code", async () => {
    const builder = PRESETS.find((p) => p.id === "builder")!;
    const pin = await s.ownerCh.pinPersona(builder);
    const r = await ask("old-pin", { pin });
    expect(await appRound([r])).toEqual([]);
    const shown = (await s.ownerCh.requests({ person: s.person.pk })).find((x) => x.pk === r.id.pk);
    expect(shown?.pin).toMatchObject({ id: "builder" });
  });
});

describe("an invite the machine key minted", () => {
  beforeAll(freshChannel);

  test("admits that machine's own agent", async () => {
    const r = await ask("machine-own", { invite: await invite({ by: pc.machine }) });
    expect((await daemonRound([r])).admitted.map((m) => m.pk)).toEqual([r.id.pk]);
  });

  test("is refused for a request from another computer", async () => {
    const other = await pairComputer(s.person, "vps-1");
    const r = await ask("machine-stray", { invite: await invite({ by: pc.machine }) }, { computer: other });
    await s.ownerCh.autoApprove(s.person.pk);
    expect(await statusOf(r)).toEqual({ status: "refused", reason: "invalid" });
  });

  test("is refused for a request with no computer at all", async () => {
    const r = await ask("machine-none", { invite: await invite({ by: pc.machine }) }, { computer: null });
    await s.ownerCh.autoApprove(s.person.pk);
    expect(await statusOf(r)).toEqual({ status: "refused", reason: "invalid" });
  });
});

describe("the relay", () => {
  beforeAll(freshChannel);

  test("refuses an invite nonce the requesting key didn't sign", async () => {
    const id = await generateIdentity("forger");
    const nonce = peekInvite(await invite())!.nonce;
    const other = await generateIdentity("other");
    const body = await sign(id, { room: s.roomId, xpk: id.xpk!, box: "x", ts: Date.now(), commit: await commitTo(s.roomId, id.pk, await joinNonce(id, s.roomId)) });
    const post = (isig: string) =>
      fetch(`${relay}/v1/rooms/${s.roomId}/requests?fp=${encodeURIComponent(decodeJoinCode(s.code).ownerFp)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, invite: nonce, isig }),
      });
    const forged = await post(await signText(other, inviteStatement(s.roomId, id.pk, nonce)));
    expect([forged.status, await forged.json()]).toEqual([400, expect.objectContaining({ error: "bad request signature" })]);
    expect((await post(await signText(id, inviteStatement(s.roomId, id.pk, nonce)))).status).toBe(200);
  });
});

describe("upgrade", () => {
  beforeAll(freshChannel);

  test("an agent admitted before invites resumes with no invite and no new approval", async () => {
    const old = await joinAgent(s, "veteran", pc);
    const access = await Channel.resume(relay, s.code, old.id);
    expect(access.roomId).toBe(s.roomId);
    expect(await memberOf(old)).toBeDefined();
  });
});
