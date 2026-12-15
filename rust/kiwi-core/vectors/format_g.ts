// Writes format_g.json.gz: what the TypeScript message, lead, hold, charter and hand-over
// lines say (deliveredMessage, messageHead, leadLine, holdLine, charterLines, handedNote),
// over every message and channel state recorded in fold.json.gz, over states with a hold,
// a charter, a lead off duty and tap-to-answer patched in, and over made-up messages with
// long text, unicode, attachments and missing fields.
// tests/format_g_vectors.rs reads each case's messages and state from fold.json.gz, applies
// the same patches, and must answer the same.
// Run from the repo root: bun rust/kiwi-core/vectors/format_g.ts
import { fold } from "../../../packages/core/src/state/fold.ts";
import { charterLines, deliveredMessage, handedNote, holdLine, leadLine, messageHead } from "../../../packages/core/src/format.ts";
import { handedOver, handedTo } from "../../../packages/core/src/state/asks.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";
import type { Message, Trust } from "../../../packages/core/src/protocol.ts";

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const MIN = 60_000;
const THROWS = "(throws)";
const undef = <T>(x: T | undefined | null): T | null => (x === undefined ? null : x);
const tryIt = (f: () => string | null): string | null => {
  try {
    return f();
  } catch {
    return THROWS;
  }
};
// A `re` Rust reads differently (not an array of whole numbers) is left out of the message views.
const oddRe = (m: Message): boolean => m.re !== undefined && !(Array.isArray(m.re) && m.re.every((n) => Number.isSafeInteger(n)));

function folded(c: Case): ChannelState | null {
  if (!c.state) return null;
  try {
    return fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    return null;
  }
}

function seats(state: ChannelState): (string | null)[] {
  const ms = [...state.members.values()];
  const agent = ms.find((m) => m.kind === "agent" && m.name !== state.lead)?.name;
  const human = ms.find((m) => m.kind === "human")?.name;
  return [...new Set([null, state.lead ?? ms[0]?.name ?? null, agent ?? null, human ?? null])];
}

function lines(state: ChannelState, mes: string[], now: number) {
  return {
    now,
    named: mes,
    lead: mes.map((me) => undef(leadLine(state, me))),
    hold: [undef(holdLine(state, now)), undef(holdLine(state, now + 3 * 24 * 60 * MIN))],
    charter: undef(charterLines(state)),
    handed: mes.map((me) => {
      const first = handedTo(state, me)[0]?.ask.seq;
      return [undef(handedNote(state, me, "kiwi", [], now)), undef(handedNote(state, me, "mc -c x", first === undefined ? [] : [first], now + 7 * MIN))];
    }),
  };
}

// ---- every recorded message, delivered to a few seats ----
const recorded: unknown[] = [];
const statesOf = new Map<number, ChannelState>();
cases.forEach((c, i) => {
  const state = folded(c);
  if (!state) return;
  statesOf.set(i, state);
  const mes = seats(state);
  const base = Math.max(0, ...c.messages.map((m) => m.ts ?? 0));
  const msgs = c.messages.map((m, at) => {
    if (oddRe(m)) return null;
    const trust = state.trust.get(m.seq);
    const odd: Trust | undefined = at % 7 === 3 ? "forged" : at % 7 === 5 ? "refused" : at % 7 === 6 ? "verified" : undefined;
    return {
      at,
      trust: undef(trust),
      seen: mes.map((me) => tryIt(() => deliveredMessage(m, "kiwi", trust, state, me ?? undefined))),
      bare: tryIt(() => deliveredMessage(m, "mc", undefined)),
      odd: odd ? [odd, tryIt(() => messageHead(m, odd, state, mes[1] ?? undefined))] : null,
    };
  });
  recorded.push({ case: i, mes, msgs, lines: lines(state, [...mes.filter((x): x is string => !!x), "nobody"], base + 5 * MIN) });
});

// ---- recorded states with a hold, charter, lead change or tap-to-answer patched in ----
// tests/format_g_vectors.rs sets the same fields on the JSON state.
const T0 = Date.parse("2026-12-01T10:00:00Z");
const LONG = `${"word ".repeat(80)}éçü 日本語 🙂‍↔️ \u001b[2J‮trap`;
type Patch = Record<string, unknown>;
// Open asks handed over to `lead` and `a` by their own askers, and some that aren't.
const handedAsks = (lead: string, a: string, b: string): Message[] => {
  const ask = (seq: number, from: string, to: string[], body: string, rts?: number) =>
    ({ v: 1, id: `h${seq}`, from, to, kind: "blocking", body, ts: T0 - seq * MIN, seq, sigOk: true, ...(rts ? { rts } : {}) }) as unknown as Message;
  const look = (from: string) => handedOver(from, "Which look?", { choices: ["A: glass", "B: flat"], holds: ["T7"], decision: "taste" });
  const sign = (from: string) => handedOver(from, "Sign the build", { holds: ["T8"], step: { why: "the release waits", needsPerson: "the key is on a Mac" } });
  return [
    ask(30, b, [lead, a], sign(b)),
    ask(12, a, [lead], look(a), T0 - 200 * MIN),
    ask(20, b, [lead], "Ship it?"),
    ask(25, "otter", [lead, a], look("wren")),
    ask(40, b, [a], look(b)),
    ask(41, lead, [a], look(lead)),
  ];
};
const patchesFor = (state: ChannelState): Patch[] => {
  const names = [...state.members.keys()];
  const [a = "ana", b = "bo"] = names.filter((n) => n !== state.lead);
  const lead = state.lead ?? a;
  return [
    { hold: { by: "owner", at: T0 }, charter: { text: "Ship v2.\r\nNothing in prod.\u0007\n  indented", by: "owner", at: T0 } },
    { hold: { by: `own\u001ber\n${"x".repeat(60)}`, at: 0, note: LONG }, charter: { text: "", by: "owner", at: 0 } },
    { hold: { by: "x", at: T0 - 90 * MIN, note: "" }, charter: { text: LONG, by: "owner", at: T0 } },
    { lead: a, homeLead: lead, duty: { lead: a, since: 3, by: lead } },
    { lead: lead, homeLead: lead, duty: { lead: lead, since: 3, by: lead } },
    { lead: b, homeLead: "", duty: { lead: b, since: 3, by: b } },
    { lead: a, homeLead: b, duty: null },
    { lead: "", homeLead: a, duty: { lead: "", since: 1, by: a } },
    { tapToAnswer: true },
    { openAsks: handedAsks(lead, a, b) },
  ];
};
const patched: unknown[] = [];
const wanted = (s: ChannelState) => s.members.size >= 2;
let picked = 0;
for (const [i, base] of statesOf) {
  if (!wanted(base) || (i % 37 !== 0 && !(base.tapToAnswer || base.openAsks.some((a) => a.esc)))) continue;
  if (picked++ >= 40) break;
  const c = cases[i]!;
  for (const patch of patchesFor(base)) {
    const state = folded(c)!;
    Object.assign(state, patch);
    const mes = seats(state);
    const named = [...new Set([...mes.filter((x): x is string => !!x), ...state.openAsks.map((a) => a.from), "nobody"])].slice(0, 6);
    // Replies typed to the open asks, from someone else, so tap-to-answer notes show.
    const replies = state.openAsks.slice(0, 4).map(
      (a, k) =>
        ({ v: 1, id: `r${k}`, from: named.find((n) => n !== a.from) ?? "zed", kind: k % 2 ? "msg" : "ask", body: "B, because\nit's simpler", ts: T0, seq: 800_000 + k, sigOk: true, re: [a.seq, 1] }) as unknown as Message,
    );
    patched.push({
      case: i,
      patch,
      named,
      lines: lines(state, named, T0 + 2 * MIN),
      replies: replies.map((m) => ({ m, seen: [...new Set([...state.openAsks.map((a) => a.from), ...named])].slice(0, 6).map((me) => [me, tryIt(() => deliveredMessage(m, "kiwi", undefined, state, me))]) })),
    });
  }
}

// ---- made-up messages: long text, unicode, attachments, missing fields ----
let seq = 900_000;
const msg = (x: Record<string, unknown>): Message => ({ v: 1, id: `m${seq}`, from: "ana", kind: "msg", body: "hi", ts: T0, seq: seq++, sigOk: true, ...x }) as unknown as Message;
const MB = 1024 * 1024;
const made: Message[] = [
  msg({}),
  msg({ body: "" }),
  msg({ body: `${"long line ".repeat(600)}\nsecond\r\nthird\rfourth\u0000​ end 🙂 日本語 ${"é".repeat(300)}` }),
  msg({ body: "a\n\nb\n", to: ["*"] }),
  msg({ to: [], re: [] }),
  msg({ to: ["bo", `x\ny${"z".repeat(50)}`], re: [3, 4, 5] }),
  msg({ from: `ev\u001bil\n${"n".repeat(60)}`, kind: `weird\nkind-${"k".repeat(30)}` }),
  msg({ kind: "ask", esc: true, choices: ["A: glass", `B: ${"flat ".repeat(60)}`, "C: ‮odd\nline"] }),
  msg({ kind: "ask", choices: [] }),
  msg({ handoff: { url: "https://x.example/a", vendor: "x", expiresAt: T0 } }),
  msg({ step: { why: "w", needsPerson: "n" } }),
  msg({ stepReply: { outcome: "done", step: 4 } }),
  msg({ stepReply: { step: 4 } }),
  msg({ kind: "done", task: 1 }),
  msg({ room: "" }),
  msg({ room: "side" }),
  msg({ imgs: [{ name: "shot.png", mime: "image/png", data: "A".repeat(1000) }] }),
  msg({ body: "see [image: shot.png] here", imgs: [{ name: "shot.png", mime: "image/png", data: "QUJD" }] }),
  msg({ body: "see [image: shot.png]", imgs: [{ name: "shot.png", mime: "image/png", data: "QUJD" }, { name: "shot.png", mime: "image/png", data: "QUJDRA==" }] }),
  msg({ body: `[image: ${"n".repeat(80)}]`, imgs: [{ name: "n".repeat(120), mime: "image/png", data: "" }] }),
  msg({ body: "[image: a\tb]", imgs: [{ name: "a\tb", mime: "image/png", data: "QQ==" }, { name: "ü\nx", mime: "image/png", data: "😀😀😀😀" }] }),
  msg({ imgs: [0, 1023, 1536, MB - 1, MB, 1.25 * MB, 1.05 * MB, 5 * MB + 52_429, 10 * MB + 104_858, 1_153_434].map((size, k) => ({ name: `r${k}.png`, mime: "image/png", ref: { id: "f".repeat(64), key: "k", size } })) }),
  msg({ imgs: [{ name: "noref.png", mime: "image/png" }, { name: "nullref.png", mime: "image/png", ref: null }] }),
  msg({ files: [{ name: "notes.txt", mime: "text/plain", size: 12, pieces: [] }] }),
  msg({ files: [{ name: "big.bin", mime: "x", size: 3 * MB + 1, pieces: [] }, { name: "nosize.bin", mime: "x", pieces: [] }, { name: "half.bin", mime: "x", size: 512, pieces: [] }] }),
  msg({ body: "[file: b.csv] and [image: a.png]", imgs: [{ name: "a.png", mime: "image/png", data: "QUJD" }], files: [{ name: "b.csv", mime: "text/csv", size: 1536, pieces: [] }] }),
  msg({ imgs: [], files: [] }),
  msg({ kind: "event", body: "Fixed it.", ev: { op: "task.update", task: 1, body: "review" } }),
  msg({ kind: "event", body: "   ", ev: { op: "task.update", task: 1, body: "review" } }),
  msg({ kind: "event", body: "x", ev: { op: "no.such.op" } }),
  msg({ kind: "event", body: "plain event body", imgs: [{ name: "i.png", mime: "image/png", data: "QQ==" }] }),
  msg({ kind: "event", body: "", ev: { op: "spec.approve", ask: 1 } }),
];
const synth: unknown[] = [];
const states: [number | null, ChannelState | undefined][] = [[null, undefined]];
for (const [i, s] of statesOf) {
  if (states.length >= 6) break;
  if (s.rooms.size > 1 && s.members.size > 2 && states.length < 3) states.push([i, s]);
  else if (s.members.size > 3 && s.lead && states.length >= 3 && i % 3 === 0) states.push([i, s]);
}
for (const [i, state] of states) {
  const mes: (string | null)[] = state ? seats(state) : [null, "ana"];
  synth.push({
    case: i,
    mes,
    msgs: made.map((m) => ({
      m,
      seen: mes.map((me) => tryIt(() => deliveredMessage(m, "kiwi -c pics --as eye", state?.trust.get(m.seq), state, me ?? undefined))),
      heads: (["forged", "refused", "verified"] as Trust[]).map((t) => tryIt(() => messageHead(m, t, state, mes[1] ?? undefined))),
    })),
  });
}

const text = JSON.stringify({ recorded, patched, synth });
await Bun.write(new URL("format_g.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
const count = (xs: unknown[], f: (x: never) => number) => xs.reduce<number>((n, x) => n + f(x as never), 0);
console.log(
  `recorded ${recorded.length} states, ${count(recorded, (r: { msgs: unknown[] }) => r.msgs.length)} messages; patched ${patched.length}; synth ${synth.length}x${made.length}; ${text.length} bytes raw`,
);
