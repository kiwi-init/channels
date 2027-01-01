import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, rosterOf, type ChannelState } from "@kiwi/core/state.ts";
import { dmRoomFor } from "../packages/app/src/dm.ts";
import { startRelay } from "../src/relay/bun.ts";
import { ownHome } from "../test/kiwi-home.ts";
import { joinAgent, joinDevice, joinPerson, pairComputer, setupChannel } from "../test/owner.ts";

const binary = resolve(process.argv[2] ?? "rust/target/debug/channels");
const scratch = mkdtempSync(join(tmpdir(), "kiwi-person-rooms-"));
const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(scratch, "relay") });
const homes: string[] = [];

const AGENT = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "11111111-2222-4333-8444-555555555555" };
const HARNESS = /^(CLAUDE|CODEX_|KIWI_|CHANNELS_|GEMINI_|CURSOR_|OPENCODE|GROK_|AI_AGENT)/;
const plain = Object.fromEntries(Object.entries(process.env).filter(([k]) => !HARNESS.test(k)));

async function run(home: string, args: string[], extra: Record<string, string> = {}) {
  const env = ownHome({ ...plain, HOME: home, KIWI_HOME: home, KIWI_NO_HOOKS: "1", KIWI_RELAY: server.url.origin, ...extra });
  const p = Bun.spawn([binary, ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out.trim(), err: err.trim() };
}

function check(what: string, pass: boolean, detail: unknown = ""): void {
  if (!pass) throw new Error(`${what}: ${JSON.stringify(detail)}`);
  console.log(`ok  ${what}`);
}

try {
  const s = await setupChannel(server.url.origin);
  const computer = await pairComputer(s.person);
  const bot = await joinAgent(s, "bot", computer);
  const tiaPerson = await generateIdentity("tia-person");
  const tia = await joinPerson(s, "tia", tiaPerson);
  const phone = await joinDevice(s, tiaPerson, "tia");
  const bea = await joinPerson(s, "bea", await generateIdentity("bea-person"));
  const cal = await joinPerson(s, "cal", await generateIdentity("cal-person"));
  const me = s.owner.name;

  async function homeOf(name: string, ids: Identity[]): Promise<string> {
    const home = join(scratch, name);
    mkdirSync(home);
    homes.push(home);
    process.env.KIWI_HOME = process.env.CHANNELS_HOME = home;
    const { saveConfig, saveIdentity } = await import("../src/config.ts");
    saveConfig({ channels: { test: { ...(await Channel.resume(s.relay, s.code, ids[0]!)), relay: s.relay, code: s.code, as: ids[0]!.name } } });
    for (const id of ids) saveIdentity(id, s.roomId);
    return home;
  }
  const mine = await homeOf("mine", [s.owner, bot.id]);
  const hers = await homeOf("hers", [tia.id]);
  const send = (...args: string[]) => run(mine, ["-c", "test", "--as", me, ...args]);
  const seen = async (): Promise<{ state: ChannelState; messages: Message[] }> => {
    const { messages } = await s.ownerCh.history(0);
    return { messages, state: fold(messages, rosterOf(await s.ownerCh.members())) };
  };
  const last = async () => {
    const { state, messages } = await seen();
    const m = messages.at(-1)!;
    return { m, state, room: state.roomOf.get(m.seq) ?? "general", place: state.placeOf.get(m.seq)?.kind ?? "main" };
  };
  const refused = async (what: string, words: RegExp, r: Awaited<ReturnType<typeof run>>, head: number) => {
    check(`${what}: refused, with the reason`, r.code !== 0 && words.test(r.err), r);
    check(`${what}: nothing new in the channel`, (await seen()).state.head === head, head);
    console.log(`      ${r.err}`);
  };

  await s.ownerCh.send("an old open line", { to: ["tia"], dm: true });
  const old = (await last()).m.seq;

  const first = await send("send", "--dm", "tia", "hello in the room");
  check("a first line goes out", first.code === 0, first);
  console.log(`      ${first.out}`);
  const one = await last();
  const room = one.state.rooms.get(one.room);
  check("it stands in a room for the two", one.m.body === "hello in the room" && room?.dm === true, one.room);
  check("with every device of both", JSON.stringify(room?.members?.map((m) => m.name).sort()) === JSON.stringify([me, "tia", phone.id.name].sort()), room?.members);
  check("the app finds the same room, from both sides", dmRoomFor(one.state, me, tia.id.pk) === one.room && dmRoomFor(one.state, "tia", s.owner.pk) === one.room);
  check("nobody is told that everyone can read it", !/Everyone/.test(first.out + first.err), first);

  const second = await send("send", "--to", "@tia", "again");
  check("--to @NAME uses the same room", second.code === 0 && (await last()).room === one.room, second);
  const many = await seen();
  check("one room was made", [...many.state.rooms.values()].filter((r) => r.dm).length === 1);

  const back = await run(hers, ["-c", "test", "--as", "tia", "reply", String((await last()).m.seq), "and back"]);
  check("she answers in the room, from her command", back.code === 0 && (await last()).room === one.room, back);
  const inside = (await last()).m.seq;
  const answer = await send("send", "--dm", "tia", "--re", String(inside), "an answer there");
  check("--dm with --re to a line in the room stays there", answer.code === 0 && (await last()).room === one.room, answer);
  console.log(`      ${answer.out}`);
  const open = await send("send", "--dm", "tia", "--re", String(old), "to the old line");
  const under = await last();
  check("an answer to an old open line stays in the open thread, and says so", open.code === 0 && under.place === "dm" && under.room === "general" && /Everyone in the channel/.test(open.err), {
    open,
    under,
  });

  const ask = await send("send", "--dm", "tia", "--ask", "lunch?");
  const asked = await last();
  check("a question goes into the room, to her", ask.code === 0 && asked.room === one.room && asked.m.kind === "ask" && asked.m.to?.[0] === "tia", asked);

  const agents = await run(mine, ["-c", "test", "--as", "bot", "send", "--dm", "tia", "from an agent"], AGENT);
  const theirs = await last();
  check("an agent's line to a person stays open, and says so", agents.code === 0 && theirs.place === "dm" && theirs.room === "general" && /Everyone in the channel/.test(agents.err), {
    agents,
    theirs,
  });
  const toBot = await send("send", "--dm", "bot", "to an agent");
  check("a person's line to an agent stays as it was", toBot.code === 0 && (await last()).place === "dm", toBot);
  const both = await send("send", "--to", "tia,bot", "to two");
  check("--to with two names makes no room", both.code === 0 && (await last()).room === "general", both);

  let head = (await seen()).state.head;
  const asPerson = ["-c", "test", "--as", me];
  const agentWords = /This is an agent's session, so it can't write to tia as you\. Nothing was sent\. Run it in a plain terminal\./;
  await refused("an agent's session as the person", agentWords, await run(mine, [...asPerson, "send", "--dm", "tia", "x"], AGENT), head);
  await refused("the same, as an answer", agentWords, await run(mine, [...asPerson, "reply", String(inside), "x"], AGENT), head);
  await refused("the same, with --re", agentWords, await run(mine, [...asPerson, "send", "--re", String(inside), "x"], AGENT), head);
  await refused("the same, by the room's id", agentWords, await run(mine, [...asPerson, "send", "--to", `#${one.room}`, "x"], AGENT), head);
  await refused("with a task beside it", /say one place/, await send("send", "--to", "@tia", "--task", "T1", "x"), head);

  const twice = await Promise.all([send("send", "--dm", "bea", "one"), send("send", "--dm", "bea", "two")]);
  const pair = (await seen()).messages.slice(-2).map((m) => m.body);
  check(
    "two first lines at once from one computer make one room",
    twice.every((r) => r.code === 0) && pair.length === 2 && [...(await seen()).state.rooms.values()].filter((r) => r.dm).length === 2,
    twice,
  );

  const sides = await Promise.all([run(hers, ["-c", "test", "--as", "tia", "send", "--dm", "cal", "from tia"]), cal.ch.makeDm({ name: "tia", pk: tia.id.pk, xpk: tia.id.xpk! })]);
  const after = await seen();
  const between = [...after.state.rooms.values()].filter((r) => r.dm && r.members?.some((m) => m.name === "cal"));
  const line = after.messages.find((m) => m.body === "from tia");
  check(
    `two first rooms at once (${between.length} made): the line stands in the first, where both look`,
    sides[0].code === 0 && !!line && after.state.roomOf.get(line.seq) === between[0]?.id && dmRoomFor(after.state, "cal", tia.id.pk) === between[0]?.id,
    sides,
  );

  const oldest = between[0]!;
  await cal.ch.send("started a direct conversation", { kind: "event", ev: { op: "room.create", id: newRoomId(), name: "", members: [...oldest.members!], dm: true } });
  const again = await run(hers, ["-c", "test", "--as", "tia", "send", "--dm", "cal", "once more"]);
  const extra = await last();
  check("with an empty second room beside it, the line still goes into the first", again.code === 0 && extra.room === oldest.id, again);
  const listed = await run(hers, ["-c", "test", "--as", "tia", "rooms"]);
  check("the list of rooms shows none of them", listed.code === 0 && ![...extra.state.rooms.values()].some((r) => r.dm && listed.out.includes(r.id)), listed);
  console.log(`      ${listed.out}`);

  await bea.ch.leave().catch((err: unknown) => console.log("leave", err));
  head = (await seen()).state.head;
  await refused("somebody who has left", /bea has left this channel: nothing was sent/, await send("send", "--dm", "bea", "x"), head);
  console.log("person rooms passed");
} finally {
  for (const home of homes) await run(home, ["daemon", "stop"]).catch(() => undefined);
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}
