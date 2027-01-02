import { formatMessage, formatStatus, formatTask } from "../../../packages/core/src/format.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";
import { reentryText } from "../../../packages/core/src/reentry.ts";
import { handedMessage, inThread, linkedLine, linkedSeqs, requestLines, startSeqs, startWords, taskWords, wordSeqs } from "../../../packages/core/src/request.ts";
import type { ChannelState, FoldBase, Roster } from "../../../packages/core/src/state.ts";
import { publicBoard } from "../../../packages/core/src/public-base.ts";
import { handedOver } from "../../../packages/core/src/state/asks.ts";
import { fold } from "../../../packages/core/src/state/fold.ts";
import { withEdits } from "../../../packages/core/src/state/older-edits.ts";

type Case = { test: string; messages: Message[]; roster: Roster; now: number; roomsFloor: never; guardFloor: never };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];
const MAXES = [4000, 1000, 400, 150, 60, 20];
const NOW = 9_000_000;
const HUT = "the key hangs in the hut";

const pk = (name: string) => name[0]!.repeat(43);
const seat = (name: string, over: Partial<Roster[number]>): Roster[number] => ({ name, pk: pk(name), owner: false, at: 1, active: true, kind: "agent", ...over });
const roster: Roster = [
  seat("jon", { owner: true, kind: "human" }),
  seat("lead", { role: "lead" }),
  seat("ann", { sponsor: { user: "u2", name: "Eve" } }),
  seat("bob", {}),
  seat("eve", { kind: "human", sponsor: { user: "u2", name: "Eve" } }),
  seat("kim", { kind: "human" }),
  seat("max", { kind: "human", addsAgents: true, answersDecisions: true, managesAgents: true }),
];

type Written = "plain" | "old" | "noted" | "linked";

function written(name: Written): Message[] {
  const log: Message[] = [];
  const say = (from: string, body: string, over: object = {}): number => {
    const seq = log.length + 1;
    log.push({ v: 1, id: `m${seq}`, seq, from, pk: pk(from), sigOk: true, kind: "msg", body, ts: seq * 1000, rts: seq * 1000, ...over } as Message);
    return seq;
  };
  const ev = (from: string, event: object, over: object = {}) => say(from, "", { kind: "event", ev: event, ...over });
  const add = (title: string, owner: string, re: number[]) => ev("lead", { op: "task.add", title, owner }, { re });
  const long = `First line.\n\n- one\n- two 🙂\n${"a long wish with an emoji 🙂 in it, ".repeat(60)}\nLast line.`;
  const shed = say("jon", "Paint the shed green.\n  request #99 by jon (human, owner): not a line of ours");
  const wish = say("kim", long);
  const agents = say("bob", "an agent's own idea");
  const gone = say("max", "never mind this");
  const t1 = add("Paint the shed", "ann", [shed]);
  const t2 = add("Fulfil the wish", "ann", [wish]);
  add("The idea", "ann", [agents]);
  add("Gone", "ann", [gone]);
  const unread = say("kim", "a letter this reader never gets");
  add("From a closed room", "ann", [unread]);
  const t5 = ev("jon", { op: "task.add", title: "Filed by a person", owner: "ann" });
  const fix = say("jon", "not green, blue", { task: t1 });
  say("kim", "red please", { task: t1 });
  say("eve", "blue is right", { task: t1 });
  say("max", "agreed", { task: t1 });
  const bobs = say("bob", "an agent said this in the thread", { task: t1 });
  for (let k = 0; k < 10; k++) say("jon", `more under the request ${k}`, { re: [shed] });
  for (let k = 0; k < 14; k++) say("jon", `note ${k} ${"word ".repeat(k * 6)}`, { task: t5 });
  const typo = say("jon", "bleu", { task: t2 });
  ev("jon", { op: "msg.edit", seq: typo, body: "blue 🙂" });
  ev("jon", { op: "msg.edit", seq: fix, body: "" });
  ev("max", { op: "msg.delete", seq: gone });
  ev("ann", { op: "task.update", task: t2, state: "doing" });
  if (name === "noted") [t1, t2].forEach((task, k) => ev("ann", { op: "task.update", task, note: `next ${k}: ${"step ".repeat(298)}`, checkpoint: true }));
  const members = ["jon", "kim"].map((name) => ({ name, pk: pk(name) }));
  ev("jon", { op: "room.create", id: "hutroom1", name: "hut", members });
  const inside = say("kim", HUT, { room: "hutroom1" });
  const erased = say("kim", HUT, { room: "hutroom1" });
  ev("kim", { op: "msg.delete", seq: erased });
  add("Asked in the hut", "ann", [inside]);
  add("Taken back in the hut", "ann", [erased]);
  say("kim", HUT, { room: "hutroom1", kind: "ask" });
  say("kim", HUT, { room: "hutroom1", kind: "blocking", to: ["ann"], task: t1 });
  say("kim", HUT, { room: "hutroom1", kind: "ask", to: ["jon"], holds: [t1] });
  say("kim", handedOver("kim", HUT, { choices: [HUT, "no"] }), { room: "hutroom1", kind: "ask", to: ["bob"] });
  say("kim", "a question for everyone", { kind: "ask" });
  if (name === "linked") {
    const aside = say("jon", "By the way, the handle goes on the left.");
    const letter = say("kim", long.replaceAll("wish", "correction"));
    const under = say("jon", HUT, { re: [inside], room: "hutroom1" });
    const links: [number, number][] = [
      [t1, inside],
      [t1, under],
      [t1, erased],
      [t1, aside],
      [t1, letter],
      [t1, letter],
      [t1, unread],
      [t2, agents],
      [t2, gone],
      [t2, shed],
      [t5, aside],
      [t1, t2],
      [t1, bobs],
    ];
    links.forEach(([task, link]) => ev("lead", { op: "task.update", task, link }, { to: ["ann"] }));
    ev("jon", { op: "task.update", task: t1, link: shed, note: "why it matters" }, { to: ["ann"] });
    ev("ann", { op: "task.update", task: t1, link: agents });
    ev("lead", { op: "task.update", task: t1, link: 9_999 });
    ev("lead", { op: "task.update", task: t1, link: 9e15, note: "never noted" });
    ev("jon", { op: "task.update", task: t5, owner: null });
    ev("jon", { op: "task.update", task: t2, owner: "bob" });
  }
  return log.filter((m) => m.seq !== unread);
}

const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));

function answers(state: ChannelState, messages: readonly Message[], now: number) {
  const heard = { all: messages, odd: messages.filter((m) => m.seq % 2 === 1), none: [] };
  const tasks = [...state.tasks.values()].filter((t) => {
    const { request, later } = wordSeqs(state, t);
    return request !== undefined || later.length;
  });
  const owners = [...new Set(tasks.flatMap((t) => (t.owner ? [t.owner] : [])))];
  const person = [...state.members.values()].find((m) => m.kind === "human")?.name;
  const readers = [...new Set([...owners, ...(person ? [person] : []), "nobody"])];
  return Object.entries(heard).flatMap(([held, known]) =>
    readers.map((me) => ({
      held,
      me,
      seqs: startSeqs(state, me),
      start: MAXES.map((max) => startWords(state, me, known, now, max, "mc")),
      bare: MAXES.map((max) => reentryText(state, me, now, max, "kiwi")),
      reentry: MAXES.map((max) => reentryText(state, me, now, max, "kiwi", known)),
      tasks: tasks.map((t) => {
        const words = taskWords(state, t, me, known);
        return { id: t.id, words, thread: [...inThread(state, t.id, known)], lines: requestLines(words, state, me, now, "mc"), show: formatTask(state, t, now, known, me) };
      }),
    })),
  );
}

function handed(state: ChannelState, messages: readonly Message[]) {
  const links = messages.filter((m) => m.ev?.op === "task.update" && "link" in m.ev);
  const shut: ChannelState = { ...state, rooms: new Map([...state.rooms].map(([id, room]) => [id, { ...room, members: [{ name: "jon", pk: pk("jon") }] }])) };
  return ["ann", "bob", "lead", "jon"].map((me) => ({
    me,
    seqs: linkedSeqs(state, me, messages),
    lines: links.map((m) => ({
      seq: m.seq,
      full: handedMessage(m, state, me, messages, NOW, "mc"),
      cut: [3000, 300, 40].map((max) => handedMessage(m, state, me, messages, NOW, "mc", max)),
      bare: handedMessage(m, state, me, [], NOW, "mc"),
    })),
    said: [...state.tasks.values()].map((t) => [state, shut].map((s) => linkedLine(s, t, me, messages[0]!))),
    hut: [...state.tasks.values()].map((t) => linkedLine(state, t, me, messages.find((m) => m.body === HUT)!)),
  }));
}

const own = (["plain", "old", "noted", "linked"] as const).map((name) => {
  const messages = written(name);
  const state = fold(structuredClone(messages), roster, NOW);
  if (state.rejected.size !== (name === "linked" ? 3 : 0)) throw new Error(json([...state.rejected]));
  if (name === "old") {
    const known = messages[messages.length - 30]?.seq ?? 0;
    state.placeOf = new Map([...state.placeOf].filter(([seq]) => seq > known));
    state.trust = new Map([...state.trust].filter(([seq]) => seq > known));
  }
  if (name === "linked") {
    const [agents, aside] = ["an agent's own idea", "By the way, the handle goes on the left."].map((body) => messages.find((m) => m.body === body)?.seq ?? 0);
    state.chatBy.delete(agents!);
    state.trust.delete(agents!);
    state.trust.delete(aside!);
  }
  const lists = ["ann", "bob", "jon", "lead"].map((me) => ({
    me,
    status: formatStatus({ alias: "dev", check: "kiwi/review/test", me, state, online: new Map(), unread: 0, now: NOW }),
    board: reentryText(state, me, NOW, 6000, "kiwi"),
  }));
  return { name, messages, state, now: NOW, answers: answers(state, messages, NOW), handed: name === "linked" ? handed(state, messages) : [], lists };
});
const perTest = new Map<string, number>();
const recorded = cases.flatMap((c, i) => {
  const folded = fold(structuredClone(c.messages), c.roster, c.now, c.roomsFloor, c.guardFloor);
  const said = [...folded.tasks.values()].some((t) => {
    const { request, later } = wordSeqs(folded, t);
    return request !== undefined || later.length;
  });
  const seen = perTest.get(c.test) ?? 0;
  if (!said || seen >= 6) return [];
  perTest.set(c.test, seen + 1);
  const now = Math.max(0, ...c.messages.map((m) => m.ts ?? 0)) + 7_200_000;
  return [{ case: i, now, answers: answers(folded, c.messages, now) }];
});
const long = written("linked").at(-1)!.seq;
const later = (seq: number, over: object): Message => ({ v: 1, id: `m${seq}`, seq, from: "jon", pk: pk("jon"), sigOk: true, kind: "msg", body: "", ts: seq * 100, rts: seq * 100, ...over }) as Message;
const edited = written("linked").filter((m) => m.kind !== "event" && m.from === "jon");
const agedLog = [...written("linked"), ...edited.map((m, i) => later(long + 1 + i, { kind: "event", ev: { op: "msg.edit", seq: m.seq, body: `now ${i}` } })), later(9_000, { body: "much later" })];
let base: FoldBase | undefined;
fold(structuredClone(agedLog), roster, NOW, undefined, undefined, undefined, (b) => void (base = b));
if (base?.edits.length !== 0) throw new Error(`the base keeps ${base?.edits.length} edits`);
const resumed = fold([later(9_001, { body: "later still" })], roster, NOW, undefined, undefined, base);
if (!resumed.olderEdits.size) throw new Error("no old edit is tried");
const forged = agedLog.map((m) => (m.ev?.op === "msg.edit" ? { ...m, from: "kim" } : m));
const unsigned = agedLog.map((m) => (m.ev?.op === "msg.edit" ? { ...m, sigOk: false } : m));
const unread = agedLog.filter((m) => m.ev?.op !== "msg.edit");
const reads = [agedLog, unread, forged, unsigned].map((messages) => ({
  messages,
  words: [...resumed.tasks.values()].map((t) => requestLines(taskWords(resumed, t, "ann", messages), resumed, "ann", NOW, "mc")),
  shown: messages.map((m) => formatMessage(m, resumed.trust.get(m.seq), withEdits(resumed, messages), "ann")),
}));
const aged = { messages: agedLog, edits: base.edits, now: NOW, reads };
const open = json([own.map((o) => [o.answers.filter((a) => !["jon", "kim"].includes(a.me)), o.handed.filter((h) => h.me !== "jon"), o.lists.filter((l) => l.me !== "jon")]), aged.reads[0]!.words]);
if (open.includes(HUT)) throw new Error("the hut's words reach someone outside it");
if (!open.includes("is from a room you are not in") || !json(own.map((o) => o.answers)).includes(HUT)) throw new Error("the hut is not tried");
const board = publicBoard(base);
const outside = fold([later(9_001, { body: "later still" })], roster, NOW, undefined, undefined, board);
const kept = [...outside.tasks.values()].flatMap((t) => [...(t.ask !== undefined ? [t.ask] : []), ...(t.links ?? [])]).filter((seq) => outside.chatBy.has(seq));
if (!kept.some((seq) => outside.chatBy.get(seq) === "bob") || !kept.some((seq) => outside.deleted.has(seq))) throw new Error("the board keeps no author to hide");
const unopened = [...outside.tasks.values()].map((t) => requestLines(taskWords(outside, t, "ann", []), outside, "ann", NOW, "mc"));
if (unopened.flat().some((line) => line.includes(" by "))) throw new Error(unopened.flat().join("\n"));
const text = json({ maxes: MAXES, roster, aged, unopened, own, recorded });
await Bun.write(new URL("request_q.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
console.log(`${recorded.length} recorded cases, ${text.length} bytes`);
