import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dmRoomFor } from "@kiwi/app/dm.ts";
import { Channel } from "@kiwi/core/client.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { fold, rosterOf, type ChannelState } from "@kiwi/core/state.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { registerPush } from "../ios/engine/push.ts";
import { startRelay } from "../src/relay/bun.ts";
import { ownHome } from "./kiwi-home.ts";
import { spawnOwned } from "./owned.ts";
import { joinAgent, joinDevice, joinPerson, kiwiCmd, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(120_000);

const AGENT = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
const HARNESS = /^(CLAUDE|CODEX_|GEMINI_|CURSOR_|OPENCODE|GROK_|AI_AGENT|(KIWI|CHANNELS)_(AS|CHANNEL|SEAT_TOKEN|HARNESS|LOOP)$)/;
const plain = Object.fromEntries(Object.entries(process.env).filter(([k]) => !HARNESS.test(k)));
const OPEN = "Everyone in the channel can read this.";
const TWO = "Kiwi shows this only to the two of you. It isn't locked: an older Kiwi or another program of somebody else in the channel could still show it.";

interface Ran {
  code: number;
  out: string;
  err: string;
}

describe.skipIf(!process.env["KIWI_PARITY_BIN"])("a person writes to a person from the command (#3756)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiwi-person-rooms-"));
  const before = { KIWI_HOME: process.env["KIWI_HOME"], CHANNELS_HOME: process.env["CHANNELS_HOME"] };
  let server: ReturnType<typeof startRelay>;
  let s: OwnerSetup;
  let bot: { id: Identity };
  let tia: { id: Identity };
  let phone: { id: Identity };
  let bea: { id: Identity; ch: Channel };
  let cal: { id: Identity; ch: Channel };
  let calPerson: Identity;
  let me = "";
  let old = 0;
  let theirs = "";
  let woken: string[] = [];
  const wokenBy = async (send: () => Promise<Ran>) => {
    woken = [];
    expect(await send()).toMatchObject({ code: 0 });
    await Bun.sleep(100);
    return woken;
  };

  const homeOf = async (name: string, ids: Identity[]): Promise<void> => {
    const home = join(scratch, name);
    mkdirSync(home);
    process.env["KIWI_HOME"] = process.env["CHANNELS_HOME"] = home;
    saveConfig({ channels: { test: { ...(await Channel.resume(s.relay, s.code, ids[0]!)), relay: s.relay, code: s.code, as: ids[0]!.name } } });
    for (const id of ids) saveIdentity(id, s.roomId);
  };
  const run = async (home: string, as: string, args: string[], extra: Record<string, string> = {}): Promise<Ran> => {
    const cwd = join(scratch, home);
    const env = ownHome({ ...plain, HOME: cwd, KIWI_HOME: cwd, KIWI_NO_HOOKS: "1", KIWI_RELAY: s.relay, ...extra });
    const p = spawnOwned(kiwiCmd(["-c", "test", "--as", as, ...args]), { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim(), err: err.trim() };
  };
  const mine = (...args: string[]) => run("mine", me, args);
  const hers = (...args: string[]) => run("hers", "tia", args);
  const state = async (): Promise<ChannelState> => fold((await s.ownerCh.history(0)).messages, rosterOf(await s.ownerCh.members()));
  const last = async () => {
    const { messages } = await s.ownerCh.history(0);
    const now = fold(messages, rosterOf(await s.ownerCh.members()));
    const m = messages.at(-1)!;
    return { seq: m.seq, kind: m.kind, to: m.to, body: m.body, room: now.roomOf.get(m.seq) ?? "general", place: now.placeOf.get(m.seq)?.kind ?? "main" };
  };
  const between = (now: ChannelState, name: string) => [...now.rooms.values()].filter((r) => r.dm && r.members?.some((m) => m.name === name));
  const refused = async (words: string, send: () => Promise<Ran>) => {
    const { head } = await state();
    const r = await send();
    expect(r.err).toContain(words);
    expect([r.code === 0, (await state()).head]).toEqual([false, head]);
  };

  beforeAll(async () => {
    const pusher = { send: async (wakes: readonly { pk: string }[]) => (woken.push(...wakes.map((w) => w.pk)), []) };
    server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(scratch, "relay"), pusher });
    s = await setupChannel(server.url.origin);
    me = s.owner.name;
    bot = await joinAgent(s, "bot", await pairComputer(s.person));
    const person = await generateIdentity("tia-person");
    tia = await joinPerson(s, "tia", person);
    phone = await joinDevice(s, person, "tia");
    bea = await joinPerson(s, "bea", await generateIdentity("bea-person"));
    calPerson = await generateIdentity("cal-person");
    cal = await joinPerson(s, "cal", calPerson);
    await homeOf("mine", [s.owner, bot.id]);
    await homeOf("hers", [tia.id]);
    await s.ownerCh.send("an old open line", { to: ["tia"], dm: true });
    old = (await last()).seq;
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("the first line makes the room for the two, with every device of both, where the app looks too", async () => {
    const phoneSeat = { ...phone.id, label: "tia", code: s.code, roomId: s.roomId, access: {} } as never;
    expect(await registerPush(s.relay, [phoneSeat], "a".repeat(64), false)).toMatchObject([{ ok: true }]);
    const first = await mine("send", "--dm", "tia", "hello in the room");
    expect(first).toMatchObject({ code: 0, err: TWO });
    await Bun.sleep(100);
    expect(woken).toEqual([phone.id.pk]);
    expect(first.out).toContain("to tia, in the room for the two of you");
    const one = await last();
    theirs = one.room;
    const now = await state();
    const room = now.rooms.get(theirs);
    expect([one.body, room?.dm, room?.members?.map((m) => m.name).sort()]).toEqual(["hello in the room", true, [me, "tia", phone.id.name].sort()]);
    expect([dmRoomFor(now, me, tia.id.pk), dmRoomFor(now, "tia", s.owner.pk)]).toEqual([theirs, theirs]);

    expect(await mine("send", "--to", "@tia", "--json", "again")).toMatchObject({ code: 0, err: TWO });
    expect((await last()).room).toBe(theirs);
    expect(between(await state(), "tia")).toHaveLength(1);
  });

  test("answers stay where their message is, in the room or in the open thread, and a question goes into the room", async () => {
    expect(await hers("reply", String((await last()).seq), "and back")).toMatchObject({ code: 0, err: TWO });
    const inside = await last();
    expect([inside.body, inside.room]).toEqual(["and back", theirs]);
    const answer = await mine("send", "--re", String(inside.seq), "an answer there");
    expect(answer).toMatchObject({ code: 0, err: TWO });
    expect(answer.out).toContain("to tia, in the room for the two of you");
    expect((await last()).room).toBe(theirs);

    expect(await mine("send", "--dm", "tia", "--re", String(old), "to the old line")).toMatchObject({ code: 0, err: OPEN });
    expect(await last()).toMatchObject({ room: "general", place: "dm" });

    expect(await mine("send", "--dm", "tia", "--ask", "lunch?")).toMatchObject({ code: 0, err: TWO });
    expect(await last()).toMatchObject({ kind: "ask", to: ["tia"], room: theirs });
  });

  test("an agent's line to a person, a person's line to an agent and a line to two stay as they were", async () => {
    expect(await run("mine", "bot", ["send", "--dm", "tia", "from an agent"], AGENT)).toMatchObject({ code: 0, err: OPEN });
    expect(await last()).toMatchObject({ body: "from an agent", room: "general", place: "dm" });
    expect((await mine("send", "--dm", "bot", "to an agent")).code).toBe(0);
    expect(await last()).toMatchObject({ body: "to an agent", room: "general", place: "dm" });
    expect((await mine("send", "--to", "tia,bot", "to two")).code).toBe(0);
    expect(await last()).toMatchObject({ body: "to two", room: "general", place: "main" });
    await refused("say one place", () => mine("send", "--to", "@tia", "--task", "T1", "x"));
  });

  test("a line to a person and a question wake their phone, and an agent in a person's name doesn't (#4000)", async () => {
    expect(await wokenBy(() => mine("send", "--dm", "tia", "one more"))).toEqual([phone.id.pk]);
    expect(await wokenBy(() => mine("send", "--to", "tia,bot", "--ask", "who has time?"))).toEqual([phone.id.pk]);
    expect(await wokenBy(() => run("mine", me, ["send", "--to", "tia,bot", "--ask", "who has time?"], AGENT))).toEqual([]);
    expect(await wokenBy(() => mine("send", "--to", "tia,bot", "to two"))).toEqual([]);
    expect(await wokenBy(() => hers("send", "--dm", me, "mine to them"))).toEqual([]);
  });

  test("an agent's session can't write there as the person, by any way", async () => {
    expect((await mine("send", "--dm", "tia", "mine")).code).toBe(0);
    const { seq, room } = await last();
    const ways = [
      ["send", "--dm", "tia", "x"],
      ["reply", String(seq), "x"],
      ["send", "--re", String(seq), "x"],
      ["send", "--to", `#${room}`, "x"],
      ["react", String(seq), "👍"],
      ["react", String(seq), "--clear"],
      ["internal", "answering", String(seq)],
    ];
    for (const way of ways) await refused("This is an agent's session, so it can't write to tia as you. Nothing was sent. Run it in a plain terminal.", () => run("mine", me, way, AGENT));
    expect((await run("mine", me, ["react", String(old), "👍"], AGENT)).code).toBe(0);
    expect((await mine("react", String(seq), "👍")).code).toBe(0);
  });

  test("an agent's session closes and answers no question as the person, in the room or in the open, and ends no spec", async () => {
    const byHand = (what: string) => `an agent runs this command, and only ${me} ${what} here, so nothing was sent: ${me} does it in their own terminal or in the app`;
    const asAgent = (...args: string[]) => run("mine", me, args, AGENT);
    const question = async (send: () => Promise<Ran>): Promise<number> => {
      expect(await send()).toMatchObject({ code: 0 });
      return (await last()).seq;
    };
    const open = async (seq: number) => (await state()).openAsks.some((a) => a.seq === seq);

    const own = await question(() => mine("send", "--dm", "tia", "--ask", "dinner?"));
    const told = await question(() => mine("send", "--to", "bot", "--ask", "which colour?"));
    for (const seq of [own, told]) await refused(byHand(`closes #${seq}`), () => asAgent("send", "--human", "--close", String(seq), "settled"));

    const inRoom = await question(() => hers("send", "--dm", me, "--ask", "at eight?"));
    await refused("This is an agent's session, so it can't write to tia as you.", () => asAgent("reply", String(inRoom), "yes"));
    const inOpen = await question(() => run("mine", "bot", ["send", "--to", me, "--ask", "ship it?"], AGENT));
    const toPeople = await question(() => run("mine", "bot", ["send", "--human", "ship that?"], AGENT));
    for (const seq of [inOpen, toPeople]) {
      await refused(byHand(`answers #${seq}`), () => asAgent("reply", String(seq), "yes"));
      await refused(byHand(`answers #${seq}`), () => asAgent("send", "--re", String(seq), "yes"));
      expect(await open(seq)).toBe(true);
      expect((await mine("reply", String(seq), "yes")).code).toBe(0);
      expect(await open(seq)).toBe(false);
    }

    expect((await asAgent("reply", String(inOpen), "a plain line")).code).toBe(0);
    const toTia = await question(() => run("mine", "bot", ["send", "--to", "tia", "--ask", "and you?"], AGENT));
    expect((await asAgent("reply", String(toTia), "a line beside it")).code).toBe(0);
    const bots = await question(() => run("mine", "bot", ["send", "--human", "mine to close"], AGENT));
    expect((await run("mine", "bot", ["send", "--human", "--close", String(bots), "done"], AGENT)).code).toBe(0);

    expect((await mine("send", "--human", "--close", String(told), "settled")).code).toBe(0);
    expect(await open(told)).toBe(false);

    const request = await question(() => mine("send", "--main", "a small page, please"));
    const spec = "# A page\n\n- [ ] it opens\n";
    await Bun.write(join(scratch, "mine", "spec.md"), spec);
    expect(await mine("spec", "write", String(request), "--file", "spec.md")).toMatchObject({ code: 0 });
    for (const way of [["close"], ["cancel", "no need"], ["delete", "no need"]]) {
      const [sub, ...why] = way;
      await refused(byHand(`ends #${request}'s spec`), () => asAgent("spec", sub!, String(request), ...why));
    }
    expect((await mine("spec", "cancel", String(request), "no need")).code).toBe(0);
  });

  test("two first lines at once end up in one room, and an empty second room is never used or listed", async () => {
    const twice = await Promise.all([mine("send", "--dm", "bea", "one"), mine("send", "--dm", "bea", "two")]);
    expect(twice.map((r) => r.code)).toEqual([0, 0]);
    expect(between(await state(), "bea")).toHaveLength(1);

    const [line] = await Promise.all([hers("send", "--dm", "cal", "from tia"), cal.ch.makeDm({ name: "tia", pk: tia.id.pk, xpk: tia.id.xpk! })]);
    expect(line.code).toBe(0);
    const oldest = between(await state(), "cal")[0]!;
    await cal.ch.send("started a direct conversation", { kind: "event", ev: { op: "room.create", id: newRoomId(), name: "", members: [...oldest.members!], dm: true } });
    expect((await hers("send", "--dm", "cal", "once more")).code).toBe(0);
    const { messages } = await s.ownerCh.history(0);
    const now = await state();
    const where = ["from tia", "once more"].map((body) => now.roomOf.get(messages.find((m) => m.body === body)!.seq));
    expect([...where, dmRoomFor(now, "cal", tia.id.pk)]).toEqual([oldest.id, oldest.id, oldest.id]);
    const listed = await hers("rooms");
    expect([listed.code, between(now, "tia").filter((r) => listed.out.includes(r.id))]).toEqual([0, []]);
  });

  test("a question to somebody whose first device is gone wakes the one they have now (#4000)", async () => {
    const now = await joinDevice(s, calPerson, "cal");
    const registers = (id: Identity, token: string) => registerPush(s.relay, [{ ...id, label: "cal", code: s.code, roomId: s.roomId, access: {} }] as never, token, false);
    expect(await registers(now.id, "b".repeat(64))).toMatchObject([{ ok: true }]);
    expect(await registers(cal.id, "c".repeat(64))).toMatchObject([{ ok: true }]);
    await cal.ch.leave();
    expect((await state()).members.get("cal")?.active).toBe(false);
    expect(await wokenBy(() => mine("send", "--to", "cal,bot", "--ask", "who has time?"))).toEqual([now.id.pk]);
  });

  test("somebody who has left gets nothing, and the reason is told", async () => {
    await bea.ch.leave();
    await refused("bea has left this channel: nothing was sent", () => mine("send", "--dm", "bea", "x"));
  });
});
