import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { oneLook, openSession } from "../../agent.ts";
import { contextLineOn, Keystore, loadConfig } from "../../config.ts";
import { runPin, wellFormedRunId } from "@kiwi/core/checks.ts";
import { inlineText } from "@kiwi/core/membership.ts";
import { linkedLine, requestLines, taskWords } from "@kiwi/core/request.ts";
import { formatTask, formatTasks, issueLinkText, looksLikeLine, taskStateWord } from "@kiwi/core/format.ts";
import { reviewCheckOf, type TaskState } from "@kiwi/core/protocol.ts";
import { linkedPr } from "@kiwi/core/stage.ts";
import { compareHeads, gitIn, repoOf, targetOf } from "../../approval-kept.ts";
import { leadCheckpointRefusal } from "@kiwi/core/reentry.ts";
import { noReviewerWarning } from "../no-reviewer.ts";
import { askRefusal, isPerson, taskSpecRefusal, leadCheckpointKey, mayNameGoal, openRound, parseTaskId, similarOpenTasks, taskId, type ChannelState } from "@kiwi/core/state.ts";
import { pickFor, taskAreas, taskCandidates } from "@kiwi/core/routing.ts";
import { cleanNeeds, fits } from "@kiwi/core/needs.ts";
import { outcomesLine, outcomesOf, scoresOf, scoresText } from "@kiwi/core/outcomes.ts";
import { formatCandidates, reasonText } from "@kiwi/core/routing-text.ts";
import { seatsFor } from "../../hooks.ts";
import { ownsSeat } from "../../seats.ts";
import { args, opt } from "../args.ts";
import { type Command, declaredHere, die, keepDaemon, offlineOk, out, readSession, session } from "../context.ts";
import { firstLine, readText, taskArg, text } from "../input.ts";
import { landingFromOptions, taskLanded, taskSteps } from "./task-steps.ts";
import { parseSpan, spanText } from "@kiwi/core/steps.ts";
import { LOOP_ENV } from "../../hooks/loop-wait.ts";
import { askFresh, LOOP_TASK_ENV } from "../../loop/fresh.ts";

const CLAIMS_GONE = "claims are gone: say what you're working on in the task, or post it";
const EDIT_THEN_GONE = "task edit no longer takes --then: a task lands by its steps, and the lead or a person changes them with kiwi task steps T7 (add, remove, move, by, skip)";
const STARTED_GONE = "--started is gone: Kiwi no longer orders a run's start against its approval, so task proof T7 --run ID is enough";
const ANCHORS = "--ask N (the person's message #N it answers), --from T… (the task it comes from) or --issue N (a GitHub issue)";

const board = () =>
  offlineOk(
    Effect.gen(function* () {
      if (opt.global) {
        const keys = yield* Keystore;
        const cfg = yield* keys.config;
        const aliases = Object.keys(cfg.channels).sort();
        if (!aliases.length) return yield* die("no channels yet (see: kiwi join)");
        const named = opt.as ?? process.env.KIWI_AS;
        const who = declaredHere();
        const seatIn = (alias: string): string | undefined => {
          const [only, ...more] = seatsFor(process.cwd(), { alias, claim: "own" }).filter((b) => b.alias === alias && ownsSeat(b, who));
          return only && !more.length ? only.as : undefined;
        };
        const seated = aliases.flatMap((alias) => {
          const me = named ?? seatIn(alias);
          return me ? [{ alias, me }] : [];
        });
        if (!seated.length) return yield* die("--global needs to know who you are: pass --as NAME, or run it from your bound folder");
        yield* keepDaemon;
        for (const { alias, me } of seated) {
          const c = cfg.channels[alias]!;
          if (!(yield* keys.identitiesIn(c.roomId)).includes(me)) continue;
          const sess = yield* openSession(alias, c, me);
          const { state } = yield* sess.state();
          const owner = opt.mine ? sess.me : opt.owner;
          const lines = formatTasks(state, reviewCheckOf(c.roomId), { all: opt.all, owner, now: Date.now(), me: sess.me });
          out(`## ${alias}${lines === "no tasks" ? " — no tasks" : ""}`);
          if (lines !== "no tasks")
            out(
              lines
                .split("\n")
                .map((l) => `  ${l}`)
                .join("\n"),
            );
        }
        return;
      }
      const s = yield* readSession();
      const { state } = yield* s.state();
      out(formatTasks(state, reviewCheckOf(s.ch.roomId), { all: opt.all, owner: opt.mine ? s.me : opt.owner, now: Date.now(), me: s.me }));
    }),
  );

export const taskCommands: Record<string, Command> = {
  task: () =>
    oneLook(
      Effect.gen(function* () {
        if (!args[1] || args[1] === "list") return yield* board();
        const sub = args[1];
        if (sub === "outcomes") {
          const { state, messages } = yield* (yield* readSession()).state();
          const outcomes = outcomesOf(state, messages);
          const scores = scoresOf(outcomes);
          return out(opt.json ? JSON.stringify({ outcomes, scores }) : scoresText(scores));
        }
        const s = yield* sub === "show" || sub === "who" || (sub === "steps" && args[3] === undefined) ? readSession() : session();
        const STATE_FOR: Record<string, TaskState> = { start: "doing", review: "review", done: "done" };
        if (sub === "add") {
          const re = opt.re === undefined ? undefined : Number(opt.re.replace(/^#/, "")) || (yield* die("--ask takes a message number: --ask 18"));
          const from = opt.from === undefined ? undefined : (parseTaskId(opt.from) ?? (yield* die("--from takes a task: --from T72")));
          const now = (yield* s.state()).state;
          const unfiled = askRefusal(now, s.me, { re, from, issue: opt.issue !== undefined }, ANCHORS, s.filed(now));
          if (unfiled) return yield* die(unfiled);
          const unspecced = taskSpecRefusal(now, { re, from }, s.filed(now));
          if (unspecced) return yield* die(unspecced);
          if (opt.start && opt.owner !== undefined && opt.owner.trim() !== s.me) return yield* die("--start takes the task yourself: leave out --owner");
          const started = (id: number) => (opt.start ? s.taskClaim(id).pipe(Effect.map((st) => `, ${taskStateWord(st.tasks.get(id)!)} @${s.me}`)) : Effect.succeed(""));
          const given = [opt.body !== undefined, opt.file !== undefined, opt.detail !== undefined].filter(Boolean).length;
          if (given > 1) return yield* die('give the task\'s body once: --body "…", --file spec.md or --detail "…"');
          const body = opt.file !== undefined ? (yield* readText(opt.file)).trim() || (yield* die(`${opt.file} is empty`)) : (opt.body ?? opt.detail);
          const lands = landingFromOptions();
          if (lands.kind === "bad") return yield* die(lands.why);
          const landing = {
            ...(lands.kind === "none" ? { noSteps: true as const } : lands.kind === "steps" ? { steps: lands.steps } : {}),
            ...(opt.lander?.trim() ? { lander: opt.lander.trim() } : {}),
          };
          if (opt.issue !== undefined) {
            const made = yield* s.taskFromIssue(opt.issue, {
              title: args.slice(2).join(" ") || undefined,
              owner: opt.owner,
              detail: body,
              ...(opt.review !== undefined ? { review: opt.review } : {}),
              ...(re !== undefined ? { re } : {}),
              ...(from !== undefined ? { from } : {}),
              ...landing,
            });
            const how = yield* started(made.id);
            const { state: after } = yield* s.state();
            return out(`added ${taskId(made.id)} from ${made.issue}: ${made.title}${how}\n${issueLinkText(after)}`);
          }
          const title = opt.file !== undefined ? args.slice(2).join(" ") : yield* text(2);
          if (!title.trim())
            return yield* die(
              'usage: kiwi task add "title" --ask N|--from T…|--issue N [--body "the spec" | --file spec.md] [--owner NAME | --start] [--review NAME|any] [--then merge|release:tag|release:npm:PKG@RANGE|run|none|"a step" …] [--lander NAME] [--force]',
            );
          if (opt.after !== undefined) process.stderr.write("kiwi: --after is gone (tasks don't wait on anything now); put it in the body (--body)\n");
          const needs = opt.needs === undefined ? [] : cleanNeeds(opt.needs);
          const { state: before } = yield* s.state();
          const like = similarOpenTasks(before, title).map((t) => t.id);
          if (like.length && !opt.force) return yield* die(`not added: "${title}" ${looksLikeLine(like)}, still open. If it's a different task, run the same command again with --force`);
          const id = yield* s.taskAdd(title, {
            owner: opt.owner,
            detail: body,
            ...(needs.length ? { needs } : {}),
            ...(opt.review !== undefined ? { review: opt.review } : {}),
            ...(re !== undefined ? { re } : {}),
            ...(from !== undefined ? { from } : {}),
            ...landing,
          });
          const lines = [`added ${taskId(id)}${yield* started(id)}`];
          if (like.length) lines.push(`added anyway (--force): ${looksLikeLine(like)}`);
          const { state: added } = yield* s.state();
          const filed = added.tasks.get(id);
          const unreviewed = filed ? noReviewerWarning(added.members, filed) : null;
          if (unreviewed) lines.push(unreviewed);
          const ask = filed?.ask;
          if (opt.goal !== undefined) {
            if (ask === undefined) lines.push(`no goal named: ${taskId(id)} isn't filed under a person's message`);
            else lines.push(`goal of #${ask}: ${(yield* s.nameGoal(ask, opt.goal)).goal}`);
          } else if (ask !== undefined && !added.askHeads.get(ask)?.goal && mayNameGoal(added, s.me, added.askHeads.get(ask)!))
            lines.push(`hint: #${ask} has no goal yet. The task is added; to name a goal for the board: kiwi goal ${ask} "0.27.7: …"`);
          return out(lines.join("\n"));
        }
        if (sub === "checkpoint" && args[2] === "lead") {
          const where = (opt.file !== undefined ? yield* readText(opt.file) : args.slice(3).join(" ") || opt.note || "").trim();
          if (!where) return yield* die("usage: kiwi task checkpoint lead --file note.md (where the channel stands: what you're waiting on, decisions in flight, next, traps)");
          const refused = leadCheckpointRefusal((yield* s.state()).state, s.me, where);
          if (refused) return yield* die(refused);
          yield* s.setFact(leadCheckpointKey(s.me), where);
          return out(contextLineOn(loadConfig()) ? "lead checkpoint saved: a new session of yours starts from it" : "lead checkpoint saved");
        }
        const id = yield* taskArg();
        if (sub === "show") {
          const { state, messages } = yield* s.state();
          const shown = state.tasks.get(id) ?? (yield* die(`no task ${taskId(id)}`));
          const known = yield* s.wordsFor(shown, messages, state);
          return out(opt.json ? JSON.stringify({ ...shown, words: taskWords(state, shown, s.me, known) }) : formatTask(state, shown, Date.now(), known, s.me));
        }
        if (sub === "edit") {
          const { state: now } = yield* s.state();
          const t = now.tasks.get(id) ?? (yield* die(`no task ${taskId(id)}`));
          if (opt.body !== undefined && opt.file !== undefined) return yield* die('give the new body once: --body "…" or --file spec.md');
          const detail = opt.file !== undefined ? (yield* readText(opt.file)).trim() || (yield* die(`${opt.file} is empty`)) : opt.body?.trim();
          const title = opt.title?.trim();
          if (opt.then !== undefined) return yield* die(EDIT_THEN_GONE);
          const stays = opt.review !== undefined ? openRound(t) : undefined;
          const staysNote = stays ? `round ${stays.n} stays open ${stays.at ? `at ${stays.at}` : "at no commit"}` : "";
          const change = {
            ...(title ? { title } : {}),
            ...(detail !== undefined ? { detail } : {}),
            ...(opt.owner !== undefined ? { owner: opt.owner.trim() || null } : {}),
            ...(opt.lander !== undefined ? { lander: opt.lander.trim() || null } : {}),
            ...(opt.review !== undefined ? { review: opt.review, ...(staysNote ? { note: staysNote } : {}) } : {}),
            ...(opt.needs !== undefined ? { needs: cleanNeeds(opt.needs) } : {}),
          };
          if (!Object.keys(change).length && opt.goal === undefined)
            return yield* die('usage: kiwi task edit T7 [--title "…"] [--body "…" | --file spec.md] [--owner NAME] [--lander NAME] [--review NAME|any] [--needs xcode,gpu] [--goal "…"]');
          const lines: string[] = [];
          if (Object.keys(change).length) {
            const after = (yield* s.taskUpdate(id, change)).tasks.get(id)!;
            const what = [
              title ? "title" : null,
              detail !== undefined ? "body" : null,
              opt.owner !== undefined ? `owner (${after.owner ?? "nobody"})` : null,
              opt.lander !== undefined ? `lander (${after.lander ?? after.owner ?? "its owner"})` : null,
              opt.needs !== undefined ? `needs (${after.needs?.join(", ") ?? "none"})` : null,
              opt.review !== undefined ? `reviewer (${after.review === "*" ? "anyone who hasn't worked on it" : (after.review ?? "nobody")}${staysNote ? `; ${staysNote}` : ""})` : null,
            ]
              .filter(Boolean)
              .join(", ");
            lines.push(`edited ${taskId(id)}'s ${what}: ${inlineText(after.title, 200)}`);
          }
          if (opt.goal !== undefined) {
            if (t.ask === undefined) return yield* die(`${taskId(id)} isn't filed under a person's message, so it has no goal to name`);
            lines.push(`goal of #${t.ask}: ${(yield* s.nameGoal(t.ask, opt.goal)).goal}`);
          }
          return out(lines.join("\n"));
        }
        if (sub === "link") {
          const seq = Number(
            /^#?([1-9]\d{0,15})$/.exec(args[3] ?? "")?.[1] ?? (yield* die("usage: kiwi task link T7 N (N is the number of a person's message; the owner of T7 is told and reads it in full)")),
          );
          const { state, linked } = yield* s.taskLink(id, seq);
          return out(linkedLine(state, state.tasks.get(id)!, s.me, linked));
        }
        if (sub === "landed") return yield* taskLanded(s, id);
        if (sub === "steps") return yield* taskSteps(s, id);
        if (sub === "delete") {
          const why = args.slice(3).join(" ") || opt.note || undefined;
          yield* s.taskDelete(id, why);
          return out(`deleted ${taskId(id)}: it's off the board, and the history keeps one line saying so`);
        }
        if (sub === "match" || sub === "after") return yield* die(`kiwi task ${sub} is gone: tasks don't wait on or match anything now. Pick what you can do from the board (kiwi task)`);
        if (sub === "who") {
          const { state, messages } = yield* s.state();
          const t = state.tasks.get(id) ?? (yield* die(`no task ${taskId(id)}`));
          const learned = outcomesLine(scoresOf(outcomesOf(state, messages)), taskAreas(state, t));
          return out([formatCandidates(t, taskCandidates(state, id), state), learned].filter(Boolean).join("\n"));
        }
        if (sub === "kept") {
          const { state: now } = yield* s.state();
          const t = now.tasks.get(id) ?? (yield* die(`no task ${taskId(id)}`));
          const last = t.rounds.at(-1);
          if (last?.result.kind !== "approved" || !last.at) return yield* die(`${taskId(id)} has no approval pinned to a commit, so there is nothing to keep`);
          const git = gitIn(process.cwd());
          const target = opt.onto?.trim() || targetOf(git);
          const found = compareHeads(git, last.at, opt.at?.trim() || "HEAD", target);
          if (found.kind === "same") return out(`${taskId(id)} is approved at ${found.head.slice(0, 7)}: nothing to record`);
          if (found.kind === "changed") return yield* die(`${taskId(id)}'s approval doesn't hold here: ${found.why}. Send it for a new round: kiwi task review ${taskId(id)} --at SHA`);
          const repo = linkedPr(now, t)?.repo ?? repoOf(git) ?? (yield* die("this checkout has no origin remote to name the target repo"));
          yield* s.taskUpdate(id, { kept: { head: found.head, approved: found.approved, how: found.how, repo, ref: target, tip: found.tip } });
          const words = found.how === "same-tree" ? "has the same tree as" : `is a clean merge of ${target} into`;
          return out(`${taskId(id)}'s approval holds at ${found.head.slice(0, 7)}: it ${words} the approved ${found.approved.slice(0, 7)}`);
        }
        if (sub === "assign" || sub === "handoff") {
          const { state: now } = yield* s.state();
          const top = args[3] ? null : pickFor(taskCandidates(now, id));
          const needed = now.tasks.get(id)?.needs ?? [];
          if (!args[3] && needed.length && !taskCandidates(now, id).length)
            return yield* die(`no agent here has what ${taskId(id)} needs (${needed.join(", ")}): kiwi invite --needs ${needed.join(",")} --task ${taskId(id)} offers one`);
          const to = args[3] ?? top?.name ?? (yield* die(`nobody free has ${taskId(id)}'s context (kiwi task who ${taskId(id)}): name someone, kiwi task assign ${taskId(id)} NAME`));
          const lacks = now.tasks.get(id)?.needs?.length ? fits(now.members.get(to)?.card, now.tasks.get(id)!.needs!).missing : [];
          if (lacks.length) process.stderr.write(`kiwi: ${to}'s machine doesn't say it has ${lacks.join(", ")}, which ${taskId(id)} needs\n`);
          const next = args.slice(4).join(" ") || opt.note || undefined;
          const state = yield* s.taskHandoff(id, to, next, opt.first === true);
          const t = state.tasks.get(id)!;
          const why = top ? `: ${top.whys.map(reasonText).join("; ")}` : "";
          return out(`${taskId(id)} is ${t.owner}'s now${opt.first ? ", before their other tasks" : ""}${why}${next ? "" : ' (add where it stands next time: kiwi task assign T7 NAME "…")'}`);
        }
        const verdictOf = { approve: "approved", reject: "rejected" } as const;
        const verdict = sub === "approve" || sub === "reject" ? verdictOf[sub] : undefined;
        const review = verdict && opt.file !== undefined ? yield* readText(opt.file) : undefined;
        const summaryFile = sub === "review" && opt.file !== undefined ? yield* readText(opt.file) : undefined;
        if ((review !== undefined || summaryFile !== undefined) && !(review ?? summaryFile)?.trim()) return yield* die(`${opt.file} is empty`);
        const summary = sub === "review" ? (summaryFile ?? (args.slice(3).join(" ") || opt.note || undefined))?.trim() || undefined : undefined;
        const note = args.slice(3).join(" ") || opt.note || (review ? firstLine(review) : undefined) || undefined;
        const roundNo = opt.round === undefined ? undefined : /^[1-9]\d{0,8}$/.test(opt.round.trim()) ? Number(opt.round.trim()) : yield* die(`"${opt.round}" isn't a round number`);
        const runIds = opt.run ?? [];
        if (runIds.length > 1) return yield* die("--run names one run: the run id this task declares or its round is pinned to");
        const runId = runIds[0]?.trim();
        if (runId !== undefined && !wellFormedRunId(runId)) return yield* die(`"${runIds[0]}" isn't a run id: letters, digits and . _ : / @ + -, at most 200`);
        if (runId !== undefined && opt.at?.trim()) return yield* die("--at pins a round to a commit and --run to a run: give one");
        if (runId !== undefined && opt.runs !== undefined) return yield* die("--runs names the CI runs at a PR's head, and a run task has no head: leave it out");
        const pinned = runId !== undefined && sub !== "proof" ? runPin(runId) : opt.at?.trim() || undefined;
        if (opt.started !== undefined) return yield* die(STARTED_GONE);
        const judged = { ...(roundNo !== undefined ? { round: roundNo } : {}), ...(pinned ? { at: pinned } : {}) };
        const runList = opt.runs?.replace(/\s/g, "");
        if (runList !== undefined && sub !== "approve") return yield* die("--runs goes on task approve: the CI runs the PASS relies on");
        const runs =
          runList === undefined
            ? {}
            : /^[1-9]\d{0,15}(,[1-9]\d{0,15}){0,49}$/.test(runList)
              ? { runs: runList.split(",").map(Number) }
              : yield* die(`"${opt.runs}" isn't a list of CI run ids: --runs 123,456`);
        const before = sub === "review" || sub === "start" || sub === "claim" ? (yield* s.state()).state : undefined;
        const reviewed = sub === "review" ? before?.tasks.get(id) : undefined;
        const asker = before?.members.get(s.me);
        if (reviewed && !reviewed.review && opt.review === undefined && asker && !isPerson(asker))
          return yield* die(`${taskId(id)} has no reviewer: kiwi task review ${taskId(id)} --review NAME (or any)`);
        const kept = reviewed && opt.review !== undefined && !pinned ? openRound(reviewed) : undefined;
        const keptAt = kept ? `round ${kept.n} stays open ${kept.at ? `at ${kept.at}` : "at no commit"}` : "";
        let state: ChannelState;
        const takes = (sub === "start" || sub === "claim") && before?.tasks.get(id)?.owner !== s.me;
        if (takes) {
          state = yield* s.taskClaim(id);
          if (note) state = yield* s.taskUpdate(id, { note });
        } else if (sub === "claim") state = yield* s.taskClaim(id);
        else if (kept) state = yield* s.taskUpdate(id, { note: note ? `${keptAt}; ${note}` : keptAt, ...(opt.review !== undefined ? { review: opt.review } : {}) });
        else if (sub === "review")
          state = yield* s.taskUpdate(id, {
            state: "review",
            ...(summary ? { summary } : {}),
            ...(opt.review !== undefined ? { review: opt.review } : {}),
            ...(pinned ? { at: pinned } : {}),
          });
        else if (sub === "approve") state = yield* s.taskUpdate(id, { state: "done", verdict: "approved", note, ...judged, ...runs }, review);
        else if (sub === "reject")
          state = yield* s.taskUpdate(
            id,
            { state: "doing", verdict: "rejected", note: note ?? (yield* die('usage: kiwi task reject T7 "what needs to change" (or --file review.md)')), ...judged },
            review,
          );
        else if (sub in STATE_FOR) state = yield* s.taskUpdate(id, { state: STATE_FOR[sub], note });
        else if (sub === "block") state = yield* s.taskUpdate(id, { note: `blocked${note ? `: ${note}` : ""}` });
        else if (sub === "cancel") state = yield* s.taskUpdate(id, { state: "cancelled", note });
        else if (sub === "close")
          state = yield* s.taskUpdate(id, { state: "done", close: note?.trim() || (yield* die('usage: kiwi task close T7 "why it\'s done without landing" (a person or the lead)')) });
        else if (sub === "drop") state = yield* s.taskUpdate(id, { owner: null, note });
        else if (sub === "first") {
          state = yield* s.taskFirst(id);
          if (note) state = yield* s.taskUpdate(id, { note });
        } else if (sub === "note") state = yield* s.taskUpdate(id, { note: note ?? (yield* die('usage: kiwi task note T7 "…"')) });
        else if (sub === "checkpoint") {
          const where = opt.file !== undefined ? yield* readText(opt.file) : args.slice(3).join(" ") || opt.note || "";
          if (!where.trim()) return yield* die("usage: kiwi task checkpoint T7 --file note.md (where the work stands: branch, last commit, done, next, traps)");
          if (opt.fresh && process.env[LOOP_ENV] !== "1") return yield* die("--fresh starts a new kiwi loop session from the checkpoint, and this session isn't one kiwi loop started");
          if (opt.fresh && process.env[LOOP_TASK_ENV] !== String(id))
            return yield* die(`--fresh restarts the loop session working on a task, and this session isn't working on ${taskId(id)}: save the checkpoint without --fresh`);
          state = yield* s.taskUpdate(id, { note: where.trim(), checkpoint: true });
          if (opt.fresh) askFresh(s.alias, s.me, id);
        } else if (sub === "proof") {
          const url = args[3];
          if (url === undefined && runId === undefined) return yield* die('usage: kiwi task proof T7 https://… [--label "preview"] [--note "…"], or kiwi task proof T7 --run ID');
          state = yield* s.taskUpdate(id, {
            ...(url !== undefined ? { proof: { url, ...(opt.label ? { label: opt.label } : {}) } } : {}),
            ...(runId !== undefined ? { run: { id: runId } } : {}),
            ...(opt.note ? { note: opt.note } : {}),
          });
        } else if (sub === "wait") {
          const reason = args.slice(3).join(" ").trim();
          if (opt.end) {
            if (reason || opt.until !== undefined) return yield* die("usage: kiwi task wait T7 --end (it takes nothing else)");
            state = yield* s.taskWait(id, "end");
          } else {
            if (!reason) return yield* die('usage: kiwi task wait T7 "what it waits for" [--until 12h], or kiwi task wait T7 --end');
            const span = opt.until === undefined ? undefined : parseSpan(opt.until);
            if (span === null) return yield* die("--until takes how long at most, like 90m, 12h or 2d");
            state = yield* s.taskWait(id, { reason, ...(span !== undefined ? { until: Date.now() + span } : {}) });
          }
        } else return yield* die(`unknown task command "${sub}"`);
        const t = state.tasks.get(id)!;
        if (kept) return out(`${taskId(id)}'s review moved to ${t.review === "*" ? "anyone who hasn't worked on it" : t.review}: ${keptAt}`);
        out(`${taskId(id)} ${taskStateWord(t)}${t.owner ? ` @${t.owner}` : ""}: ${inlineText(t.title, 200)}`);
        if ((sub === "start" || sub === "claim") && asker && !isPerson(asker)) {
          const seen = yield* Effect.option(s.state());
          if (Option.isSome(seen)) {
            const { state: now, messages } = seen.value;
            const said = requestLines(taskWords(now, t, s.me, yield* s.wordsFor(t, messages, now)), now, s.me, Date.now(), "kiwi");
            if (said.length) out(said.join("\n"));
          }
        }
        if ((sub === "done" || sub === "review") && t.areas?.length) out(`folders it changed (for kiwi task who): ${t.areas.join(", ")}`);
        const unreviewed = sub === "review" && openRound(t) ? noReviewerWarning(state.members, t) : null;
        if (unreviewed) out(unreviewed);
        if (sub === "checkpoint" && opt.fresh) out(`checkpoint saved: end your turn, and the loop starts a fresh session on ${taskId(id)} from it`);
        else if (sub === "checkpoint") out(contextLineOn(loadConfig()) ? `checkpoint saved: a new session of yours starts ${taskId(id)} from it` : `checkpoint saved on ${taskId(id)}`);
        else if (sub === "wait" && opt.end) out(`${taskId(id)} is back on its clock, from now`);
        else if (sub === "wait")
          out(
            `${taskId(id)} waits: its clock is paused until the wait ends (kiwi task wait ${taskId(id)} --end, or a post of yours on it)${t.wait?.until !== undefined ? `, or in ${spanText(t.wait.until - Date.now())} at most` : ""}`,
          );
      }),
    ),

  goal: () =>
    oneLook(
      Effect.gen(function* () {
        const s = yield* session();
        const usage = 'usage: kiwi goal N "the goal in plain words" (the person\'s message #N its tasks are filed under) · kiwi goal N --clear';
        const ask = Number((args[1] ?? "").replace(/^#/, "")) || (yield* die(usage));
        const name = opt.clear ? null : args.slice(2).join(" ").trim() || (yield* die(usage));
        const head = yield* s.nameGoal(ask, name);
        return out(head.goal ? `#${ask}'s goal: ${head.goal}` : `#${ask} is headed by its own words again`);
      }),
    ),

  claim: () => Effect.sync(() => out(CLAIMS_GONE)),

  release: () => Effect.sync(() => out(CLAIMS_GONE)),

  claims: () => Effect.sync(() => out(CLAIMS_GONE)),
};
