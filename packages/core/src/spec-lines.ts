import type { Frozen } from "./state/types.ts";
import { inlineText } from "./membership.ts";
import { changedSinceApproval, doneWhen, freeAgents, onSpec, specPlanner, specQueue, specStage, specTasks, specTitle, unansweredComments, type Reaches, type SpecStage } from "./state/specs.ts";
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

const roomName = (state: ChannelState, spec: Frozen<Spec>): string | null => (spec.room ? (state.rooms.get(spec.room)?.name ?? null) : null);

export function specLine(state: ChannelState, spec: Frozen<Spec>, reaches?: Reaches): string {
  const room = roomName(state, spec);
  return `#${spec.ask} ${inlineText(specTitle(spec, state.askHeads.get(spec.ask)), 80)}${room ? ` (#${room})` : ""} · ${specStageText(state, spec, reaches)}${doneLine(spec)}`;
}

export function commentsWaiting(state: ChannelState, me: string): Frozen<{ spec: Spec; seqs: number[] }[]> {
  return [...state.specs.values()]
    .filter((sp) => !sp.result && onSpec(state, sp.ask).has(me))
    .map((spec) => ({ spec, seqs: unansweredComments(spec, me) }))
    .filter((w) => w.seqs.length > 0)
    .sort((a, b) => a.spec.ask - b.spec.ask);
}

export function commentsLine(ask: number, seqs: readonly number[], mc = "kiwi"): string {
  const shown = seqs.slice(-5).map((n) => `#${n}`);
  const more = seqs.length > shown.length ? ` and ${seqs.length - shown.length} earlier` : "";
  return `${seqs.length === 1 ? "a comment waits" : `${seqs.length} comments wait`} for your answer: ${shown.join(", ")}${more} (${mc} show ${ask}; answer with ${mc} spec comment ${ask} "…")`;
}

export function formatSpecs(state: ChannelState, all = false, reaches?: Reaches): string {
  const list = [...state.specs.values()].filter((s) => all || !s.result).sort((a, b) => a.ask - b.ask);
  if (!list.length) return all ? "no specs yet" : "no open specs (kiwi specs --all shows accepted and dropped ones)";
  return list.map((s) => specLine(state, s, reaches)).join("\n");
}

export function formatSpec(state: ChannelState, spec: Frozen<Spec>, reaches?: Reaches): string {
  const head = state.askHeads.get(spec.ask);
  const tasks = specTasks(state, spec.ask);
  const lines = [
    `#${spec.ask} · ${specStageText(state, spec, reaches)}`,
    head ? `asked by ${head.by}: “${inlineText(head.words, 200)}”` : null,
    `version ${spec.v} by ${spec.by}${spec.edits > 1 ? ` (${spec.edits} edits by ${spec.editors.join(", ")})` : ""}`,
    spec.approved
      ? `approved by ${spec.approved.by} at version ${spec.approved.v}${changedSinceApproval(spec) ? ", changed since: a person approves the changes before new work starts on them" : ""}`
      : null,
    ...spec.backs.map((b) => `sent back by ${b.by}: ${inlineText(b.note, 300)}`),
    roomName(state, spec) ? `its room: #${roomName(state, spec)}, where its talk and its tasks' threads land` : null,
    tasks.length ? `tasks: ${tasks.map((t) => `${taskId(t.id)} ${t.state}${t.owner ? ` (${t.owner})` : ""}`).join(", ")}` : null,
    "",
    spec.text,
  ];
  return lines.filter((l) => l !== null).join("\n");
}

export function planningText(state: ChannelState, spec: Frozen<Spec>, mc = "kiwi"): string {
  const back = spec.backs.at(-1);
  const done = specTasks(state, spec.ask).filter((t) => t.state === "done").length;
  const why = back
    ? `${back.by} sent it back: “${inlineText(back.note, 400)}”. Read the note, then file the tasks that answer it.`
    : done
      ? "Its tasks are done but some boxes under Done when aren't ticked: prove each one (tick it with its proof), or file the task that does."
      : "Nobody has started it yet.";
  return [
    `Spec #${spec.ask} “${inlineText(specTitle(spec, state.askHeads.get(spec.ask)), 120)}” is approved and you're free, so it's yours to start. ${why}`,
    `Read it with \`${mc} spec show ${spec.ask}\`. Split what's left into tasks filed under it (\`${mc} task add "…" --ask ${spec.ask}\`), each small enough for one session, take the first with \`${mc} task start T…\`, and leave the rest open: free agents take them by themselves.`,
    ...(spec.room && roomName(state, spec) ? [`Talk about it in its room, #${roomName(state, spec)}: \`${mc} send --to '#${spec.room}' "…"\`. Its tasks' threads land there too.`] : []),
    `Work to the approved spec. When a box under Done when is proven, tick it with \`${mc} spec tick ${spec.ask} "words of its line"\`. Anything outside the spec is a change to it: edit it with \`${mc} spec write ${spec.ask} --file spec.md\` and a person approves the change, or comment with \`${mc} spec comment ${spec.ask} "…" --on "the line"\`.`,
  ].join("\n\n");
}
