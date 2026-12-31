import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { EVENT_OPS_VERSION, FOLD_RULES, olderRules, PROTOCOL_VERSION, type Event, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { prOfTask } from "@kiwi/core/prs.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import type { StepSpec } from "@kiwi/core/steps.ts";

const T0 = 1_760_000_000_000;
const DAY = 86_400_000;
const R = "o/r";
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const MERGED = "9".repeat(40);
const MERGE: StepSpec = { words: "merge", detector: { kind: "pr-merged" } };
const link = (n: number) => ({ url: `https://github.com/${R}/pull/${n}` });

const ids: Record<string, Identity> = {};
let roster: Roster;
beforeAll(async () => {
  for (const n of ["jow", "lead", "ann", "mac"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jow", pk: ids.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "lead", pk: ids.lead!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "ann", pk: ids.ann!.pk, owner: false, at: 2, active: true, kind: "agent" },
    { name: "mac", pk: ids.mac!.pk, owner: false, at: 3, active: true, kind: "agent" },
  ];
});

async function channel() {
  const log: Message[] = [];
  const clock = { day: 0 };
  const now = () => T0 + clock.day * DAY + log.length * 1_000;
  const ev = async (from: string, e: Event): Promise<number> => {
    const seq = log.length + 1;
    const payload: Payload = { v: PROTOCOL_VERSION, id: `s${seq}`, from, kind: "event", body: "", ts: now(), ops: EVENT_OPS_VERSION, ev: e };
    const p = await sign(ids[from]!, payload);
    log.push({ ...p, seq, rts: p.ts, sigOk: await verify(p) });
    return seq;
  };
  const pr = (number: number, more: Record<string, unknown>) => ev("jow", { op: "github", items: [{ event: "pull_request", repo: R, number, at: now(), ...more }] } as Event);
  const task = (steps?: StepSpec[]) => ev("lead", { op: "task.add", title: "export", owner: "ann", ...(steps ? { review: "mac", steps } : {}) });
  await ev("jow", { op: "repos.set", repos: [R] });
  await ev("jow", { op: "branch.prefix.set", prefix: "T" });
  return { log, clock, now, ev, pr, task };
}

type Channel = Awaited<ReturnType<typeof channel>>;

function baseAt(c: Channel, cut: number): FoldBase {
  const kept: { base?: FoldBase } = {};
  fold(c.log.slice(0, cut), roster, c.now(), null, null, null, (b) => void (kept.base = b));
  if (!kept.base) throw new Error("no base");
  return kept.base;
}

const picked = (s: ChannelState) => [...s.tasks.values()].map((t) => [t.id, prOfTask(s.github, s.branchPrefix, t)?.number]);

function sameFromEveryBase(c: Channel): ChannelState {
  const full = fold(c.log, roster, c.now());
  expect([...full.rejected.values()]).toEqual([]);
  for (let cut = 1; cut < c.log.length; cut++) {
    const s = fold(c.log.slice(cut), roster, c.now(), null, null, baseAt(c, cut));
    expect({ cut, picked: picked(s), tasks: [...s.tasks.values()], rejected: [...s.rejected] }).toEqual({ cut, picked: picked(full), tasks: [...full.tasks.values()], rejected: [] });
  }
  return full;
}

const numbers = (base: FoldBase) => base.github?.prs.map((p) => p.number);

describe("a base keeps every pull request a task can still pick (#3536)", () => {
  test("a long closed one by branch wins over an open one by proof link, from the whole log and from any base", async () => {
    const c = await channel();
    const t = await c.task();
    await c.pr(7, { state: "open", branch: `T${t}-x`, sha: OLD });
    await c.pr(7, { state: "closed", branch: `T${t}-x`, sha: OLD });
    c.clock.day = 40;
    await c.pr(8, { state: "open", branch: "export", sha: NEW });
    await c.ev("ann", { op: "task.update", task: t, state: "doing", proof: link(8) });
    await c.ev("ann", { op: "task.update", task: t, note: "still on it" });
    expect(picked(sameFromEveryBase(c))).toEqual([[t, 7]]);
    expect(numbers(baseAt(c, c.log.length))).toEqual([7, 8]);
  });

  test("a landing looks at a pull request merged long ago, by branch or by proof link, whatever the base", async () => {
    const c = await channel();
    const byBranch = await c.task([MERGE]);
    const byProof = await c.task([MERGE]);
    await c.pr(7, { state: "open", branch: `T${byBranch}-x`, sha: OLD });
    await c.pr(8, { state: "open", branch: "export", sha: NEW });
    await c.ev("ann", { op: "task.update", task: byProof, proof: link(8) });
    await c.pr(7, { state: "closed", merged: true, merge: MERGED, branch: `T${byBranch}-x`, sha: OLD });
    await c.pr(8, { state: "closed", merged: true, merge: MERGED, branch: "export", sha: NEW });
    c.clock.day = 40;
    for (const [t, sha] of [
      [byBranch, OLD],
      [byProof, NEW],
    ] as const) {
      await c.ev("ann", { op: "task.update", task: t, state: "review", at: sha });
      await c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: sha });
    }
    await c.ev("ann", { op: "task.landed", task: byBranch, step: "s1", artifact: { kind: "pr", repo: R, pr: 7, sha: OLD } });
    await c.ev("ann", { op: "task.landed", task: byProof, step: "s1", artifact: { kind: "pr", repo: R, pr: 8, sha: NEW } });
    const s = sameFromEveryBase(c);
    expect([...s.tasks.values()].map((t) => t.state)).toEqual(["done", "done"]);
  });

  test("a merged one that no unfinished task can pick leaves only its number, and a late report doesn't open it again", async () => {
    const c = await channel();
    const t = await c.task();
    const mine = { branch: `T${t}-x`, sha: OLD };
    const start = c.now();
    await c.pr(7, { state: "open", ...mine, happened: start });
    await c.pr(7, { state: "closed", merged: true, merge: MERGED, ...mine, happened: start + 2_000 });
    await c.pr(8, { state: "closed", merged: true, merge: MERGED, branch: "export", sha: NEW, happened: start });
    await c.ev("jow", { op: "task.update", task: t, state: "done", close: "shipped" });
    expect(numbers(baseAt(c, c.log.length))).toEqual([7, 8]);
    c.clock.day = 40;
    await c.ev("lead", { op: "task.add", title: "next" });
    const base = baseAt(c, c.log.length);
    expect(base.github).toMatchObject({ prs: [], mergedBefore: [{ repo: R, numbers: [7, 8] }] });
    await c.pr(7, { state: "open", ...mine, happened: start + 1_000 });
    await c.ev("lead", { op: "task.add", title: "one more" });
    for (let cut = 1; cut < c.log.length; cut++) {
      const s = fold(c.log.slice(cut), roster, c.now(), null, null, baseAt(c, cut));
      expect({ cut, open: [...s.github.prs.values()].filter((p) => p.state === "open") }).toEqual({ cut, open: [] });
    }
    const again: { base?: FoldBase } = {};
    fold([], roster, c.now(), null, null, base, (b) => void (again.base = b));
    expect(again.base?.github?.mergedBefore).toEqual([{ repo: R, numbers: [7, 8] }]);
  });

  test("one closed without a merge keeps its whole record, so opened again it is the one it was, also in a report that leaves something out", async () => {
    for (const left of ["nothing", "branch", "sha"]) {
      const c = await channel();
      const t = await c.task([MERGE]);
      await c.pr(7, { state: "closed", branch: `T${t}-x`, sha: OLD });
      c.clock.day = 40;
      await c.ev("ann", { op: "task.update", task: t, state: "review", at: NEW });
      await c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: NEW });
      await c.pr(7, { state: "open", ...(left === "branch" ? {} : { branch: `T${t}-x` }), ...(left === "sha" ? {} : { sha: OLD }) });
      await c.ev("ann", { op: "task.update", task: t, note: "opened again" });
      const s = sameFromEveryBase(c);
      expect({ left, picked: picked(s), state: s.tasks.get(t)?.state }).toEqual({ left, picked: [[t, 7]], state: "landing" });
    }
  });

  test("a task closed long ago keeps its proof links, so opened again it finds its pull request", async () => {
    const c = await channel();
    const t = await c.task();
    await c.pr(8, { state: "open", branch: "export", sha: NEW });
    await c.ev("ann", { op: "task.update", task: t, proof: link(8) });
    await c.ev("jow", { op: "task.update", task: t, state: "done", close: "later" });
    c.clock.day = 40;
    await c.ev("lead", { op: "task.add", title: "next" });
    const cut = c.log.length;
    await c.ev("jow", { op: "task.update", task: t, state: "doing" });
    const base = baseAt(c, cut);
    expect(base.tasks.find((x) => x.id === t)).toMatchObject({ state: "done", notes: [], proof: [link(8)] });
    const s = fold(c.log.slice(cut), roster, c.now(), null, null, base);
    expect(prOfTask(s.github, s.branchPrefix, s.tasks.get(t)!)?.number).toBe(8);
  });

  test("a base from before says so, stays marked older when it is folded on, and is read without the list of numbers", async () => {
    const c = await channel();
    const t = await c.task();
    await c.pr(7, { state: "open", branch: `T${t}-x`, sha: OLD });
    const now = baseAt(c, c.log.length);
    expect(olderRules(now)).toBe(false);
    const before = { ...now, rules: FOLD_RULES - 1 };
    const next: { base?: FoldBase } = {};
    const s = fold([], roster, c.now(), null, null, before, (b) => void (next.base = b));
    expect([olderRules(before), next.base?.rules, picked(s)]).toEqual([true, FOLD_RULES - 1, [[t, 7]]]);
  });
});
