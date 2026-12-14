import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, type Event, type Kind, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts";
import type { SeatRecord } from "../src/config.ts";
import type { Liveness } from "../src/hold.ts";
import { boundSeats, listedSeats, seatListLines } from "../src/seat-list.ts";
import { openAt, openTag } from "@kiwi/core/open-link.ts";

const NAMES = ["jon", "owl", "win", "mac"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<string, Identity> = {};
beforeAll(async () => {
  for (const n of NAMES) ids[n] = await generateIdentity(n);
});

const NOW = 10_000;

const roster: Roster = [
  { name: "jon", pk: "", owner: true, at: 0, active: true, kind: "human" },
  { name: "owl", pk: "", owner: false, at: 1, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: "", owner: false, at: 2, active: true, kind: "agent" },
  { name: "mac", pk: "", owner: false, at: 3, active: true, kind: "agent" },
];

function channel() {
  const log: Message[] = [];
  const say = async (from: Name, kind: Kind, body: string, extra: Partial<Pick<Message, "to" | "ev" | "holds">> = {}): Promise<Message> => {
    const seq = log.length + 1;
    const payload: Payload = { v: PROTOCOL_VERSION, id: `s${seq}`, from, kind, body, ts: seq, ...extra };
    const p = await sign(ids[from]!, payload);
    const m = { ...p, seq, rts: seq, sigOk: await verify(p) };
    log.push(m);
    return m;
  };
  const ev = (from: Name, e: Event) => say(from, "event", "", { ev: e });
  const add = async (owner: Name, title: string): Promise<number> => (await ev("owl", { op: "task.add", title, owner })).seq;
  const start = (from: Name, task: number) => ev(from, { op: "task.update", task, state: "doing" });
  const state = (): ChannelState =>
    fold(
      log,
      roster.map((r) => ({ ...r, pk: ids[r.name]!.pk })),
      NOW,
    );
  return { say, ev, add, start, state };
}

const ALIVE: Liveness = { kind: "alive" };
const DEAD: Liveness = { kind: "dead" };

const seat = (as: string, alias: string, pid?: number): SeatRecord => ({ alias, as, harness: "claude", session: `session-${as}`, ...(pid ? { pid } : {}) });

const cfg: Parameters<typeof boundSeats>[0] = {
  channels: { here: { roomId: "ab".repeat(16), relay: "https://relay.example" }, there: { roomId: "cd".repeat(16), relay: "https://relay.example" } },
  bindings: {
    "/home/dev/code/app": [seat("win", "here", 101), seat("mac", "here", 102)],
    "/home/dev/code/site": seat("owl", "there", 103),
    "/home/dev/code/gone": seat("zed", "closed", 104),
  },
};

const TAG = await openTag("ab".repeat(16));
const TAGS = new Map([["here", TAG]]);

const live =
  (dead: readonly number[] = []) =>
  (b: SeatRecord): Liveness =>
    b.pid && dead.includes(b.pid) ? DEAD : ALIVE;

describe("the seats this computer holds", () => {
  test("come from every folder, with the folder and whether the session still runs; a seat of a channel this computer left is out", () => {
    const seats = boundSeats(cfg, live([102]));
    expect(seats.map((s) => [s.folder, s.seat.as, s.running])).toEqual([
      ["/home/dev/code/app", "win", true],
      ["/home/dev/code/app", "mac", false],
      ["/home/dev/code/site", "owl", true],
    ]);
  });

  test("a seat bound in two folders is listed once: the record that runs, else the newest", () => {
    const twice = {
      channels: cfg.channels,
      bindings: {
        "/home/dev/code": { ...seat("win", "here", 201), at: 5 },
        "/home/dev/code/app": [
          { ...seat("win", "here", 202), at: 2 },
          { ...seat("mac", "here", 203), at: 1 },
        ],
        "/home/dev/code/old": { ...seat("mac", "here", 204), at: 9 },
      },
    };
    expect(boundSeats(twice, live([201, 203, 204])).map((s) => [s.seat.as, s.folder, s.seat.pid, s.running])).toEqual([
      ["win", "/home/dev/code/app", 202, true],
      ["mac", "/home/dev/code/old", 204, false],
    ]);
  });
});

describe("what kiwi seat list says of each seat", () => {
  test("working names the task and its title; idle names none", async () => {
    const c = channel();
    const t = await c.add("win", "ship the list");
    await c.start("win", t);
    const out = listedSeats(boundSeats(cfg, live()), new Map([["here", c.state()]]), TAGS, NOW);
    expect(out[0]).toEqual({
      channel: "here",
      handle: "win",
      folder: "/home/dev/code/app",
      harness: "claude",
      model: null,
      pid: 101,
      session: "session-win",
      running: true,
      role: null,
      state: "working",
      task: { id: `T${t}`, title: "ship the list" },
      gate: null,
      link: `kiwi://open/${TAG}?task=T${t}`,
      stale: false,
    });
    expect(out[1]).toMatchObject({ handle: "mac", state: "idle", task: null, gate: null, link: null, stale: false });
  });

  test("waiting on a person's decision carries the ask and who answers it", async () => {
    const c = channel();
    const t = await c.add("win", "pick a name");
    await c.start("win", t);
    const ask = await c.say("win", "ask", "seat list or seats?", { to: ["jon"], holds: [t] });
    const [win] = listedSeats(boundSeats(cfg, live()), new Map([["here", c.state()]]), TAGS, NOW);
    expect(win).toMatchObject({ state: "waiting", task: { id: `T${t}`, title: "pick a name" }, gate: { kind: "decision", ask: ask.seq, by: "jon" }, link: `kiwi://open/${TAG}?ask=${ask.seq}` });
    expect(openAt(win?.link ?? "")).toEqual({ channel: TAG, item: { ask: ask.seq } });
    expect(win?.gate?.text).toContain(`#${ask.seq}`);
  });

  test("a running seat whose channel didn't answer is stale, with no state; one that isn't running is neither", () => {
    const out = listedSeats(boundSeats(cfg, live([102])), new Map([["here", null]]), TAGS, NOW);
    expect(out[0]).toMatchObject({ handle: "win", running: true, state: null, task: null, stale: true });
    expect(out[1]).toMatchObject({ handle: "mac", running: false, state: null, task: null, stale: false });
    expect(out[2]).toMatchObject({ handle: "owl", channel: "there", running: true, stale: true });
  });

  test("a seat whose member left the channel has no state", async () => {
    const c = channel();
    await c.say("owl", "msg", "hello");
    const gone = boundSeats({ channels: cfg.channels, bindings: { "/home/dev/code/app": seat("zed", "here", 105) } }, live());
    expect(listedSeats(gone, new Map([["here", c.state()]]), TAGS, NOW)[0]).toMatchObject({ handle: "zed", running: true, state: null, stale: false });
  });

  test("nothing in the output but what the contract names: no key, no room id, no relay", async () => {
    const c = channel();
    const out = listedSeats(boundSeats(cfg, live()), new Map([["here", c.state()]]), TAGS, NOW);
    const keys = ["channel", "folder", "gate", "handle", "harness", "link", "model", "pid", "role", "running", "session", "stale", "state", "task"];
    for (const s of out) expect(Object.keys(s).sort()).toEqual(keys);
    expect(JSON.stringify(out)).not.toContain("relay.example");
    expect(JSON.stringify(out)).not.toContain("ab".repeat(16));
  });
});

describe("the lines a person reads", () => {
  test("say who, where, the process and what it's doing", async () => {
    const c = channel();
    const t = await c.add("win", "ship the list");
    await c.start("win", t);
    const lines = seatListLines(listedSeats(boundSeats(cfg, live([103])), new Map([["here", c.state()]]), TAGS, NOW));
    expect(lines).toEqual([`@win in "here" (pid 101): working on T${t} "ship the list"`, '@mac in "here" (pid 102): idle', '@owl in "there" (pid 103): not running']);
  });
});
