import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { openSession } from "../agent.ts";
import { Cursor, home, loadConfig, type ChannelConfig } from "../config.ts";
import { wakeOn } from "../daemon/reach.ts";
import { reportUnarmed } from "../daemon/rpc.ts";
import { appendWakeRow } from "../daemon/wake.ts";
import { handedNote, messageHead } from "@kiwi/core/format.ts";
import { handedMessage } from "@kiwi/core/request.ts";
import type { ChannelState } from "@kiwi/core/state.ts";
import { docWakeLine } from "../agent/docs.ts";
import { pendingDocWakes, tellDocWakes } from "../config/doc-wakes.ts";
import { markSeen } from "../config/cursors.ts";
import { claimTaken, type Binding, type Here } from "../seats.ts";
import { handOver, seatBudget, withHanded } from "./answer.ts";
import { answeringNow, deliveredInProcess, noteDelivered, noteHeard, notePending, reachOf, settlePending } from "./delivered.ts";
import { hooksListen, installedListenSeconds } from "./install/claude.ts";
import { loopDelivery } from "./loop-wait.ts";
import { mimoInstalled } from "./install/mimo.ts";
import { piInstalled } from "./install/pi.ts";
import type { ListenerHolder } from "../daemon/protocol.ts";
import { alive, isListening, takeListenSlot } from "./listeners.ts";
import { LISTEN_SECONDS, mcFor } from "./self.ts";
import { takenText } from "./taken.ts";

export interface Served {
  b: Binding;
  cfg: ChannelConfig;
}

export function listenHead(alias: string, mc: string, share: number, messages = true): string {
  const full = messages
    ? `New Kiwi Channels messages for you (${alias}). Handle them; answer with \`${mc} reply N "…"\`:`
    : `New lines for you in Kiwi Channels (${alias}) that aren't messages. Each says what to do next:`;
  if (full.length + 2 <= share) return full;
  const short = `New Kiwi Channels messages (${alias}):`;
  return short.length + 2 <= share ? short : short.slice(0, Math.max(0, share - 2));
}

interface Heard {
  seq: number | null;
  text: (max: number) => string;
  head: number;
  block?: string;
}

const ANSWERED_WAIT_MS = 20_000;
const DOC_POLL_MS = 1_000;
const SLOT_RETRY_FIRST_MS = 2_000;
const SLOT_RETRY_MAX_MS = 60_000;
// A daemon that stays out of reach ends the hook after these tries (about two minutes), so a hook
// on a computer whose daemon can't start doesn't wait, and start daemons, for the session's life.
const SLOT_RETRIES = 6;

const tune = Effect.fn("Hooks.tune")(function* ({ b, cfg }: Served, who: Here, woke: Effect.Effect<void, never, Scope.Scope>) {
  const s = yield* openSession(b.alias, cfg, b.as);
  const real = yield* Cursor;
  let at = Math.max(yield* s.cursor(), deliveredInProcess(b.alias, b.as, who.session ?? "", who.harness === "claude" ? who.pid : undefined));
  const from = at;
  const peek = Cursor.of({ read: () => Effect.succeed(at), write: (_c, _a, seq) => Effect.sync(() => void (at = Math.max(at, seq))), seen: real.seen, markSeen: () => Effect.void });
  const got: Heard[] = [];
  const mc = mcFor(b.alias, b.as, process.cwd(), who);
  let seen: Pick<ChannelState, "openAsks" | "leadAsks" | "lead"> | null = null;
  const hearing = s
    .listen(
      (m, state) =>
        Effect.andThen(
          Effect.map(s.linkedMessages([m], state), (linked) => {
            seen = state;
            const text = (max: number) => handedMessage(m, state, s.me, linked, Date.now(), mc, max);
            got.push({ seq: m.seq, text, head: messageHead(m, state.trust.get(m.seq), state, s.me).length + 2 });
          }),
          woke,
        ),
      {
        ...loopDelivery(),
        onNotice: (text) =>
          Effect.andThen(
            Effect.sync(() => void got.push({ seq: null, text: () => `* ${text}`, head: text.length + 2 })),
            woke,
          ),
        marks: false,
      },
    )
    .pipe(Effect.provideService(Cursor, peek));
  const pulled = new Set<string>();
  const pullDocs = Effect.gen(function* () {
    const fresh = pendingDocWakes(b.alias, b.as).filter((w) => !pulled.has(w.block));
    if (!fresh.length) return;
    for (const w of fresh) {
      pulled.add(w.block);
      const text = docWakeLine(w, mc);
      got.push({ seq: null, text: () => text, head: (text.split("\n")[0] ?? "").length + 2, block: w.block });
    }
    yield* woke;
  });
  const docsHeard = Effect.forever(Effect.andThen(pullDocs, Effect.sleep(DOC_POLL_MS)));
  const hearingAll = Effect.raceFirst(hearing, docsHeard);
  const dropShown = Effect.gen(function* () {
    const shown = (yield* real.read(b.alias, b.as)) ?? 0;
    const seen = yield* real.seen(b.alias, b.as);
    const waiting = new Set(pendingDocWakes(b.alias, b.as).map((w) => w.block));
    const left = got.filter((g) => (g.block !== undefined ? waiting.has(g.block) : g.seq === null || (g.seq > shown && !seen.has(g.seq))));
    got.splice(0, got.length, ...left);
    at = Math.max(at, shown);
  });
  const waits = (shown: readonly number[] = []) => (seen === null ? null : handedNote(seen, s.me, mc, shown));
  return { b, got, hearing: hearingAll, dropShown, from, reached: () => at, still: s.unheld, waits };
});

export function holderWords(h: ListenerHolder | null): string {
  if (!h) return "a listener the daemon didn't name";
  const parts = [h.session ? `session ${h.session}` : "no session", h.pid ? `${h.harness ?? "harness"} pid ${h.pid}` : null, h.proc ? `listener pid ${h.proc.pid}` : null];
  return parts.filter((p) => p !== null).join(", ");
}

type Tuned = Effect.Success<ReturnType<typeof tune>> & { release: () => void };
type Arming = { kind: "armed"; tuned: Tuned } | { kind: "not-needed" } | { kind: "failed"; b: Binding; why: string };

const arm = Effect.fn("Hooks.arm")(function* (seat: Served, who: Here, woke: Effect.Effect<void, never, Scope.Scope>) {
  const { b } = seat;
  if (!wakeOn(loadConfig(), b.alias, b.as) || isListening(b.alias, b.as)) return { kind: "not-needed" } satisfies Arming;
  const slot = yield* Effect.promise(() => takeListenSlot(b.alias, b.as, who.session ?? "")).pipe(
    Effect.repeat({
      while: (got) => got.kind === "unreachable" && (!who.pid || alive(who.pid)),
      times: SLOT_RETRIES,
      schedule: Schedule.min([Schedule.exponential(SLOT_RETRY_FIRST_MS), Schedule.spaced(SLOT_RETRY_MAX_MS)]),
    }),
  );
  if (slot.kind === "unreachable") return { kind: "not-needed" } satisfies Arming;
  if (slot.kind === "taken") return { kind: "failed", b, why: `the listen slot for ${b.as} in ${b.alias} is held by ${holderWords(slot.holder)}` } satisfies Arming;
  const release = () => slot.slot.close();
  yield* Effect.addFinalizer(() => Effect.sync(release));
  return yield* tune(seat, who, woke).pipe(
    Effect.map((tuned): Arming => ({ kind: "armed", tuned: { ...tuned, release } })),
    Effect.catchCause(() => Effect.sync((): Arming => (release(), { kind: "failed", b, why: `it couldn't open ${b.alias} to listen` }))),
  );
});

/**
 * Whether the session this listener serves still runs: its harness process when the harness named
 * it, else the process that started this hook. A listener whose parent has gone (it was handed to
 * init) serves nobody and ends, instead of waiting out its days.
 */
export function sessionUp(pid: number | undefined, parent: number, ppid: () => number = () => process.ppid, isAlive: (pid: number) => boolean = alive): boolean {
  if (pid) return isAlive(pid);
  const now = ppid();
  return now === parent && now > 1;
}

export type Handoff = { kind: "at-once" } | { kind: "acked"; landed: string | null };

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function handoffFrom(landed: unknown): Handoff {
  if (landed === undefined) return { kind: "at-once" };
  return { kind: "acked", landed: typeof landed === "string" && TOKEN.test(landed) ? landed : null };
}

export interface Refused {
  tries: number;
  error: string;
}

export function refusedFrom(value: unknown): Refused | null {
  if (typeof value !== "object" || value === null) return null;
  const tries = "tries" in value ? value.tries : undefined;
  const error = "error" in value ? value.error : undefined;
  if (typeof tries !== "number" || !Number.isInteger(tries) || tries < 1 || typeof error !== "string") return null;
  return { tries, error: error.replace(/\s+/g, " ").trim().slice(0, 200) };
}

function refusedWhy({ tries, error }: Refused): string {
  return `MiMoCode refused the wake ${tries === 1 ? "once" : `${tries} times`} before it landed: ${error || "no reason given"}`;
}

export const listen = Effect.fn("Hooks.listen")(function* (served: readonly Served[], who: Here, handoff: Handoff, refused: Refused | null = null) {
  const extension = who.harness === "pi" || who.harness === "mimo";
  const via = who.harness === "mimo" ? "mimo-plugin" : who.harness === "pi" ? "pi-extension" : null;
  if (handoff.kind === "acked" && handoff.landed !== null)
    for (const { b } of served) {
      const settled = settlePending(b.alias, b.as, who.session ?? "", handoff.landed);
      if (settled !== null && refused && via) appendWakeRow(home(), { at: Date.now(), alias: b.alias, agent: b.as, via, unread: 0, result: "failed", why: refusedWhy(refused), cursor: settled });
    }
  if (who.harness === "pi" ? !piInstalled() : who.harness === "mimo" ? !mimoInstalled() : !hooksListen()) return 0;
  if (handoff.kind === "at-once" || who.harness === "pi") {
    const lost = takenText(
      claimTaken(
        who.session,
        served.map((s) => s.b),
      ),
      loadConfig().channels,
    );
    if (lost !== null) {
      try {
        writeSync(2, `${lost}\n`);
      } catch {
        return 0;
      }
      return 2;
    }
  }
  let enough = yield* Deferred.make<void>();
  let heard = 0;
  const woke = Effect.suspend(() => {
    heard += 1;
    return heard === 1 ? Effect.asVoid(Effect.forkScoped(Effect.andThen(Effect.sleep(400), Deferred.succeed(enough, undefined)))) : Effect.void;
  });
  const arming = yield* Effect.forEach(served, (seat) => arm(seat, who, woke).pipe(Effect.catchCause(() => Effect.succeed<Arming>({ kind: "failed", b: seat.b, why: "it couldn't start" }))));
  const failedArms = arming.flatMap((a) => (a.kind === "failed" ? [a] : []));
  for (const a of failedArms)
    appendWakeRow(home(), { at: Date.now(), alias: a.b.alias, agent: a.b.as, via: via ?? "hooks", unread: 0, result: "failed", why: `the hook listener didn't arm: ${a.why}`, cursor: 0 });
  yield* Effect.forEach(failedArms, (a) => Effect.promise(() => reportUnarmed(a.b.alias, a.b.as, a.why).catch(() => {})), { discard: true });
  const armed = arming.flatMap((a) => (a.kind === "armed" ? [a.tuned] : []));
  let failed = 0;
  const hear = ({ hearing, release }: (typeof armed)[number]) =>
    Effect.as(hearing, "heard" as const).pipe(
      Effect.catchCause(() =>
        Effect.suspend(() => {
          release();
          failed += 1;
          return failed === armed.length ? Effect.succeed("failed" as const) : Effect.never;
        }),
      ),
    );
  const [first, ...rest] = armed.map(hear);
  if (!first) return 0;
  const hearing = rest.reduce((all, h) => Effect.raceFirst(all, h), first);
  const parent = process.ppid;
  const sessionGone = Effect.repeat(
    Effect.sync(() => sessionUp(who.pid, parent)),
    { while: (up) => up, schedule: Schedule.spaced("2 seconds") },
  );
  const answered = Effect.repeat(
    Effect.sync(() => answeringNow(who.session)),
    { while: (busy) => busy, schedule: Schedule.spaced("50 millis") },
  ).pipe(Effect.timeoutOption(ANSWERED_WAIT_MS));
  const installed = installedListenSeconds();
  const dayEnds = Date.now() + Math.min(LISTEN_SECONDS, installed === null ? LISTEN_SECONDS : installed - 60) * 1000;
  for (;;) {
    const ended = yield* Effect.raceFirst(
      hearing,
      Effect.raceFirst(
        Effect.as(Deferred.await(enough), "settled" as const),
        Effect.raceFirst(Effect.as(Effect.sleep(Math.max(0, dayEnds - Date.now())), "day" as const), Effect.as(sessionGone, "gone" as const)),
      ),
    ).pipe(Effect.scoped);
    if (ended === "gone" || ended === "failed" || !sessionUp(who.pid, parent)) return 0;
    yield* answered;
    for (const a of armed) yield* a.dropShown;
    if (ended !== "settled" || armed.some((a) => a.got.length)) break;
    heard = 0;
    enough = yield* Deferred.make<void>();
  }
  const ours = yield* Effect.forEach(armed, (a) => Effect.map(Effect.exit(a.still), Exit.isSuccess));
  const withNews = armed.filter((a, i) => a.got.length && ours[i]);
  if (!withNews.length && armed.some((a) => a.got.length)) return 0;
  const share = seatBudget(withNews.length);
  const told = withNews.map((a) => {
    const mc = mcFor(a.b.alias, a.b.as, process.cwd(), who);
    const head = listenHead(
      a.b.alias,
      mc,
      share,
      a.got.some((g) => g.seq !== null),
    );
    const waits = a.waits();
    const hand = handOver(
      a.got.map((g) => ({ line: g.text(Math.floor(share / 2)), seq: g.seq ?? 0, head: g.head })),
      Math.max(0, share - head.length - 2 - (waits === null ? 0 : waits.length + 1)),
      mc,
    );
    const shown = a.got.slice(0, hand.count);
    const left = a.got.slice(hand.count).flatMap((g) => (g.seq === null ? [] : [g.seq]));
    const seqs = shown.flatMap((g) => (g.seq === null ? [] : [g.seq]));
    const docs = shown.flatMap((g) => (g.block === undefined ? [] : [g.block]));
    return { b: a.b, seqs, docs, from: a.from, reach: reachOf(seqs, left, a.reached()), text: withHanded(hand.text, a.waits(seqs)), head };
  });
  if (extension && !told.length) return 0;
  const blocks = told.map(({ head, text }) => `${head}\n${text}\n`);
  const token = randomUUID();
  if (handoff.kind === "acked") for (const { b, reach, docs } of told) notePending(b.alias, b.as, who.session ?? "", token, reach, docs);
  try {
    if (handoff.kind === "acked") writeSync(1, token);
    writeSync(2, blocks.length ? blocks.join("\n") : "Kiwi Channels: a day with no messages for you. Nothing to do; just end your turn.\n");
  } catch {
    return 0;
  }
  for (const { b, reach, seqs, docs, from } of told) {
    if (handoff.kind === "at-once") {
      noteDelivered(b.alias, b.as, who.session ?? "", reach.upTo, who.harness === "claude" ? who.pid : undefined);
      markSeen(b.alias, b.as, reach.ahead);
      tellDocWakes(b.alias, b.as, docs);
    }
    noteHeard(who.session, b.alias, b.as, seqs);
    if (via) appendWakeRow(home(), { at: Date.now(), alias: b.alias, agent: b.as, via, unread: seqs.length, result: "handed", why: null, cursor: from });
  }
  return 2;
});
