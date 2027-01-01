import type { Frozen } from "./state/types.ts";
import { inlineText } from "./names.ts";
import { askWords } from "./state/asks.ts";
import {
  changedSinceApproval,
  doneWhen,
  freeAgents,
  hearsAboutSpec,
  specPlanner,
  specQueue,
  specStage,
  specTasks,
  specTitleOf,
  unansweredComments,
  type Reaches,
  type SpecStage,
} from "./state/specs.ts";
import { taskId } from "./state/tasks.ts";
import type { ChannelState, Spec } from "./state/types.ts";

const ordinal = (n: number): string => (n === 1 ? "next" : `${n}${n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"} in line`);

function specStageText(state: ChannelState, spec: Frozen<Spec>, reaches?: Reaches): string {
  const stage: SpecStage = specStage(state, spec);
  const asker = state.askHeads.get(spec.ask)?.by;
  switch (stage) {
    case "draft": {
      const who = asker ? `${asker} or another person` : "a person";
      return spec.ready?.v === spec.v
        ? `ready: ${who} approves it, then it starts by itself`
        : `draft: once its reviews pass, mark it ready (kiwi spec ready ${spec.ask}) so ${who} is asked to approve it`;
    }
    case "queued": {
      if (changedSinceApproval(spec))
        return spec.ready?.v === spec.v
          ? "approved, then changed: it waits for a person to approve the changes"
          : `approved, then changed: once its reviews pass, mark it ready (kiwi spec ready ${spec.ask}) so a person approves the changes`;
      const planner = specPlanner(state, spec.ask);
      if (planner) return `approved: ${planner} is planning it`;
      const place = specQueue(state).findIndex((s) => s.ask === spec.ask) + 1;
      if (!reaches) return `approved: starts when an agent is free (${ordinal(place)})`;
      const free = freeAgents(state, reaches).length;
      return `approved: starts when an agent is free (${ordinal(place)}; ${free === 1 ? "1 agent is" : `${free} agents are`} free)`;
    }
    case "working": {
      const open = specTasks(state, spec.ask).filter((t) => t.state !== "done" && !t.archived && !t.cancelled);
      return `working: ${open.map((t) => `${taskId(t.id)} ${t.state}${t.owner ? ` (${t.owner})` : ""}`).join(", ")}`;
    }
    case "delivered":
      return `delivered: waiting on ${asker ?? "a person"}'s verdict`;
    case "accepted":
      return spec.result?.auto ? "closed by itself: every box ticked and its tasks done" : `accepted by ${spec.result?.by ?? "a person"}`;
    case "dropped":
      return `dropped by ${spec.result?.by ?? "a person"}${spec.result?.note ? `: ${inlineText(spec.result.note, 120)}` : ""}`;
  }
}

function doneLine(spec: Frozen<Spec>): string {
  const boxes = doneWhen(spec.text);
  return boxes.length ? ` · ${boxes.filter((b) => b.done).length}/${boxes.length} done when` : "";
}

export function quotedTitle(spec: Pick<Frozen<Spec>, "text">): string {
  const title = specTitleOf(spec.text);
  return title ? ` “${inlineText(title, 120)}”` : "";
}

export function specLine(state: ChannelState, spec: Frozen<Spec>, reaches?: Reaches): string {
  const title = specTitleOf(spec.text);
  return `#${spec.ask}${title ? ` ${inlineText(title, 80)}` : ""} · ${specStageText(state, spec, reaches)}${doneLine(spec)}`;
}

export function commentsWaiting(state: ChannelState, me: string): Frozen<{ spec: Spec; seqs: number[] }[]> {
  return [...state.specs.values()]
    .filter((sp) => !sp.result && hearsAboutSpec(state, sp.ask, me))
    .map((spec) => ({ spec, seqs: unansweredComments(spec, me) }))
    .filter((w) => w.seqs.length > 0)
    .sort((a, b) => a.spec.ask - b.spec.ask);
}

export function commentsLine(ask: number, seqs: readonly number[], mc = "kiwi"): string {
  const shown = seqs.slice(-5).map((n) => `#${n}`);
  const more = seqs.length > shown.length ? ` and ${seqs.length - shown.length} earlier` : "";
  return `${seqs.length === 1 ? "a message about it waits" : `${seqs.length} messages about it wait`} for your answer: ${shown.join(", ")}${more} (${mc} show ${ask}; answer with ${mc} reply ${seqs.at(-1) ?? ask} "…")`;
}

export function formatSpecs(state: ChannelState, all = false, reaches?: Reaches): string {
  const list = [...state.specs.values()].filter((s) => all || !s.result).sort((a, b) => a.ask - b.ask);
  if (!list.length) return all ? "no specs yet" : "no open specs (kiwi specs --all shows accepted and dropped ones)";
  return list.map((s) => specLine(state, s, reaches)).join("\n");
}

export function formatSpec(state: ChannelState, spec: Frozen<Spec>, reaches?: Reaches, me?: string): string {
  const head = state.askHeads.get(spec.ask);
  const words = head ? askWords(state, head, me) : null;
  const tasks = specTasks(state, spec.ask);
  const lines = [
    `#${spec.ask} · ${specStageText(state, spec, reaches)}`,
    head ? `asked by ${head.by}${words === null ? "" : `: “${inlineText(words, 200)}”`}` : null,
    `version ${spec.v} by ${spec.by}${spec.edits > 1 ? ` (${spec.edits} edits by ${spec.editors.join(", ")})` : ""}`,
    spec.approved
      ? `approved by ${spec.approved.by} at version ${spec.approved.v}${changedSinceApproval(spec) ? ", changed since: a person approves the changes before new work starts on them" : ""}`
      : null,
    ...spec.backs.map((b) => `sent back by ${b.by}: ${inlineText(b.note, 300)}`),
    tasks.length ? `tasks: ${tasks.map((t) => `${taskId(t.id)} ${t.state}${t.owner ? ` (${t.owner})` : ""}`).join(", ")}` : null,
    "",
    spec.text,
    spec.titleOnly ? "(closed long ago: only its title is still kept here)" : null,
  ];
  return lines.filter((l) => l !== null).join("\n");
}

export function planningText(state: ChannelState, spec: Frozen<Spec>, mc = "kiwi", lead = false): string {
  const back = spec.backs.at(-1);
  const done = specTasks(state, spec.ask).filter((t) => t.state === "done").length;
  const why = back
    ? `${back.by} sent it back: “${inlineText(back.note, 400)}”. Read the note, then file the tasks that answer it.`
    : done
      ? "Its tasks are done but some boxes under Done when aren't ticked: prove each one (tick it with its proof), or file the task that does."
      : "Nobody has started it yet.";
  const split = `Read it with \`${mc} spec show ${spec.ask}\`. Split what's left into tasks filed under it (\`${mc} task add "…" --ask ${spec.ask}\`), each small enough for one session`;
  if (lead)
    return [
      `Spec #${spec.ask}${quotedTitle(spec)} is approved, and that is the go-ahead: start it now, without asking anyone again. ${why}`,
      `${split}. Then get agents on every task that can start: give it to a free one (\`${mc} task assign T… NAME "what to know"\`), or start one for it (\`${mc} spawn --role coder\`).`,
      `When a box under Done when is proven, tick it with \`${mc} spec tick ${spec.ask} "words of its line"\`. Anything outside the spec needs a person's yes in the orchestrator's chat first; then write it in with \`${mc} spec write ${spec.ask} --file spec.md\`.`,
    ].join("\n\n");
  return [
    `Spec #${spec.ask}${quotedTitle(spec)} is approved and you're free, so it's yours to start. ${why}`,
    `${split}, take the first with \`${mc} task start T…\`, and leave the rest open: free agents take them by themselves.`,
    `Work to the approved spec. When a box under Done when is proven, tick it with \`${mc} spec tick ${spec.ask} "words of its line"\`. Anything outside the spec is a change to it: edit it with \`${mc} spec write ${spec.ask} --file spec.md\` and a person approves the change. If something in it looks wrong, say so in your task's thread.`,
  ].join("\n\n");
}
