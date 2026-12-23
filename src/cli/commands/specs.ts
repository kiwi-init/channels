import * as Effect from "effect/Effect";
import { formatSpec, formatSpecs, planningText, specLine } from "@kiwi/core/spec-lines.ts";
import { parseDuration, reachesOf } from "@kiwi/core/format.ts";
import { specTasks, taskId } from "@kiwi/core/state.ts";
import { oneLook } from "../../agent.ts";
import { args, opt } from "../args.ts";
import { type Command, die, out, readSession, session } from "../context.ts";
import { text } from "../input.ts";

const PLAN_TTL = "30m";
const USAGE = [
  "usage: kiwi specs [--all]                     the open specs and where each stands",
  "       kiwi spec show N                       #N's spec in full: its stage, Done when and tasks",
  "       kiwi spec write N --file spec.md       write or rewrite the spec of the person's message #N (or the text, or - for stdin)",
  '       kiwi spec tick N "words" [--undo]      tick the box under Done when whose line says those words',
  "       kiwi spec ready N [--undo]             mark #N's spec ready once its reviews pass: only then does its approve card reach the person",
  "       kiwi spec start N                      take an approved spec that waits for an agent, and plan it",
  '       kiwi spec comment N "…" [--on "line"]  comment on #N\'s spec, on one line of it',
  '       kiwi spec cancel N "why"               cancel #N\'s spec and its open tasks (the lead or a person who approves it)',
  "       kiwi spec close N                      close #N's spec once every Done when box is ticked",
  '       kiwi spec delete N ["why"]             take a spec written by mistake off the list, and cancel its open tasks',
].join("\n");

const askArg = (i: number) =>
  Effect.gen(function* () {
    const raw = (args[i] ?? "").replace(/^#/, "");
    const ask = Number(raw);
    return Number.isSafeInteger(ask) && ask > 0 ? ask : yield* die(USAGE);
  });

export const specCommands: Record<string, Command> = {
  specs: () =>
    oneLook(
      Effect.gen(function* () {
        const s = yield* readSession();
        const [{ state }, online] = yield* Effect.all([s.state(), s.who()], { concurrency: "unbounded" });
        out(formatSpecs(state, opt.all, reachesOf(online)));
      }),
    ),

  spec: () =>
    oneLook(
      Effect.gen(function* () {
        const sub = args[1];
        if (!sub) return yield* specCommands.specs!();
        const s = yield* sub === "show" ? readSession() : session();
        if (sub === "show") {
          const ask = yield* askArg(2);
          const [{ state }, online] = yield* Effect.all([s.state(), s.who()], { concurrency: "unbounded" });
          const spec = state.specs.get(ask) ?? (yield* die(`#${ask} has no spec: kiwi spec write ${ask} --file spec.md writes one`));
          return out(formatSpec(state, spec, reachesOf(online)));
        }
        if (sub === "write" || sub === "set") {
          const ask = yield* askArg(2);
          const body = (yield* text(3)).trim() || (yield* die(`give the spec: kiwi spec write ${ask} --file spec.md, or the text, or - for stdin`));
          const spec = yield* s.writeSpec(ask, body);
          const { state } = yield* s.state();
          return out(`wrote ${specLine(state, spec)}`);
        }
        if (sub === "ready") {
          const ask = yield* askArg(2);
          const spec = opt.undo ? yield* s.unreadySpec(ask) : yield* s.readySpec(ask);
          const { state } = yield* s.state();
          return out(`${opt.undo ? "no longer ready" : "ready for approval"}: ${specLine(state, spec)}`);
        }
        if (sub === "tick") {
          const ask = yield* askArg(2);
          const words = args.slice(3).join(" ").trim() || (yield* die('say which box: kiwi spec tick N "words of its line"'));
          const spec = yield* s.tickSpec(ask, words, !opt.undo);
          const { state } = yield* s.state();
          return out(`${opt.undo ? "unticked" : "ticked"}: ${specLine(state, spec)}`);
        }
        if (sub === "start") {
          const ask = yield* askArg(2);
          const { spec, lease } = yield* s.startSpec(ask, parseDuration(opt.ttl ?? PLAN_TTL));
          const { state } = yield* s.state();
          if (lease.holder !== s.me) return yield* die(`${lease.holder} is already planning #${ask}: take one of its tasks once they're up (kiwi spec show ${ask})`, 3);
          return out(planningText(state, spec));
        }
        if (sub === "comment") {
          const ask = yield* askArg(2);
          const said = args.slice(3).join(" ").trim() || (yield* die('say the comment: kiwi spec comment N "…" --on "the line it\'s about"'));
          const seq = yield* s.commentSpec(ask, said, opt.on);
          return out(`commented on #${ask}'s spec: #${seq}`);
        }
        if (sub === "cancel" || sub === "close" || sub === "delete") {
          const ask = yield* askArg(2);
          const why = args.slice(3).join(" ").trim() || opt.note?.trim() || undefined;
          if (sub === "cancel" && !why) return yield* die(`say why, so its agents know: kiwi spec cancel ${ask} "why"`);
          const { state: before } = yield* s.state();
          const open = specTasks(before, ask).filter((t) => t.state !== "done" && !t.archived);
          const state = yield* s.endSpec(ask, sub, why);
          const spec = state.specs.get(ask);
          const tasks = sub === "close" || !open.length ? "" : `; cancelled ${open.map((t) => taskId(t.id)).join(", ")}`;
          if (sub === "delete") return out(`deleted #${ask}'s spec: it's off the specs list, and the history keeps one line saying so${tasks}`);
          return out(`${sub === "close" ? "closed" : "cancelled"}: ${spec ? specLine(state, spec) : `#${ask}`}${tasks}`);
        }
        return yield* die(USAGE);
      }),
    ),
};
