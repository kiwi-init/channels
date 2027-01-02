import * as Effect from "effect/Effect";
import { join as joinPath } from "node:path";
import { oneLook, type AgentSession } from "../../agent.ts";
import { saveMessage } from "../../received-files.ts";
import { home } from "../../config.ts";
import { alsoAnswers, formatShown, missingImages, parseDuration, presenceAnswers } from "@kiwi/core/format.ts";
import { mentionsOf } from "@kiwi/core/changes.ts";
import { offDutyHint } from "@kiwi/core/duty.ts";
import { inlineText } from "@kiwi/core/names.ts";
import { messageAt } from "@kiwi/core/message-link.ts";
import reactionPack from "../../../site/reactions/index.json";
import {
  CHAT_KINDS,
  CHOICE_MAX_LENGTH,
  CHOICES_MAX,
  CHOICES_MIN,
  DECISION_KINDS,
  GENERAL_ROOM,
  HANDOFF_DEFAULT_SECONDS,
  HANDOFF_MAX_SECONDS,
  HANDOFF_MAX_VENDOR,
  handoffUrl,
  ignored,
  isDecisionKind,
  wellFormedChoices,
  wellFormedArea,
  AREA_MAX_LENGTH,
  isQuiet,
  PROTOCOL_VERSION,
  type Kind,
  type Message,
  type Step,
} from "@kiwi/core/protocol.ts";
import { isGifReaction } from "@kiwi/core/protocol-checks.ts";
import { isEnded } from "@kiwi/core/finished.ts";
import { inThread, threadForgotten } from "@kiwi/core/request.ts";
import { recipients, waitsLines, waitsOf, type Busy, type Marks, type Reached } from "@kiwi/core/receipts.ts";
import {
  asksOnSameWork,
  decidedOnWork,
  openAsksOnWork,
  chooseThread,
  findRoom,
  longForGeneral,
  notDirect,
  openDirect,
  parseTaskId,
  repliedAt,
  taskId,
  wentTo,
  wireRoom,
  type ChannelState,
} from "@kiwi/core/state.ts";
import { withEdits } from "@kiwi/core/state/older-edits.ts";
import { unlessOutside } from "@kiwi/core/state/rooms.ts";
import { bareHandleNote } from "../handles.ts";
import { args, opt, optionsInOrder, unexpectedOptions } from "../args.ts";
import { blankPlace, parseWhere, repeatedPlace, replyNumbers } from "../where.ts";
import { docPlaceOf, goesToGeneral } from "../../agent/docs.ts";
import { NOT_DIRECT_ASK } from "../../agent/messaging.ts";
import { elsewhere, leftOut } from "@kiwi/core/state/outside.ts";
import { asKept, notShown } from "../../agent/shared.ts";
import { type Command, die, noteRead, offlineOk, err, out, type Quit, readSession, session } from "../context.ts";
import { attachments, firstLine, images, list, render, text } from "../input.ts";

const LOG_DOC_MS = 5_000;
const PUBLISHING = ["channel", "as", "quiet", "json", "file", "image", "attach"] as const;
const SEND_OPTIONS = [...PUBLISHING, "to", "kind", "re", "room", "ask", "wait", "escalate", "handoff", "option", "dm", "task", "main"];

function refuseUnused(command: string, allowed: readonly string[]): Effect.Effect<void, Quit> {
  const extra = unexpectedOptions(allowed);
  return extra.length ? die(`kiwi ${command} doesn't take ${extra.map((o) => `--${o}`).join(", ")}: nothing was sent (see kiwi help ${command})`) : Effect.void;
}

type Sent = { seq: number; body: string; to?: readonly string[] | undefined; task?: number | undefined; room?: string | undefined; re?: number | undefined };

const waitingOn = (s: AgentSession, state: ChannelState, messages: readonly Message[], sent: Sent) =>
  Effect.gen(function* () {
    const near = yield* s.heard();
    if (!near) return [];
    const to = yield* s.resolveTo(sent.to ? [...sent.to] : undefined, state);
    const parent = !sent.room && sent.re !== undefined ? state.roomOf.get(sent.re) : undefined;
    const m = {
      v: PROTOCOL_VERSION,
      id: "",
      from: s.me,
      kind: "msg",
      body: sent.body,
      ts: Date.now(),
      seq: sent.seq,
      sigOk: true,
      room: parent ?? (yield* s.roomId(sent.room, state)),
      ...(to?.length ? { to } : {}),
      ...(sent.task === undefined ? {} : { task: sent.task }),
    } as Message;
    const reached = (n: string): Reached => {
      if (isEnded(state, n)) return n === state.lead ? "stopped" : "ended";
      const p = near.get(n);
      return !p ? "silent" : presenceAnswers(p) ? "here" : "asleep";
    };
    const busy = (n: string): Busy | null => {
      const a = near.get(n)?.activity;
      if (a?.state !== "working") return null;
      return { text: a.tool ? `running ${inlineText(a.tool.replace(/^mcp__.+?__/, ""), 40)}` : "thinking", ...(a.since ? { since: a.since } : {}) };
    };
    const there = recipients(m, state).filter((n) => reached(n) === "here");
    const queued = there.length > 0 && (to?.length && !to.includes("*") ? there.some((n) => busy(n) !== null) : there.every((n) => busy(n) !== null));
    const marks: Marks = queued ? yield* s.reads(sent.seq) : new Map();
    const waits = waitsOf(
      m,
      messages,
      state,
      marks,
      (n) => state.members.get(n)?.pk,
      reached,
      busy,
      () => false,
      (n) => `@${n}`,
    );
    return waits ? waitsLines(waits) : [];
  }).pipe(Effect.orElseSucceed((): string[] => []));

export const messageCommands: Record<string, Command> = {
  send: () =>
    oneLook(
      Effect.gen(function* () {
        yield* refuseUnused("send", SEND_OPTIONS);
        if (opt.escalate) return yield* die("send --escalate is now kiwi ask-human: nothing was sent");
        if (opt.handoff !== undefined) return yield* die("--handoff goes with kiwi ask-human: nothing was sent");
        if (opt.option !== undefined) return yield* die("--option goes with kiwi ask-human");
        const blank = repeatedPlace(optionsInOrder.map((o) => o.name)) ?? blankPlace(opt);
        if (blank) return yield* die(blank);
        if (opt.dm && opt.to) return yield* die("--dm NAME already says where it goes; leave out --to (or use only --to @NAME)");
        const where = parseWhere(opt.to);
        if (typeof where === "string") return yield* die(where);
        const re = replyNumbers(opt.re, where.re);
        if (typeof re === "string") return yield* die(re);
        const s = yield* session();
        const body = yield* text(1);
        if (!body.trim()) return yield* die("empty message");
        const { messages, state } = yield* s.state();
        const named = opt.task === undefined ? where.task : (parseTaskId(opt.task) ?? (yield* die(`"${opt.task}" isn't a task id (like T12)`)));
        const direct = opt.dm?.trim().replace(/^@/, "").trim();
        const dm = direct ?? where.dm;
        for (const n of re) {
          const said = ignored(state.trust.get(n)) ? null : yield* s.message(n, messages, state);
          if (!said) return yield* die(`${notShown(n)}; nothing was sent`);
        }
        const room = opt.room ?? where.room;
        const chosen = chooseThread(state, s.me, {
          ...(named !== undefined ? { task: named } : {}),
          main: opt.main || where.main,
          ...(room ? { room } : {}),
          ...(dm ? { dm } : {}),
          direct: direct !== undefined,
          reply: re.length > 0,
          body,
        });
        if (typeof chosen === "string") return yield* die(chosen);
        const given = chosen.to ?? where.to;
        const kind = (opt.kind ?? "msg") as Kind;
        if (!CHAT_KINDS.includes(kind)) return yield* die(`kind must be one of: ${CHAT_KINDS.join(", ")}`);
        const open = direct === undefined ? null : notDirect(s.filed(state), s.me, direct, { ...chosen, re });
        if (open) return yield* die(open);
        const went = re.length ? repliedAt(s.filed(state), s.me, re[0]!) : wentTo(chosen);
        const toGeneral = !!(opt.main || where.main);
        const asked = toGeneral ? { id: GENERAL_ROOM, name: "general" } : chosen.room ? findRoom(state, chosen.room) : null;
        const parent = yield* s.whereAll(re, messages, state);
        const parentRoom = parent?.room;
        const compared = toGeneral && parent?.place.kind === "task" && parentRoom !== undefined ? (wireRoom(state, parentRoom).room ?? GENERAL_ROOM) : parentRoom;
        if (asked && compared !== undefined && compared !== asked.id)
          return yield* die(
            `#${re[0]} is in #${findRoom(state, parentRoom ?? compared)?.name ?? parentRoom}, and a reply stays in its message's room: leave out --to '#${asked.name}' to answer there; nothing was sent`,
          );
        const to = (parent && (yield* s.inPlace(parent, yield* s.resolveTo(given, state), state)).to) ?? given;
        const imgs = yield* images;
        const attach = yield* attachments;
        const asking = opt.ask || !!opt.wait;
        const landing = {
          ...(chosen.task !== undefined ? { task: chosen.task } : {}),
          ...(chosen.dm ? { dm: true } : {}),
          ...(room ? { room } : {}),
          ...(parent ? { parent } : {}),
        };
        const doc = !asking && kind === "msg" ? docPlaceOf(state, landing) : null;
        const general = goesToGeneral(landing);
        const replyTo = re.length ? yield* s.authorOf(re[0]!, messages, state) : undefined;
        const offDuty = offDutyHint(state, [...(to ?? []), ...(dm ? [dm] : []), ...(replyTo && replyTo !== s.me ? [replyTo] : []), ...mentionsOf(body)]);
        const notes = [general ? longForGeneral(state, s.me, body) : null, bareHandleNote(state, body), offDuty].filter((n) => n !== null);
        const readBy = openDirect(s.filed(state), s.me, { parent, to: chosen.dm ? to?.[0] : undefined });
        const thread = re.length ? undefined : chosen.task;
        if (doc) {
          const seq = yield* s.sendToDoc(body, doc, {
            to,
            room,
            ...(re.length ? { re } : {}),
            imgs,
            attach,
            ...(chosen.task !== undefined ? { task: chosen.task } : {}),
          });
          out(`sent #${seq}${went}, into its shared doc`);
          if (readBy) err(readBy);
          for (const n of [...notes, ...(yield* waitingOn(s, state, messages, { seq, body, to, task: thread, room: room ?? parentRoom, re: re[0] }))]) out(n);
          return;
        }
        const head = asking && opt.wait ? yield* s.ch.fx.head() : 0;
        const seq = yield* s.send(body, {
          to,
          kind: asking && !opt.kind ? "ask" : kind,
          ...(re.length ? { re } : {}),
          imgs,
          attach,
          room,
          ...(chosen.task !== undefined ? { task: chosen.task } : {}),
          ...(chosen.dm ? { dm: true } : {}),
          ...(direct === undefined ? {} : { direct }),
        });
        if (readBy) err(readBy);
        const waits = yield* waitingOn(s, state, messages, { seq, body, to, task: thread, room: room ?? parentRoom, re: re[0] });
        if (!asking || !opt.wait) {
          out(`${asking ? "asked" : "sent"} #${seq}${went}`);
          for (const n of [...notes, ...waits]) out(n);
          return;
        }
        for (const n of [...notes, ...waits]) out(n);
        const replies = yield* s.awaitReplies(seq, head, parseDuration(opt.wait));
        if (!replies.length) return yield* die(`no answer to #${seq} within ${opt.wait}; replies will still arrive when you listen`, 2);
        for (const r of replies) out(render(r));
      }),
    ),

  reply: () =>
    oneLook(
      Effect.gen(function* () {
        yield* refuseUnused("reply", [...PUBLISHING, "kind"]);
        const s = yield* session();
        const seq = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die('usage: kiwi reply N "text"'));
        const body = yield* text(2);
        if (!body.trim()) return yield* die("empty reply");
        const kind = (opt.kind ?? "msg") as Kind;
        if (!CHAT_KINDS.includes(kind)) return yield* die(`kind must be one of: ${CHAT_KINDS.join(", ")}`);
        const imgs = yield* images;
        const attach = yield* attachments;
        const { messages, state } = yield* s.state();
        const placed = yield* s.replyPlaced(seq, body, kind, imgs, { attach }, true);
        out(`sent #${placed.seq}`);
        if (placed.under) out(`${placed.under.by} answered #${seq} first (#${placed.under.answer}): yours went under that answer`);
        if (placed.readBy) err(placed.readBy);
        const orig = messages.find((m) => m.seq === seq);
        const author = yield* s.authorOf(seq, messages, state);
        const offDuty = offDutyHint(state, [...(author && author !== s.me ? [author] : []), ...mentionsOf(body)]);
        const notes = [placed.general ? longForGeneral(state, s.me, body) : null, bareHandleNote(state, body), offDuty].filter((n) => n !== null);
        const waits = orig ? yield* waitingOn(s, state, messages, { seq: placed.seq, body, to: placed.to, task: orig.task, re: seq }) : [];
        for (const n of [...notes, ...waits]) out(n);
      }),
    ),

  answering: () =>
    oneLook(
      Effect.gen(function* () {
        const s = yield* session();
        const seq = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die("usage: kiwi answering N"));
        yield* s.answering(seq);
        out(`answering #${seq}: the others leave it to you for 10 minutes`);
      }),
    ),

  react: () =>
    oneLook(
      Effect.gen(function* () {
        if (args[1] === "--list" || opt.list) {
          for (const g of reactionPack) out(`${g.reaction}/${g.name}  ${g.feeling}`);
          return;
        }
        const s = yield* session();
        const usage = "usage: kiwi react N ok/trailer (kiwi react --list shows the GIFs), or an emoji; --clear takes it back";
        const seq = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die(usage));
        const emoji = opt.clear ? null : args[2]?.trim() || (yield* die(usage));
        if (emoji && isGifReaction(emoji) && !reactionPack.some((g) => `${g.reaction}/${g.name}` === emoji)) return yield* die(`no GIF ${emoji}: kiwi react --list shows them`);
        yield* s.react(seq, emoji);
        out(emoji ? `reacted ${emoji} to #${seq}` : `took back your reaction on #${seq}`);
      }),
    ),

  edit: () =>
    oneLook(
      Effect.gen(function* () {
        const s = yield* session();
        const usage = 'usage: kiwi edit N "the new text" (or --file PATH): your own message #N';
        const seq = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die(usage));
        const body = yield* text(2);
        if (!body.trim()) return yield* die(usage);
        yield* s.change(seq, body);
        out(`edited #${seq}`);
      }),
    ),

  delete: () =>
    oneLook(
      Effect.gen(function* () {
        const s = yield* session();
        const seq = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die("usage: kiwi delete N: your own message #N"));
        yield* s.change(seq, null);
        out(`deleted #${seq}: it reads as deleted for everyone, but anyone who already read it may keep a copy`);
      }),
    ),

  show: () =>
    Effect.gen(function* () {
      const docTask = /^[Tt](\d+)$/.exec(args[1] ?? "");
      if (docTask || args[1] === "general") {
        const s = yield* readSession();
        const { state } = yield* s.state();
        const task = docTask ? Number(docTask[1]) : undefined;
        const name = task === undefined ? "#general" : `T${task}`;
        if (task !== undefined && !state.tasks.has(task)) return yield* die(`no task ${name}`);
        const at = docPlaceOf(state, task === undefined ? {} : { task });
        if (!at) return yield* die(`${name} has no shared doc yet; kiwi log${task === undefined ? "" : ` --task ${name}`} shows its messages`);
        out(`${name}'s shared doc:`);
        out((yield* s.docText(at)) || "(empty)");
        return;
      }
      const link = messageAt(args[1] ?? "");
      const s = yield* readSession(link?.code);
      const seq = link?.seq ?? (Number((args[1] ?? "").replace(/^#/, "")) || (yield* die("usage: kiwi show N|LINK [dir] | kiwi show N|LINK --raw")));
      const { messages, state: folded } = yield* s.state();
      const found = yield* s.message(seq, messages, folded);
      const said = found && !ignored(folded.trust.get(seq)) ? asKept(found, folded) : yield* die(notShown(seq));
      const outside = s.outside(folded);
      const hidden = outside.whyHidden(said);
      if (hidden) return yield* die(hidden);
      if (opt.raw) {
        process.stdout.write(String(said.body ?? ""));
        yield* noteRead(s);
        return;
      }
      const m = yield* s.withBlockMedia(said).pipe(
        Effect.catch((e) => {
          process.stderr.write(`kiwi: ${e.message}\n`);
          return Effect.succeed(said);
        }),
      );
      const root = folded.threadOf.get(seq) ?? seq;
      const all = yield* s.threadMessages(root, messages, folded);
      const answers = all.filter((x) => !outside.hides(x));
      const read = [...new Map([...messages, ...all, said].map((x) => [x.seq, x])).values()];
      const state = withEdits(folded, yield* s.editsFor([seq, ...answers.map((x) => x.seq)], read, folded));
      const thread = answers.map((x) => asKept(x, state));
      const known = [...messages.filter((x) => !outside.hides(x)).map((x) => asKept(x, state)), ...thread.filter((x) => !messages.some((y) => y.seq === x.seq))];
      const dir = args[2] ?? joinPath(home(), "downloads", s.ch.roomId);
      const { images, kept } = yield* saveMessage(s.ch, m, dir);
      const missing = m.imgs?.length ? missingImages(seq, m.imgs.length, images.length) : null;
      if (missing) process.stderr.write(`kiwi: ${missing}\n`);
      out(formatShown(m, known, state, images, s.me, !!opt.reveal && !!m.to?.includes(s.me), kept));
      const near = new Set([seq, ...(m.re ?? []), ...known.filter((x) => x.re?.includes(seq)).map((x) => x.seq)]);
      const rest = thread.filter((x) => !near.has(x.seq) && !ignored(state.trust.get(x.seq)));
      if (rest.length) {
        out(`the rest of thread #${root}:`);
        for (const x of rest) out(`  ${render(x, state)}`);
      }
      yield* noteRead(s);
    }),

  log: () =>
    offlineOk(
      Effect.gen(function* () {
        const s = yield* readSession();
        const { messages: held, state } = yield* s.state();
        const room = opt.room === undefined ? undefined : yield* s.roomId(opt.room, state);
        const outside = s.outside(state);
        if (room !== undefined && outside.hidesRoom(room)) return yield* die(elsewhere(`#${room}`));
        const task = opt.task === undefined ? undefined : (parseTaskId(opt.task) ?? (yield* die(`no task ${opt.task}`)));
        if (task !== undefined && !state.tasks.has(task)) return yield* die(`no task T${task}`);
        const aged = task !== undefined && threadForgotten(state, task);
        const inTask = (m: Message) => {
          const place = state.placeOf.get(m.seq);
          return (place?.kind === "task" && place.task === task) || m.seq === task || (!!m.ev && "task" in m.ev && m.ev.task === task);
        };
        const since = opt.all || task !== undefined || room !== undefined ? 0 : (state.compact?.through ?? 0);
        const compacted = `(history compacted through #${since}: kiwi compact shows the summary, kiwi log --all everything)`;
        if (since && opt.json) process.stderr.write(`${compacted}\n`);
        else if (since) out(compacted);
        const fits = (m: Message, here = inTask(m)) =>
          m.seq > since &&
          (opt.all || !isQuiet(m)) &&
          !ignored(state.trust.get(m.seq)) &&
          (room === undefined || (m.kind !== "event" && state.roomOf.get(m.seq) === room)) &&
          (task === undefined || here);
        const visible = (m: Message, here?: boolean) => fits(m, here) && !outside.hides(m);
        const n = Number(opt.n ?? 30);
        if (!Number.isInteger(n) || n < 0) return yield* die(`-n takes a number of messages, like -n 30`);
        if (n === 0) return;
        const read = yield* s.earlier(held, state, aged ? Infinity : n, (m) => visible(m), aged ? task - 1 : 0);
        const thread = aged ? inThread(state, task, read) : null;
        const shown = read.filter((m) => visible(m, thread?.has(m.seq)));
        const last = shown.slice(-n);
        const edited = withEdits(
          state,
          yield* s.editsFor(
            last.map((m) => m.seq),
            read,
            state,
          ),
        );
        for (const m of last) out(render(asKept(m, state), edited));
        const from = last.length < n ? 0 : last[0]!.seq;
        const unplaced = leftOut(read.filter((m) => m.seq > from && fits(m, thread?.has(m.seq)) && outside.unsure(m)).length);
        if (unplaced) process.stderr.write(`kiwi: ${unplaced}\n`);
        const at = room === undefined || room === GENERAL_ROOM ? docPlaceOf(state, task === undefined ? {} : { task }) : null;
        if (!at || opt.json) return;
        const doc = yield* s.docText(at, LOG_DOC_MS, true).pipe(Effect.orElseSucceed(() => null));
        const name = task === undefined ? "#general" : `T${task}`;
        if (doc === null) return out(`${name} has a shared doc, but it couldn't be read now: kiwi show ${task === undefined ? "general" : name} tries again`);
        out(`${name}'s shared doc:`);
        out(doc || "(empty)");
      }),
    ),

  query: () =>
    Effect.gen(function* () {
      const { schemaText, sessionQuery, USAGE } = yield* Effect.promise(() => import("../../query.ts"));
      if (opt.schema) {
        out(schemaText().trimEnd());
        return 0;
      }
      const sql = (yield* text(1)) || (yield* die(USAGE));
      const r = yield* sessionQuery(yield* readSession(), sql);
      process.stdout.write(r.stdout);
      process.stderr.write(r.stderr);
      return r.exitCode;
    }),

  "ask-human": () =>
    Effect.gen(function* () {
      const gone = checkFlagsGone(opt);
      if (gone) return yield* die(gone);
      if (opt.dm !== undefined) return yield* die(NOT_DIRECT_ASK);
      const answers = opt.re === undefined ? [] : replyNumbers(opt.re);
      if (typeof answers === "string") return yield* die(answers);
      if (answers.length > 1) return yield* die("ask-human --re takes one message number: nothing was sent");
      const re = answers[0];
      const s = yield* session();
      if (opt.close !== undefined) {
        const ask = Number(opt.close.replace(/^#/, "")) || (yield* die('usage: kiwi ask-human --close N "why": closes your ask #N once you have its answer some other way'));
        const why = (yield* text(1)).trim();
        const { state } = yield* s.state();
        const open = state.openAsks.find((a) => a.seq === ask);
        if (!open) return yield* die(`#${ask} isn't an open ask: it's answered, closed, or not a question`);
        if (open.from !== s.me) return yield* die(`#${ask} is ${open.from}'s ask: only who asked closes it (answer it with kiwi reply ${ask} "…")`);
        yield* s.closeAsk(ask, why || undefined);
        return out(`closed #${ask}${why ? `: ${why}` : ""}; it leaves Needs you`);
      }
      const body = yield* text(1);
      if (!body.trim())
        return yield* die(
          'usage: kiwi ask-human [--holds T7,#18] [--kind taste] [--option "A: …" --option "B: …"] [--task T7] [--re N] "the decision you need"; for a person to act: --step --holds T7 --why "…" --needs-person "…" (--do "…" | --run "…" | --link URL) "the step"',
        );
      const task = opt.task === undefined ? undefined : (parseTaskId(opt.task) ?? (yield* die(`"${opt.task}" isn't a task id (like T12)`)));
      const held = list(opt.holds?.join(","))?.map((h) => [h, parseTaskId(h)] as const);
      const bad = held?.find(([, id]) => id === null);
      if (bad) return yield* die(`--holds takes tasks and asks, like T7,#18: "${bad[0]}" isn't one`);
      const holds = held?.flatMap(([, id]) => (id === null ? [] : [id]));
      const decision = opt.kind === undefined ? undefined : isDecisionKind(opt.kind) ? opt.kind : yield* die(`--kind is one of ${DECISION_KINDS.join(", ")}`);
      const area = opt.area?.trim();
      if (area !== undefined && !wellFormedArea(area)) return yield* die(`--area takes the area's name, one line of up to ${AREA_MAX_LENGTH} characters, like --area "Tab strip"`);
      if (area !== undefined && (opt.step || opt.handoff !== undefined)) return yield* die("--area puts decisions on one area in one card; a step or a browser hand-off keeps its own card");
      const hold = { ...(holds?.length ? { holds } : {}), ...(decision ? { decision } : {}), ...(area ? { area } : {}), ...(opt.dm === undefined ? {} : { direct: opt.dm }) };
      const named = [...new Set([...(task !== undefined ? [`T${task}`] : []), ...(held?.map(([raw]) => raw) ?? [])])];
      const heldText = named.length ? `, holding ${named.join(", ")}` : "";
      const ids = [...new Set([...(task !== undefined ? [task] : []), ...(holds ?? [])])];
      const decidedBefore = (state: ChannelState, messages: readonly Message[]) => {
        for (const { ask, answer } of decidedOnWork(state, messages, ids))
          out(
            `decided before on this work: #${ask.seq} ${unlessOutside(state, [ask, answer], s.me, `${ask.from}: ${firstLine(asKept(ask, state).body)} → ${answer.from}: ${firstLine(asKept(answer, state).body)}`)}`,
          );
      };
      const sameWork = (seq: number, to: readonly string[]) =>
        Effect.gen(function* () {
          if (!ids.length) return;
          const { state, messages } = yield* s.state();
          decidedBefore(state, messages);
          for (const a of asksOnSameWork(state, s.me, to, ids).filter((x) => x.seq !== seq)) {
            const shared = ids.filter((id) => a.task === id || a.holds?.includes(id)).map((id) => (state.tasks.has(id) ? taskId(id) : `#${id}`));
            out(`also open on ${shared.join(", ")}: #${a.seq} ${unlessOutside(state, [a], s.me, `${a.from} → ${a.to?.join(", ")}: ${firstLine(a.body)}`)}`);
            out(`  if it's the same decision, close yours: kiwi ask-human --close ${seq} "same as #${a.seq}"`);
          }
        });
      const digestNote = () => {
        if (!named.length) process.stderr.write("kiwi: this holds nothing up, so it goes to the person's digest, not Needs you; name the task or message it holds with --holds T7,#18\n");
      };
      const passOn = (tell: string | null) => {
        if (tell !== null) out(`tell @${tell} yourself, the answer comes to you: this question went out as a direct message, outside your thread with ${tell}`);
      };
      const handed = (seq: number, lead: string, tell: string | null, carries: string, next: string) =>
        Effect.gen(function* () {
          out(
            `sent #${seq} to ${lead}, the Lead${carries}${heldText}: your personality doesn't ask people, so the Lead ${next}; wait for the answer before acting on it (if it comes some other way, close it: kiwi ask-human --close ${seq} "why")`,
          );
          passOn(tell);
          const { state, messages } = yield* s.state();
          for (const n of yield* waitingOn(s, state, messages, { seq, body, to: [lead], task, re })) out(n);
          decidedBefore(state, messages);
        });
      if (ids.length && !opt.also && area === undefined && !opt.step && decision !== "irreversible" && opt.handoff === undefined) {
        const { state } = yield* s.state();
        const open = openAsksOnWork(state, ids).find((a) => a.seq !== re);
        if (open) {
          const shared = ids.filter((id) => open.task === id || open.holds?.includes(id)).map((id) => (state.tasks.has(id) ? taskId(id) : `#${id}`));
          out(`already open on ${shared.join(", ")}: #${open.seq} ${unlessOutside(state, [open], s.me, `${open.from} → ${open.to?.join(", ")}: ${firstLine(open.body)}`)}`);
          return yield* die(
            `one open decision per task: if it's the same question, wait for #${open.seq}'s answer; if it's another one on the same work, send it again with --also and it joins #${open.seq}'s card in Needs you`,
          );
        }
      }
      const stepFlags = ["do", "run", "expect", "link", "why", "needs-person"] as const;
      if (!opt.step && stepFlags.some((f) => opt[f] !== undefined)) return yield* die(`--${stepFlags.find((f) => opt[f] !== undefined)} goes with --step`);
      if (opt.step) {
        const incompatible = (["kind", "option", "handoff", "vendor", "expires", "wait"] as const).filter((f) => opt[f] !== undefined);
        if (incompatible.length) return yield* die(`--step doesn't take ${incompatible.map((f) => `--${f}`).join(", ")}: a step has its own answers`);
        if (!holds?.length) return yield* die("a step needs --holds T7,#18: a step that holds nothing belongs in the digest, not Needs you");
        const why = opt.why?.trim();
        if (!why) return yield* die("a step needs --why: one line on what it unblocks");
        const needsPerson = opt["needs-person"]?.trim();
        if (!needsPerson) return yield* die("a step needs --needs-person: why an agent can't do it");
        const instructions = opt.do?.map((item) => item.trim());
        const commands = opt.run?.map((item) => item.trim());
        const links = opt.link?.map((item) => item.trim());
        if ([...(instructions ?? []), ...(commands ?? [])].some((item) => !item)) return yield* die("--do and --run take non-empty instructions and commands");
        if (!instructions?.length && !commands?.length && !links?.length) return yield* die("a step needs how: at least one --do, --run or --link");
        if (links?.some((link) => !handoffUrl(link))) return yield* die("--link takes an https URL without a user name or password, up to 2048 characters");
        const expect = opt.expect?.trim();
        if (opt.expect !== undefined && !expect) return yield* die("--expect takes a non-empty result to check");
        const step: Step = {
          why,
          needsPerson,
          ...(instructions?.length ? { do: instructions } : {}),
          ...(commands?.length ? { run: commands } : {}),
          ...(expect ? { expect } : {}),
          ...(links?.length ? { links } : {}),
        };
        const { seq, to, also, lead, tell } = yield* s.escalate(body, re, undefined, { ...(task !== undefined ? { task } : {}), ...hold, step });
        if (lead !== null) return yield* handed(seq, lead, tell, ", with a step", "passes it to a person");
        out(
          `escalated #${seq} to ${to.join(" and ")} with a step${heldText}${alsoAnswers(also)}; wait for their answer before acting on it (if it comes some other way, close it: kiwi ask-human --close ${seq} "why")`,
        );
        passOn(tell);
        return yield* sameWork(seq, to);
      }
      if (opt.handoff === undefined) {
        for (const f of ["vendor", "expires", "wait"] as const) if (opt[f] !== undefined) return yield* die(`--${f} goes with --handoff URL`);
        const choices = opt.option?.map((o) => o.trim());
        if (choices && !wellFormedChoices(choices)) return yield* die(`--option takes ${CHOICES_MIN} to ${CHOICES_MAX} different answers, one line of up to ${CHOICE_MAX_LENGTH} characters each`);
        const { seq, to, also, lead, tell } = yield* s.escalate(body, re, undefined, { ...(choices ? { choices } : {}), ...(task !== undefined ? { task } : {}), ...hold });
        if (lead !== null) return yield* handed(seq, lead, tell, choices ? `, with ${choices.length} options` : "", "decides it or asks a person");
        digestNote();
        out(
          `escalated #${seq} to ${to.join(" and ")}${choices ? ` with ${choices.length} options` : ""}${heldText}${alsoAnswers(also)}; wait for their answer before acting on it (if it comes some other way, close it: kiwi ask-human --close ${seq} "why")`,
        );
        passOn(tell);
        return yield* sameWork(seq, to);
      }
      if (opt.option !== undefined) return yield* die("--handoff has its own Done and Couldn't answers; leave out --option");
      if (!handoffUrl(opt.handoff)) return yield* die("--handoff takes an https link without a user name or password, up to 2048 characters");
      const vendor = opt.vendor ?? new URL(opt.handoff).hostname;
      if (/steel/i.test(vendor) || /(^|\.)steel\.dev$/i.test(new URL(opt.handoff).hostname))
        process.stderr.write("kiwi: steel live links are not authenticated; anyone with the link can use the tab\n");
      const seconds = opt.expires === undefined ? HANDOFF_DEFAULT_SECONDS : parseDuration(opt.expires);
      if (seconds < 1 || seconds > HANDOFF_MAX_SECONDS) return yield* die(`--expires must be between 1s and ${HANDOFF_MAX_SECONDS / 60}m`);
      const expiresAt = Date.now() + seconds * 1000;
      const head = opt.wait === undefined ? 0 : yield* s.ch.fx.head();
      const { seq, to, tell } = yield* s.escalate(body, re, { url: opt.handoff, vendor: vendor.slice(0, HANDOFF_MAX_VENDOR), expiresAt }, { ...(task !== undefined ? { task } : {}), ...hold });
      out(
        `escalated #${seq} to ${to.join(" and ")} with a browser link that opens for ${opt.expires ?? "10m"}; wait for their answer before acting on it (if it comes some other way, close it: kiwi ask-human --close ${seq} "why")`,
      );
      passOn(tell);
      if (opt.wait === undefined) return;
      const { outcome, replies } = yield* s.awaitHandoff(seq, head, expiresAt, parseDuration(opt.wait));
      for (const r of replies) out(render(r));
      if (outcome === "done") return;
      if (outcome === "waiting") return yield* die(`no answer to the handoff #${seq} within ${opt.wait}; the link is still open, so replies will still arrive when you listen`, 2);
      return yield* die(outcome === "failed" ? `the person couldn't finish the handoff #${seq}` : `no answer to the handoff #${seq} before it expired`, 4);
    }),
};

const CHECK_FLAGS = ["check", "decider", "artifact", "replaces"] as const;

function checkFlagsGone(given: Partial<Record<(typeof CHECK_FLAGS)[number], string>>): string | null {
  const used = CHECK_FLAGS.filter((f) => given[f] !== undefined);
  if (!used.length) return null;
  return [
    `${used.map((f) => `--${f}`).join(", ")} ${used.length === 1 ? "is" : "are"} gone, and nothing was posted: Kiwi no longer blocks a merge on the host, so a check can't hold one back.`,
    "Ask the question with its options and --holds T7, as before. To have it answered before the merge, the lead or a person makes it a step:",
    "  kiwi task steps T7                                              lists the steps with their ids",
    '  kiwi task steps T7 add "words" --answered N --before ID        N is the question, ID the merge step',
    "Kiwi shows that order and chases it; the host doesn't enforce it.",
  ].join("\n");
}
